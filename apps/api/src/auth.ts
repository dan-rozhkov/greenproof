import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';

declare module 'fastify' {
  interface FastifyRequest {
    tenantId: string;
  }
}

const TOKEN_RE = /^gp_[0-9a-f]{32}$/;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Выпускает токен `gp_<32 hex>`; в БД уходит только SHA-256, открытый токен возвращается один раз. */
export async function issueToken(db: Pool | PoolClient, tenantId: string): Promise<string> {
  const token = `gp_${randomBytes(16).toString('hex')}`;
  await db.query('INSERT INTO api_tokens (tenant_id, token_sha256) VALUES ($1, $2)', [tenantId, hashToken(token)]);
  return token;
}

const UNAUTHORIZED = { error: 'unauthorized', message: 'Нужен действующий токен API: заголовок Authorization: Bearer gp_…' };

export function makeRequireToken(db: Pool) {
  return async function requireToken(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    const m = typeof header === 'string' ? /^Bearer +(\S+)$/i.exec(header) : null;
    const token = m?.[1];
    // Неверный формат отсекаем до обращения к БД.
    if (token === undefined || !TOKEN_RE.test(token)) {
      await reply.code(401).send(UNAUTHORIZED);
      return;
    }
    const r = await db.query<{ tenant_id: string }>('SELECT tenant_id FROM api_tokens WHERE token_sha256 = $1 AND revoked_at IS NULL', [hashToken(token)]);
    const row = r.rows[0];
    if (!row) {
      await reply.code(401).send(UNAUTHORIZED);
      return;
    }
    request.tenantId = row.tenant_id;
  };
}
