export interface RequestRecord {
  method: string;
  path: string;
  status: number;
  ms: number;
  at: number;
}

export interface WorkerStat {
  lastRunAt: string | null;
  lastDurationMs: number | null;
  lastHandled?: number;
  lastError?: string | null;
  runs?: number;
  removed?: Record<string, number>;
}

const RECENT_LIMIT = 200;
const SLOW_WINDOW_MS = 5 * 60 * 1000;

const recent: RequestRecord[] = [];
let totalRequests = 0;
let errorRequests = 0;
let serverErrorRequests = 0;
const workers: Record<string, WorkerStat> = {};

export function recordRequest(record: RequestRecord): void {
  totalRequests++;
  if (record.status >= 400) errorRequests++;
  if (record.status >= 500) serverErrorRequests++;
  recent.push(record);
  if (recent.length > RECENT_LIMIT) recent.splice(0, recent.length - RECENT_LIMIT);
}

export function getRequestMetrics() {
  const now = Date.now();
  const windowed = recent.filter((r) => now - r.at <= SLOW_WINDOW_MS);
  const slowTop = [...windowed]
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 10)
    .map((r) => ({ method: r.method, path: r.path, status: r.status, ms: Number(r.ms.toFixed(2)), at: new Date(r.at).toISOString() }));
  const recentWindow = windowed.length;
  const recentErrors = windowed.filter((r) => r.status >= 400).length;
  return {
    total: totalRequests,
    errors: errorRequests,
    server_errors: serverErrorRequests,
    recent_5m: {
      requests: recentWindow,
      errors: recentErrors,
      error_rate: recentWindow ? Number((recentErrors / recentWindow).toFixed(4)) : 0,
    },
    slow_top: slowTop,
  };
}

export function setWorkerStat(name: string, stat: WorkerStat): void {
  workers[name] = stat;
}

export function getWorkerStats(): Record<string, WorkerStat> {
  return { ...workers };
}

/** 测试用：重置观测数据 */
export function resetMetrics(): void {
  recent.length = 0;
  totalRequests = 0;
  errorRequests = 0;
  serverErrorRequests = 0;
  for (const k of Object.keys(workers)) delete workers[k];
}
