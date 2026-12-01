type Severity = 'INFO' | 'WARNING' | 'CRITICAL';

const severityLabels: Record<Severity, string> = {
  INFO: 'Thông tin', WARNING: 'Cảnh báo', CRITICAL: 'Nghiêm trọng',
};
const vietnamTime = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function formatTelegramAlert(
  nodeName: string,
  severity: Severity,
  message: string,
  now = new Date(),
  accessMode?: 'MONITOR_ONLY' | 'REMOTE_MANAGE'
): string {
  let title = 'Thông báo hệ thống';
  let details = [message];
  const cpu = /^CPU_HIGH: (.+) CPU (\d+(?:\.\d+)?)% >= (\d+(?:\.\d+)?)%\.$/.exec(message);
  const offline = /^NODE_OFFLINE: Máy chủ con (.+) \(([^()\r\n]+)\) không phản hồi quá (\d+)s\.$/.exec(message);

  // Only translate known event payloads; preserve custom messages and test labels verbatim.
  if (cpu?.[1] === nodeName && Number(cpu[2]) <= 100 && Number(cpu[3]) <= 100 && Number(cpu[2]) >= Number(cpu[3])) {
    title = 'CPU cao';
    const action = accessMode === 'MONITOR_ONLY'
      ? 'Đề nghị: Kiểm tra tiến trình sử dụng CPU trực tiếp trên máy.'
      : 'Đề nghị: Kiểm tra tiến trình sử dụng CPU qua Web SSH.';
    details = [
      `CPU ghi nhận: ${cpu[2]}%`, `Ngưỡng cảnh báo: ≥ ${cpu[3]}%`,
      action,
    ];
  } else if (offline?.[1] === nodeName && Number.isSafeInteger(Number(offline[3])) && Number(offline[3]) > 0) {
    title = 'Mất kết nối máy chủ';
    details = [
      `IP WireGuard: ${offline[2]}`, `Không nhận heartbeat quá: ${offline[3]} giây`,
      'Đề nghị: Kiểm tra trạng thái máy chủ, Agent và kết nối WireGuard.',
    ];
  }

  return [
    `ZT-ServerOps | ${title}`, `Mức độ: ${severityLabels[severity]}`, `Máy chủ: ${nodeName}`,
    ...details, `Thời điểm thông báo: ${vietnamTime.format(now)} (UTC+7)`,
  ].join('\n');
}

export function formatTelegramRecovery(nodeName: string, ipAddress: string, downtimeSeconds: number | null, recoveredAt: Date): string {
  let duration = 'Chưa xác định';
  if (downtimeSeconds !== null && Number.isSafeInteger(downtimeSeconds) && downtimeSeconds >= 0) {
    const hours = Math.floor(downtimeSeconds / 3600);
    const minutes = Math.floor(downtimeSeconds % 3600 / 60);
    const seconds = downtimeSeconds % 60;
    duration = [hours ? `${hours} giờ` : '', minutes ? `${minutes} phút` : '',
      seconds || (!hours && !minutes) ? `${seconds} giây` : ''].filter(Boolean).join(' ');
  }
  return [
    'ZT-ServerOps | Online trở lại', 'Mức độ: Thông tin', `Máy chủ: ${nodeName}`,
    `IP WireGuard: ${ipAddress}`, 'Đã nhận heartbeat xác thực từ Worker.',
    `Khoảng thời gian không nhận heartbeat: ${duration}`,
    `Thời điểm phục hồi: ${vietnamTime.format(recoveredAt)} (UTC+7)`,
  ].join('\n');
}

export function formatTelegramTest(username: string, role: string, now = new Date()): string {
  const roleDisplay = role === 'ADMIN' ? 'Quản trị viên (ADMIN)' : 'Người quan sát (VIEWER)';
  return [
    '🚨 [THỬ NGHIỆM] ZT-ServerOps | Cảnh báo thử nghiệm',
    'Mức độ: Kiểm tra hệ thống (Test)',
    `Người thực hiện: ${username} (${roleDisplay})`,
    `Thời điểm gửi: ${vietnamTime.format(now)} (UTC+7)`,
    'Ghi chú: Đây là tin nhắn thử đường truyền cảnh báo. Trạng thái sự cố thực tế được xem trên Dashboard.',
  ].join('\n');
}

export function formatTelegramCpuRecovery(nodeName: string, cpuPercent: number, threshold: number, recoveredAt: Date): string {
  return [
    'ZT-ServerOps | CPU trở lại bình thường', 'Mức độ: Thông tin', `Máy chủ: ${nodeName}`,
    `CPU ghi nhận: ${cpuPercent}%`, `Ngưỡng phục hồi: < ${threshold}%`,
    `Thời điểm phục hồi: ${vietnamTime.format(recoveredAt)} (UTC+7)`,
  ].join('\n');
}
