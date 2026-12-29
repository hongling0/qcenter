import type Router from '@koa/router';
import { config } from '../config.js';
import type { Store } from '../db/store.js';
import { errors } from '../errors.js';
import { getRequestMetrics, getWorkerStats } from '../metrics.js';
import { ok } from '../middleware/validate.js';
import { realtimeHub } from '../realtime/hub.js';
import { rebuildProjections } from '../services/projector.js';
import type { Principal } from '../types.js';

export function registerAdminRoutes(router: Router, store: Store) {
  router.post('/api/admin/rebuild-projections', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    if (!principal.scopes.includes('questions:admin')) throw errors.permissionDenied();
    const count = await rebuildProjections(store, principal.tenantId);
    ok(ctx, { rebuilt: count });
  });

  // 运行观测：内存/存储规模/SSE 连接/worker/慢请求 topN（见 docs/性能优化计划.md P1）
  router.get('/api/admin/metrics', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    if (!principal.scopes.includes('questions:admin')) throw errors.permissionDenied();
    const mem = process.memoryUsage();
    const storeStats = store.stats ? await store.stats() : null;
    ok(ctx, {
      process: {
        pid: process.pid,
        node: process.version,
        uptime_sec: Number(process.uptime().toFixed(1)),
        rss_bytes: mem.rss,
        heap_used_bytes: mem.heapUsed,
        heap_total_bytes: mem.heapTotal,
        external_bytes: mem.external,
      },
      store: storeStats,
      sse: realtimeHub.stats(),
      workers: getWorkerStats(),
      requests: getRequestMetrics(),
      config: {
        db_driver: config.dbDriver,
        sse_poll_ms: config.ssePollMs,
        sse_max_connections: config.sseMaxConnections,
        rate_limit_enabled: config.rateLimitEnabled,
        rate_limit: {
          read_per_sec: config.rateLimitReadPerSec,
          write_per_sec: config.rateLimitWritePerSec,
          sse_per_min: config.rateLimitSsePerMin,
        },
        retention: {
          events_days: config.eventRetentionDays,
          audits_days: config.auditRetentionDays,
          idempotency_hours: config.idempotencyRetentionHours,
          outbox_days: config.outboxRetentionDays,
        },
      },
    });
  });
}
