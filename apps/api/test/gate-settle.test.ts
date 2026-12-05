import { describe, expect, it } from 'vitest';
import { claim } from '../src/runs.js';
import { settleGateChecks } from '../src/gate.js';
import { startSweeper } from '../src/sweeper.js';
import { BASE_SHA, HEAD_SHA, REPO, gateYml, prEvent, useGateEnv } from './gate-helpers.js';

const TOKEN = 'w'.repeat(20);
const FILE = 'e2e/checkout.spec.ts';
const DEPLOY = 'https://pr-42.preview.example.com';

type V = 'strong' | 'catches_nothing' | 'harmful' | 'partial';
const mkTest = (name: string, verdict: V, value: number | null) => ({
  id: `checkout.spec.ts::${name}`,
  file: 'checkout.spec.ts',
  name,
  baseline: 'passed',
  verdict,
  score: { caught: value === null ? 0 : Math.round(value * 6), accidental: 0, applicable: value === null ? 0 : 6, value },
  visited: [],
});
const mkReport = (tests: ReturnType<typeof mkTest>[]) => ({
  schemaVersion: 1, catalogVersion: 'x', startedAt: 'a', finishedAt: 'b', durationMs: 1,
  config: { command: 'c', mode: 'both', base_url: DEPLOY },
  degraded: [], partial: false, sensitivity: { status: 'available' }, budget: { limitMinutes: 60, usedMinutes: 1 },
  signals: [], tests, corruptions: [], attempts: [],
  summary: { tests: tests.length, harmful: 0, catchesNothing: 0, uncaughtCorruptions: [] },
});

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
  const finishWith = (c: { run: { id: string }; attempt: number }, body: Record<string, unknown>) =>
    e.server().inject({ method: 'POST', url: `/v1/worker/runs/${c.run.id}/finish`, headers: { authorization: `Bearer ${TOKEN}` }, payload: { attempt: c.attempt, ...body } });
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
});
