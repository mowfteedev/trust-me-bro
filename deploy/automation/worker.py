#!/usr/bin/env python3
"""Install/check an explicitly dedicated Debian Linux Worker, with resumable enrollment."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import platform
import pwd
import grp
import re
import secrets
import shutil
import subprocess
import sys
import time
import urllib.request

from worker_support import (InstallError, NoRedirect, USER_AGENT, assert_no_symlinks, claim,
                            invite_fingerprint, read_private_json, ssh_public_key,
                            validate_invite, wireguard_key, write_private)

ROOT = Path(__file__).resolve().parents[2]
STATE = Path('/var/lib/zt-serverops/enrollment')
JOURNAL = STATE / 'state.json'
TUNNEL = Path('/etc/wireguard/zt-worker.conf')
SSH_CONFIG = Path('/etc/ssh/sshd_config')
HOST_KEY = Path('/etc/ssh/ssh_host_ed25519_key')
SSH_PUBLIC = Path('/etc/ssh/zt-worker/authorized_keys')
SSH_UNIT = Path('/etc/systemd/system/ssh.service.d/zt-worker.conf')
FIREWALL = Path('/etc/zt-serverops/worker-firewall.nft')
FIREWALL_UNIT = Path('/etc/systemd/system/zt-worker-firewall.service')
AGENT_ENV = Path('/opt/zt-serverops/agent/.env')
AGENT_DIR = Path('/opt/zt-serverops/agent')
AGENT_UNIT = Path('/etc/systemd/system/zt-agent.service')
NEEDED_COMMON = {'wg': 'wireguard-tools', 'wg-quick': 'wireguard-tools',
                 'nft': 'nftables', 'ip': 'iproute2'}
NEEDED_SSH = {'sshd': 'openssh-server', 'ssh-keygen': 'openssh-client', 'ss': 'iproute2'}
NEEDED = {**NEEDED_COMMON, **NEEDED_SSH}


def invite_access_mode(invite: dict) -> str:
    return invite.get('access_mode', 'REMOTE_MANAGE')


def verification_complete(assignment: dict, access_mode: str) -> bool:
    if 'enrollment_ready' in assignment:
        return bool(assignment['enrollment_ready'])
    verification = assignment.get('verification', {})
    if access_mode == 'MONITOR_ONLY':
        return bool(verification.get('peer_applied') and verification.get('heartbeat_recent'))
    return bool(verification.get('peer_applied') and verification.get('heartbeat_recent') and verification.get('ssh_authenticated'))


def run(command: list[str], *, data: bytes | None = None, env: dict | None = None,
        timeout: int = 35, check: bool = True, label: str = 'Worker command') -> bytes:
    input_options = {'input': data} if data is not None else {'stdin': subprocess.DEVNULL}
    result = subprocess.run(command, env=env, capture_output=True, timeout=timeout, **input_options)
    if check and result.returncode:
        # Native diagnostics may include private config. Do not echo them.
        raise InstallError(label + ' failed; the saved identity can be reused on retry.')
    return result.stdout if result.returncode == 0 else b''


def active(service: str) -> bool:
    return run(['systemctl', 'is-active', service], check=False).strip() == b'active'


def enabled(service: str) -> bool:
    return run(['systemctl', 'is-enabled', service], check=False).strip() == b'enabled'


def check_binary(path: Path, digest: str) -> str:
    assert_no_symlinks(path)
    if not re.fullmatch(r'[a-fA-F0-9]{64}', digest) or not path.is_file():
        raise InstallError('Provide a trusted local Agent binary and its SHA256 digest.')
    content = path.read_bytes()
    if hashlib.sha256(content).hexdigest() != digest.lower():
        raise InstallError('Agent SHA256 does not match; nothing was installed.')
    expected = {'x86_64': 62, 'aarch64': 183}.get(platform.machine())
    if len(content) < 20 or content[:6] != b'\x7fELF\x02\x01' or int.from_bytes(content[18:20], 'little') != expected:
        raise InstallError('Agent binary does not match this supported 64-bit Linux architecture.')
    return digest.lower()


def state() -> dict | None:
    if not JOURNAL.exists():
        return None
    value = read_private_json(JOURNAL)
    if value.get('version') != 1 or value.get('kind') != 'zt-worker-automation':
        raise InstallError('Existing Worker state is not recognized; no changes were made.')
    return value


def save(value: dict) -> None:
    value['updated_at'] = int(time.time())
    write_private(JOURNAL, value)


def preflight(invite: dict, binary: Path, digest: str, *, install: bool = False,
              dedicated: bool = False, allow_packages: bool = True) -> dict:
    errors, notes = [], []
    if platform.system() != 'Linux' or platform.machine() not in ('x86_64', 'aarch64'):
        errors.append('A 64-bit Linux amd64/arm64 Worker is required.')
    os_release = Path('/etc/os-release').read_text() if Path('/etc/os-release').exists() else ''
    is_debian_like = bool(re.search(r'(?m)^(?:ID|ID_LIKE)=.*(?:debian|ubuntu)', os_release))
    is_arch_like = not is_debian_like and bool(re.search(r'(?m)^(?:ID|ID_LIKE)=.*\barch\b', os_release))
    if not is_debian_like and not is_arch_like:
        errors.append('Automatic setup supports Debian/Ubuntu, or Arch Linux in MONITOR_ONLY mode with preinstalled tools.')
    if not shutil.which('systemctl') or not Path('/run/systemd/system').is_dir():
        errors.append('A running systemd is required; container demos use their own fixture.')
    if install and os.geteuid() != 0:
        errors.append('Run install as root at the dedicated Worker console.')
    if install and not dedicated:
        errors.append('Install requires --dedicated-worker after reviewing the plan at the local console.')
    if install and os.environ.get('SSH_CONNECTION'):
        errors.append('Network changes require the local/VM console; do not run install through SSH.')
    check_binary(binary, digest)
    memory = re.search(r'(?m)^MemTotal:\s+(\d+) kB$', Path('/proc/meminfo').read_text())
    if not memory or int(memory[1]) < 120 * 1024:
        errors.append('At least 128 MB nominal RAM is required for this small Linux Worker.')
    if shutil.disk_usage('/').free < 128 * 1024 * 1024:
        errors.append('At least 128 MiB of free disk space is required.')
    mode = invite_access_mode(invite)
    if is_arch_like and mode != 'MONITOR_ONLY':
        errors.append('Arch Linux only supports MONITOR_ONLY mode.')
    required_tools = NEEDED_COMMON if mode == 'MONITOR_ONLY' else NEEDED
    missing = sorted({package for name, package in required_tools.items() if not shutil.which(name)})
    if is_arch_like:
        if missing:
            errors.append('Required WireGuard/nftables tools are missing on Arch Linux; install wireguard-tools, nftables and iproute2 manually first.')
        packages_to_install = []
    else:
        if missing and (not allow_packages or not shutil.which('apt-get')):
            errors.append('Required WireGuard/nftables' + ('/OpenSSH' if mode == 'REMOTE_MANAGE' else '') + ' tools are missing.')
        packages_to_install = missing
    previous = state()
    if previous and previous.get('phase') != 'uninstalled' and previous.get('invite_fingerprint') != invite_fingerprint(invite):
        errors.append('Worker already belongs to another invitation; its identity is preserved.')
    if previous and previous.get('phase') != 'uninstalled' and previous.get('agent_sha256') != digest.lower():
        errors.append('Agent differs from the saved install; use the established upgrade procedure.')
    managed_paths = [STATE, TUNNEL, FIREWALL, FIREWALL_UNIT, AGENT_ENV, AGENT_DIR, AGENT_DIR / 'zt-agent', AGENT_UNIT]
    own_check_paths = [TUNNEL, FIREWALL, FIREWALL_UNIT, AGENT_ENV, AGENT_DIR, AGENT_UNIT]
    if mode == 'REMOTE_MANAGE':
        managed_paths.extend([SSH_CONFIG, HOST_KEY, SSH_PUBLIC, SSH_UNIT])
        own_check_paths.extend([SSH_PUBLIC, SSH_UNIT])
    for managed in managed_paths:
        assert_no_symlinks(managed)
    if not previous or previous.get('phase') == 'uninstalled':
        if any(path.exists() for path in own_check_paths):
            errors.append('Existing Worker configuration has no automation ownership state; preserve it and review manually.')
        if shutil.which('ip') and run(['ip', 'link', 'show', 'zt-worker'], check=False):
            errors.append('An existing zt-worker interface is not owned by this installer.')
        if shutil.which('nft') and os.geteuid() == 0 and run(['nft', 'list', 'table', 'inet', 'zt_worker_auto'], check=False):
            errors.append('An existing zt_worker_auto firewall table is not owned by this installer.')
    if mode == 'REMOTE_MANAGE':
        try:
            account = pwd.getpwnam(invite['ssh_username'])
            groups = {grp.getgrgid(account.pw_gid).gr_name}
            groups.update(group.gr_name for group in grp.getgrall() if invite['ssh_username'] in group.gr_mem)
            if account.pw_uid == 0 or groups & {'sudo', 'wheel', 'docker', 'root'}:
                errors.append('The existing SSH account has administrator/Docker privileges; use an ordinary dedicated account.')
        except KeyError:
            pass  # A fresh ordinary account is created only after the invitation is accepted.
        notes.append('Dedicated install restricts host SSH to the Worker VPN address and backs up its previous configuration.')
    else:
        notes.append('MONITOR_ONLY install sets up WireGuard, Agent and drop-inbound firewall without touching host SSH.')
    try:
        static_agent = pwd.getpwnam('zt-agent')
        if static_agent.pw_uid >= 1000 or static_agent.pw_shell not in ('/usr/sbin/nologin', '/bin/false'):
            errors.append('Existing static zt-agent user is not an installer system account; review manually.')
        else:
            notes.append('Existing static zt-agent system account detected; DynamicUser=yes may reuse its UID unless retired separately.')
    except KeyError:
        pass
    notes.append('No router/Cloudflare/security-group changes. Independent Internet and reboot checks remain separate.')
    return {'scope': 'read_only_preflight', 'can_install': not errors, 'issues': errors,
            'packages_to_install': packages_to_install, 'node_name': invite['node_name'],
            'access_mode': mode,
            'gateway_id': invite['gateway_id'], 'agent_sha256': digest.lower(),
            'existing_install': bool(previous), 'notes': notes}


def archive_terminal_state() -> None:
    previous = state()
    if previous and previous.get('phase') == 'uninstalled':
        archive_dir = STATE / 'archive'
        archive_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        ts = int(time.time())
        if JOURNAL.exists():
            try:
                JOURNAL.rename(archive_dir / f'state-{ts}.json')
            except OSError:
                pass
        cleanup_file = STATE / 'cleanup.json'
        if cleanup_file.exists():
            try:
                cleanup_file.rename(archive_dir / f'cleanup-{ts}.json')
            except OSError:
                pass


def prepare(invite: dict, binary: Path, digest: str) -> dict:
    previous = state()
    if previous and previous.get('phase') == 'uninstalled':
        archive_terminal_state()
        previous = None
    if previous:
        staged = STATE / 'zt-agent'
        if not staged.exists() or hashlib.sha256(staged.read_bytes()).hexdigest() != digest:
            content = binary.read_bytes()
            if hashlib.sha256(content).hexdigest() != digest:
                raise InstallError('Agent changed while staging; no enrollment was sent.')
            write_private(staged, content)
            staged.chmod(0o700)
        return previous
    assert_no_symlinks(STATE)
    STATE.mkdir(parents=True, mode=0o700, exist_ok=True)
    if STATE.stat().st_uid != 0 or STATE.stat().st_mode & 0o077:
        raise InstallError('Managed Worker state must be root-owned with mode0700.')
    (STATE / 'backup').mkdir(mode=0o700, exist_ok=True)
    mode = invite_access_mode(invite)
    tracked_services = ('wg-quick@zt-worker', 'zt-agent', 'zt-worker-firewall') if mode == 'MONITOR_ONLY' else ('ssh', 'wg-quick@zt-worker', 'zt-agent', 'zt-worker-firewall')
    value = {'version': 1, 'kind': 'zt-worker-automation', 'phase': 'preparing',
             'invite_fingerprint': invite_fingerprint(invite), 'agent_sha256': digest,
             'access_mode': mode,
             'managed': {}, 'gateway_id': invite['gateway_id'], 'node_name': invite['node_name'],
             'original_services': {name: {'active': active(name), 'enabled': enabled(name)}
                for name in tracked_services}}
    save(value)
    # Copy first, then verify the private staged copy to close a mutable-source race.
    content = binary.read_bytes()
    if hashlib.sha256(content).hexdigest() != digest:
        raise InstallError('Agent changed while staging; no enrollment was sent.')
    write_private(STATE / 'zt-agent', content)
    (STATE / 'zt-agent').chmod(0o700)
    return value


def identity(invite: dict, value: dict, read_only: bool = False) -> dict:
    mode = invite_access_mode(invite)
    is_mode_aware = 'access_mode' in invite
    private = STATE / 'wireguard.private'
    token = STATE / 'node.token'
    if value.get('identity_fingerprint') and (not private.exists() or not token.exists() or (mode == 'REMOTE_MANAGE' and not HOST_KEY.exists())):
        raise InstallError('Saved Worker identity files are missing; restore them instead of generating replacements.')
    if not private.exists():
        if read_only:
            raise InstallError('Worker identity is not prepared.')
        write_private(private, run(['wg', 'genkey']))
    if not token.exists():
        write_private(token, secrets.token_urlsafe(48) + '\n')
    public = wireguard_key(run(['wg', 'pubkey'], data=private.read_bytes()).decode().strip())
    payload = {'invitation_id': invite['invitation_id'], 'wireguard_public_key': public,
               'node_token': token.read_text().strip()}
    if is_mode_aware:
        payload['access_mode'] = mode
    if mode == 'REMOTE_MANAGE':
        # The system host identity is preserved. Generate only when absent.
        if not HOST_KEY.exists():
            if read_only:
                raise InstallError('Worker SSH host key is missing.')
            HOST_KEY.parent.mkdir(parents=True, exist_ok=True)
            run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(HOST_KEY)], label='Host key creation')
        if HOST_KEY.stat().st_uid != 0 or HOST_KEY.stat().st_mode & 0o077:
            raise InstallError('SSH host private key must be root-owned and private.')
        host_public = ssh_public_key(run(['ssh-keygen', '-y', '-f', str(HOST_KEY)]).decode().strip())
        payload['ssh_host_public_key'] = host_public
    fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    if value.get('identity_fingerprint') and value['identity_fingerprint'] != fingerprint:
        raise InstallError('Saved Worker keys changed; refusing to consume another identity.')
    if not read_only:
        value['identity_fingerprint'] = fingerprint
        value['worker_wireguard_public_key'] = public
        if value['phase'] in ('preparing', 'prepared', 'rolled_back'):
            value['phase'] = 'prepared'
        save(value)
    return payload


def wait_enrollment(invite: dict, payload: dict, ca_file: Path | None, seconds: int,
                    full: bool = False) -> dict:
    mode = invite_access_mode(invite)
    deadline = time.monotonic() + seconds
    while True:
        assignment = claim(invite, payload, ca_file)
        if assignment['peer_ready'] and (not full or verification_complete(assignment, mode)):
            return assignment
        if time.monotonic() >= deadline:
            raise InstallError('Gateway has not confirmed the required enrollment checks; retry preserves the same identity.')
        time.sleep(3.2)


def managed_write(path: Path, content: str, value: dict, mode: int = 0o600) -> None:
    assert_no_symlinks(path)
    encoded = content.encode()
    key = str(path)
    after = hashlib.sha256(encoded).hexdigest()
    old = value['managed'].get(key)
    if old:
        current = hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None
        if current not in (old['before_hash'], old['after_hash']):
            raise InstallError('Managed file changed outside the installer; no overwrite was performed.')
        if old['after_hash'] != after:
            raise InstallError('Saved install plan differs from this installer; review before upgrading.')
    else:
        previous = path.read_bytes() if path.exists() else None
        backup = STATE / 'backup' / hashlib.sha256(key.encode()).hexdigest()
        if previous is not None:
            write_private(backup, previous)
        old = {'before_hash': hashlib.sha256(previous).hexdigest() if previous is not None else None,
               'after_hash': after, 'backup': str(backup),
               'before_mode': (path.stat().st_mode & 0o777) if previous is not None else None}
        value['managed'][key] = old
        save(value)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path == SSH_PUBLIC:
        path.parent.chmod(0o755)
    elif path == AGENT_ENV:
        Path('/opt/zt-serverops').chmod(0o755)
        path.parent.chmod(0o755)
    # Atomic replace also handles a public SSH key, whose directory contains no secrets.
    if path.exists() and path.stat().st_mode & 0o077:
        descriptor, temporary = __import__('tempfile').mkstemp(dir=path.parent, prefix='.zt-')
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(encoded)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    else:
        write_private(path, encoded)
        path.chmod(mode)


def firewall_text(gateway: str, transport: str, access_mode: str = 'REMOTE_MANAGE') -> str:
    if access_mode == 'MONITOR_ONLY':
        # Host-neutral guard: keep policy accept for all existing host interfaces/services
        # and filter only unsolicited inbound traffic arriving on zt-worker.
        return '''add table inet zt_worker_auto
delete table inet zt_worker_auto
table inet zt_worker_auto {
 chain input {
  type filter hook input priority -10; policy accept;
  iifname "zt-worker" ct state established,related accept
  iifname "zt-worker" ct state invalid drop
  iifname "zt-worker" drop
 }
}
'''
    if not re.fullmatch(r'[A-Za-z0-9_.:-]{1,15}', transport):
        raise InstallError('Transport interface name is invalid.')
    return f'''add table inet zt_worker_auto
delete table inet zt_worker_auto
table inet zt_worker_auto {{
 chain input {{
  type filter hook input priority -10; policy drop;
  iifname "lo" accept
  ct state established,related accept
  ct state invalid drop
  iifname "zt-worker" ip saddr {gateway} tcp dport 22 accept
  iifname "{transport}" udp sport 67 udp dport 68 accept
  ip6 saddr fe80::/10 ip6 hoplimit 255 icmpv6 type {{ nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert }} accept
 }}
 chain forward {{ type filter hook forward priority -10; policy drop; }}
}}
'''


def configure(invite: dict, assignment: dict, value: dict, transport: str | None) -> None:
    mode = invite_access_mode(invite)
    gateway, address = assignment['gateway_vpn_ip'], assignment['node_ip']
    if not transport:
        endpoint = invite['wireguard_endpoint'].rsplit(':', 1)[0]
        route = json.loads(run(['ip', '-j', 'route', 'get', endpoint]))
        transport = route[0].get('dev') if route else None
    if not transport or transport in ('lo', 'zt-worker'):
        raise InstallError('Cannot determine a safe transport interface; specify --transport-interface.')

    if mode == 'REMOTE_MANAGE':
        user = invite['ssh_username']
        try:
            account = pwd.getpwnam(user)
        except KeyError:
            run(['useradd', '-m', '-s', '/bin/bash', user], label='SSH account creation')
            run(['usermod', '-p', '*', user])
            account = pwd.getpwnam(user)
        groups = {grp.getgrgid(account.pw_gid).gr_name}
        groups.update(group.gr_name for group in grp.getgrall() if user in group.gr_mem)
        if account.pw_uid == 0 or groups & {'sudo', 'wheel', 'docker', 'root'}:
            raise InstallError('The dedicated SSH account must not have administrator/Docker privileges.')

    private = (STATE / 'wireguard.private').read_text().strip()
    managed_write(TUNNEL, f'''[Interface]
PrivateKey = {private}
Address = {address}/32

[Peer]
PublicKey = {invite['wireguard_public_key']}
Endpoint = {invite['wireguard_endpoint']}
AllowedIPs = {gateway}/32
PersistentKeepalive = 25
''', value)

    if mode == 'REMOTE_MANAGE':
        user = invite['ssh_username']
        managed_write(SSH_PUBLIC, ssh_public_key(invite['bastion_public_key']) + '\n', value, 0o644)
        managed_write(SSH_CONFIG, f'''Port 22
AddressFamily inet
ListenAddress {address}
HostKey {HOST_KEY}
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AuthenticationMethods publickey
AuthorizedKeysFile {SSH_PUBLIC}
AllowUsers {user}@{gateway}
DisableForwarding yes
AllowTcpForwarding no
AllowAgentForwarding no
X11Forwarding no
PermitTunnel no
PermitTTY yes
''', value)
        managed_write(SSH_UNIT, '''[Unit]
Wants=wg-quick@zt-worker.service zt-worker-firewall.service
After=wg-quick@zt-worker.service zt-worker-firewall.service
''', value)

    managed_write(FIREWALL, firewall_text(gateway, transport, mode), value)
    nft_bin = shutil.which('nft') or '/usr/sbin/nft'
    managed_write(FIREWALL_UNIT, f'''[Unit]
Description=ZT dedicated Worker inbound guard
Before=ssh.service wg-quick@zt-worker.service
After=local-fs.target

[Service]
Type=oneshot
ExecStart={nft_bin} -f {FIREWALL}
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
''', value)
    if mode == 'REMOTE_MANAGE':
        run(['sshd', '-t'], label='SSH configuration validation')
    run(['nft', '-c', '-f', str(FIREWALL)], label='Firewall validation')
    value['phase'] = 'config_written'
    value['transport_interface'] = transport
    save(value)
    run(['systemctl', 'daemon-reload'])
    run(['systemctl', 'enable', '--now', 'zt-worker-firewall.service'], label='Worker firewall activation')
    run(['systemctl', 'enable', '--now', 'wg-quick@zt-worker.service'], label='WireGuard startup')
    if mode == 'REMOTE_MANAGE':
        run(['systemctl', 'restart', 'ssh.service'], label='VPN-only SSH startup')
        run(['systemctl', 'enable', 'ssh.service'])
    value['phase'] = 'network_active'
    save(value)


def record_managed_file(path: Path, expected_after_hash: str, value: dict, mode: int = 0o600) -> None:
    assert_no_symlinks(path)
    key = str(path)
    if key in value['managed']:
        return
    previous = path.read_bytes() if path.exists() else None
    backup = STATE / 'backup' / hashlib.sha256(key.encode()).hexdigest()
    if previous is not None:
        write_private(backup, previous)
    value['managed'][key] = {
        'before_hash': hashlib.sha256(previous).hexdigest() if previous is not None else None,
        'after_hash': expected_after_hash,
        'backup': str(backup),
        'before_mode': (path.stat().st_mode & 0o777) if previous is not None else None,
    }
    save(value)


def install_agent(invite: dict, value: dict) -> None:
    token = (STATE / 'node.token').read_text().strip()
    environment = dict(os.environ)
    environment.update({'NODE_TOKEN': token,
                        'NODE_ID': invite['node_name'], 'NETWORK_INTERFACE': 'zt-worker',
                        'DISK_MOUNT_POINT': '/', 'GATEWAY_URL': 'http://10.100.0.1:3000',
                        'ZT_AGENT_BINARY': str(STATE / 'zt-agent'),
                        'ZT_AGENT_DYNAMIC_USER': '1'})
    if AGENT_ENV.exists():
        old = dict(line.split('=', 1) for line in AGENT_ENV.read_text().splitlines() if '=' in line)
        for key in ('NODE_TOKEN', 'NODE_ID', 'NETWORK_INTERFACE', 'DISK_MOUNT_POINT', 'GATEWAY_URL'):
            if old.get(key) != environment[key]:
                raise InstallError('Existing Agent identity differs from the saved enrollment; no changes were made.')

    Path('/opt/zt-serverops').mkdir(parents=True, mode=0o755, exist_ok=True)
    Path('/opt/zt-serverops').chmod(0o755)
    AGENT_DIR.mkdir(parents=True, mode=0o755, exist_ok=True)
    AGENT_DIR.chmod(0o755)

    agent_bin = AGENT_DIR / 'zt-agent'
    record_managed_file(agent_bin, value['agent_sha256'], value, 0o755)

    agent_env_content = f'''GATEWAY_URL=http://10.100.0.1:3000
NODE_ID={invite['node_name']}
NODE_TOKEN={token}
NETWORK_INTERFACE=zt-worker
DISK_MOUNT_POINT=/
BEACON_INTERVAL_SECONDS=3.0
MAX_BACKOFF_SECONDS=30.0
JITTER_RATIO=0.1
HTTP_TIMEOUT_SECONDS=3.0
GOMAXPROCS=1
'''
    managed_write(AGENT_ENV, agent_env_content, value, 0o600)

    agent_unit_content = f'''[Unit]
Description=ZT-ServerOps Linux Mini-Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
WorkingDirectory={AGENT_DIR}
Environment=GOMAXPROCS=1
EnvironmentFile={AGENT_ENV}
ExecStart={agent_bin}
Restart=on-failure
RestartSec=3s
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
'''
    managed_write(AGENT_UNIT, agent_unit_content, value, 0o644)

    run(['bash', str(ROOT / 'agent/install.sh')], env=environment, timeout=90, label='Agent installation')
    value['phase'] = 'agent_active'
    save(value)


def local_checks(assignment: dict, access_mode: str | None = None) -> dict:
    mode = access_mode or assignment.get('access_mode', 'REMOTE_MANAGE')
    service_names = ('zt-agent', 'wg-quick@zt-worker', 'zt-worker-firewall') if mode == 'MONITOR_ONLY' else ('zt-agent', 'ssh', 'wg-quick@zt-worker', 'zt-worker-firewall')
    services = {name: active(name) for name in service_names}
    handshakes = run(['wg', 'show', 'zt-worker', 'latest-handshakes'], check=False).decode().splitlines()
    fresh = any(len(line.split()) == 2 and line.split()[1].isdigit() and
                0 < time.time() - int(line.split()[1]) < 180 for line in handshakes)
    ready = False
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.ProxyHandler({}))
    try:
        request = urllib.request.Request('http://10.100.0.1:3000/readyz', headers={'User-Agent': USER_AGENT})
        with opener.open(request, timeout=5) as response:
            data = json.loads(response.read(16384))
            ready = response.status == 200 and data.get('status') == 'READY'
    except Exception:
        pass
    ssh_only_vpn: bool | None = None
    if mode == 'REMOTE_MANAGE':
        listeners = run(['ss', '-H', '-lnt', 'sport', '=', ':22'], check=False).decode().splitlines()
        ssh_only_vpn = bool(listeners) and all(len(line.split()) >= 4 and
            line.split()[3] == assignment['node_ip'] + ':22' for line in listeners)
    guard = bool(run(['nft', 'list', 'table', 'inet', 'zt_worker_auto'], check=False))
    return {'services': services, 'wireguard_handshake_recent': fresh,
            'gateway_ready': ready, 'ssh_only_vpn': ssh_only_vpn, 'inbound_guard_present': guard}


def local_ok(local: dict, access_mode: str = 'REMOTE_MANAGE') -> bool:
    if not all(local['services'].values()):
        return False
    if not local['wireguard_handshake_recent'] or not local['gateway_ready'] or not local['inbound_guard_present']:
        return False
    if access_mode == 'REMOTE_MANAGE':
        return bool(local['ssh_only_vpn'])
    return True


def rollback(value: dict) -> bool:
    """Restore only files/services recorded by this install; never flush host rules."""
    complete = True
    services_to_stop = ('zt-agent', 'wg-quick@zt-worker', 'zt-worker-firewall')
    if value.get('access_mode', 'REMOTE_MANAGE') == 'REMOTE_MANAGE':
        services_to_stop = ('zt-agent', 'ssh', 'wg-quick@zt-worker', 'zt-worker-firewall')
    for service in services_to_stop:
        run(['systemctl', 'stop', service], check=False)
    run(['nft', 'delete', 'table', 'inet', 'zt_worker_auto'], check=False)
    for name, info in reversed(list(value.get('managed', {}).items())):
        path = Path(name)
        try:
            assert_no_symlinks(path)
            current = hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None
            if current == info['before_hash']:
                continue
            if current != info['after_hash']:
                complete = False
                continue
            if info['before_hash'] is None:
                path.unlink(missing_ok=True)
            else:
                backup = Path(info['backup'])
                if backup.parent != STATE / 'backup' or hashlib.sha256(backup.read_bytes()).hexdigest() != info['before_hash']:
                    complete = False
                    continue
                path.write_bytes(backup.read_bytes())
                path.chmod(info['before_mode'])
        except OSError:
            complete = False
    run(['systemctl', 'daemon-reload'], check=False)
    for service, old in value['original_services'].items():
        run(['systemctl', 'enable' if old['enabled'] else 'disable', service], check=False)
        if old['active']:
            run(['systemctl', 'start', service], check=False)
    # Restoration commands can fail without changing files (for example sshd
    # refusing to start). Observe the final state before reporting recovery.
    for service, old in value['original_services'].items():
        try:
            observed = subprocess.run(
                ['systemctl', 'show', service, '--property=LoadState,ActiveState,UnitFileState', '--no-pager'],
                stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
            properties = dict(line.split('=', 1) for line in observed.stdout.decode().splitlines() if '=' in line)
            if properties.get('LoadState') == 'not-found':
                restored = not old['active'] and not old['enabled'] and properties.get('ActiveState') == 'inactive'
            else:
                active_restored = properties.get('ActiveState') == 'active' if old['active'] else properties.get('ActiveState') in ('inactive', 'failed')
                enabled_restored = properties.get('UnitFileState') == 'enabled' if old['enabled'] else properties.get('UnitFileState') in ('disabled', 'static', 'indirect', 'masked', 'masked-runtime', 'alias', 'generated', 'transient')
                restored = observed.returncode == 0 and properties.get('LoadState') in ('loaded', 'masked') and active_restored and enabled_restored
            complete = complete and restored
        except (OSError, UnicodeError, subprocess.TimeoutExpired):
            complete = False
    try:
        tables = run(['nft', 'list', 'tables'], label='Firewall rollback verification').decode()
        if re.search(r'(?m)^table\s+inet\s+zt_worker_auto\s*$', tables):
            complete = False
    except (InstallError, OSError, UnicodeError, subprocess.TimeoutExpired):
        complete = False
    value['phase'] = 'rolled_back' if complete else 'rollback_needs_review'
    value['rollback_complete'] = complete
    save(value)
    return complete


def install(args) -> dict:
    if os.geteuid() != 0:
        raise InstallError('Install requires root at the dedicated Worker console.')
    previous = state()
    if previous and previous.get('phase') == 'uninstalled':
        archive_terminal_state()
        previous = None
    invite = validate_invite(read_private_json(args.invite), 'linux', allow_expired=bool(previous))
    plan = preflight(invite, args.agent_binary, args.agent_sha256, install=True,
                     dedicated=args.dedicated_worker, allow_packages=not args.no_install_prerequisites)
    if not plan['can_install']:
        raise InstallError(' '.join(plan['issues']))
    if not STATE.exists():
        STATE.mkdir(parents=True, mode=0o700)
    assert_no_symlinks(STATE)
    if STATE.stat().st_uid != 0 or STATE.stat().st_mode & 0o077:
        raise InstallError('Worker state directory must be root-owned and private.')
    lock = STATE / '.lock'
    assert_no_symlinks(lock)
    with lock.open('a+b') as stream:
        os.chmod(lock, 0o600)
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InstallError('Another Worker installation is already running.') from None
        if plan['packages_to_install']:
            run(['apt-get', 'update'], timeout=180, label='Package index refresh')
            run(['apt-get', 'install', '-y', '--no-install-recommends', *plan['packages_to_install']],
                timeout=240, env={**os.environ, 'DEBIAN_FRONTEND': 'noninteractive'}, label='Worker prerequisite installation')
        value = prepare(invite, args.agent_binary, plan['agent_sha256'])
        if value['phase'] == 'rollback_needs_review':
            raise InstallError('A previous rollback needs console review before retrying.')
        payload = identity(invite, value)
        assignment = wait_enrollment(invite, payload, args.ca_file, args.wait_seconds)
        mode = invite_access_mode(invite)
        if value['phase'] == 'complete':
            local = local_checks(assignment, mode)
            if local_ok(local, mode) and verification_complete(assignment, mode):
                return {'ok': True, 'already_installed': True, 'node_name': invite['node_name'],
                        'access_mode': mode,
                        'node_ip': assignment['node_ip'], 'gateway_id': invite['gateway_id'],
                        'checks': local, 'gateway_verification': assignment['verification'],
                        'still_required': ['Independent Internet firewall probe', 'Reboot verification'],
                        'state_file': str(JOURNAL)}
        value['assignment'] = assignment
        value['phase'] = 'enrolled'
        save(value)
        changed = False
        try:
            changed = True
            configure(invite, assignment, value, args.transport_interface)
            install_agent(invite, value)
            deadline = time.monotonic() + args.wait_seconds
            while True:
                local = local_checks(assignment, mode)
                if local_ok(local, mode):
                    break
                if time.monotonic() >= deadline:
                    raise InstallError('Local VPN/Agent' + ('/SSH' if mode == 'REMOTE_MANAGE' else '') + ' checks did not complete; managed changes will be rolled back.')
                time.sleep(3.2)
            verified = wait_enrollment(invite, payload, args.ca_file, args.wait_seconds, full=True)
            value['phase'] = 'complete'
            value['assignment'] = verified
            value['checks'] = local
            value['verification'] = verified['verification']
            save(value)
            return {'ok': True, 'node_name': invite['node_name'], 'node_ip': verified['node_ip'],
                    'access_mode': mode,
                    'gateway_id': invite['gateway_id'], 'checks': local,
                    'gateway_verification': verified['verification'],
                    'still_required': ['Independent Internet firewall probe', 'Reboot verification'],
                    'state_file': str(JOURNAL)}
        except Exception:
            if changed and value['managed']:
                rollback(value)
            raise


def status(args) -> dict:
    value = state()
    if not value or 'assignment' not in value:
        raise InstallError('No assigned automation Worker exists on this machine.')
    mode = value.get('access_mode') or value['assignment'].get('access_mode', 'REMOTE_MANAGE')
    checks = local_checks(value['assignment'], mode)
    verification = None
    verified_ok = False
    if args.invite:
        invite = validate_invite(read_private_json(args.invite), 'linux', allow_expired=True)
        if invite_fingerprint(invite) != value['invite_fingerprint']:
            raise InstallError('Invitation differs from the installed Worker.')
        payload = identity(invite, value, read_only=True)
        assignment = claim(invite, payload, args.ca_file)
        verification = assignment['verification']
        verified_ok = verification_complete(assignment, mode)
    return {'ok': local_ok(checks, mode) and verified_ok,
            'scope': 'local_checks_and_authenticated_gateway' if verification else 'local_checks_only',
            'phase': value['phase'], 'access_mode': mode, 'checks': checks, 'gateway_verification': verification,
            'state_file': str(JOURNAL)}


def uninstall(args) -> dict:
    if os.geteuid() != 0:
        raise InstallError('Uninstall requires root at the dedicated Worker console.')
    if os.environ.get('SSH_CONNECTION'):
        raise InstallError('Network changes require the local/VM console; do not run uninstall through SSH.')
    if not STATE.exists():
        raise InstallError('No managed Worker installation found.')
    assert_no_symlinks(STATE)
    if STATE.stat().st_uid != 0 or STATE.stat().st_mode & 0o077:
        raise InstallError('Worker state directory must be root-owned and private.')
    lock = STATE / '.lock'
    assert_no_symlinks(lock)
    with lock.open('a+b') as stream:
        os.chmod(lock, 0o600)
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InstallError('Another Worker operation is already running.') from None
        import worker_uninstall
        return worker_uninstall.execute_uninstall(args.authorization, args.ca_file)


def cleanup_retry(args) -> dict:
    if os.geteuid() != 0:
        raise InstallError('Cleanup retry requires root at the dedicated Worker console.')
    if os.environ.get('SSH_CONNECTION'):
        raise InstallError('Network changes require the local/VM console; do not run cleanup retry through SSH.')
    if not STATE.exists():
        raise InstallError('No managed Worker installation found.')
    assert_no_symlinks(STATE)
    if STATE.stat().st_uid != 0 or STATE.stat().st_mode & 0o077:
        raise InstallError('Worker state directory must be root-owned and private.')
    lock = STATE / '.lock'
    assert_no_symlinks(lock)
    with lock.open('a+b') as stream:
        os.chmod(lock, 0o600)
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InstallError('Another Worker operation is already running.') from None
        import worker_uninstall
        return worker_uninstall.execute_cleanup_retry(args.authorization, args.ca_file)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('check', 'install', 'status', 'uninstall', 'cleanup-retry'))
    parser.add_argument('--invite', type=Path, help='Private invitation JSON from the chosen Gateway.')
    parser.add_argument('--agent-binary', type=Path)
    parser.add_argument('--agent-sha256')
    parser.add_argument('--ca-file', type=Path, help='Trusted Gateway CA when using a private HTTPS certificate.')
    parser.add_argument('--authorization', type=Path, help='Private offboarding authorization JSON bundle from the Gateway.')
    parser.add_argument('--dedicated-worker', action='store_true')
    parser.add_argument('--transport-interface')
    parser.add_argument('--no-install-prerequisites', action='store_true')
    parser.add_argument('--wait-seconds', type=int, default=120)
    args = parser.parse_args()
    if args.action in ('check', 'install') and (not args.invite or not args.agent_binary or not args.agent_sha256):
        parser.error('check/install require --invite, --agent-binary and --agent-sha256.')
    if args.action == 'uninstall' and not args.authorization:
        parser.error('uninstall requires --authorization FILE.')
    if not 15 <= args.wait_seconds <= 600:
        parser.error('--wait-seconds must be between 15 and 600.')
    if args.ca_file:
        assert_no_symlinks(args.ca_file)
    if args.authorization:
        assert_no_symlinks(args.authorization)
    os.umask(0o077)
    try:
        if args.action == 'check':
            invite = validate_invite(read_private_json(args.invite), 'linux', allow_expired=bool(state()))
            result = preflight(invite, args.agent_binary, args.agent_sha256,
                               allow_packages=not args.no_install_prerequisites)
            code = 0 if result['can_install'] else 2
        elif args.action == 'install':
            result, code = install(args), 0
        elif args.action == 'status':
            result = status(args)
            code = 0 if result['ok'] else 2
        elif args.action == 'uninstall':
            result = uninstall(args)
            code = 0 if result['ok'] else 2
        else:
            result = cleanup_retry(args)
            code = 0 if result['ok'] else 2
        print(json.dumps(result, ensure_ascii=False))
        return code
    except InstallError as error:
        print(json.dumps({'ok': False, 'error': str(error), 'state_file': str(JOURNAL)}, ensure_ascii=False), file=sys.stderr)
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
        print(json.dumps({'ok': False, 'error': 'Worker operation stopped; inspect prerequisites and protected state. No secret was printed.', 'state_file': str(JOURNAL)}), file=sys.stderr)
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
