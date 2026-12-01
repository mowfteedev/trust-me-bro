// Kiểm tra chức năng thật trong cụm demo. demo.py truyền credentials qua stdin.
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { Pool } = require('pg');
const base = 'http://127.0.0.1:3000';
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const nodeName = credentials.node_name || 'node-worker-01';
const shell = credentials.shell || 'linux';
const adminUsername = credentials.admin_username || 'demo-admin';
const viewerUsername = credentials.viewer_username || 'demo-viewer';
assert.ok(['linux', 'windows'].includes(shell));
let passed = 0;
function check(condition, name) { assert.ok(condition, name); console.log(`PASS ${++passed}: ${name}`); }
async function api(path, token, body) {
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(5000),
  });
  return { status: response.status, body: await response.json() };
}
async function login(username, password) {
  const response = await api('/api/auth/login', null, { username, password });
  assert.equal(response.status, 200);
  return response.body.token;
}
function hasExpectedOutput(rendered, expected, expectedUser) {
  if (rendered.includes(expected)) return true;
  // Windows ConPTY can strip the trailing newline before returning to the user prompt.
  if (shell !== 'windows' || !expected.endsWith('\n')) return false;
  return rendered.includes(`${expected.slice(0, -1)}${expectedUser}@`);
}
async function terminal(nodeId, ticket, command, expected, expectedUser) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://10.100.0.1:3000/ws/terminal/${nodeId}`, { localAddress: '10.100.0.1', headers: { 'X-Forwarded-For': '192.0.2.99' } });
    const timeout = setTimeout(() => { socket.terminate(); reject(new Error('Terminal timeout')); }, 30000);
    let output = '';
    let rendered = '';
    let complete = false;
    socket.on('open', () => socket.send(JSON.stringify({ type: 'AUTH', ticket })));
    socket.on('message', (data) => {
      let text = data.toString();
      try {
        const frame = JSON.parse(text);
        if (frame.type === 'ERROR') { clearTimeout(timeout); socket.close(); reject(new Error(frame.message)); return; }
        if (frame.type === 'READY') {
          if (frame.ssh_username !== expectedUser) {
            clearTimeout(timeout); socket.close(); reject(new Error('SSH account in READY differs from expected node account')); return;
          }
          socket.send(JSON.stringify({ type: 'RESIZE', rows: 32, cols: 100 }));
          socket.send(command + (credentials.shell === 'windows' ? '\r' : '\n'));
          return;
        }
        if (frame.type === 'DATA' && typeof frame.data === 'string') text = frame.data;
      } catch {}
      output += text;
      // Windows ConPTY may emit ANSI control sequences around line breaks.
      rendered = output.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
      if (hasExpectedOutput(rendered, expected, expectedUser)) { complete = true; socket.close(); }
    });
    socket.on('error', (error) => { clearTimeout(timeout); reject(error); });
    socket.on('close', () => {
      clearTimeout(timeout);
      if (complete) resolve(rendered); else reject(new Error('Terminal đóng trước kết quả lệnh'));
    });
  });
}
async function waitFor(fn, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (true) {
    if (await fn()) return;
    if (Date.now() >= deadline) throw new Error('Điều kiện chưa đạt trong deadline');
    // Poll trạng thái thật; không giả định công việc đã xong sau một hard sleep.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
async function main() {
  check((await api('/readyz')).status === 200, 'Gateway + PostgreSQL ready');
  check((await api('/api/nodes')).status === 401, 'Chưa login không đọc nodes');
  check((await api('/api/auth/login', null, { username: adminUsername, password: 'wrong-password' })).status === 401, 'Mật khẩu sai bị từ chối');
  const viewer = await login(viewerUsername, credentials.viewer_password);
  const admin = await login(adminUsername, credentials.admin_password);
  check((await api('/api/auth/me', viewer)).body.user.role === 'VIEWER', 'Viewer có vai trò từ DB');
  check((await api('/api/auth/me', admin)).body.user.role === 'ADMIN', 'Admin có vai trò từ DB');
  const forged = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url') + '.' + Buffer.from(JSON.stringify({ role: 'ADMIN' })).toString('base64url') + '.';
  check((await api('/api/nodes', forged)).status === 401, 'JWT unsigned bị từ chối');
  let nodes;
  await waitFor(async () => {
    const response = await api('/api/nodes', viewer);
    nodes = response.body.data;
    return response.status === 200 && nodes.some((node) => node.name === nodeName && node.status === 'HEALTHY' && node.latest_metric);
  }, 12000);
  const node = nodes.find((item) => item.name === nodeName);
  if (credentials.node_type) assert.equal(node.node_type, credentials.node_type, 'Target deployment type differs from requested VM');
  check(node.latest_metric.cpu_percent >= 0 && node.latest_metric.memory_total_bytes > 0 && node.latest_metric.disk_total_bytes > 0, 'Telemetry thật CPU/RAM/disk hiển thị qua API');
  check(node.latest_metric.network_rx_bytes >= 0 && node.latest_metric.network_tx_bytes >= 0 && node.latest_metric.uptime_seconds > 0, 'Network I/O + uptime thật qua API');
  const history = await api(`/api/nodes/${node.id}/history`, viewer);
  check(history.status === 200 && history.body.data.length > 0, 'Viewer đọc lịch sử biểu đồ');
  check((await api('/api/bastion/ticket', viewer, { node_id: node.id })).status === 403, 'Viewer không lấy vé SSH');
  const ticket = await api('/api/bastion/ticket', admin, { node_id: node.id });
  check(ticket.status === 200, 'Admin lấy vé SSH');
  const auditSince = (await pool.query('SELECT now()::text AS stamp')).rows[0].stamp;
  // Tạo marker chỉ trong stdout của shell, không nằm nguyên vẹn trong lệnh bị echo.
  const unicodeText = 'Kiểm chứng SSH • tiếng Việt ✓';
  const literalReady = JSON.stringify({ type: 'READY', ssh_username: 'shell-output' });
  const literalError = JSON.stringify({ type: 'ERROR', message: 'ZT_SHELL_LITERAL' });
  const windowsCommand = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); whoami; [Console]::WriteLine([Environment]::OSVersion.Platform); "
    + [unicodeText, literalReady, literalError].map(text => `[Console]::WriteLine('${text}'); `).join('')
    + "[Console]::WriteLine(('ZT_'+'REAL_'+'WINDOWS_OK'))";
  const expectedUser = credentials.ssh_user || 'ztuser';
  assert.match(expectedUser, /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/);
  const shellText = Buffer.from(`\n${unicodeText}\n${literalReady}\n${literalError}\nZT_REAL_OK\n`).toString('base64');
  const command = shell === 'windows'
    ? 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(windowsCommand, 'utf16le').toString('base64')
    : `id; whoami; stty size; printf '%s' '${shellText}' | base64 -d`;
  const output = await terminal(node.id, ticket.body.ticket, command, shell === 'windows' ? '\nZT_REAL_WINDOWS_OK\n' : '\nZT_REAL_OK\n', expectedUser);
  const hasIdentity = output.split('\n').some(line => shell === 'windows'
    ? line.split('\\').at(-1)?.toLowerCase() === expectedUser.toLowerCase()
    : line === expectedUser);
  check(hasIdentity && (shell !== 'windows' || output.includes('\nWin32NT\n')), `WebSocket→SSH→PTY thực thi lệnh thật qua WireGuard (${shell}, user=${expectedUser})`);
  check(output.includes(unicodeText) && output.includes(literalReady) && output.includes(literalError),
    'SSH giữ nguyên tiếng Việt; JSON do shell in ra là dữ liệu, không giả mạo READY/ERROR');
  await waitFor(async () => {
    const events = await pool.query(
      `SELECT details->>'session_id' AS session_id FROM audit_logs
       WHERE details->>'node_id' = $1 AND created_at >= $2::timestamptz
         AND action IN ('BASTION_SESSION_START','BASTION_SESSION_END')
       GROUP BY details->>'session_id' HAVING count(DISTINCT action) = 2 AND bool_and(ip_address = '10.100.0.1'::inet);`,
      [node.id, auditSince],
    );
    return events.rows.some((row) => row.session_id);
  });
  check(true, 'Audit START + END cùng phiên và IP socket VPN thật; XFF giả bị bỏ qua');
  const revocationTicket = await api('/api/bastion/ticket', admin, { node_id: node.id });
  await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:3000/ws/terminal/${node.id}`);
    const deadline = setTimeout(() => { socket.terminate(); reject(new Error('Phiên SSH chưa bị thu hồi sau logout')); }, 10000);
    let logoutRequest;
    socket.on('open', () => socket.send(JSON.stringify({ type: 'AUTH', ticket: revocationTicket.body.ticket })));
    socket.on('message', (data) => {
      try {
        if (JSON.parse(data.toString()).type === 'READY' && !logoutRequest) {
          logoutRequest = api('/api/auth/logout', admin, {});
        }
      } catch {}
    });
    socket.on('error', reject);
    socket.on('close', async (code) => {
      clearTimeout(deadline);
      try {
        assert.equal(code, 4403);
        assert.equal((await logoutRequest)?.status, 200);
        resolve();
      } catch (error) { reject(error); }
    });
  });
  check(true, 'Đăng xuất đóng phiên SSH đang mở bằng session revocation');
  check((await api('/api/auth/me', admin)).status === 401, 'Đăng xuất thu hồi JWT trên server');
  check((await api('/api/auth/logout', viewer, {})).status === 200, 'Viewer đăng xuất được');
  console.log(`${passed} kiểm tra chức năng thật đạt cho ${nodeName} (${shell}). Không tự xác nhận hypervisor, firewall Internet, RAM hoặc cảnh báo Telegram.`);
}
main().catch((error) => { console.error('FAIL:', error.message); process.exitCode = 1; }).finally(() => pool.end());
