import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client as SshClient } from 'ssh2';
import { config } from '../config/env.js';
import { query } from './db.js';
import { validateBastionKey } from './bastion/key.js';
import { digest, EnrollmentError, enrollmentPublicConfig, normalizeEnrollmentClaim } from './enrollment-contract.js';
import { readBoundedIpcFile, safeDirectory } from './ipc-files.js';

type Registration = {
  node_id: string; node_name: string; node_ip: string; node_type: string;
  worker_os: string; access_mode?: string; ssh_username: string | null; wireguard_public_key: string;
  node_status: string; last_seen: Date | string | null; host_key_fingerprint: string | null;
};

function readPeerFile(filename: string, acknowledgement: boolean): string | null {
  return readBoundedIpcFile(filename, acknowledgement, 256, 'Invalid peer file');
}

export function publishEnrollmentPeer(id: string, key: string, address: string): boolean {
  safeDirectory(config.ENROLLMENT_REQUEST_DIR, true);
  safeDirectory(config.ENROLLMENT_ACK_DIR, false);
  const content = `${key}\n${address}\n`;
  const target = path.join(config.ENROLLMENT_REQUEST_DIR, `${id}.peer`);
  const current = readPeerFile(target, false);
  if (current !== null && current !== content) throw new Error('Peer request conflicts');
  if (current === null) {
    const temporary = path.join(config.ENROLLMENT_REQUEST_DIR, `.${id}.${crypto.randomBytes(8).toString('hex')}.tmp`);
    let fd: number | undefined;
    try {
      fd = fs.openSync(temporary, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      fs.writeFileSync(fd, content); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(temporary, target);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(temporary); } catch { /* Already renamed or never created. */ }
    }
  }
  const error = readPeerFile(path.join(config.ENROLLMENT_ACK_DIR, `${id}.error`), true);
  if (error === 'PEER_CONFLICT\n') throw new EnrollmentError(409, 'ENROLLMENT_PEER_CONFLICT');
  if (error !== null) throw new EnrollmentError(503, 'ENROLLMENT_UNAVAILABLE');
  const ack = readPeerFile(path.join(config.ENROLLMENT_ACK_DIR, `${id}.ready`), true);
  return ack === content;
}

const sshChecks = new Map<string, { checkedAt: number; active?: Promise<boolean>; value: boolean }>();
async function verifySsh(record: Registration): Promise<boolean> {
  if (!record.host_key_fingerprint || !record.ssh_username) return false;
  const key = `${record.node_id}:${record.host_key_fingerprint}:${record.ssh_username}`;
  const now = Date.now();
  const existing = sshChecks.get(key);
  if (existing?.active) return existing.active;
  if (existing && now - existing.checkedAt < 3000) return existing.value;
  if (sshChecks.size > 256) for (const [k, v] of sshChecks) if (!v.active && now - v.checkedAt > 30000) sshChecks.delete(k);
  if (sshChecks.size >= 512 && !existing) return false;
  const expectedFingerprint = record.host_key_fingerprint;
  const sshUsername = record.ssh_username;
  const check = { checkedAt: now, value: false, active: undefined as Promise<boolean> | undefined };
  check.active = new Promise<boolean>((resolve) => {
    const connection = new SshClient();
    let finished = false;
    const done = (value: boolean) => {
      if (finished) return; finished = true; clearTimeout(timer);
      connection.end(); connection.destroy(); resolve(value);
    };
    const timer = setTimeout(() => done(false), 4000);
    connection.on('error', () => done(false));
    connection.on('close', () => done(false));
    // Authentication is portable across Linux and Windows default SSH shells.
    // Never execute installer-supplied commands or open a PTY during enrollment.
    connection.on('ready', () => done(true));
    try {
      validateBastionKey(config.BASTION_SSH_KEY_PATH);
      const fingerprint = Buffer.from(expectedFingerprint.slice(7), 'base64').toString('hex');
      connection.connect({ host: record.node_ip, port: 22, username: sshUsername,
        privateKey: fs.readFileSync(config.BASTION_SSH_KEY_PATH), readyTimeout: 3000,
        hostHash: 'sha256', hostVerifier: (hash: string) => hash === fingerprint,
        algorithms: { serverHostKey: ['ssh-ed25519'] }, tryKeyboard: false });
    } catch { done(false); }
  });
  sshChecks.set(key, check);
  const value = await check.active;
  check.checkedAt = Date.now(); check.value = value; check.active = undefined;
  return value;
}

export async function claimEnrollment(raw: unknown, token: unknown) {
  if (!config.ENROLLMENT_ENABLED) throw new EnrollmentError(404, 'NOT_FOUND');
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(token)) throw new EnrollmentError(401, 'ENROLLMENT_INVALID');
  const input = normalizeEnrollmentClaim(raw);
  input.invitation_id = input.invitation_id.toLowerCase();
  let metadata;
  try { metadata = enrollmentPublicConfig(config); }
  catch (error) {
    if (error instanceof EnrollmentError) throw error;
    throw new EnrollmentError(503, 'ENROLLMENT_UNAVAILABLE');
  }

  // Keep the exact pre-017 v1 claim_hash layout when ssh_host_public_key is present so
  // consumed invitations from before migration 017 retry cleanly with the same node_id.
  const hash = input.access_mode === 'MONITOR_ONLY'
    ? digest(JSON.stringify({
        invitation_id: input.invitation_id,
        wireguard_public_key: input.wireguard_public_key,
        access_mode: 'MONITOR_ONLY',
        node_token_hash: digest(input.node_token),
      }))
    : digest(JSON.stringify({
        invitation_id: input.invitation_id,
        wireguard_public_key: input.wireguard_public_key,
        ssh_host_public_key: input.ssh_host_public_key,
        node_token_hash: digest(input.node_token),
      }));

  const isModeAwareCaller = input.access_mode !== null;
  let record: Registration;
  try {
    const rows = isModeAwareCaller
      ? await query<Registration>(
          'SELECT * FROM public.claim_worker_enrollment($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [input.invitation_id, digest(token), metadata.gateway_id, hash, digest(input.node_token),
            input.node_token.slice(0, 8), input.host_key_fingerprint, input.wireguard_public_key, input.access_mode],
        )
      : await query<Registration>(
          'SELECT * FROM public.claim_worker_enrollment($1,$2,$3,$4,$5,$6,$7,$8)',
          [input.invitation_id, digest(token), metadata.gateway_id, hash, digest(input.node_token),
            input.node_token.slice(0, 8), input.host_key_fingerprint, input.wireguard_public_key],
        );
    record = rows.rows[0];
    if (!record) throw new Error('Registration missing');
  } catch (error) {
    const message = (error as Error).message;
    if (message === 'ENROLLMENT_INVALID') throw new EnrollmentError(401, message);
    if (message === 'ENROLLMENT_GONE') throw new EnrollmentError(410, message);
    if (message === 'ENROLLMENT_MODE_MISMATCH') throw new EnrollmentError(409, message);
    if (message === 'ENROLLMENT_CONFLICT' || (error as { code?: string }).code === '23505') throw new EnrollmentError(409, 'ENROLLMENT_CONFLICT');
    if (message === 'ENROLLMENT_BAD_INPUT') throw new EnrollmentError(400, 'INVALID_ENROLLMENT_PAYLOAD');
    throw new EnrollmentError(503, 'ENROLLMENT_UNAVAILABLE');
  }
  let peerReady: boolean;
  try { peerReady = publishEnrollmentPeer(input.invitation_id, record.wireguard_public_key, record.node_ip); }
  catch (error) {
    if (error instanceof EnrollmentError) throw error;
    throw new EnrollmentError(503, 'ENROLLMENT_UNAVAILABLE');
  }
  const accessMode = record.access_mode === 'MONITOR_ONLY' ? 'MONITOR_ONLY' : 'REMOTE_MANAGE';
  const sshApplicable = accessMode === 'REMOTE_MANAGE';
  const age = record.last_seen === null ? Number.POSITIVE_INFINITY : Date.now() - new Date(record.last_seen).getTime();
  const heartbeat = record.node_status === 'HEALTHY' && age >= -1000 && age < 15000;
  const ssh = sshApplicable && peerReady && heartbeat ? await verifySsh(record) : false;

  const baseResponse = {
    version: 1,
    status: peerReady ? 'READY' : 'PENDING',
    ...metadata,
    invitation_id: input.invitation_id,
    node_id: record.node_id,
    node_name: record.node_name,
    node_ip: record.node_ip,
    node_type: record.node_type,
    worker_os: record.worker_os,
    ssh_username: sshApplicable ? record.ssh_username : null,
    peer_ready: peerReady,
  };

  // Legacy v1 callers without access_mode require the exact 3-key boolean verification shape.
  if (!isModeAwareCaller) {
    return {
      ...baseResponse,
      verification: {
        peer_applied: peerReady,
        heartbeat_recent: heartbeat,
        ssh_authenticated: ssh,
      },
    };
  }

  return {
    ...baseResponse,
    bastion_public_key: sshApplicable ? metadata.bastion_public_key : null,
    access_mode: accessMode,
    enrollment_ready: peerReady && heartbeat && (!sshApplicable || ssh),
    verification: {
      peer_applied: peerReady,
      heartbeat_recent: heartbeat,
      ssh_applicable: sshApplicable,
      ssh_status: sshApplicable ? (ssh ? 'VERIFIED' : 'PENDING') : 'NOT_APPLICABLE',
      ssh_authenticated: sshApplicable ? ssh : null,
    },
  };
}
