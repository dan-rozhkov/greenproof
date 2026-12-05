import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { issueToken, hashToken } from '../src/auth.js';
import { buildServer } from '../src/server.js';
import { createTestDb, type TestDb } from './helpers.js';

const config = loadConfig({ DATABASE_URL: 'postgres://unused' });

async function tenant(db: Pool): Promise<string> {
  const r = await db.query<{ id: string }>(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'acme') RETURNING id`);
  return r.rows[0]!.id;
}

describe('токены API', () => {
  let t: TestDb;
  beforeAll(async () => { t = await createTestDb(); await migrate(t.pool); });
  afterAll(async () => { await t.drop(); });

  function app() {
    const server = buildServer({ db: t.pool, config });
    server.get('/_whoami', { preHandler: server.requireToken }, async (req) => ({ tenantId: req.tenantId }));
    return server;
  }

  it('GET /healthz', async () => {
    const s = app();
    const r = await s.inject({ url: '/healthz' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
  });

  it('формат токена gp_<32 hex>, проверка даёт tenantId', async () => {
    const id = await tenant(t.pool);
    const token = await issueToken(t.pool, id);
    expect(token).toMatch(/^gp_[0-9a-f]{32}$/);
    const s = app();
    const r = await s.inject({ url: '/_whoami', headers: { authorization: `Bearer ${token}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ tenantId: id });
  });

  it('в БД нет открытого токена, только SHA-256', async () => {
    const id = await tenant(t.pool);
    const token = await issueToken(t.pool, id);
    const rows = await t.pool.query('SELECT * FROM api_tokens WHERE tenant_id=$1', [id]);
    expect(JSON.stringify(rows.rows)).not.toContain(token);
    expect(rows.rows[0].token_sha256).toBe(hashToken(token));
    expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('отозванный токен — 401', async () => {
    const id = await tenant(t.pool);
    const token = await issueToken(t.pool, id);
    await t.pool.query('UPDATE api_tokens SET revoked_at = now() WHERE token_sha256=$1', [hashToken(token)]);
    const s = app();
    const r = await s.inject({ url: '/_whoami', headers: { authorization: `Bearer ${token}` } });
    expect(r.statusCode).toBe(401);
  });

  it('неизвестный токен — 401', async () => {
    const s = app();
    const r = await s.inject({ url: '/_whoami', headers: { authorization: `Bearer gp_${'a'.repeat(32)}` } });
    expect(r.statusCode).toBe(401);
  });

  it('неверный формат или отсутствие заголовка — 401 без запроса к БД', async () => {
    let queries = 0;
    const db = { query: async () => { queries++; throw new Error('не должно быть запроса'); } } as unknown as Pool;
    const server = buildServer({ db, config });
    server.get('/_x', { preHandler: server.requireToken }, async () => ({}));
    for (const h of [undefined, 'Bearer nope', 'Bearer gp_short', `Bearer gp_${'g'.repeat(32)}`, `Basic gp_${'a'.repeat(32)}`, `Bearer gp_${'A'.repeat(32)}`]) {
      const r = await server.inject({ url: '/_x', headers: h ? { authorization: h } : {} });
      expect(r.statusCode).toBe(401);
    }
    expect(queries).toBe(0);
  });

  it('схема Bearer регистронезависима, допускает несколько пробелов', async () => {
    const id = await tenant(t.pool);
    const token = await issueToken(t.pool, id);
    const s = app();
    for (const h of [`bearer ${token}`, `BEARER   ${token}`]) {
      const r = await s.inject({ url: '/_whoami', headers: { authorization: h } });
      expect(r.statusCode).toBe(200);
    }
  });

  it('5xx отдаёт общий русский текст без деталей, 4xx сохраняют сообщение', async () => {
    const s = app();
    s.get('/_boom', async () => { throw new Error('секретная деталь: пароль БД'); });
    s.get('/_bad', async () => { throw Object.assign(new Error('плохой запрос'), { statusCode: 400 }); });
    const r5 = await s.inject({ url: '/_boom' });
    expect(r5.statusCode).toBe(500);
    expect(r5.body).not.toContain('секретная');
    expect(r5.json().message).toBe('Внутренняя ошибка сервиса');
    const r4 = await s.inject({ url: '/_bad' });
    expect(r4.statusCode).toBe(400);
    expect(r4.json().message).toBe('плохой запрос');
  });

  it('issueToken принимает клиента транзакции', async () => {
    const c = await t.pool.connect();
    try {
      await c.query('BEGIN');
      const id = (await c.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'tx') RETURNING id`)).rows[0].id;
      const token = await issueToken(c, id);
      await c.query('ROLLBACK');
      const r = await t.pool.query('SELECT 1 FROM api_tokens WHERE token_sha256=$1', [hashToken(token)]);
      expect(r.rowCount).toBe(0);
    } finally { c.release(); }
  });
});
