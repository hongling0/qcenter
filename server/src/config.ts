import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const envInt = (key: string, fallback: number): number => {
  const n = Number(process.env[key]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const config = {
  port: Number(process.env.PORT || 3100),
  dbDriver: (process.env.DB_DRIVER || 'memory') as 'memory' | 'postgres',
  databaseUrl: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/qcenter',
  /** memory 驱动的落盘文件：重启后从该文件恢复，不丢数据 */
  dataFile: process.env.DATA_FILE || path.resolve(__dirname, '../../.data/memory-store.json'),
  jwtSecret: process.env.JWT_SECRET || 'change-me-in-production',
  leaseTtlSec: envInt('LEASE_TTL_SEC', 300),
  leaseMaxRenewals: Number(process.env.LEASE_MAX_RENEWALS || 10),
  dispatchIntervalMs: Number(process.env.DISPATCH_INTERVAL_MS || 1000),
  reclaimIntervalMs: Number(process.env.RECLAIM_INTERVAL_MS || 10000),
  policyVersion: 'v0.2',
  modelVersion: 'rules-only-v1',

  // ---- 性能相关（见 docs/性能优化计划.md）----
  /** SSE 无事件时的兜底回查间隔（正常由进程内事件总线唤醒，O(1)）。默认 15s，远低于旧的 300ms */
  ssePollMs: envInt('SSE_POLL_MS', 15000),
  /** 单账号最多同时保持的 SSE 连接数，超出的踢掉最早一条 */
  sseMaxConnections: envInt('SSE_MAX_CONN', 2),
  /** 轻量令牌桶限流；测试环境默认关闭，需要时 RATE_LIMIT_ENABLED=1 */
  rateLimitEnabled: process.env.RATE_LIMIT_ENABLED !== undefined
    ? process.env.RATE_LIMIT_ENABLED === '1'
    : process.env.NODE_ENV !== 'test',
  rateLimitReadPerSec: envInt('RATE_LIMIT_READ_PER_SEC', 30),
  rateLimitWritePerSec: envInt('RATE_LIMIT_WRITE_PER_SEC', 5),
  rateLimitSsePerMin: envInt('RATE_LIMIT_SSE_PER_MIN', 5),
  /** 保留策略：定时清理事件/审计/幂等/outbox 的过期数据 */
  retentionIntervalMs: envInt('RETENTION_INTERVAL_MS', 10 * 60 * 1000),
  eventRetentionDays: envInt('EVENT_RETENTION_DAYS', 30),
  auditRetentionDays: envInt('AUDIT_RETENTION_DAYS', 30),
  idempotencyRetentionHours: envInt('IDEMPOTENCY_RETENTION_HOURS', 24),
  outboxRetentionDays: envInt('OUTBOX_RETENTION_DAYS', 7),
};
