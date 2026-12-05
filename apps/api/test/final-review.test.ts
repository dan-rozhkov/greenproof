import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { issueToken } from '../src/auth.js';
import { buildServer } from '../src/server.js';
import { createTestDb, type TestDb } from './helpers.js';

const REPORT = {
  schemaVersion: 1, catalogVersion: 'x', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', durationMs: 1000,
  config: { command: 'c', mode: 'both', base_url: 'http://127.0.0.1:1' }, degraded: [], partial: false,
  sensitivity: { status: 'available' }, budget: { limitMinutes: 60, usedMinutes: 0 },
  signals: [], tests: [], corruptions: [], attempts: [], summary: { tests: 0, harmful: 0, catchesNothing: 0, uncaughtCorruptions: [] },
};

describe('правки по финальному ревью (api)', () => {
  let t: TestDb;
  let tok: string;
  const WORKER = 'worker-token-0123456789';
  const h = () => ({ authorization: `Bearer ${tok}` });
  const server = () => buildServer({ db: t.pool, config: loadConfig({ DATABASE_URL: 'x', GREENPROOF_MASTER_KEY: randomBytes(32).toString('base64'), GREENPROOF_WORKER_TOKEN: WORKER }) });
  const put = (payload: unknown, url = '/v1/repos/acme/fin') => server().inject({ method: 'PUT', url, headers: h(), payload: payload as object });

  beforeAll(async () => {
    t = await createTestDb();
    await migrate(t.pool);
    const id = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'a') RETURNING id`)).rows[0].id;
    tok = await issueToken(t.pool, id);
  });
  afterAll(async () => { await t.drop(); });

  it('5: зарезервированные имена переменных отклоняются (без учёта регистра)', async () => {
    for (const name of ['GREENPROOF_X', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'greenproof_x', 'Http_Proxy']) {
      const r = await put({ variables: { [name]: 'x' } });
      expect(r.statusCode, name).toBe(400);
    }
    expect((await put({ variables: { MY_PROXY_URL: 'x', API_URL: 'x' } })).statusCode).toBe(200);
  });

  it('5: egress_allow проверяется общим валидатором воркера (шаблоны, IP, порт)', async () => {
    for (const bad of ['10.0.0.1', '[::1]', '*.github.io', '*.vercel.app', 'x.io:0', 'x.io:70000', '*.com', 'a*.example.com']) {
      const r = await put({ egress_allow: [bad] });
      expect(r.statusCode, bad).toBe(400);
      expect(r.json().message).toContain(bad);
    }
    expect((await put({ egress_allow: ['x.io:8443', '*.cdn.example.org', 'stand.example.com'] })).statusCode).toBe(200);
  });

  it('6: секрет, чьё env-имя совпадает с существующим, — 409 с именем конфликтующего', async () => {
    await put({});
    const sec = (name: string, value = 'v') => server().inject({ method: 'PUT', url: `/v1/repos/acme/fin/secrets/${name}`, headers: h(), payload: { value } });
    expect((await sec('db.url')).statusCode).toBe(204);
    const r = await sec('db-url');
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: 'secret_name_collision' });
    expect(r.json().message).toContain('db.url');
    expect(r.json().message).toContain('GREENPROOF_SECRET_DB_URL');
    // тот же секрет перезаписывается, другие имена — нормально
    expect((await sec('db.url', 'w')).statusCode).toBe(204);
    expect((await sec('other')).statusCode).toBe(204);
    const names = (await t.pool.query(`SELECT name FROM repo_secrets rs JOIN repos r ON r.id = rs.repo_id WHERE r.full_name = 'acme/fin' ORDER BY name`)).rows.map((x) => x.name);
    expect(names).toEqual(['db.url', 'other']);
  });

  it('9: 413 называет фактический лимит маршрута', async () => {
    const app = server();
    const big = (n: number) => JSON.stringify({ pad: 'x'.repeat(n * 1024 * 1024) });
    const rep = await app.inject({ method: 'POST', url: '/v1/reports', headers: { ...h(), 'content-type': 'application/json' }, payload: big(21) });
    expect(rep.statusCode).toBe(413);
    expect(rep.json().message).toBe('Тело запроса больше 20 МБ');
    const fin = await app.inject({ method: 'POST', url: '/v1/worker/runs/00000000-0000-4000-8000-000000000000/finish', headers: { authorization: `Bearer ${WORKER}`, 'content-type': 'application/json' }, payload: big(33) });
    expect(fin.statusCode).toBe(413);
    expect(fin.json().message).toBe('Тело запроса больше 32 МБ');
  });

  it('2: finish принимает тело больше 20 МБ (до 32 МБ)', async () => {
    const app = server();
    const body = JSON.stringify({ attempt: 1, error: { code: 'x', message: 'm' }, pad: 'x'.repeat(25 * 1024 * 1024) });
    const r = await app.inject({ method: 'POST', url: '/v1/worker/runs/00000000-0000-4000-8000-000000000000/finish', headers: { authorization: `Bearer ${WORKER}`, 'content-type': 'application/json' }, payload: body });
    expect(r.statusCode).toBe(409); // дошло до обработчика: прогона нет
  });

  it('11: загрузка отчёта от более нового CLI (неизвестные degraded/sensitivity/signals) — 201, отчёт открывается', async () => {
    const newer = { ...REPORT, degraded: ['stand-suspect', 'brand-new-flag'], sensitivity: { status: 'partial', reason: 'x' }, signals: [{ name: 'новый', status: 'beta' }] };
    const up = await server().inject({ method: 'POST', url: '/v1/reports', headers: h(), payload: { report: newer } });
    expect(up.statusCode).toBe(201);
    // неизвестные значения не ломают просмотр
    const page = await server().inject({ method: 'GET', url: new URL((up.json() as { url: string }).url).pathname });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('brand-new-flag');
    // строгие поля по-прежнему проверяются
    const bad = await server().inject({ method: 'POST', url: '/v1/reports', headers: h(), payload: { report: { ...REPORT, partial: 'x' } } });
    expect(bad.statusCode).toBe(400);
  });
});
