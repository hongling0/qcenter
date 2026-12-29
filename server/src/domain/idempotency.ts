import { createHash } from 'node:crypto';
import { errors } from '../errors.js';
import type { IdempotencyScope, Tx } from '../db/store.js';

export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

export async function runIdempotent<T>(
  tx: Tx,
  scope: IdempotencyScope,
  request: unknown,
  operation: (tx: Tx) => Promise<T>,
): Promise<{ value: T; replayed: boolean }> {
  const requestHash = canonicalHash(request);
  const existing = await tx.getIdempotency(scope.tenantId, scope.principalId, scope.operation, scope.key);
  if (existing) {
    if (existing.expiresAt.getTime() < Date.now()) {
      throw errors.idempotencyConflict();
    }
    if (existing.requestHash !== requestHash) throw errors.idempotencyConflict();
    if (existing.status === 'in_progress') throw errors.idempotencyInProgress();
    return { value: existing.responseBody as T, replayed: true };
  }

  await tx.insertIdempotency({
    ...scope,
    requestHash,
    status: 'in_progress',
    responseCode: null,
    responseBody: null,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });

  const value = await operation(tx);
  await tx.updateIdempotency(
    scope.tenantId, scope.principalId, scope.operation, scope.key,
    'completed', 200, value,
  );
  return { value, replayed: false };
}
