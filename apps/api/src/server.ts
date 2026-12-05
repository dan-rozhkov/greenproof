import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { makeRequireToken } from './auth.js';
import type { ServiceConfig } from './config.js';
import type { GitHubClient } from './github/app.js';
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
  app.decorateRequest('tenantId', '');
  app.decorate('requireToken', makeRequireToken(deps.db));
  app.get('/healthz', async () => ({ ok: true }));
  return app;
}
