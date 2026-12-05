import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { issueToken } from '../src/auth.js';
import { buildServer } from '../src/server.js';
import { createTestDb, type TestDb } from './helpers.js';

export const REPORT = {
  schemaVersion: 1, catalogVersion: 'x', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', durationMs: 1000,
  config: { command: 'c', mode: 'both', base_url: 'http://127.0.0.1:1' }, degraded: [], partial: false,
  sensitivity: { status: 'available' }, budget: { limitMinutes: 60, usedMinutes: 0 },
  signals: [], tests: [], corruptions: [], attempts: [], summary: { tests: 0, harmful: 0, catchesNothing: 0, uncaughtCorruptions: [] },
};

describe('модель B: загрузка отчёта', () => {
  let t: TestDb;
  let tokA: string;
  let tokB: string;
  let tenantA: string;
  const auth = (tok: string) => ({ authorization: `Bearer ${tok}` });
  const server = (publicUrl?: string) => buildServer({ db: t.pool, config: loadConfig({ DATABASE_URL: 'x', ...(publicUrl ? { PUBLIC_URL: publicUrl } : {}) }) });
  const count = async () => Number((await t.pool.query('SELECT count(*) FROM runs')).rows[0].count);

  beforeAll(async () => {
    t = await createTestDb();
    await migrate(t.pool);
    tenantA = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'a') RETURNING id`)).rows[0].id;
    const b = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'b') RETURNING id`)).rows[0].id;
    tokA = await issueToken(t.pool, tenantA);
    tokB = await issueToken(t.pool, b);
  });
  afterAll(async () => { await t.drop(); });

  it('без токена — 401', async () => {
    const r = await server().inject({ method: 'POST', url: '/v1/reports', payload: { report: REPORT } });
    expect(r.statusCode).toBe(401);
    expect(await count()).toBe(0);
  });

  it('невалидный отчёт — 400 с путями, ничего не сохранено', async () => {
    const r = await server().inject({ method: 'POST', url: '/v1/reports', headers: auth(tokA), payload: { report: { ...REPORT, durationMs: 'x', partial: 1 } } });
    expect(r.statusCode).toBe(400);
    const body = r.json();
    expect(body.issues.join('\n')).toContain('report.durationMs');
    expect(body.issues.join('\n')).toContain('report.partial');
    expect(body.message).toContain('durationMs');
    expect(await count()).toBe(0);
  });

  it('отсутствующий report и кривой repo — 400', async () => {
    const s = server();
    expect((await s.inject({ method: 'POST', url: '/v1/reports', headers: auth(tokA), payload: {} })).statusCode).toBe(400);
    const r = await s.inject({ method: 'POST', url: '/v1/reports', headers: auth(tokA), payload: { report: REPORT, repo: 'нет слэша' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toContain('repo');
    expect(await count()).toBe(0);
  });

  it('21 МБ — 413 с русским сообщением, ничего не сохранено', async () => {
    const r = await server().inject({ method: 'POST', url: '/v1/reports', headers: { ...auth(tokA), 'content-type': 'application/json' }, payload: JSON.stringify({ report: REPORT, pad: 'x'.repeat(21 * 1024 * 1024) }) });
    expect(r.statusCode).toBe(413);
    expect(r.json().message).toContain('20 МБ');
    expect(await count()).toBe(0);
  });

  it('201: хранит нормализованный repo, связывает repo_id, отдаёт HTML с CSP по ссылке', async () => {
    await t.pool.query(`INSERT INTO repos (tenant_id, full_name) VALUES ($1, 'acme/web')`, [tenantA]);
    const s = server('https://gp.example.com/');
    const r = await s.inject({ method: 'POST', url: '/v1/reports', headers: auth(tokA), payload: { report: REPORT, repo: 'Acme/Web', commitSha: 'abc123', ref: 'refs/heads/main' } });
    expect(r.statusCode).toBe(201);
    const { runId, url } = r.json();
    const m = /^https:\/\/gp\.example\.com\/r\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})$/.exec(url);
    expect(m?.[1]).toBe(runId);
    const row = (await t.pool.query('SELECT * FROM runs WHERE id=$1', [runId])).rows[0];
    expect(row).toMatchObject({ source: 'agent', status: 'done', repo_name: 'acme/web', commit_sha: 'abc123', ref: 'refs/heads/main', tenant_id: tenantA });
    expect(row.repo_id).not.toBeNull();

    const page = await s.inject({ method: 'GET', url: new URL(url).pathname });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(page.headers['x-robots-tag']).toBe('noindex');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.body).toContain('<html');
  });

  it('repo без записи в repos хранится только по имени; без PUBLIC_URL url строится по host', async () => {
    const r = await server().inject({ method: 'POST', url: '/v1/reports', headers: { ...auth(tokA), host: 'api.test:1234' }, payload: { report: REPORT, repo: 'Other/Repo' } });
    expect(r.statusCode).toBe(201);
    expect(r.json().url).toMatch(/^http:\/\/api\.test:1234\/r\//);
    const row = (await t.pool.query('SELECT repo_id, repo_name FROM runs WHERE id=$1', [r.json().runId])).rows[0];
    expect(row).toEqual({ repo_id: null, repo_name: 'other/repo' });
  });

  it('неверный токен ссылки и чужой/кривой id — 404', async () => {
    const s = server();
    const r = await s.inject({ method: 'POST', url: '/v1/reports', headers: auth(tokA), payload: { report: REPORT } });
    const { runId, url } = r.json();
    const good = new URL(url).pathname;
    const bad = await s.inject({ method: 'GET', url: `/r/${runId}/${'A'.repeat(43)}` });
    expect(bad.statusCode).toBe(404);
    expect(bad.headers['x-robots-tag']).toBe('noindex');
    expect((await s.inject({ method: 'GET', url: `/r/${runId}/short` })).statusCode).toBe(404);
    expect((await s.inject({ method: 'GET', url: `/r/not-a-uuid/${good.split('/')[3]}` })).statusCode).toBe(404);
    expect((await s.inject({ method: 'GET', url: good })).statusCode).toBe(200);
  });

  it('GET /v1/runs/:id и report.json видит только свой арендатор', async () => {
    const s = server('https://gp.example.com');
    const r = await s.inject({ method: 'POST', url: '/v1/reports', headers: auth(tokA), payload: { report: REPORT } });
    const { runId, url } = r.json();
    const own = await s.inject({ method: 'GET', url: `/v1/runs/${runId}`, headers: auth(tokA) });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ runId, status: 'done', source: 'agent', errorCode: null, errorMessage: null, url });
    const rep = await s.inject({ method: 'GET', url: `/v1/runs/${runId}/report.json`, headers: auth(tokA) });
    expect(rep.statusCode).toBe(200);
    expect(rep.json().schemaVersion).toBe(1);

    for (const path of [`/v1/runs/${runId}`, `/v1/runs/${runId}/report.json`]) {
      expect((await s.inject({ method: 'GET', url: path, headers: auth(tokB) })).statusCode).toBe(404);
      expect((await s.inject({ method: 'GET', url: path })).statusCode).toBe(401);
    }
    expect((await s.inject({ method: 'GET', url: '/v1/runs/nope', headers: auth(tokA) })).statusCode).toBe(404);
  });

  it('NUL и одиночные суррогаты в строках отчёта: 201, в БД U+FFFD', async () => {
    const attempt = { testId: 't', corruptionId: 'c', status: 'caught', durationMs: 1, evidence: { requests: [], output: 'a\u0000b\ud800c' } };
    const r = await server().inject({ method: 'POST', url: '/v1/reports', headers: { ...auth(tokA), 'content-type': 'application/json' }, payload: JSON.stringify({ report: { ...REPORT, attempts: [attempt] } }) });
    expect(r.statusCode).toBe(201);
    const out = (await t.pool.query(`SELECT report->'attempts'->0->'evidence'->>'output' AS o FROM runs WHERE id=$1`, [r.json().runId])).rows[0].o;
    expect(out).toBe('a\ufffdb\ufffdc');
  });

  it('GET /v1/runs/:id: url только у завершённого прогона с отчётом', async () => {
    const id = (await t.pool.query(`INSERT INTO runs (tenant_id, source, status, share_token) VALUES ($1, 'hosted', 'queued', 'tok') RETURNING id`, [tenantA])).rows[0].id;
    const r = await server().inject({ method: 'GET', url: `/v1/runs/${id}`, headers: auth(tokA) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: 'queued', url: null });
  });

  it('pg-ошибка кодировки: общий код invalid_input', async () => {
    const s = server();
    s.get('/boom', async () => { throw Object.assign(new Error('x'), { code: '22P05' }); });
    const r = await s.inject({ method: 'GET', url: '/boom' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('invalid_input');
  });
});
