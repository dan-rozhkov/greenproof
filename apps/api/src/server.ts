import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { makeRequireToken } from './auth.js';
import type { ServiceConfig } from './config.js';
import type { GitHubClient } from './github/app.js';
import { registerRepoRoutes } from './routes/repos.js';
import type { SecretStore } from './secrets.js';

export interface ServerDeps {
  db: Pool;
  config: ServiceConfig;
  github?: GitHubClient;
  secrets?: SecretStore;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** preHandler: проверяет Bearer-токен API и кладёт request.tenantId. */
    requireToken: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  app.setErrorHandler((err: Error & { statusCode?: number }, request, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      request.log.error({ err }, 'ошибка запроса');
      return reply.code(status).send({ error: 'internal_error', message: 'Внутренняя ошибка сервиса' });
    }
    return reply.code(status).send({ error: 'bad_request', message: err.message });
  });
  app.decorateRequest('tenantId', '');
  app.decorate('requireToken', makeRequireToken(deps.db));
  registerRepoRoutes(app, deps);
  app.get('/healthz', async () => ({ ok: true }));
  return app;
}
