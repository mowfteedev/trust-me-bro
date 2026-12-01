import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { query, getClient } from '../services/db.js';
import { hashToken, timingSafeCompare } from '../utils/crypto.js';
import { authenticate } from '../middlewares/auth.middleware.js';
import { config } from '../config/env.js';
import { enqueueAlertNotification } from '../services/alert-delivery.js';
import { formatTelegramAlert, formatTelegramRecovery, formatTelegramCpuRecovery } from '../services/telegram-message.js';

/**
 * ==============================================================================
 * CỔNG TIẾP NHẬN DỮ LIỆU ĐO XA TELEMETRY INGESTION (telemetry.ts)
 * Dự án: ZT-ServerOps (do-an-co-so-nganh)
 * Phụ trách: backend (chủ trì), security, database
 * ==============================================================================
 *
 * LÝ DO PHI TRỰC GIÁC (RATIONALE):
 * 1. Tra cứu Node qua chỉ mục B-Tree UNIQUE Index trên token_hash với truy vấn điểm:
 *    WHERE token_hash = $1 LIMIT 1, tra cứu B-Tree O(log n),
 *    loại trừ hoàn toàn việc tải toàn bộ bảng lên RAM quét vòng lặp (BUG-001).
 * 2. So sánh chuỗi băm bằng timingSafeCompare để chống Timing Attacks (BUG-002).
 * 3. Hỗ trợ linh hoạt cả hai định dạng tải trọng: lồng nhau chuẩn contracts/telemetry.schema.json
 *    và định dạng phẳng, tự động chuẩn hóa rx_bytes_total/rx_bytes.
 * 4. Ghi trực tiếp vào bảng phân vùng metrics_history theo đúng lược đồ cột ram_* và disk_*.
 */

// Schema kiểm thực tải trọng chuẩn sau khi đã chuẩn hóa
const NormalizedBeaconSchema = z.object({
  node_id: z.string().regex(/^[a-zA-Z0-9_-]{3,64}$/),
  timestamp: z.number().int().safe().positive(),
  cpu: z.object({
    percent: z.number().min(0).max(100),
    // Windows has no Linux load average. Absence is not a measured zero.
    load_avg: z.array(z.number().finite().nonnegative()).length(3).optional(),
  }),
  memory: z.object({
    total_bytes: z.number().int().positive(),
    used_bytes: z.number().int().nonnegative(),
    percent: z.number().min(0).max(100),
  }).refine((m) => m.used_bytes <= m.total_bytes, { message: 'Memory used exceeds total' }),
  disk: z.object({
    total_bytes: z.number().int().positive(),
    used_bytes: z.number().int().nonnegative(),
    percent: z.number().min(0).max(100),
  }).refine((d) => d.used_bytes <= d.total_bytes, { message: 'Disk used exceeds total' }),
  network: z.object({
    rx_bytes: z.number().int().nonnegative(),
    tx_bytes: z.number().int().nonnegative(),
  }),
  uptime_seconds: z.number().int().nonnegative(),
});

/**
 * Hàm tiền xử lý chuẩn hóa tải trọng nhận được từ Worker Agent hoặc Mock Nodes
 */
function normalizePayload(raw: any) {
  if (!raw || typeof raw !== 'object') return raw;

  // Trường hợp tải trọng chuẩn lồng trong 'metrics' (telemetry.schema.json)
  if (raw.metrics && typeof raw.metrics === 'object') {
    const m = raw.metrics;
    return {
      node_id: raw.node_id,
      timestamp: raw.timestamp,
      cpu: m.cpu,
      memory: m.memory,
      disk: m.disk,
      network: {
        rx_bytes: m.network?.rx_bytes_total ?? m.network?.rx_bytes,
        tx_bytes: m.network?.tx_bytes_total ?? m.network?.tx_bytes,
      },
      uptime_seconds: m.uptime_seconds,
    };
  }

  // Trường hợp tải trọng phẳng ở root
  return {
    node_id: raw.node_id,
    timestamp: raw.timestamp,
    cpu: raw.cpu,
    memory: raw.memory,
    disk: raw.disk,
    network: {
      rx_bytes: raw.network?.rx_bytes_total ?? raw.network?.rx_bytes,
      tx_bytes: raw.network?.tx_bytes_total ?? raw.network?.tx_bytes,
    },
    uptime_seconds: raw.uptime_seconds,
  };
}

export const telemetryRoutes: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  /**
   * Bộ xử lý cốt lõi cho tuyến Telemetry Beacon
   */
  const handleBeacon = async (req: any, reply: any) => {
    // 1. Kiểm tra header X-Node-Token
    const rawToken = req.headers['x-node-token'] as string | undefined;
    if (!rawToken || typeof rawToken !== 'string' || rawToken.trim() === '') {
      return reply.status(401).send({
        type: 'https://tools.ietf.org/html/rfc7807',
        title: 'Thiếu mã xác thực máy chủ con',
        status: 401,
        code: 'MISSING_NODE_TOKEN',
        detail: 'Yêu cầu cung cấp header X-Node-Token hợp lệ',
      });
    }

    // 2. Băm SHA-256 token đầu vào
    const inputHash = hashToken(rawToken.trim());

    try {
      // 3. Tra cứu điểm qua chỉ mục B-Tree UNIQUE trên token_hash.
      const nodeRes = await query(
        'SELECT id, name, ip_address, access_mode, token_hash, status, is_token_revoked, lifecycle_state FROM nodes WHERE token_hash = $1 LIMIT 1;',
        [inputHash]
      );

      if (nodeRes.rows.length === 0) {
        return reply.status(401).send({
          type: 'https://tools.ietf.org/html/rfc7807',
          title: 'Mã xác thực không hợp lệ',
          status: 401,
          code: 'INVALID_NODE_TOKEN',
          detail: 'Không tìm thấy máy chủ con tương ứng với mã token được cung cấp',
        });
      }

      const node = nodeRes.rows[0];

      if (node.is_token_revoked || node.token_hash?.startsWith('REVOKED_') || node.status === 'REVOKED' || node.lifecycle_state !== 'ACTIVE') {
        return reply.status(401).send({
          type: 'https://tools.ietf.org/html/rfc7807',
          title: 'Mã xác thực đã bị thu hồi',
          status: 401,
          code: 'REVOKED_NODE_TOKEN',
          detail: 'Mã token của máy chủ con này đã bị vô hiệu hóa hoặc thu hồi',
        });
      }

      // 4. So sánh bất biến thời gian chống Timing Attack (BUG-002)
      const isTokenSafe = timingSafeCompare(node.token_hash, inputHash);
      if (!isTokenSafe) {
        return reply.status(401).send({
          type: 'https://tools.ietf.org/html/rfc7807',
          title: 'Xác thực thất bại',
          status: 401,
          code: 'TOKEN_VERIFICATION_FAILED',
          detail: 'Xác thực token bất biến thời gian thất bại',
        });
      }

      // 5. Chuẩn hóa và kiểm thực tính hợp lệ của gói tin JSON
      const normalizedData = normalizePayload(req.body);
      const parseResult = NormalizedBeaconSchema.safeParse(normalizedData);
      if (!parseResult.success) {
        return reply.status(400).send({
          type: 'https://tools.ietf.org/html/rfc7807',
          title: 'Tải trọng không đúng định dạng',
          status: 400,
          code: 'INVALID_TELEMETRY_PAYLOAD',
          detail: 'Dữ liệu đo xa vi phạm hợp đồng JSON Schema',
          errors: parseResult.error.errors,
        });
      }

      const beacon = parseResult.data;

      // 6. Ràng buộc bảo mật Anti-IDOR: node_id trong gói tin phải trùng với bản ghi sở hữu token
      if (beacon.node_id !== node.name && beacon.node_id !== node.id) {
        return reply.status(403).send({
          type: 'https://tools.ietf.org/html/rfc7807',
          title: 'Vi phạm quyền sở hữu danh tính (Anti-IDOR)',
          status: 403,
          code: 'IDOR_MISMATCH',
          detail: `Node ID '${beacon.node_id}' không trùng khớp với mã token đã được cấp phát cho '${node.name}'`,
        });
      }

      // 7. Ghi nhận số liệu và cập nhật Liveness trong 1 ACID Transaction duy nhất
      let cpuAlertMessage: string | undefined;
      let heartbeatGapSeconds: number | null = null;
      const client = await getClient();
      try {
        await client.query('BEGIN');
        // Serialize beacons of one node so threshold alerts are emitted once per incident.
        const lockedNode = await client.query(
          `SELECT id, EXTRACT(EPOCH FROM (now() - last_seen)) AS heartbeat_gap_seconds
           FROM nodes WHERE id = $1 AND token_hash = $2 AND is_token_revoked = FALSE AND lifecycle_state = 'ACTIVE' FOR UPDATE;`,
          [node.id, inputHash]
        );
        if (!lockedNode.rowCount) {
          await client.query('ROLLBACK');
          return reply.status(401).send({
            status: 401, code: 'REVOKED_NODE_TOKEN', title: 'Mã xác thực không còn hiệu lực',
            detail: 'Định danh máy chủ con đã thay đổi hoặc token đã bị thu hồi.',
          });
        }
        const gap = lockedNode.rows[0]?.heartbeat_gap_seconds;
        if (gap !== null && gap !== undefined && Number.isFinite(Number(gap)) && Number(gap) >= 0) {
          heartbeatGapSeconds = Math.round(Number(gap));
        }
        await client.query(
          `INSERT INTO metrics_history (
            node_id,
            cpu_percent,
            ram_used_bytes,
            ram_total_bytes,
            disk_used_bytes,
            disk_total_bytes,
            network_rx_bytes,
            network_tx_bytes,
            uptime_seconds,
            recorded_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, (now() AT TIME ZONE 'UTC')
          );`,
          [
            node.id,
            beacon.cpu.percent,
            beacon.memory.used_bytes,
            beacon.memory.total_bytes,
            beacon.disk.used_bytes,
            beacon.disk.total_bytes,
            beacon.network.rx_bytes,
            beacon.network.tx_bytes,
            beacon.uptime_seconds,
          ]
        );

        await client.query(
          `UPDATE nodes
           SET status = 'HEALTHY', last_seen = (now() AT TIME ZONE 'UTC'), updated_at = (now() AT TIME ZONE 'UTC')
           WHERE id = $1;`,
          [node.id]
        );
        // A fresh authenticated beacon also resolves a previous loss-of-signal incident.
        const recovered = await client.query(
          `UPDATE alerts SET resolved_at = now()
           WHERE node_id = $1 AND resolved_at IS NULL AND message LIKE 'NODE_OFFLINE:%'
           RETURNING id, resolved_at;`,
          [node.id]
        );
        for (const incident of recovered.rows) {
          await enqueueAlertNotification(client, incident.id, 'RECOVERY', formatTelegramRecovery(
            node.name, node.ip_address, heartbeatGapSeconds, new Date(incident.resolved_at)));
        }
        if (beacon.cpu.percent >= config.CPU_ALERT_THRESHOLD_PERCENT) {
          const active = await client.query(
            `SELECT id FROM alerts WHERE node_id = $1 AND resolved_at IS NULL
             AND message LIKE 'CPU_HIGH:%' LIMIT 1;`, [node.id]
          );
          if (active.rows.length === 0) {
            cpuAlertMessage = `CPU_HIGH: ${node.name} CPU ${beacon.cpu.percent}% >= ${config.CPU_ALERT_THRESHOLD_PERCENT}%.`;
            const created = await client.query(
              `INSERT INTO alerts (node_id, severity, message) VALUES ($1, 'WARNING', $2) RETURNING id;`,
              [node.id, cpuAlertMessage]
            );
            await enqueueAlertNotification(client, created.rows[0].id, 'OPEN',
              formatTelegramAlert(node.name, 'WARNING', cpuAlertMessage, undefined, node.access_mode));
            await client.query(
              `INSERT INTO audit_logs (node_id, action, target, details)
               VALUES ($1, 'CPU_HIGH', $2, $3);`,
              [node.id, node.name, JSON.stringify({ cpu_percent: beacon.cpu.percent, threshold: config.CPU_ALERT_THRESHOLD_PERCENT })]
            );
          }
        } else if (beacon.cpu.percent < config.CPU_RECOVERY_THRESHOLD_PERCENT) {
          const recoveredCpu = await client.query(
            `UPDATE alerts SET resolved_at = now()
             WHERE node_id = $1 AND resolved_at IS NULL AND message LIKE 'CPU_HIGH:%'
             RETURNING id, resolved_at;`, [node.id]
          );
          for (const incident of recoveredCpu.rows) {
            await enqueueAlertNotification(client, incident.id, 'RECOVERY', formatTelegramCpuRecovery(
              node.name, beacon.cpu.percent, config.CPU_RECOVERY_THRESHOLD_PERCENT, new Date(incident.resolved_at)));
            await client.query(
              `INSERT INTO audit_logs (node_id, action, target, details)
               VALUES ($1, 'CPU_RECOVERED', $2, $3);`,
              [node.id, node.name, JSON.stringify({ cpu_percent: beacon.cpu.percent, threshold: config.CPU_RECOVERY_THRESHOLD_PERCENT })],
            );
          }
        }
        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK');
        throw txErr;
      } finally {
        client.release();
      }

      // Notification intents were committed with the incident; the runtime queue sends them.
      // No external request is awaited on this 3-second heartbeat path.
      return reply.status(200).send({
        success: true,
        node_id: node.name,
        status: 'HEALTHY',
        recorded_at: new Date().toISOString(),
      });
    } catch (err: any) {
      req.log.error({ err }, 'Lỗi trong luồng tiếp nhận Telemetry Beacon');
      return reply.status(500).send({
        type: 'https://tools.ietf.org/html/rfc7807',
        title: 'Lỗi xử lý số liệu',
        status: 500,
        code: 'INTERNAL_SERVER_ERROR',
        detail: 'Không thể ghi nhận số liệu đo xa. Xem log Gateway để biết chi tiết.',
      });
    }
  };

  /**
   * Đăng ký đồng thời cả 2 đường dẫn để không bao giờ bị 404
   * 1. POST /api/telemetry/beacon
   * 2. POST /api/telemetry
   */
  fastify.post('/beacon', handleBeacon);
  fastify.post('/', handleBeacon);

  /**
   * GET /api/telemetry/nodes
   * Lấy danh sách tất cả các Endpoint Hosts kèm số liệu tài nguyên mới nhất (Realtime Lateral Join)
   */
  fastify.get('/nodes', { preHandler: [authenticate] }, async (req, reply) => {
    const rawLifecycle = (req.query as Record<string, unknown> | undefined)?.lifecycle;
    const filter = typeof rawLifecycle === 'string' && ['active', 'removing', 'removed', 'all'].includes(rawLifecycle)
      ? rawLifecycle
      : 'active';

    let lifecycleClause = `WHERE n.lifecycle_state = 'ACTIVE'`;
    if (filter === 'removing') {
      lifecycleClause = `WHERE n.lifecycle_state IN ('RETIRING', 'REVOKED')`;
    } else if (filter === 'removed') {
      lifecycleClause = `WHERE n.lifecycle_state = 'REMOVED'`;
    } else if (filter === 'all') {
      lifecycleClause = '';
    }

    const nodesRes = await query(
      `SELECT n.id, n.name, n.ip_address, n.node_type, n.access_mode, n.status, n.last_seen, n.created_at,
              n.lifecycle_state, n.is_token_revoked,
              public.is_node_enrolled(n.id) AS is_enrolled,
              m.cpu_percent,
              m.ram_used_bytes, m.ram_total_bytes, m.ram_percent,
              m.ram_used_bytes AS memory_used_bytes, m.ram_total_bytes AS memory_total_bytes,
              m.disk_used_bytes, m.disk_total_bytes, m.disk_percent,
              m.network_rx_bytes, m.network_tx_bytes, m.uptime_seconds, m.recorded_at
       FROM nodes n
       LEFT JOIN LATERAL (
         SELECT mh.cpu_percent, mh.ram_used_bytes, mh.ram_total_bytes,
                LEAST(100.0, ROUND(100.0 * mh.ram_used_bytes / mh.ram_total_bytes, 2))::real AS ram_percent,
                mh.disk_used_bytes, mh.disk_total_bytes,
                LEAST(100.0, ROUND(100.0 * mh.disk_used_bytes / mh.disk_total_bytes, 2))::real AS disk_percent,
                mh.network_rx_bytes, mh.network_tx_bytes, mh.uptime_seconds, mh.recorded_at
         FROM metrics_history mh
         WHERE mh.node_id = n.id AND mh.recorded_at <= NOW()
         ORDER BY mh.recorded_at DESC
         LIMIT 1
       ) m ON true
       ${lifecycleClause}
       ORDER BY n.name ASC;`
    );

    // Chuyển đổi dữ liệu chuẩn cho Frontend
    const mappedNodes = nodesRes.rows.map((row: any) => {
      const accessMode = row.access_mode === 'MONITOR_ONLY' ? 'MONITOR_ONLY' : 'REMOTE_MANAGE';
      return {
        id: row.id,
        name: row.name,
        ip_address: row.ip_address,
        node_type: row.node_type,
        access_mode: accessMode,
        ssh_enabled: accessMode === 'REMOTE_MANAGE',
        status: row.status,
        lifecycle_state: row.lifecycle_state,
        is_token_revoked: row.is_token_revoked,
        is_enrolled: Boolean(row.is_enrolled),
        last_seen: row.last_seen,
        created_at: row.created_at,
        latest_metric: row.cpu_percent !== null ? {
          cpu_percent: Number(row.cpu_percent),
          memory_used_bytes: Number(row.ram_used_bytes),
          memory_total_bytes: Number(row.ram_total_bytes),
          ram_percent: Number(row.ram_percent),
          disk_percent: Number(row.disk_percent),
          network_rx_bytes: Number(row.network_rx_bytes),
          network_tx_bytes: Number(row.network_tx_bytes),
          uptime_seconds: Number(row.uptime_seconds),
          disk_used_bytes: Number(row.disk_used_bytes),
          disk_total_bytes: Number(row.disk_total_bytes),
          recorded_at: row.recorded_at,
        } : undefined,
      };
    });

    return reply.status(200).send({
      success: true,
      data: mappedNodes,
    });
  });

  /**
   * GET /api/telemetry/nodes/:node_id/history
   * Truy vấn chuỗi thời gian số liệu đo xa của một máy chủ con (giới hạn 100 bản ghi mới nhất)
   */
  fastify.get('/nodes/:node_id/history', { preHandler: [authenticate] }, async (req, reply) => {
    const { node_id } = req.params as { node_id: string };
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(node_id);
    const whereClause = isUuid ? 'n.id = $1::uuid' : "n.name = $1 AND n.lifecycle_state = 'ACTIVE'";

    const metricsRes = await query(
      `SELECT m.node_id, m.cpu_percent,
              m.ram_used_bytes, m.ram_total_bytes,
              LEAST(100.0, ROUND(100.0 * m.ram_used_bytes / m.ram_total_bytes, 2))::real AS ram_percent,
              m.ram_used_bytes AS memory_used_bytes, m.ram_total_bytes AS memory_total_bytes,
              m.disk_used_bytes, m.disk_total_bytes,
              LEAST(100.0, ROUND(100.0 * m.disk_used_bytes / m.disk_total_bytes, 2))::real AS disk_percent,
              m.network_rx_bytes, m.network_tx_bytes, m.uptime_seconds, m.recorded_at
       FROM metrics_history m
       JOIN nodes n ON m.node_id = n.id
       WHERE (${whereClause}) AND m.recorded_at <= NOW()
       ORDER BY m.recorded_at DESC
       LIMIT 100;`,
      [node_id]
    );

    // PostgreSQL BIGINT arrives as strings; keep the JSON/TypeScript contract numeric,
    // consistently with latest_metric used by the dashboard.
    const byteFields = ['ram_used_bytes', 'ram_total_bytes', 'memory_used_bytes',
      'memory_total_bytes', 'disk_used_bytes', 'disk_total_bytes',
      'network_rx_bytes', 'network_tx_bytes', 'uptime_seconds'];
    for (const row of metricsRes.rows) {
      for (const field of byteFields) row[field] = Number(row[field]);
    }

    return reply.status(200).send({
      success: true,
      node_id,
      count: metricsRes.rows.length,
      data: metricsRes.rows,
    });
  });
};
