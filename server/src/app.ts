import Koa from 'koa';
import Router from '@koa/router';
import { koaBody } from 'koa-body';
import { authMiddleware } from './auth.js';
import type { Store } from './db/store.js';
import { errorMiddleware } from './middleware/error.js';
import { observeMiddleware } from './middleware/observe.js';
import { rateLimitMiddleware } from './middleware/rateLimit.js';
import { registerAccountRoutes } from './routes/accounts.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerAgentRoutes } from './routes/agent.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerMeRoutes } from './routes/me.js';
import { registerPublisherRoutes } from './routes/publisher.js';
import { registerQuestionRoutes } from './routes/questions.js';
import { registerStreamRoutes } from './routes/stream.js';

export function createApp(store: Store): Koa {
  const app = new Koa();
  const router = new Router();

  app.use(observeMiddleware);
  app.use(errorMiddleware);
  app.use(koaBody({ json: true, jsonLimit: '1mb' }));
  app.use(authMiddleware(store));
  app.use(rateLimitMiddleware());

  registerAuthRoutes(router, store);
  registerAccountRoutes(router, store);
  registerMeRoutes(router, store);
  registerQuestionRoutes(router, store);
  registerPublisherRoutes(router, store);
  registerAgentRoutes(router, store);
  registerStreamRoutes(router, store);
  registerAdminRoutes(router, store);

  app.use(router.routes()).use(router.allowedMethods());
  return app;
}
