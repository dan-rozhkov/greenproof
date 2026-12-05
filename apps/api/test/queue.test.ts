import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { SecretDecryptError } from '../src/secrets.js';
import { claim, enqueue, finish, heartbeat, requeueExpired } from '../src/runs.js';
import { runRetention } from '../src/retention.js';
import { startSweeper } from '../src/sweeper.js';
import { buildServer } from '../src/server.js';
import type { SecretStore } from '../src/secrets.js';
import { GitHubAccessError, type GitHubClient } from '../src/github/app.js';
import { gateStubs } from './github/fake-client.js';
import { createTestDb, type TestDb } from './helpers.js';

const SHA = 'a'.repeat(40);
const REPORT = {
  schemaVersion: 1, catalogVersion: 'x', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', durationMs: 1000,
  config: { command: 'c', mode: 'both', base_url: 'http://127.0.0.1:1' }, degraded: [], partial: false,
  sensitivity: { status: 'available' }, budget: { limitMinutes: 60, usedMinutes: 0 },
  signals: [], tests: [], corruptions: [], attempts: [], summary: { tests: 0, harmful: 0, catchesNothing: 0, uncaughtCorruptions: [] },
};
const TOKEN = 'worker-token-0123456789';

describe('очередь прогонов', () => {
  let t: TestDb;
  let tenant: string;
  let repo: string;
  let seq = 0;
  const q = async (sql: string, p: unknown[] = []) => (await t.pool.query(sql, p)).rows;
  const mk = async () => (await enqueue(t.pool, { tenantId: tenant, repoId: repo, commitSha: SHA, ref: 'refs/heads/main', deliveryId: `d${++seq}` }))!;
  const expire = (id: string) => q(`UPDATE runs SET lease_until = now() - interval '1 second' WHERE id = $1`, [id]);

  beforeAll(async () => { t = await createTestDb(); await migrate(t.pool); });
  afterAll(async () => { await t.drop(); });
  beforeEach(async () => {
    await q('DELETE FROM runs; DELETE FROM repos; DELETE FROM installations; DELETE FROM webhook_deliveries; DELETE FROM tenants');
    tenant = (await q(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 't') RETURNING id`))[0].id;
    await q(`INSERT INTO installations (id, tenant_id, account_login) VALUES (7, $1, 'acme')`, [tenant]);
    repo = (await q(`INSERT INTO repos (tenant_id, installation_id, full_name, base_url, variables, egress_allow) VALUES ($1, 7, 'acme/app', 'https://stand.test', '{"A":"1"}', '{x.test}') RETURNING id`, [tenant]))[0].id;
  });

  it('claim берёт старейший queued, ставит running, аренду и attempts; пустая очередь — null', async () => {
    const a = await mk(); const b = await mk();
    const c = (await claim(t.pool, { leaseSec: 60, workerId: 'w1' }))!;
    expect(c.run.id).toBe(a.id);
    expect(c.run.status).toBe('running');
    expect(c.run.attempts).toBe(1);
    expect(c.run.leaseUntil!.getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(c.repoFullName).toBe('acme/app');
    expect(c.baseUrl).toBe('https://stand.test');
    expect(c.egressAllow).toEqual(['x.test']);
    expect((await claim(t.pool, { leaseSec: 60 }))!.run.id).toBe(b.id);
    expect(await claim(t.pool, { leaseSec: 60 })).toBeNull();
  });

  it('два параллельных claim на разных соединениях берут разные прогоны; один прогон — один получает null', async () => {
    await mk(); await mk();
    const [c1, c2] = [await t.pool.connect(), await t.pool.connect()];
    try {
      const r = await Promise.all([claim(c1, { leaseSec: 60 }), claim(c2, { leaseSec: 60 })]);
      expect(r[0]!.run.id).not.toBe(r[1]!.run.id);
      await q('DELETE FROM runs'); await mk();
      const r2 = await Promise.all([claim(c1, { leaseSec: 60 }), claim(c2, { leaseSec: 60 })]);
      expect(r2.filter(Boolean)).toHaveLength(1);
    } finally { c1.release(); c2.release(); }
  });

  it('heartbeat продлевает только running', async () => {
    const r = await mk();
    expect(await heartbeat(t.pool, r.id, 60, 1)).toBe(false);
    await claim(t.pool, { leaseSec: 10 });
    expect(await heartbeat(t.pool, r.id, 600, 1)).toBe(true);
    expect((await q('SELECT lease_until FROM runs WHERE id=$1', [r.id]))[0].lease_until.getTime()).toBeGreaterThan(Date.now() + 300_000);
    await finish(t.pool, r.id, 1, { report: REPORT });
    expect(await heartbeat(t.pool, r.id, 60, 1)).toBe(false);
  });

  it('finish: отчёт → done, ошибка → failed; только из running, повтор — false', async () => {
    const a = await mk(); const b = await mk();
    expect(await finish(t.pool, a.id, 1, { report: REPORT })).toBe(false); // ещё queued
    await claim(t.pool, { leaseSec: 60 }); await claim(t.pool, { leaseSec: 60 });
    expect(await finish(t.pool, a.id, 1, { report: REPORT })).toBe(true);
    expect(await finish(t.pool, a.id, 1, { report: REPORT })).toBe(false);
    expect(await finish(t.pool, b.id, 1, { error: { code: 'stand_unavailable', message: 'нет' }, log: 'лог' })).toBe(true);
    const rows = await q('SELECT id, status, error_code, log, report IS NOT NULL AS has_report, finished_at, lease_until FROM runs ORDER BY created_at');
    expect(rows[0]).toMatchObject({ status: 'done', has_report: true, lease_until: null });
    expect(rows[0].finished_at).not.toBeNull();
    expect(rows[1]).toMatchObject({ status: 'failed', error_code: 'stand_unavailable', log: 'лог', has_report: false });
  });

  it('просроченная аренда возвращается в очередь; после второго захвата — failed/worker_lost', async () => {
    const r = await mk();
    await claim(t.pool, { leaseSec: 60 });
    expect(await requeueExpired(t.pool)).toBe(0); // аренда жива
    await expire(r.id);
    expect(await requeueExpired(t.pool)).toBe(1);
    expect((await q('SELECT status, attempts FROM runs WHERE id=$1', [r.id]))[0]).toMatchObject({ status: 'queued', attempts: 1 });
    expect(await heartbeat(t.pool, r.id, 60, 1)).toBe(false);
    await claim(t.pool, { leaseSec: 60 });
    await expire(r.id);
    expect(await requeueExpired(t.pool)).toBe(1);
    const row = (await q('SELECT status, attempts, error_code, finished_at FROM runs WHERE id=$1', [r.id]))[0];
    expect(row).toMatchObject({ status: 'failed', attempts: 2, error_code: 'worker_lost' });
    expect(row.finished_at).not.toBeNull();
    expect(await claim(t.pool, { leaseSec: 60 })).toBeNull();
  });

  it('retention чистит старые, не трогает свежие и нетерминальные; payload доставок обнуляется', async () => {
    const old = await mk(); const fresh = await mk(); const oldQueued = await mk();
    await q(`UPDATE runs SET status='done', report='{"a":1}', log='x' WHERE id = ANY($1)`, [[old.id, fresh.id]]);
    await q(`UPDATE runs SET created_at = now() - interval '31 days' WHERE id = ANY($1)`, [[old.id, oldQueued.id]]);
    await q(`INSERT INTO webhook_deliveries (id, event, received_at, payload, outcome) VALUES ('o','push', now() - interval '31 days', '{}', 'ok'), ('n','push', now(), '{}', 'ok')`);
    await runRetention(t.pool, 30);
    const s = async (id: string) => (await q('SELECT status, report, log FROM runs WHERE id=$1', [id]))[0];
    expect(await s(old.id)).toEqual({ status: 'expired', report: null, log: null });
    expect((await s(fresh.id)).status).toBe('done');
    expect((await s(fresh.id)).report).toEqual({ a: 1 });
    expect((await s(oldQueued.id)).status).toBe('queued');
    expect((await q(`SELECT id, payload FROM webhook_deliveries ORDER BY id`)).map((r) => r.payload)).toEqual([{}, null]);
  });

  it('fencing: устаревшая попытка A не может heartbeat/finish прогон, перехваченный B', async () => {
    const r = await mk();
    const a = (await claim(t.pool, { leaseSec: 60, workerId: 'A' }))!;
    await expire(r.id);
    await requeueExpired(t.pool);
    const b = (await claim(t.pool, { leaseSec: 60, workerId: 'B' }))!;
    expect([a.attempt, b.attempt]).toEqual([1, 2]);
    expect(await heartbeat(t.pool, r.id, 60, a.attempt)).toBe(false);
    expect(await finish(t.pool, r.id, a.attempt, { report: REPORT })).toBe(false);
    expect(await finish(t.pool, r.id, a.attempt, { error: { code: 'x', message: 'y' } })).toBe(false);
    expect((await q('SELECT status FROM runs WHERE id=$1', [r.id]))[0].status).toBe('running');
    expect(await heartbeat(t.pool, r.id, 60, b.attempt)).toBe(true);
    expect(await finish(t.pool, r.id, b.attempt, { report: REPORT })).toBe(true);
  });

  it('claim не сдаётся после 10 неподходящих прогонов подряд: идёт дальше до годного или пустой очереди', async () => {
    const bad = await q(`INSERT INTO repos (tenant_id, installation_id, full_name) VALUES ($1, NULL, 'acme/bad') RETURNING id`, [tenant]);
    const dead: string[] = [];
    for (let i = 0; i < 25; i++) dead.push((await enqueue(t.pool, { tenantId: tenant, repoId: bad[0].id, commitSha: SHA, ref: 'refs/heads/main', deliveryId: `bad${i}` }))!.id);
    const good = await mk();
    const c = (await claim(t.pool, { leaseSec: 60 }))!;
    expect(c.run.id).toBe(good.id);
    expect((await q(`SELECT count(*)::int n FROM runs WHERE status='failed' AND error_code='repo_missing'`))[0].n).toBe(25);
    for (let i = 0; i < 25; i++) await enqueue(t.pool, { tenantId: tenant, repoId: bad[0].id, commitSha: SHA, ref: 'refs/heads/main', deliveryId: `bad2-${i}` });
    expect(await claim(t.pool, { leaseSec: 60 })).toBeNull();
    expect((await q(`SELECT count(*)::int n FROM runs WHERE status='queued'`))[0].n).toBe(0);
  });

  it('claim пропускает прогон без репозитория/установки (repo_missing) и берёт следующий', async () => {
    const noRepo = await mk();
    await q('UPDATE runs SET repo_id = NULL WHERE id=$1', [noRepo.id]);
    const repo2 = (await q(`INSERT INTO repos (tenant_id, full_name) VALUES ($1, 'acme/noinst') RETURNING id`, [tenant]))[0].id;
    const noInst = await enqueue(t.pool, { tenantId: tenant, repoId: repo2, commitSha: SHA, ref: 'r', deliveryId: 'ni' });
    await q(`UPDATE repos SET installation_id = NULL WHERE id=$1`, [repo2]);
    const ok = await mk();
    const c = (await claim(t.pool, { leaseSec: 60 }))!;
    expect(c.run.id).toBe(ok.id);
    for (const id of [noRepo.id, noInst!.id]) {
      expect((await q('SELECT status, error_code FROM runs WHERE id=$1', [id]))[0]).toEqual({ status: 'failed', error_code: 'repo_missing' });
    }
  });

  it('нерасшифровываемые секреты: прогон failed/secrets_unavailable, claim берёт следующий', async () => {
    const bad = await mk(); const good = await mk();
    await q('UPDATE runs SET created_at = created_at - interval \'1 minute\' WHERE id=$1', [bad.id]);
    let n = 0;
    const c = (await claim(t.pool, { leaseSec: 60, loadSecrets: async () => { if (n++ === 0) throw new SecretDecryptError('K'); return { K: 'v' }; } }))!;
    expect(c.run.id).toBe(good.id);
    expect(c.secrets).toEqual({ K: 'v' });
    expect((await q('SELECT status, error_code FROM runs WHERE id=$1', [bad.id]))[0]).toEqual({ status: 'failed', error_code: 'secrets_unavailable' });
  });

  it('неожиданная ошибка при чтении секретов: откат, прогон остаётся queued, attempts не изменился', async () => {
    const r = await mk();
    await expect(claim(t.pool, { leaseSec: 60, loadSecrets: async () => { throw new Error('db down'); } })).rejects.toThrow('db down');
    expect((await q('SELECT status, attempts, lease_until FROM runs WHERE id=$1', [r.id]))[0]).toEqual({ status: 'queued', attempts: 0, lease_until: null });
  });

  it('retention считает от finished_at и не трогает payload доставок retry/без исхода', async () => {
    const r = await mk();
    await q(`UPDATE runs SET status='done', report='{}', created_at = now() - interval '40 days', finished_at = now() - interval '1 day' WHERE id=$1`, [r.id]);
    await q(`INSERT INTO webhook_deliveries (id, event, received_at, payload, outcome) VALUES ('r','push', now() - interval '31 days', '{}', 'retry'), ('u','push', now() - interval '31 days', '{}', NULL), ('k','push', now() - interval '31 days', '{}', 'ok')`);
    await runRetention(t.pool, 30);
    expect((await q('SELECT status FROM runs WHERE id=$1', [r.id]))[0].status).toBe('done');
    expect((await q(`SELECT id, payload IS NULL AS gone FROM webhook_deliveries ORDER BY id`))).toEqual([{ id: 'k', gone: true }, { id: 'r', gone: false }, { id: 'u', gone: false }]);
  });

  it('sweeper: tick возвращает просроченные, ошибка шага не мешает остальным; stop ждёт текущий tick', async () => {
    const r = await mk();
    await claim(t.pool, { leaseSec: 60 });
    await expire(r.id);
    const errors: string[] = [];
    // db с падающим reprocess: запрос по webhook_deliveries ломается, requeue и retention всё равно выполняются
    const broken = new Proxy(t.pool, { get: (tg, p, rc) => (p === 'query' ? (sql: string, ...a: unknown[]) => (String(sql).includes('webhook_deliveries SET outcome') ? Promise.reject(new Error('boom')) : (tg.query as any)(sql, ...a)) : Reflect.get(tg, p, rc)) });
    await q(`INSERT INTO webhook_deliveries (id, event, received_at, payload, outcome) VALUES ('old','push', now() - interval '31 days', '{}', 'ok')`);
    const sw = startSweeper({ db: broken, config: loadConfig({ DATABASE_URL: 'x' }) }, { intervalSec: 3600, log: { error: (m: string) => { errors.push(m); } } });
    await sw.tick();
    await sw.stop();
    expect((await q('SELECT status FROM runs WHERE id=$1', [r.id]))[0].status).toBe('queued');
    expect(errors.some((e) => e.includes('reprocessPendingDeliveries'))).toBe(true);
    expect((await q(`SELECT payload FROM webhook_deliveries WHERE id='old'`))[0].payload).toBeNull();
  });

  describe('HTTP для воркера', () => {
    const secrets: SecretStore = { put: async () => {}, delete: async () => {}, getAll: async () => ({ DB_PASS: 'hunter2' }) };
    const server = (token: string | undefined = TOKEN) => buildServer({ db: t.pool, config: loadConfig({ DATABASE_URL: 'x', ...(token ? { GREENPROOF_WORKER_TOKEN: token } : {}) }), secrets });
    const h = { authorization: `Bearer ${TOKEN}` };
    const post = (app: ReturnType<typeof buildServer>, url: string, payload: unknown, headers: Record<string, string> = h) => app.inject({ method: 'POST', url, headers, payload: payload as object });

    it('токен не задан — 503; неверный или без — 401', async () => {
      expect((await post(server(''), '/v1/worker/claim', {})).statusCode).toBe(503);
      expect((await post(server(), '/v1/worker/claim', {}, {})).statusCode).toBe(401);
      expect((await post(server(), '/v1/worker/claim', {}, { authorization: 'Bearer nope' })).statusCode).toBe(401);
    });

    it('claim → heartbeat → finish(report); пустая очередь — 204; повторный finish — 409', async () => {
      const app = server();
      expect((await post(app, '/v1/worker/claim', {})).statusCode).toBe(204);
      const r = await mk();
      const c = await post(app, '/v1/worker/claim', { leaseSec: 30, workerId: 'w' });
      expect(c.statusCode).toBe(200);
      expect(c.json()).toMatchObject({ run: { id: r.id, attempt: 1 }, repo: { full_name: 'acme/app' }, commit_sha: SHA, base_url: 'https://stand.test', variables: { A: '1' }, secrets: { DB_PASS: 'hunter2' }, egress_allow: ['x.test'] });
      expect((await post(app, `/v1/worker/runs/${r.id}/heartbeat`, { attempt: 1, leaseSec: 30 })).statusCode).toBe(200);
      expect((await post(app, `/v1/worker/runs/${r.id}/finish`, { attempt: 1, report: { nope: 1 } })).statusCode).toBe(400);
      expect((await q('SELECT status FROM runs WHERE id=$1', [r.id]))[0].status).toBe('running');
      expect((await post(app, `/v1/worker/runs/${r.id}/finish`, { attempt: 1, report: REPORT })).statusCode).toBe(200);
      expect((await post(app, `/v1/worker/runs/${r.id}/finish`, { attempt: 1, report: REPORT })).statusCode).toBe(409);
      expect((await post(app, `/v1/worker/runs/${r.id}/heartbeat`, { attempt: 1 })).statusCode).toBe(409);
      expect((await q('SELECT status FROM runs WHERE id=$1', [r.id]))[0].status).toBe('done');
    });

    it('finish с отчётом сохраняет log', async () => {
      const app = server();
      const r = await mk();
      await post(app, '/v1/worker/claim', {});
      expect((await post(app, `/v1/worker/runs/${r.id}/finish`, { attempt: 1, report: REPORT, log: 'строка журнала' })).statusCode).toBe(200);
      expect((await q('SELECT status, log FROM runs WHERE id=$1', [r.id]))[0]).toEqual({ status: 'done', log: 'строка журнала' });
    });

    it('heartbeat/finish без attempt — 400, с чужим attempt — 409', async () => {
      const app = server();
      const r = await mk();
      await post(app, '/v1/worker/claim', {});
      expect((await post(app, `/v1/worker/runs/${r.id}/heartbeat`, {})).statusCode).toBe(400);
      expect((await post(app, `/v1/worker/runs/${r.id}/finish`, { report: REPORT })).statusCode).toBe(400);
      expect((await post(app, `/v1/worker/runs/${r.id}/heartbeat`, { attempt: 2 })).statusCode).toBe(409);
      expect((await post(app, `/v1/worker/runs/${r.id}/finish`, { attempt: 2, report: REPORT })).statusCode).toBe(409);
    });

    describe('POST /v1/worker/runs/:id/token', () => {
      const ghServer = (gh?: GitHubClient) => buildServer({ db: t.pool, config: loadConfig({ DATABASE_URL: 'x', GREENPROOF_WORKER_TOKEN: TOKEN }), secrets, ...(gh ? { github: gh } : {}) });
      const okGh = (calls: number[]): GitHubClient => ({ installationToken: async (id) => { calls.push(id); return { token: 'ghs_tok', expiresAt: '2030-01-01T00:00:00Z' }; }, getFile: async () => null, ...gateStubs });

      it('выдаёт токен установки своей попытки', async () => {
        const calls: number[] = [];
        const app = ghServer(okGh(calls));
        const r = await mk();
        await post(app, '/v1/worker/claim', {});
        const res = await post(app, `/v1/worker/runs/${r.id}/token`, { attempt: 1 });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ token: 'ghs_tok', expiresAt: '2030-01-01T00:00:00Z' });
        expect(calls).toEqual([7]);
      });

      it('просит у GitHub токен, живущий не меньше 30 минут', async () => {
        const seen: unknown[] = [];
        const gh: GitHubClient = { installationToken: async (_id, o) => { seen.push(o); return { token: 'ghs_tok', expiresAt: '2030-01-01T00:00:00Z' }; }, getFile: async () => null, ...gateStubs };
        const app = ghServer(gh);
        const r = await mk();
        await post(app, '/v1/worker/claim', {});
        expect((await post(app, `/v1/worker/runs/${r.id}/token`, { attempt: 1 })).statusCode).toBe(200);
        expect(seen).toEqual([{ minValidityMs: 30 * 60_000 }]);
      });

      it('чужая попытка, не running, без attempt, не uuid, без токена воркера', async () => {
        const calls: number[] = [];
        const app = ghServer(okGh(calls));
        const r = await mk();
        await post(app, '/v1/worker/claim', {});
        expect((await post(app, `/v1/worker/runs/${r.id}/token`, { attempt: 2 })).statusCode).toBe(409);
        expect((await post(app, `/v1/worker/runs/${r.id}/token`, {})).statusCode).toBe(400);
        expect((await post(app, '/v1/worker/runs/nope/token', { attempt: 1 })).statusCode).toBe(404);
        expect((await post(app, `/v1/worker/runs/${r.id}/token`, { attempt: 1 }, {})).statusCode).toBe(401);
        await post(app, `/v1/worker/runs/${r.id}/finish`, { attempt: 1, report: REPORT });
        expect((await post(app, `/v1/worker/runs/${r.id}/token`, { attempt: 1 })).statusCode).toBe(409);
        expect(calls).toEqual([]);
      });

      it('репозиторий удалён — 422 repo_missing (не 409)', async () => {
        const app = ghServer(okGh([]));
        const r = await mk();
        await post(app, '/v1/worker/claim', {});
        await q('UPDATE repos SET installation_id = NULL WHERE id = $1', [repo]);
        const res = await post(app, `/v1/worker/runs/${r.id}/token`, { attempt: 1 });
        expect(res.statusCode).toBe(422);
        expect(res.json().error).toBe('repo_missing');
      });

      it('GitHubAccessError — 403 с кодом github_access_revoked и текстом; без GitHub-клиента — 503', async () => {
        const gh: GitHubClient = { installationToken: async () => { throw GitHubAccessError.revoked('acme/app'); }, getFile: async () => null, ...gateStubs };
        const r = await mk();
        await post(ghServer(gh), '/v1/worker/claim', {});
        const res = await post(ghServer(gh), `/v1/worker/runs/${r.id}/token`, { attempt: 1 });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ error: 'github_access_revoked', message: expect.stringContaining('Переустановите приложение') });
        expect((await post(ghServer(), `/v1/worker/runs/${r.id}/token`, { attempt: 1 })).statusCode).toBe(503);
      });
    });

    it('finish с ошибкой пишет failed и код', async () => {
      const app = server();
      const r = await mk();
      await post(app, '/v1/worker/claim', {});
      const f = await post(app, `/v1/worker/runs/${r.id}/finish`, { attempt: 1, error: { code: 'github_access_revoked', message: 'отозван' }, log: 'l' });
      expect(f.statusCode).toBe(200);
      expect((await q('SELECT status, error_code FROM runs WHERE id=$1', [r.id]))[0]).toEqual({ status: 'failed', error_code: 'github_access_revoked' });
      expect((await post(app, '/v1/worker/runs/not-a-uuid/finish', {})).statusCode).toBe(404);
    });
  });
});
