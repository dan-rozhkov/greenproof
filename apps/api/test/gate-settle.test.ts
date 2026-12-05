import { describe, expect, it } from 'vitest';
import { claim } from '../src/runs.js';
import { MAX_SETTLE_ATTEMPTS, gateIdle, markInProgress, settleGateChecks } from '../src/gate.js';
import { GitHubAccessError, GitHubPermissionError } from '../src/github/app.js';
import { startSweeper } from '../src/sweeper.js';
import { BASE_SHA, HEAD_SHA, REPO, mkReport, mkTest, prEvent, useGateEnv } from './gate-helpers.js';

const TOKEN = 'w'.repeat(20);
const FILE = 'e2e/checkout.spec.ts';
const DEPLOY = 'https://pr-42.preview.example.com';

describe('итог прогона → check run', () => {
  const e = useGateEnv({ GREENPROOF_WORKER_TOKEN: TOKEN });

  /** PR → деплой → claim; возвращает данные захваченного прогона. */
  async function start(opts: { private?: boolean } = {}) {
    e.setPr([FILE]);
    await e.send('pull_request', prEvent({ private: opts.private ?? true }));
    await e.send('deployment_status', {
      deployment_status: { state: 'success', environment_url: DEPLOY },
      deployment: { sha: HEAD_SHA, environment: 'Preview' },
      repository: { full_name: REPO },
      installation: { id: 11 },
    });
    const c = (await claim(e.t.pool, { leaseSec: 60 }))!;
    return c;
  }
  // закрытие проверки идёт в фоне (ответ воркеру его не ждёт): дожидаемся его перед проверкой check run
  const finishWith = async (c: { run: { id: string }; attempt: number }, body: Record<string, unknown>) => {
    const r = await e.server().inject({ method: 'POST', url: `/v1/worker/runs/${c.run.id}/finish`, headers: { authorization: `Bearer ${TOKEN}` }, payload: { attempt: c.attempt, ...body } });
    await gateIdle();
    return r;
  };
  const cr = () => e.gh.checkRuns[0]!;

  it('новый catches_nothing → completed/failure, в summary тест и вердикт', async () => {
    const c = await start();
    const r = await finishWith(c, { report: mkReport([mkTest('url only', 'catches_nothing', 0)]) });
    expect(r.statusCode).toBe(200);
    expect(cr().current).toMatchObject({ status: 'completed', conclusion: 'failure' });
    expect(cr().current.output!.title).toBe('1 из 1 новых тестов ничего не ловят');
    expect(cr().current.output!.summary).toContain('url only');
    expect(cr().current.output!.summary).toContain('ничего не ловит');
    expect((await e.checks())[0]).toMatchObject({ state: 'done', conclusion: 'failure' });
  });

  it('сильный тест → success', async () => {
    const c = await start();
    await finishWith(c, { report: mkReport([mkTest('shows plan', 'strong', 1)]) });
    expect(cr().current).toMatchObject({ status: 'completed', conclusion: 'success' });
  });

  it('инфраструктурный failed (stand_unavailable) → neutral, не failure', async () => {
    const c = await start();
    await finishWith(c, { error: { code: 'stand_unavailable', message: 'Стенд недоступен' } });
    expect(cr().current).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(cr().current.output!.title).toContain('stand_unavailable');
  });

  it('worker_lost без finish: после requeueExpired и tick() sweeper проверка закрыта neutral', async () => {
    await start();
    await e.t.pool.query(`UPDATE runs SET lease_until = now() - interval '1 minute', attempts = 2`);
    const sw = startSweeper({ db: e.t.pool, config: e.config, github: e.gh }, { intervalSec: 3600 });
    await sw.tick();
    await sw.stop();
    expect((await e.t.pool.query('SELECT status, error_code FROM runs')).rows[0]).toMatchObject({ status: 'failed', error_code: 'worker_lost' });
    expect(cr().current).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(cr().current.output!.title).toContain('worker_lost');
    expect((await e.checks())[0]!.state).toBe('done');
  });

  it('приватный репозиторий → details_url есть; публичный → нет', async () => {
    let c = await start({ private: true });
    await finishWith(c, { report: mkReport([mkTest('a', 'strong', 1)]) });
    const run = (await e.t.pool.query('SELECT id, share_token FROM runs')).rows[0];
    expect(cr().current.detailsUrl).toBe(`https://gp.example.com/r/${run.id}/${run.share_token}`);

    await e.t.pool.query('DELETE FROM gate_checks; DELETE FROM runs');
    e.gh.checkRuns.length = 0;
    c = await start({ private: false });
    await finishWith(c, { report: mkReport([mkTest('a', 'strong', 1)]) });
    expect(cr().current.detailsUrl).toBeUndefined();
    expect(cr().current.conclusion).toBe('success');
  });

  it('«был до PR»: база содержит заголовок → success; файла в базе нет → тест новый → failure', async () => {
    e.gh.files.set(`${REPO}@${BASE_SHA}:${FILE}`, "test('url only', async () => {})");
    let c = await start();
    await finishWith(c, { report: mkReport([mkTest('url only', 'catches_nothing', 0)]) });
    expect(cr().current.conclusion).toBe('success');
    expect(cr().current.output!.summary).toContain('был до PR');
    expect(e.gh.getFileCalls).toContain(`${REPO}@${BASE_SHA}:${FILE}`);

    await e.t.pool.query('DELETE FROM gate_checks; DELETE FROM runs');
    e.gh.checkRuns.length = 0;
    e.gh.files.delete(`${REPO}@${BASE_SHA}:${FILE}`);
    c = await start();
    await finishWith(c, { report: mkReport([mkTest('url only', 'catches_nothing', 0)]) });
    expect(cr().current.conclusion).toBe('failure');
  });

  it('значение секрета из error_message и журнала не попадает ни в одно тело запроса к GitHub', async () => {
    const c = await start();
    await finishWith(c, { error: { code: 'runner_failed', message: 'упал: S3CRET-VALUE-123' }, log: 'лог с S3CRET-VALUE-123' });
    expect(e.gh.bodies.length).toBeGreaterThan(0);
    for (const b of e.gh.bodies) expect(b).not.toContain('S3CRET-VALUE-123');
    expect(cr().current.conclusion).toBe('neutral');
  });

  it('повторный settleGateChecks не обновляет check второй раз', async () => {
    const c = await start();
    await finishWith(c, { report: mkReport([mkTest('a', 'strong', 1)]) });
    const n = cr().history.length;
    expect(await settleGateChecks({ db: e.t.pool, config: e.config, github: e.gh })).toBe(0);
    expect(cr().history).toHaveLength(n);
  });

  it('отчёт superseded-проверки не применяется', async () => {
    const c = await start();
    await e.send('pull_request', prEvent({ action: 'synchronize', head: 'd'.repeat(40) }));
    const before = cr().history.length;
    // воркер старого прогона всё же закончил (результат отброшен: 409), но и sweeper не должен трогать старую проверку
    expect((await finishWith(c, { report: mkReport([mkTest('url only', 'catches_nothing', 0)]) })).statusCode).toBe(409);
    expect(await settleGateChecks({ db: e.t.pool, config: e.config, github: e.gh })).toBe(0);
    expect(cr().history).toHaveLength(before);
    expect(cr().current.output!.title).toContain('Устарело');
    expect((await e.checks())[0]!.state).toBe('superseded');
  });

  it('сбой GitHub при закрытии: проверка возвращается в работу и закрывается при повторе', async () => {
    const c = await start();
    const orig = e.gh.updateCheckRun.bind(e.gh);
    let fail = true;
    e.gh.updateCheckRun = async (...a) => { if (fail) throw new Error('сеть'); return orig(...a); };
    await finishWith(c, { report: mkReport([mkTest('a', 'strong', 1)]) });
    expect((await e.checks())[0]!.state).toBe('running');
    fail = false;
    expect(await settleGateChecks({ db: e.t.pool, config: e.config, github: e.gh })).toBe(1);
    expect(cr().current.conclusion).toBe('success');
  });

  it('ответ воркеру не ждёт GitHub: finish отвечает, пока обновление check run ещё висит', async () => {
    const c = await start();
    const orig = e.gh.updateCheckRun.bind(e.gh);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    e.gh.updateCheckRun = async (...a) => { await gate; return orig(...a); };
    const r = await e.server().inject({ method: 'POST', url: `/v1/worker/runs/${c.run.id}/finish`, headers: { authorization: `Bearer ${TOKEN}` }, payload: { attempt: c.attempt, report: mkReport([mkTest('a', 'strong', 1)]) } });
    expect(r.statusCode).toBe(200);
    expect(cr().current.status).toBe('in_progress');
    release();
    await gateIdle();
    expect(cr().current).toMatchObject({ status: 'completed', conclusion: 'success' });
  });

  describe('окончательные сбои закрытия не повторяются бесконечно', () => {
    const warns: string[] = [];
    const log = { warn: (m: string) => void warns.push(m) };
    const settle = () => settleGateChecks({ db: e.t.pool, config: e.config, github: e.gh }, undefined, log);

    it('репозиторий отвязан от установки → state done, conclusion unknown, повтора нет', async () => {
      const c = await start();
      await e.t.pool.query('UPDATE repos SET installation_id = NULL');
      await finishWith(c, { report: mkReport([mkTest('a', 'strong', 1)]) });
      expect((await e.checks())[0]).toMatchObject({ state: 'done', conclusion: 'unknown' });
      const n = cr().history.length;
      expect(await settle()).toBe(0);
      expect(cr().history).toHaveLength(n);
    });

    it('доступ отозван (GitHubAccessError) и нет прав (404 → GitHubPermissionError) — терминально', async () => {
      for (const err of [GitHubAccessError.revoked('acme/web'), new GitHubPermissionError('обновления проверки')]) {
        await e.t.pool.query('DELETE FROM gate_checks; DELETE FROM runs');
        e.gh.checkRuns.length = 0;
        const c = await start();
        const orig = e.gh.updateCheckRun.bind(e.gh);
        let calls = 0;
        e.gh.updateCheckRun = async (...a) => { if (a[3].status === 'completed') { calls++; throw err; } return orig(...a); };
        await finishWith(c, { report: mkReport([mkTest('a', 'strong', 1)]) });
        expect((await e.checks())[0]).toMatchObject({ state: 'done', conclusion: 'unknown' });
        await settle();
        expect(calls).toBe(1);
        e.gh.updateCheckRun = orig;
      }
    });

    it(`прочие сбои — до ${MAX_SETTLE_ATTEMPTS} попыток, затем окончательно`, async () => {
      const c = await start();
      const orig = e.gh.updateCheckRun.bind(e.gh);
      let calls = 0;
      e.gh.updateCheckRun = async (...a) => { if (a[3].status === 'completed') { calls++; throw new Error('сеть'); } return orig(...a); };
      await finishWith(c, { report: mkReport([mkTest('a', 'strong', 1)]) });
      for (let i = 1; i < MAX_SETTLE_ATTEMPTS + 3; i++) await settle();
      expect(calls).toBe(MAX_SETTLE_ATTEMPTS);
      expect((await e.checks())[0]).toMatchObject({ state: 'done', conclusion: 'unknown', attempts: MAX_SETTLE_ATTEMPTS });
    });
  });

  it('поздний in_progress не перетирает закрытую проверку', async () => {
    const c = await start();
    await finishWith(c, { report: mkReport([mkTest('a', 'strong', 1)]) });
    expect(cr().current.status).toBe('completed');
    const row = (await e.checks())[0] as never;
    await markInProgress({ db: e.t.pool, config: e.config, github: e.gh }, row);
    expect(cr().current).toMatchObject({ status: 'completed', conclusion: 'success' });
    expect(cr().history.map((h) => h.status)).toEqual(['queued', 'in_progress', 'completed']);
  });
});
