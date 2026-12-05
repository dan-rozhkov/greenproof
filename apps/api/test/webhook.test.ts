import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { buildServer } from '../src/server.js';
import { GitHubAccessError, GitHubConfigError, GitHubRateLimitError, type GitHubClient } from '../src/github/app.js';
import { linkInstallation } from '../src/installations.js';
import { reprocessPendingDeliveries } from '../src/routes/github.js';
import { createTestDb, type TestDb } from './helpers.js';
import { gateStubs } from './github/fake-client.js';

const SECRET = 'whsec';
const SHA = 'a'.repeat(40);

class FakeClient implements GitHubClient {
  files = new Map<string, string>();
  calls: string[] = [];
  failWith: Error | undefined;
  async installationToken(): Promise<{ token: string; expiresAt: string }> { throw new Error('не используется'); }
  listPullFiles = gateStubs.listPullFiles;
  listSuccessfulDeployments = gateStubs.listSuccessfulDeployments;
  createCheckRun = gateStubs.createCheckRun;
  updateCheckRun = gateStubs.updateCheckRun;
  async getFile(installationId: number, repo: string, path: string, ref: string): Promise<string | null> {
    this.calls.push(`${installationId}:${repo}@${ref}:${path}`);
    if (this.failWith) throw this.failWith;
    return this.files.get(`${repo}@${ref}:${path}`) ?? null;
  }
}

describe('webhook GitHub App', () => {
  let t: TestDb;
  let gh: FakeClient;
  let seq = 0;
  let tenant: string;
  const cfg = loadConfig({ DATABASE_URL: 'x', GITHUB_WEBHOOK_SECRET: SECRET });
  const server = (over: Partial<Parameters<typeof buildServer>[0]> = {}) => buildServer({ db: t.pool, config: cfg, github: gh, ...over });

  async function send(event: string, payload: unknown, opts: { delivery?: string; secret?: string; raw?: string; sig?: string | null; app?: ReturnType<typeof buildServer> } = {}) {
    const raw = opts.raw ?? JSON.stringify(payload);
    const sig = opts.sig === undefined ? `sha256=${createHmac('sha256', opts.secret ?? SECRET).update(raw).digest('hex')}` : opts.sig;
    const delivery = opts.delivery ?? `d-${++seq}`;
    const res = await (opts.app ?? server()).inject({
      method: 'POST', url: '/github/webhook',
      headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': delivery, ...(sig ? { 'x-hub-signature-256': sig } : {}) },
      payload: raw,
    });
    return { res, delivery, body: res.json() as { outcome?: string } };
  }
  const outcome = async (id: string) => (await t.pool.query('SELECT outcome FROM webhook_deliveries WHERE id=$1', [id])).rows[0]?.outcome as string | undefined;
  const runs = async () => (await t.pool.query('SELECT * FROM runs WHERE source=$1 ORDER BY created_at', ['hosted'])).rows;
  const install = (id: number, repos: string[], login = 'Acme') => ({ action: 'created', installation: { id, account: { login } }, repositories: repos.map((full_name) => ({ full_name })) });
  const push = (instId: number | undefined, repo: string, extra: Record<string, unknown> = {}) => ({
    ref: 'refs/heads/main', after: SHA, deleted: false, repository: { full_name: repo }, ...(instId ? { installation: { id: instId } } : {}), ...extra,
  });

  beforeAll(async () => {
    t = await createTestDb();
    await migrate(t.pool);
  });
  afterAll(async () => { await t.drop(); });
  beforeEach(async () => {
    gh = new FakeClient();
    await t.pool.query('DELETE FROM runs; DELETE FROM repos; DELETE FROM installations; DELETE FROM webhook_deliveries; DELETE FROM tenants');
    tenant = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 't') RETURNING id`)).rows[0].id;
  });

  it('нет GitHub-конфига — 503; неверная или отсутствующая подпись — 401, ничего не пишется', async () => {
    const noCfg = buildServer({ db: t.pool, config: loadConfig({ DATABASE_URL: 'x' }), github: gh });
    expect((await send('ping', {}, { app: noCfg })).res.statusCode).toBe(503);
    const noClient = buildServer({ db: t.pool, config: cfg });
    expect((await send('ping', {}, { app: noClient })).res.statusCode).toBe(503);
    const bad = await send('ping', {}, { secret: 'other' });
    expect(bad.res.statusCode).toBe(401);
    expect((await send('ping', {}, { sig: null })).res.statusCode).toBe(401);
    expect((await t.pool.query('SELECT count(*)::int n FROM webhook_deliveries')).rows[0].n).toBe(0);
  });

  it('невалидный JSON при верной подписи — 400', async () => {
    const r = await send('push', null, { raw: '{oops' });
    expect(r.res.statusCode).toBe(400);
  });

  it('ping — 200', async () => {
    const r = await send('ping', { zen: 'x' });
    expect(r.res.statusCode).toBe(200);
    expect(await outcome(r.delivery)).toBe('ping');
  });

  it('installation created: пишет установку и репозитории (нормализованные), без арендатора — unlinked', async () => {
    const r = await send('installation', install(11, ['Acme/Web', 'Acme/Api']));
    expect(r.res.statusCode).toBe(200);
    expect(await outcome(r.delivery)).toBe('unlinked');
    const inst = (await t.pool.query('SELECT * FROM installations WHERE id=11')).rows[0];
    expect(inst).toMatchObject({ account_login: 'Acme', tenant_id: null, deleted_at: null });
    const repos = (await t.pool.query('SELECT full_name, tenant_id, installation_id FROM repos ORDER BY full_name')).rows;
    expect(repos.map((x) => x.full_name)).toEqual(['acme/api', 'acme/web']);
    expect(repos.every((x) => x.installation_id === '11' && x.tenant_id === null)).toBe(true);
  });

  it('push непривязанной установки: события пишутся, прогон не создаётся, getFile не вызывается', async () => {
    await send('installation', install(11, ['Acme/Web']));
    const r = await send('push', push(11, 'Acme/Web'));
    expect(r.res.statusCode).toBe(200);
    expect(await outcome(r.delivery)).toBe('unlinked');
    expect(await runs()).toHaveLength(0);
    expect(gh.calls).toHaveLength(0);
  });

  describe('привязанная установка', () => {
    beforeEach(async () => {
      await send('installation', install(11, ['Acme/Web', 'Acme/Api']));
      await linkInstallation(t.pool, 11, tenant);
    });

    it('два репозитория одной установки получают прогоны по своим push', async () => {
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'a: 1');
      gh.files.set(`Acme/Api@${'b'.repeat(40)}:vgate.yml`, 'a: 1');
      const a = await send('push', push(11, 'Acme/Web'));
      const b = await send('push', push(11, 'Acme/Api', { after: 'b'.repeat(40), ref: 'refs/heads/dev' }));
      expect(a.res.statusCode).toBe(202);
      expect(b.res.statusCode).toBe(202);
      expect(await outcome(a.delivery)).toBe('enqueued');
      const rows = await runs();
      expect(rows).toHaveLength(2);
      const byRepo = Object.fromEntries((await t.pool.query('SELECT id, full_name FROM repos')).rows.map((x) => [x.id, x.full_name]));
      const web = rows.find((x) => byRepo[x.repo_id] === 'acme/web')!;
      const api = rows.find((x) => byRepo[x.repo_id] === 'acme/api')!;
      expect(web).toMatchObject({ status: 'queued', source: 'hosted', commit_sha: SHA, ref: 'refs/heads/main', delivery_id: a.delivery, tenant_id: tenant });
      expect(api).toMatchObject({ status: 'queued', commit_sha: 'b'.repeat(40), ref: 'refs/heads/dev', delivery_id: b.delivery });
      expect(web.share_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });

    it('greenproof.yml приоритетнее vgate.yml; vgate.yml — запасной', async () => {
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      gh.files.set(`Acme/Web@${SHA}:vgate.yml`, 'x');
      await send('push', push(11, 'Acme/Web'));
      expect(gh.calls.map((c) => c.split(':').pop())).toEqual(['greenproof.yml']);
      gh.calls.length = 0;
      gh.files.delete(`Acme/Web@${SHA}:greenproof.yml`);
      const r = await send('push', push(11, 'Acme/Web'));
      expect(await outcome(r.delivery)).toBe('enqueued');
      expect(gh.calls.map((c) => c.split(':').pop())).toEqual(['greenproof.yml', 'vgate.yml']);
    });

    it('нет конфига — 202 no_config, прогона нет, не 500', async () => {
      const r = await send('push', push(11, 'Acme/Web'));
      expect(r.res.statusCode).toBe(202);
      expect(await outcome(r.delivery)).toBe('no_config');
      expect(await runs()).toHaveLength(0);
    });

    it('повторная доставка — 200 duplicate, второго прогона нет', async () => {
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      const first = await send('push', push(11, 'Acme/Web'));
      const calls = gh.calls.length;
      const again = await send('push', push(11, 'Acme/Web'), { delivery: first.delivery });
      expect(again.res.statusCode).toBe(200);
      expect(again.body.outcome).toBe('duplicate');
      expect(await outcome(first.delivery)).toBe('enqueued');
      expect(await runs()).toHaveLength(1);
      expect(gh.calls).toHaveLength(calls);
    });

    it('удаление ветки и теги игнорируются', async () => {
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      const d = await send('push', push(11, 'Acme/Web', { deleted: true, after: '0'.repeat(40) }));
      const tag = await send('push', push(11, 'Acme/Web', { ref: 'refs/tags/v1' }));
      expect(d.res.statusCode).toBe(200);
      expect(await outcome(d.delivery)).toBe('branch_deleted');
      expect(await outcome(tag.delivery)).toBe('not_branch');
      expect(await runs()).toHaveLength(0);
      expect(gh.calls).toHaveLength(0);
    });

    it('неизвестный репозиторий, чужая/неизвестная установка, снятая и приостановленная установки — прогона нет', async () => {
      gh.files.set(`Acme/Other@${SHA}:greenproof.yml`, 'x');
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      expect(await outcome((await send('push', push(11, 'Acme/Other'))).delivery)).toBe('unknown_repo');
      expect(await outcome((await send('push', push(99, 'Acme/Web'))).delivery)).toBe('unknown_installation');
      expect(await outcome((await send('push', push(undefined, 'Acme/Web'))).delivery)).toBe('ignored');
      await send('installation', { action: 'suspend', installation: { id: 11, account: { login: 'Acme' } } });
      expect(await outcome((await send('push', push(11, 'Acme/Web'))).delivery)).toBe('installation_inactive');
      await send('installation', { action: 'unsuspend', installation: { id: 11, account: { login: 'Acme' } } });
      await send('installation', { action: 'deleted', installation: { id: 11, account: { login: 'Acme' } } });
      expect(await outcome((await send('push', push(11, 'Acme/Web'))).delivery)).toBe('installation_inactive');
      expect(await runs()).toHaveLength(0);
      expect(gh.calls).toHaveLength(0);
    });

    it('репозиторий другого арендатора с тем же именем не получает прогон', async () => {
      const other = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'o') RETURNING id`)).rows[0].id;
      await t.pool.query(`INSERT INTO repos (tenant_id, full_name) VALUES ($1, 'acme/web')`, [other]);
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      await send('push', push(11, 'Acme/Web'));
      const rows = await runs();
      expect(rows).toHaveLength(1);
      expect(rows[0].tenant_id).toBe(tenant);
    });

    it('лимит/сбой GitHub — 202 retry (повтор за нами), прогона нет; ошибка записана', async () => {
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      gh.failWith = new GitHubRateLimitError(7);
      const a = await send('push', push(11, 'Acme/Web'));
      expect(a.res.statusCode).toBe(202);
      expect(await outcome(a.delivery)).toBe('retry');
      const row = (await t.pool.query('SELECT attempts, last_error, payload, event FROM webhook_deliveries WHERE id=$1', [a.delivery])).rows[0];
      expect(row.attempts).toBe(1);
      expect(row.last_error).toMatch(/лимит/i);
      expect(row.event).toBe('push');
      expect(row.payload.after).toBe(SHA);
      gh.failWith = new GitHubConfigError();
      expect((await send('push', push(11, 'Acme/Web'), { delivery: 'x1' })).res.statusCode).toBe(202);
      gh.failWith = new Error('сеть Bearer ghs_SECRET123');
      const c = await send('push', push(11, 'Acme/Web'), { delivery: 'x2' });
      expect(c.res.statusCode).toBe(202);
      const err = (await t.pool.query('SELECT last_error FROM webhook_deliveries WHERE id=$1', ['x2'])).rows[0].last_error as string;
      expect(err).not.toContain('ghs_SECRET123');
      expect(await runs()).toHaveLength(0);
    });

    it('reprocessPendingDeliveries: retry-доставка создаёт прогон, повторный вызов не дублирует', async () => {
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      gh.failWith = new GitHubRateLimitError(7);
      const a = await send('push', push(11, 'Acme/Web'));
      const deps = { db: t.pool, config: cfg, github: gh };
      expect(await reprocessPendingDeliveries(deps, { olderThanSec: 3600 })).toBe(0);
      gh.failWith = undefined;
      expect(await reprocessPendingDeliveries(deps, { olderThanSec: 0 })).toBe(1);
      expect(await outcome(a.delivery)).toBe('enqueued');
      expect((await t.pool.query('SELECT attempts FROM webhook_deliveries WHERE id=$1', [a.delivery])).rows[0].attempts).toBe(2);
      expect(await runs()).toHaveLength(1);
      expect(await reprocessPendingDeliveries(deps, { olderThanSec: 0 })).toBe(0);
      expect(await runs()).toHaveLength(1);
    });

    it('оборванная обработка (outcome NULL) повторяется после порога, свежая — нет', async () => {
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      const ins = (id: string, age: string) => t.pool.query(
        `INSERT INTO webhook_deliveries (id, event, payload, attempts, updated_at) VALUES ($1, 'push', $2, 1, now() - $3::interval)`,
        [id, JSON.stringify(push(11, 'Acme/Web')), age]);
      await ins('fresh', '1 minute');
      const deps = { db: t.pool, config: cfg, github: gh };
      expect(await reprocessPendingDeliveries(deps, { olderThanSec: 0 })).toBe(0);
      await ins('stale', '10 minutes');
      expect(await reprocessPendingDeliveries(deps, { olderThanSec: 0 })).toBe(1);
      expect(await outcome('stale')).toBe('enqueued');
      expect(await outcome('fresh')).toBeNull();
      expect(await runs()).toHaveLength(1);
    });

    it('потолок попыток: после maxAttempts outcome failed с последней ошибкой', async () => {
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      gh.failWith = new Error('GitHub лежит');
      const a = await send('push', push(11, 'Acme/Web'));
      const deps = { db: t.pool, config: cfg, github: gh };
      for (let i = 0; i < 4; i++) expect(await reprocessPendingDeliveries(deps, { olderThanSec: 0, maxAttempts: 5 })).toBe(1);
      expect(await outcome(a.delivery)).toBe('retry');
      expect(await reprocessPendingDeliveries(deps, { olderThanSec: 0, maxAttempts: 5 })).toBe(0);
      const row = (await t.pool.query('SELECT outcome, attempts, last_error FROM webhook_deliveries WHERE id=$1', [a.delivery])).rows[0];
      expect(row).toMatchObject({ outcome: 'failed', attempts: 5 });
      expect(row.last_error).toContain('GitHub лежит');
      gh.failWith = undefined;
      expect(await reprocessPendingDeliveries(deps, { olderThanSec: 0 })).toBe(0);
      expect(await runs()).toHaveLength(0);
    });

    it('форма x-www-form-urlencoded: подпись по сырому телу, payload декодируется', async () => {
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      const raw = `payload=${encodeURIComponent(JSON.stringify(push(11, 'Acme/Web')))}`;
      const sign = (r: string) => `sha256=${createHmac('sha256', SECRET).update(r).digest('hex')}`;
      const post = (body: string, sig: string, d: string) => server().inject({
        method: 'POST', url: '/github/webhook', payload: body,
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-github-event': 'push', 'x-github-delivery': d, 'x-hub-signature-256': sig },
      });
      expect((await post(raw, 'sha256=' + '0'.repeat(64), 'f0')).statusCode).toBe(401);
      const ok = await post(raw, sign(raw), 'f1');
      expect(ok.statusCode).toBe(202);
      expect(await outcome('f1')).toBe('enqueued');
      expect(await runs()).toHaveLength(1);
    });

    it('гонка link/webhook: безарендная строка репозитория привязанной установки привязывается при push', async () => {
      await t.pool.query(`INSERT INTO repos (tenant_id, installation_id, full_name) VALUES (NULL, 11, 'acme/late')`);
      gh.files.set(`Acme/Late@${SHA}:greenproof.yml`, 'x');
      const r = await send('push', push(11, 'Acme/Late'));
      expect(await outcome(r.delivery)).toBe('enqueued');
      const rows = (await t.pool.query(`SELECT tenant_id FROM repos WHERE full_name='acme/late'`)).rows;
      expect(rows).toEqual([{ tenant_id: tenant }]);
      expect((await runs())[0].tenant_id).toBe(tenant);
    });

    it('гонка с ручной строкой арендатора: сливается, настройки целы', async () => {
      await t.pool.query(`INSERT INTO repos (tenant_id, installation_id, full_name) VALUES (NULL, 11, 'acme/late')`);
      const manual = (await t.pool.query(`INSERT INTO repos (tenant_id, full_name, base_url) VALUES ($1, 'acme/late', 'https://s.test') RETURNING id`, [tenant])).rows[0].id;
      gh.files.set(`Acme/Late@${SHA}:greenproof.yml`, 'x');
      await send('push', push(11, 'Acme/Late'));
      const rows = (await t.pool.query(`SELECT id, base_url, installation_id FROM repos WHERE full_name='acme/late'`)).rows;
      expect(rows).toEqual([{ id: manual, base_url: 'https://s.test', installation_id: '11' }]);
      expect((await runs())[0].repo_id).toBe(manual);
    });

    it('ручная строка арендатора, привязанная к другой установке, не перехватывается: outcome repo_conflict', async () => {
      await send('installation', install(12, []));
      await t.pool.query(`INSERT INTO repos (tenant_id, installation_id, full_name) VALUES (NULL, 11, 'acme/late')`);
      await t.pool.query(`INSERT INTO repos (tenant_id, installation_id, full_name) VALUES ($1, 12, 'acme/late')`, [tenant]);
      gh.files.set(`Acme/Late@${SHA}:greenproof.yml`, 'x');
      const r = await send('push', push(11, 'Acme/Late'));
      expect(await outcome(r.delivery)).toBe('repo_conflict');
      expect(await runs()).toHaveLength(0);
      expect((await t.pool.query(`SELECT installation_id FROM repos WHERE tenant_id=$1 AND full_name='acme/late'`, [tenant])).rows[0].installation_id).toBe('12');
    });

    it('installation created/added не перехватывает репозиторий, уже закреплённый за другой установкой', async () => {
      // безарендная строка установки 31 (unlinked) и новая установка 32 с тем же репозиторием
      await send('installation', install(31, ['Acme/Dup']));
      await send('installation', install(32, ['Acme/Dup']));
      expect((await t.pool.query(`SELECT installation_id FROM repos WHERE full_name='acme/dup'`)).rows).toEqual([{ installation_id: '31' }]);
      // строка арендатора, закреплённая за установкой 11, не уходит в added установки 33
      await t.pool.query(`INSERT INTO repos (tenant_id, installation_id, full_name) VALUES ($1, 11, 'acme/mine')`, [tenant]);
      await send('installation', install(33, []));
      await linkInstallation(t.pool, 33, tenant);
      await send('installation_repositories', { action: 'added', installation: { id: 33, account: { login: 'Acme' } }, repositories_added: [{ full_name: 'Acme/Mine' }] });
      expect((await t.pool.query(`SELECT installation_id FROM repos WHERE full_name='acme/mine'`)).rows).toEqual([{ installation_id: '11' }]);
    });

    it('отозванный доступ — 200 access_revoked, без повторов', async () => {
      gh.failWith = GitHubAccessError.revoked('Acme/Web');
      const r = await send('push', push(11, 'Acme/Web'));
      expect(r.res.statusCode).toBe(200);
      expect(await outcome(r.delivery)).toBe('access_revoked');
      expect(await runs()).toHaveLength(0);
    });

    it('installation_repositories: added создаёт репозиторий арендатора, removed отвязывает с сохранением настроек', async () => {
      const inst = { id: 11, account: { login: 'Acme' } };
      await send('installation_repositories', { action: 'added', installation: inst, repositories_added: [{ full_name: 'Acme/New' }] });
      let r = (await t.pool.query(`SELECT tenant_id, installation_id FROM repos WHERE full_name='acme/new'`)).rows[0];
      expect(r).toMatchObject({ tenant_id: tenant, installation_id: '11' });
      await t.pool.query(`UPDATE repos SET base_url='https://x.test' WHERE full_name='acme/new'`);
      await send('installation_repositories', { action: 'removed', installation: inst, repositories_removed: [{ full_name: 'Acme/New' }] });
      r = (await t.pool.query(`SELECT base_url, installation_id FROM repos WHERE full_name='acme/new'`)).rows[0];
      expect(r).toEqual({ base_url: 'https://x.test', installation_id: null });
      gh.files.set(`Acme/New@${SHA}:greenproof.yml`, 'x');
      expect(await outcome((await send('push', push(11, 'Acme/New'))).delivery)).toBe('unknown_repo');
    });

    it('installation deleted/suspend ставят отметки времени, unsuspend снимает', async () => {
      const inst = { id: 11, account: { login: 'Acme' } };
      await send('installation', { action: 'suspend', installation: inst });
      expect((await t.pool.query('SELECT suspended_at FROM installations WHERE id=11')).rows[0].suspended_at).not.toBeNull();
      await send('installation', { action: 'unsuspend', installation: inst });
      expect((await t.pool.query('SELECT suspended_at FROM installations WHERE id=11')).rows[0].suspended_at).toBeNull();
      await send('installation', { action: 'deleted', installation: inst });
      expect((await t.pool.query('SELECT deleted_at FROM installations WHERE id=11')).rows[0].deleted_at).not.toBeNull();
    });

    it('переустановка (created) снимает deleted_at и сохраняет привязку к арендатору', async () => {
      await send('installation', { action: 'deleted', installation: { id: 11, account: { login: 'Acme' } } });
      await send('installation', install(11, ['Acme/Web']));
      const i = (await t.pool.query('SELECT tenant_id, deleted_at FROM installations WHERE id=11')).rows[0];
      expect(i).toEqual({ tenant_id: tenant, deleted_at: null });
    });
  });

  describe('переустановка приложения', () => {
    it('удаление установки отвязывает репозитории арендатора, переустановка под новым id наследует настройки', async () => {
      await send('installation', install(31, ['Acme/Web', 'Acme/Tmp']));
      await linkInstallation(t.pool, 31, tenant);
      await t.pool.query(`UPDATE repos SET base_url='https://s.test' WHERE full_name='acme/web'`);
      await t.pool.query(`INSERT INTO repos (tenant_id, installation_id, full_name) VALUES (NULL, 31, 'acme/orphan')`);
      await send('installation', { action: 'deleted', installation: { id: 31, account: { login: 'Acme' } } });
      const after = (await t.pool.query('SELECT full_name, installation_id, tenant_id FROM repos ORDER BY full_name')).rows;
      expect(after.map((r) => r.full_name)).toEqual(['acme/tmp', 'acme/web']);
      expect(after.every((r) => r.installation_id === null && r.tenant_id === tenant)).toBe(true);

      await send('installation', install(32, ['Acme/Web']));
      await linkInstallation(t.pool, 32, tenant);
      const web = (await t.pool.query(`SELECT installation_id, base_url FROM repos WHERE full_name='acme/web'`)).rows;
      expect(web).toEqual([{ installation_id: '32', base_url: 'https://s.test' }]);
      gh.files.set(`Acme/Web@${SHA}:greenproof.yml`, 'x');
      const p = await send('push', push(32, 'Acme/Web'));
      expect(p.body.outcome).toBe('enqueued');
      expect(await runs()).toHaveLength(1);
    });

    it('строка за установкой с deleted_at (пропущено событие deleted) перехватывается', async () => {
      await send('installation', install(41, ['Acme/Web']));
      await linkInstallation(t.pool, 41, tenant);
      await t.pool.query('UPDATE installations SET deleted_at = now() WHERE id = 41');
      await send('installation', install(42, ['Acme/Web']));
      await linkInstallation(t.pool, 42, tenant);
      expect((await t.pool.query(`SELECT installation_id FROM repos WHERE full_name='acme/web'`)).rows).toEqual([{ installation_id: '42' }]);
      // upsert со связанной установкой тоже перехватывает
      await send('installation', install(43, []));
      await t.pool.query('UPDATE installations SET tenant_id = $1 WHERE id = 43', [tenant]);
      await t.pool.query('UPDATE installations SET deleted_at = now() WHERE id = 42');
      await send('installation_repositories', { action: 'added', installation: { id: 43 }, repositories_added: [{ full_name: 'Acme/Web' }] });
      expect((await t.pool.query(`SELECT installation_id FROM repos WHERE full_name='acme/web'`)).rows).toEqual([{ installation_id: '43' }]);
    });
  });

  describe('link-installation', () => {
    it('проставляет арендатора установке и репозиториям', async () => {
      await send('installation', install(21, ['Acme/Web']));
      await linkInstallation(t.pool, 21, tenant);
      expect((await t.pool.query('SELECT tenant_id FROM installations WHERE id=21')).rows[0].tenant_id).toBe(tenant);
      expect((await t.pool.query(`SELECT tenant_id FROM repos WHERE full_name='acme/web'`)).rows[0].tenant_id).toBe(tenant);
    });

    it('сливает с ручной строкой арендатора: настройки и секреты сохраняются, дубликата нет', async () => {
      await send('installation', install(21, ['Acme/Web']));
      const manual = (await t.pool.query(
        `INSERT INTO repos (tenant_id, full_name, base_url) VALUES ($1, 'acme/web', 'https://s.test') RETURNING id`, [tenant])).rows[0].id;
      await t.pool.query(`INSERT INTO repo_secrets (repo_id, name, ciphertext, iv, tag) VALUES ($1, 's', 'x', 'y', 'z')`, [manual]);
      await linkInstallation(t.pool, 21, tenant);
      const rows = (await t.pool.query(`SELECT id, base_url, installation_id, tenant_id FROM repos WHERE full_name='acme/web'`)).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: manual, base_url: 'https://s.test', installation_id: '21', tenant_id: tenant });
      expect((await t.pool.query('SELECT count(*)::int n FROM repo_secrets WHERE repo_id=$1', [manual])).rows[0].n).toBe(1);
    });

    it('слияние с ручной строкой, привязанной к другой установке, — ошибка с именем репозитория', async () => {
      await send('installation', install(21, ['Acme/Web']));
      await send('installation', install(99, []));
      await t.pool.query(`INSERT INTO repos (tenant_id, installation_id, full_name) VALUES ($1, 99, 'acme/web')`, [tenant]);
      await expect(linkInstallation(t.pool, 21, tenant)).rejects.toThrow(/acme\/web.*99/);
      expect((await t.pool.query('SELECT tenant_id FROM installations WHERE id=21')).rows[0].tenant_id).toBeNull();
    });

    it('снятая или приостановленная установка не привязывается; счётчики linked/merged', async () => {
      await send('installation', install(21, ['Acme/A', 'Acme/B']));
      await t.pool.query(`INSERT INTO repos (tenant_id, full_name) VALUES ($1, 'acme/a')`, [tenant]);
      expect(await linkInstallation(t.pool, 21, tenant)).toEqual({ linked: 1, merged: 1 });
      await send('installation', install(22, []));
      await send('installation', { action: 'suspend', installation: { id: 22, account: { login: 'Acme' } } });
      await expect(linkInstallation(t.pool, 22, tenant)).rejects.toThrow(/приостановлена/);
      await send('installation', install(23, []));
      await send('installation', { action: 'deleted', installation: { id: 23, account: { login: 'Acme' } } });
      await expect(linkInstallation(t.pool, 23, tenant)).rejects.toThrow(/удалена/);
    });

    it('неизвестная установка/арендатор и чужая привязка отклоняются; повтор идемпотентен', async () => {
      await expect(linkInstallation(t.pool, 404, tenant)).rejects.toThrow(/установка/i);
      await send('installation', install(21, []));
      await expect(linkInstallation(t.pool, 21, '00000000-0000-4000-8000-000000000000')).rejects.toThrow(/арендатор/i);
      await linkInstallation(t.pool, 21, tenant);
      await linkInstallation(t.pool, 21, tenant);
      const other = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'o') RETURNING id`)).rows[0].id;
      await expect(linkInstallation(t.pool, 21, other)).rejects.toThrow(/уже привязана/);
    });
  });
});
