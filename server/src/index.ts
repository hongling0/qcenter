import { createApp } from './app.js';
import { config } from './config.js';
import { MemoryStore } from './db/memoryStore.js';
import { PostgresStore } from './db/postgresStore.js';
import type { Store } from './db/store.js';
import { startDispatcher } from './workers/dispatcher.js';
import { startReclaimer } from './workers/reclaimer.js';
import { startRetention } from './workers/retention.js';

const store: Store = config.dbDriver === 'postgres'
  ? new PostgresStore()
  : new MemoryStore({ persistPath: config.dataFile });
const app = createApp(store);

const stopDispatcher = startDispatcher(store);
const stopReclaimer = startReclaimer(store);
const stopRetention = startRetention(store);

const server = app.listen(config.port, '127.0.0.1', () => {
  console.log(`[qcenter] server listening on http://127.0.0.1:${config.port} (db=${config.dbDriver}${config.dbDriver === 'memory' ? `, data=${config.dataFile}` : ''})`);
});

let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  stopDispatcher();
  stopReclaimer();
  stopRetention();
  server.close(() => {
    void store.flush?.().finally(() => process.exit(0));
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
