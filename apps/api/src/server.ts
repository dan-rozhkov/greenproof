import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { makeRequireToken } from './auth.js';
import type { ServiceConfig } from './config.js';
import type { GitHubClient } from './github/app.js';
import { registerGithubRoutes } from './routes/github.js';
import { registerReportRoutes } from './routes/reports.js';
import { registerWorkerRoutes } from './routes/worker.js';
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

const BODY_LIMIT = 20 * 1024 * 1024;

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: BODY_LIMIT });
  app.setErrorHandler((err: Error & { statusCode?: number }, request, reply) => {
    // Postgres: 22P05 (непереводимый символ), 22021 (неверная кодировка) — ошибка входных данных, не сервиса.
    const pgCode = (err as { code?: string }).code;
    if (pgCode === '22P05' || pgCode === '22021') return reply.code(400).send({ error: 'invalid_input', message: 'Недопустимые символы во входных данных' });
    const status = err.statusCode ?? 500;
    if (status === 413) {
      const limit = request.routeOptions?.bodyLimit ?? BODY_LIMIT;
      return reply.code(413).send({ error: 'payload_too_large', message: `Тело запроса больше ${Math.round(limit / (1024 * 1024))} МБ` });
    }
    if (status >= 500) {
      request.log.error({ err }, 'ошибка запроса');
      return reply.code(status).send({ error: 'internal_error', message: 'Внутренняя ошибка сервиса' });
    }
    return reply.code(status).send({ error: 'bad_request', message: err.message });
  });
  app.decorateRequest('tenantId', '');
  app.decorate('requireToken', makeRequireToken(deps.db));
  registerRepoRoutes(app, deps);
  registerReportRoutes(app, deps);
  registerGithubRoutes(app, deps);
  registerWorkerRoutes(app, deps);
  app.get('/healthz', async () => ({ ok: true }));
  return app;
}
