import { EventEmitter } from 'node:events';
import type { DomainEvent } from '../types.js';

interface ConnectionHandle {
  id: number;
  principalId: string;
  createdAt: number;
  close: (reason: string) => void;
}

/**
 * 进程内实时事件总线 + SSE 连接登记。
 *
 * - 写事件时 O(1) 唤醒订阅了对应租户的 SSE 连接（不再让每条连接 300ms 轮询数据库）。
 * - 连接上限按账号控制，超出时踢掉最早的一条，避免单账号重连风暴。
 * - 多实例部署时这里可以替换为 PG LISTEN/NOTIFY 或 Redis Pub/Sub 实现（见 docs/性能优化计划.md）。
 */
class RealtimeHub {
  private readonly emitter = new EventEmitter();
  private readonly connections = new Map<string, ConnectionHandle[]>();
  private nextConnectionId = 1;
  private totals = {
    connectionsOpened: 0,
    connectionsKicked: 0,
    eventsPublished: 0,
  };

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  publish(event: DomainEvent): void {
    this.totals.eventsPublished++;
    this.emitter.emit(`tenant:${event.tenantId}`, event);
  }

  subscribeTenant(tenantId: string, listener: (event: DomainEvent) => void): () => void {
    const channel = `tenant:${tenantId}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  /** 注册一条 SSE 连接；超过单账号上限时踢掉最早的一条 */
  addConnection(principalId: string, max: number, close: (reason: string) => void): number {
    const id = this.nextConnectionId++;
    const list = this.connections.get(principalId) ?? [];
    while (list.length >= Math.max(1, max)) {
      const oldest = list.shift();
      if (!oldest) break;
      this.totals.connectionsKicked++;
      try { oldest.close('replaced'); } catch { /* 连接已断开 */ }
    }
    list.push({ id, principalId, createdAt: Date.now(), close });
    this.connections.set(principalId, list);
    this.totals.connectionsOpened++;
    return id;
  }

  removeConnection(principalId: string, id: number): void {
    const list = this.connections.get(principalId);
    if (!list) return;
    const next = list.filter((c) => c.id !== id);
    if (next.length) this.connections.set(principalId, next);
    else this.connections.delete(principalId);
  }

  stats() {
    let active = 0;
    for (const list of this.connections.values()) active += list.length;
    return {
      active,
      principals: this.connections.size,
      ...this.totals,
    };
  }
}

export const realtimeHub = new RealtimeHub();
