import { describe, expect, it } from 'vitest';
import { claim } from '../src/runs.js';
import { expireGateChecks } from '../src/gate.js';
import { startSweeper } from '../src/sweeper.js';
import { HEAD_SHA, REPO, gateYml, prEvent, useGateEnv } from './gate-helpers.js';

const TOKEN = 'w'.repeat(20);
const SHA2 = 'd'.repeat(40);

const deployEvent = (over: { sha?: string; state?: string; env?: string; url?: string | null } = {}) => ({
  action: 'created',
  deployment_status: { state: over.state ?? 'success', ...(over.url === null ? {} : { environment_url: over.url ?? 'https://pr-42.preview.example.com' }) },
  deployment: { sha: over.sha ?? HEAD_SHA, environment: over.env ?? 'Preview' },
  repository: { full_name: REPO },
  installation: { id: 11 },
});

describe('deployment_status и постановка прогона', () => {
  const e = useGateEnv({ GREENPROOF_WORKER_TOKEN: TOKEN });
  const runs = async () => (await e.t.pool.query('SELECT * FROM runs ORDER BY created_at')).rows;

  it('success с environment_url: прогон queued с base_url_override и target_files, check in_progress; claim отдаёт URL деплоя', async () => {
    e.setPr(['e2e/checkout.spec.ts']);
    await e.send('pull_request', prEvent());
    const r = await e.send('deployment_status', deployEvent());
    expect(r.outcome).toBe('gate_queued');
    const rows = await runs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'queued', base_url_override: 'https://pr-42.preview.example.com', target_files: ['e2e/checkout.spec.ts'], pr_number: 42, commit_sha: HEAD_SHA, source: 'hosted' });
    const check = (await e.checks())[0]!;
    expect(check).toMatchObject({ state: 'queued', run_id: rows[0]!.id });
    expect(e.gh.checkRuns[0]!.current.status).toBe('in_progress');

    const c = await claim(e.t.pool, { leaseSec: 60 });
    expect(c!.baseUrl).toBe('https://pr-42.preview.example.com');
    expect(c!.targetFiles).toEqual(['e2e/checkout.spec.ts']);
    expect((await e.checks())[0]!.state).toBe('running');
  });

  it('POST /v1/worker/claim отдаёт target_files и base_url деплоя', async () => {
    e.setPr(['a.spec.ts']);
    await e.send('pull_request', prEvent());
    await e.send('deployment_status', deployEvent());
    const res = await e.server().inject({ method: 'POST', url: '/v1/worker/claim', headers: { authorization: `Bearer ${TOKEN}` }, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ base_url: 'https://pr-42.preview.example.com', target_files: ['a.spec.ts'], commit_sha: HEAD_SHA });
  });

  it('обычный push-прогон: target_files = null, base_url репозитория', async () => {
    e.gh.files.set(`${REPO}@${'c'.repeat(40)}:greenproof.yml`, gateYml());
    await e.send('push', { ref: 'refs/heads/main', after: 'c'.repeat(40), repository: { full_name: REPO, default_branch: 'main' }, installation: { id: 11 } });
    const c = await claim(e.t.pool, { leaseSec: 60 });
    expect(c!.targetFiles).toBeNull();
    expect(c!.baseUrl).toBe('https://stand.example.com');
  });

  it('окружение production при environment: /preview/i — игнор; Preview – web — ставит', async () => {
    e.setPr(['a.spec.ts'], { yml: gateYml('{ environment: "/preview/i" }') });
    await e.send('pull_request', prEvent());
    expect((await e.send('deployment_status', deployEvent({ env: 'production' }))).outcome).toBe('gate_ignored');
    expect(await runs()).toHaveLength(0);
    expect((await e.send('deployment_status', deployEvent({ env: 'Preview – web' }))).outcome).toBe('gate_queued');
    expect(await runs()).toHaveLength(1);
  });

  it('state pending, нет environment_url, чужой sha, не http-адрес — игнор', async () => {
    e.setPr(['a.spec.ts']);
    await e.send('pull_request', prEvent());
    for (const ev of [deployEvent({ state: 'pending' }), deployEvent({ url: null }), deployEvent({ sha: SHA2 }), deployEvent({ url: 'file:///etc/passwd' })]) {
      expect((await e.send('deployment_status', ev)).outcome).toBe('gate_ignored');
    }
    expect(await runs()).toHaveLength(0);
    expect((await e.checks())[0]!.state).toBe('waiting_deploy');
  });

  it('тот же success дважды (в том числе параллельно) — ровно один прогон', async () => {
    e.setPr(['a.spec.ts']);
    await e.send('pull_request', prEvent());
    await Promise.all([e.send('deployment_status', deployEvent()), e.send('deployment_status', deployEvent())]);
    await e.send('deployment_status', deployEvent());
    expect(await runs()).toHaveLength(1);
  });

  it('stand: base_url — прогон ставится при pull_request, base_url из репозитория', async () => {
    e.setPr(['a.spec.ts'], { yml: gateYml('{ stand: base_url }') });
    const r = await e.send('pull_request', prEvent());
    expect(r.outcome).toBe('gate_queued');
    const rows = await runs();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.base_url_override).toBeNull();
    expect(rows[0]!.target_files).toEqual(['a.spec.ts']);
    const c = await claim(e.t.pool, { leaseSec: 60 });
    expect(c!.baseUrl).toBe('https://stand.example.com');
    // deployment_status для такой проверки ничего не ставит
    expect((await e.send('deployment_status', deployEvent())).outcome).toBe('gate_ignored');
    expect(await runs()).toHaveLength(1);
  });

  it('деплой был до открытия PR (или PR из черновика): pull_request находит успешный деплой и ставит прогон', async () => {
    e.setPr(['a.spec.ts'], { yml: gateYml('{ environment: "/preview/i" }') });
    e.gh.deployments.set(`${REPO}@${HEAD_SHA}`, [
      { environment: 'production', url: 'https://prod.example.com' },
      { environment: 'Preview', url: 'https://early.preview.example.com' },
    ]);
    const r = await e.send('pull_request', prEvent());
    expect(r.outcome).toBe('gate_queued');
    const rows = await runs();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.base_url_override).toBe('https://early.preview.example.com');
  });

  it('нет подходящего прежнего деплоя: проверка ждёт', async () => {
    e.setPr(['a.spec.ts']);
    e.gh.deployments.set(`${REPO}@${HEAD_SHA}`, []);
    expect((await e.send('pull_request', prEvent())).outcome).toBe('gate_waiting');
    expect(await runs()).toHaveLength(0);
  });

  it('второй synchronize: старая проверка neutral «устарело», её queued-прогон failed/superseded', async () => {
    e.setPr(['a.spec.ts']);
    await e.send('pull_request', prEvent());
    await e.send('deployment_status', deployEvent());
    await e.send('pull_request', prEvent({ action: 'synchronize', head: SHA2 }));
    const checks = await e.checks();
    expect(checks.map((c) => c.state)).toEqual(['superseded', 'waiting_deploy']);
    const old = e.gh.checkRuns[0]!;
    expect(old.current).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(old.current.output!.title).toContain('Устарело');
    expect((await runs())[0]).toMatchObject({ status: 'failed', error_code: 'superseded' });
    // деплой старого sha уже ничего не ставит
    expect((await e.send('deployment_status', deployEvent())).outcome).toBe('gate_ignored');
  });

  it('finish старого running-прогона после synchronize — 409, новая проверка не затронута', async () => {
    e.setPr(['a.spec.ts']);
    await e.send('pull_request', prEvent());
    await e.send('deployment_status', deployEvent());
    const c = await claim(e.t.pool, { leaseSec: 60 });
    await e.send('pull_request', prEvent({ action: 'synchronize', head: SHA2 }));
    const res = await e.server().inject({
      method: 'POST',
      url: `/v1/worker/runs/${c!.run.id}/finish`,
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { attempt: c!.attempt, error: { code: 'x', message: 'y' } },
    });
    expect(res.statusCode).toBe(409);
    const checks = await e.checks();
    expect(checks[1]).toMatchObject({ head_sha: SHA2, state: 'waiting_deploy', conclusion: null });
    expect(e.gh.checkRuns[1]!.current.status).toBe('queued');
  });

  it('expireGateChecks: ожидание старше wait_minutes → neutral «нет preview-деплоя за 30 минут»', async () => {
    e.setPr(['a.spec.ts']);
    await e.send('pull_request', prEvent());
    expect(await expireGateChecks({ db: e.t.pool, config: e.config, github: e.gh })).toBe(0);
    await e.t.pool.query(`UPDATE gate_checks SET created_at = now() - interval '31 minutes'`);
    expect(await expireGateChecks({ db: e.t.pool, config: e.config, github: e.gh })).toBe(1);
    expect((await e.checks())[0]).toMatchObject({ state: 'expired', conclusion: 'neutral' });
    expect(e.gh.checkRuns[0]!.current).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(e.gh.checkRuns[0]!.current.output!.title).toBe('Нет preview-деплоя за 30 минут');
    expect(await expireGateChecks({ db: e.t.pool, config: e.config, github: e.gh })).toBe(0);
  });

  it('tick() sweeper вызывает шаг expireGateChecks', async () => {
    e.setPr(['a.spec.ts']);
    await e.send('pull_request', prEvent());
    await e.t.pool.query(`UPDATE gate_checks SET created_at = now() - interval '31 minutes'`);
    const sw = startSweeper({ db: e.t.pool, config: e.config, github: e.gh }, { intervalSec: 3600 });
    await sw.tick();
    await sw.stop();
    expect((await e.checks())[0]!.state).toBe('expired');
  });
});
