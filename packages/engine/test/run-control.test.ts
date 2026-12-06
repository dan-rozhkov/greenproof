import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GreenproofConfig } from '../src/config.js';
import { runSensitivity } from '../src/pipeline/run.js';
import { junitFiles, runCommand } from '../src/pipeline/single-run.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gp-ctl-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const cfg = (over: Partial<GreenproofConfig['run']> & { command: string }): GreenproofConfig => ({
  app: { base_url: 'http://127.0.0.1:9', base_url_env: 'BASE_URL', insecure_tls: false, origins: [] },
  run: { timeout_minutes: 1, reset_timeout_sec: 120, inherit_env: false, retry_baseline_failures: false, ...over },
  env: {},
  budget: { max_corruptions_per_area: 8, max_tests_per_corruption: 10, browser_minutes: 60, workers: 1 },
  proxy: { mode: 'both' },
});

const alive = (marker: string) => {
  try {
    return execFileSync('pgrep', ['-f', marker], { encoding: 'utf8' }).trim() !== '';
  } catch {
    return false;
  }
};

const JUNIT = '<testsuites><testsuite name="s"><testcase classname="a.spec" name="t1" time="0.1"/><testcase classname="a.spec" name="t2"><skipped/></testcase></testsuite></testsuites>';

describe('runCommand', () => {
  it('читает junit по абсолютному пути', async () => {
    const junit = join(dir, 'abs', 'r.xml');
    await writeFile(join(dir, 'gen.sh'), `mkdir -p ${join(dir, 'abs')}; cat > ${junit} <<'X'\n${JUNIT}\nX\n`);
    const proxy = { port: 1, caCertPath: '/x', setActive() {}, takeLog: () => [], suppressedAborts: () => 0, idle: async () => {}, stop: async () => {} };
    const o = await runCommand({ dir, cfg: cfg({ command: 'sh gen.sh', junit }), secretValues: [] }, proxy, 'sh gen.sh', null);
    expect(o.tests?.map((t) => t.name)).toEqual(['t1', 't2']);
  });
});

describe('run.junit с * в имени файла', () => {
  const proxy = { port: 1, caCertPath: '/x', setActive() {}, takeLog: () => [], suppressedAborts: () => 0, idle: async () => {}, stop: async () => {} };
  const one = (n: string) => `<testsuites><testsuite name="s"><testcase classname="${n}.spec" name="t-${n}" time="0.1"/></testsuite></testsuites>`;

  it('читает и объединяет все совпадения; старые удаляются до запуска', async () => {
    await mkdir(join(dir, 'out'));
    await writeFile(join(dir, 'out/junit-old.xml'), one('old'));
    await writeFile(join(dir, 'gen.sh'), `test ! -e out/junit-old.xml || { echo stale; exit 3; }\ncat > out/junit-a.xml <<'X'\n${one('a')}\nX\ncat > out/junit-b.xml <<'X'\n${one('b')}\nX\n`);
    const o = await runCommand({ dir, cfg: cfg({ command: 'sh gen.sh', junit: 'out/junit-*.xml' }), secretValues: [] }, proxy, 'sh gen.sh', null);
    expect(o.exitCode).toBe(0);
    expect(o.tests?.map((t) => t.name).sort()).toEqual(['t-a', 't-b']);
  });

  it('без * поведение прежнее: один файл', async () => {
    await writeFile(join(dir, 'gen.sh'), `cat > r.xml <<'X'\n${one('a')}\nX\n`);
    const o = await runCommand({ dir, cfg: cfg({ command: 'sh gen.sh', junit: 'r.xml' }), secretValues: [] }, proxy, 'sh gen.sh', null);
    expect(o.tests?.map((t) => t.name)).toEqual(['t-a']);
  });

  it('нет совпадений: tests не задан', async () => {
    const o = await runCommand({ dir, cfg: cfg({ command: 'true', junit: 'junit-*.xml' }), secretValues: [] }, proxy, 'true', null);
    expect(o.tests).toBeUndefined();
  });
});

describe('runCommand abort', () => {
  it('прерывание до spawn: команда не запускается', async () => {
    const ac = new AbortController();
    ac.abort();
    const proxy = { port: 1, caCertPath: '/x', setActive() {}, takeLog: () => [], suppressedAborts: () => 0, idle: async () => {}, stop: async () => {} };
    await expect(runCommand({ dir, cfg: cfg({ command: 'sleep 7319' }), secretValues: [], signal: ac.signal }, proxy, 'sleep 7319', null)).rejects.toThrow('aborted');
    expect(alive('sleep 7319')).toBe(false);
  });
});

describe('runSensitivity', () => {
  it('unavailable не переименовывает baseline-skipped тесты', async () => {
    await writeFile(join(dir, 'gen.sh'), `cat > r.xml <<'X'\n${JUNIT}\nX\n`);
    const r = await runSensitivity({
      dir,
      config: cfg({ command: 'sh gen.sh', single: 'sh gen.sh', junit: 'r.xml' }),
      workDir: join(dir, 'work'),
    });
    expect(r.sensitivity.status).toBe('unavailable');
    expect(r.tests.find((t) => t.name === 't1')?.verdict).toBe('unavailable');
    expect(r.tests.find((t) => t.name === 't2')?.verdict).not.toBe('unavailable');
  });

  it('AbortSignal: убивает прогон и отклоняется', async () => {
    const ac = new AbortController();
    const p = runSensitivity({ dir, config: cfg({ command: 'sleep 7315' }), workDir: join(dir, 'work'), signal: ac.signal });
    const settled = p.then(() => 'ok', (e: Error) => e.message);
    for (let i = 0; i < 100 && !alive('sleep 7315'); i++) await new Promise((res) => setTimeout(res, 100));
    expect(alive('sleep 7315')).toBe(true);
    await new Promise((res) => setTimeout(res, 300)); // дать дочернему процессу стать лидером группы
    ac.abort();
    expect(await settled).toBe('aborted');
    await new Promise((res) => setTimeout(res, 200));
    expect(alive('sleep 7315')).toBe(false);
  });
});

const stubProxy = { port: 1, caCertPath: '/x', setActive() {}, takeLog: () => [], suppressedAborts: () => 0, idle: async () => {}, stop: async () => {} };

describe('run.inherit_env', () => {
  const KEY = 'GP_TEST_INHERIT_VAR';
  afterEach(() => { delete process.env[KEY]; delete process.env.HTTP_PROXY; });
  const out = (c: GreenproofConfig, cmd: string) => runCommand({ dir, cfg: c, secretValues: [] }, stubProxy, cmd, null).then((o) => o.output.trim());

  it('true: переменная process.env видна команде', async () => {
    process.env[KEY] = 'visible';
    expect(await out(cfg({ command: 'x', inherit_env: true }), `printf %s "$${KEY}"`)).toBe('visible');
  });
  it('false: переменная process.env не видна', async () => {
    process.env[KEY] = 'visible';
    expect(await out(cfg({ command: 'x', inherit_env: false }), `printf %s "[$${KEY}]"`)).toBe('[]');
  });
  it('cfg.env сильнее process.env', async () => {
    process.env[KEY] = 'from-process';
    const c = { ...cfg({ command: 'x', inherit_env: true }), env: { [KEY]: 'from-cfg' } };
    expect(await out(c, `printf %s "$${KEY}"`)).toBe('from-cfg');
  });
  for (const mode of ['system', 'browser'] as const) {
    it(`true: HTTP_PROXY из process.env не обходит прокси (${mode})`, async () => {
      process.env.HTTP_PROXY = 'http://evil';
      const c = { ...cfg({ command: 'x', inherit_env: true }), proxy: { mode } };
      expect(await out(c, 'printf %s "$HTTP_PROXY"')).toBe('http://127.0.0.1:1');
    });
  }
});

describe('run.reset', () => {
  let srv: Server;
  let url: string;
  beforeAll(async () => {
    srv = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => srv.close(() => r())));

  const J2 = '<testsuites><testsuite name="s"><testcase classname="a.spec" name="t1"/><testcase classname="a.spec" name="t2"/></testsuite></testsuites>';
  const setup = async (reset: string, extra: Partial<GreenproofConfig['run']> = {}) => {
    await writeFile(join(dir, 'gen.sh'), `echo run >> runs.txt\ncurl -s --noproxy '*' "$BASE_URL/api/x" >/dev/null\ncat > r.xml <<'X'\n${J2}\nX\n`);
    const c = cfg({ command: 'sh gen.sh', single: 'sh gen.sh', junit: 'r.xml', reset, ...extra });
    c.app.base_url = url;
    c.corruptions = [{ id: 'api-500', match: { method: 'GET', path: '/api/x' }, action: { fail: 500 } }];
    return runSensitivity({ dir, config: c, workDir: join(dir, 'work') });
  };
  const lines = async (f: string) => (await readFile(join(dir, f), 'utf8')).trim().split('\n').length;
  // счётчик вызовов reset в файле: падает ровно на вызове номер n
  const failAt = (n: number) => `c=$(cat cnt 2>/dev/null || echo 0); c=$((c+1)); echo $c > cnt; [ $c -ne ${n} ]`;

  it('reset запускается перед каждым запуском набора и теста', async () => {
    const r = await setup('echo x >> calls.txt');
    expect(r.sensitivity.status).toBe('available');
    expect(r.attempts.length).toBe(2);
    expect(await lines('calls.txt')).toBe(r.attempts.length + 2 + 1);
    expect(await lines('runs.txt')).toBe(await lines('calls.txt'));
  });

  it('reset: exit 1 → reset-failed (baseline)', async () => {
    const r = await setup('exit 1');
    expect(r.sensitivity).toEqual({ status: 'unavailable', reason: 'reset-failed' });
  });

  it('reset падает на вызове попытки → indeterminate / reset-failed, остальные посчитаны', async () => {
    const r = await setup(failAt(4)); // 1 baseline, 2-3 трассировка, 4 — первая попытка
    expect(r.sensitivity.status).toBe('available');
    expect(r.attempts).toHaveLength(2);
    expect(r.attempts.filter((a) => a.status === 'indeterminate' && a.reason === 'reset-failed')).toHaveLength(1);
    expect(r.attempts.filter((a) => a.status !== 'indeterminate')).toHaveLength(1);
  });

  it('reset падает на трассировке теста → indeterminate / reset-failed', async () => {
    const r = await setup(failAt(2));
    expect(r.tests.filter((t) => t.verdict === 'indeterminate' && t.reason === 'reset-failed')).toHaveLength(1);
  });

  it('reset дольше reset_timeout_sec → reset-failed', { timeout: 20_000 }, async () => {
    const r = await setup('sleep 5', { reset_timeout_sec: 1 });
    expect(r.sensitivity).toEqual({ status: 'unavailable', reason: 'reset-failed' });
  });
});

describe('run.retry_baseline_failures', () => {
  let srv: Server;
  let url: string;
  beforeAll(async () => {
    srv = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => srv.close(() => r())));

  const PASS = '<testsuites><testsuite name="s"><testcase classname="a.spec" name="t1"/><testcase classname="a.spec" name="t2"/></testsuite></testsuites>';
  const FAIL = '<testsuites><testsuite name="s"><testcase classname="a.spec" name="t1"><failure message="boom"/></testcase><testcase classname="a.spec" name="t2"/></testsuite></testsuites>';
  // always: t1 падает при каждом вызове; иначе только при первом (файл-флаг)
  const run = async (retry: boolean, always = false, extra: Partial<GreenproofConfig['run']> = {}) => {
    const script = always
      ? `curl -s --noproxy '*' "$BASE_URL/api/x" >/dev/null\ncat > r.xml <<'X'\n${FAIL}\nX\n`
      : `curl -s --noproxy '*' "$BASE_URL/api/x" >/dev/null\nif [ -f flag ]; then cat > r.xml <<'X'\n${PASS}\nX\nelse touch flag; cat > r.xml <<'X'\n${FAIL}\nX\nfi\n`;
    await writeFile(join(dir, 'gen.sh'), script);
    const c = cfg({ command: 'sh gen.sh', single: 'sh gen.sh', junit: 'r.xml', retry_baseline_failures: retry, ...extra });
    c.app.base_url = url;
    c.corruptions = [{ id: 'api-500', match: { method: 'GET', path: '/api/x' }, action: { fail: 500 } }];
    return runSensitivity({ dir, config: c, workDir: join(dir, 'work') });
  };

  it('упал в baseline, прошёл при повторе → passed, passed-on-retry, без harmful', async () => {
    const r = await run(true);
    const t1 = r.tests.find((t) => t.name === 't1')!;
    expect(t1.baseline).toBe('passed');
    expect(t1.reason).toBe('passed-on-retry');
    expect(t1.verdict).not.toBe('harmful');
    expect(r.summary.harmful).toBe(0);
  });
  it('retry_baseline_failures: false → harmful', async () => {
    const r = await run(false);
    const t1 = r.tests.find((t) => t.name === 't1')!;
    expect(t1.verdict).toBe('harmful');
    expect(t1.reason).toBe('fails-in-baseline');
  });
  it('падает всегда → harmful / fails-in-baseline', async () => {
    const r = await run(true, true);
    const t1 = r.tests.find((t) => t.name === 't1')!;
    expect(t1.baseline).toBe('failed');
    expect(t1.verdict).toBe('harmful');
    expect(t1.reason).toBe('fails-in-baseline');
  });
  it('хостед-умолчания (inherit_env: false, retry: false, origins: []) на loopback: окружение скрыто, упавший harmful без повтора', async () => {
    process.env.GP_HOSTED_PROBE = 'visible';
    try {
      await writeFile(join(dir, 'gen.sh'), `echo run >> runs.txt\necho "[$GP_HOSTED_PROBE]" > env.txt\ncurl -s --noproxy '*' "$BASE_URL/api/x" >/dev/null\ncat > r.xml <<'X'\n${FAIL}\nX\n`);
      const exec = async (over: Partial<GreenproofConfig['run']>) => {
        await rm(join(dir, 'runs.txt'), { force: true });
        const c = cfg({ command: 'sh gen.sh', single: 'sh gen.sh', junit: 'r.xml', ...over });
        c.app.base_url = url;
        c.app.origins = [];
        c.corruptions = [{ id: 'api-500', match: { method: 'GET', path: '/api/x' }, action: { fail: 500 } }];
        const r = await runSensitivity({ dir, config: c, workDir: join(dir, 'work') });
        return { r, runs: (await readFile(join(dir, 'runs.txt'), 'utf8')).trim().split('\n').length };
      };
      const hosted = await exec({ inherit_env: false, retry_baseline_failures: false });
      expect((await readFile(join(dir, 'env.txt'), 'utf8')).trim()).toBe('[]');
      const t1 = hosted.r.tests.find((t) => t.name === 't1')!;
      expect(t1.verdict).toBe('harmful');
      expect(t1.reason).toBe('fails-in-baseline');
      expect(t1.baseline).toBe('failed');
      expect(hosted.r.degraded).not.toContain('loopback-third-party');
      // тот же набор с повтором и inherit_env: на один запуск больше и окружение видно
      const local = await exec({ inherit_env: true, retry_baseline_failures: true });
      expect(local.runs).toBe(hosted.runs + 1);
      expect((await readFile(join(dir, 'env.txt'), 'utf8')).trim()).toBe('[visible]');
    } finally {
      delete process.env.GP_HOSTED_PROBE;
    }
  });
  it('все упали в baseline, все прошли при повторе → нет stand-suspect', async () => {
    const ALLFAIL = '<testsuites><testsuite name="s"><testcase classname="a.spec" name="t1"><failure message="boom"/></testcase><testcase classname="a.spec" name="t2"><failure message="boom"/></testcase></testsuite></testsuites>';
    await writeFile(join(dir, 'gen.sh'), `curl -s --noproxy '*' "$BASE_URL/api/x" >/dev/null\nif [ -f flag ]; then cat > r.xml <<'X'\n${PASS}\nX\nelse touch flag; cat > r.xml <<'X'\n${ALLFAIL}\nX\nfi\n`);
    const c = cfg({ command: 'sh gen.sh', single: 'sh gen.sh', junit: 'r.xml', retry_baseline_failures: true });
    c.app.base_url = url;
    c.corruptions = [{ id: 'api-500', match: { method: 'GET', path: '/api/x' }, action: { fail: 500 } }];
    const r = await runSensitivity({ dir, config: c, workDir: join(dir, 'work') });
    expect(r.tests.every((t) => t.reason === 'passed-on-retry' || t.baseline === 'passed')).toBe(true);
    expect(r.degraded).not.toContain('stand-suspect');
  });
  it('reset падает при повторе → остаётся harmful', async () => {
    // reset: проходит на 1-м вызове (baseline), падает на 2-м (повтор)
    const r = await run(true, false, { reset: 'c=$(cat cnt 2>/dev/null || echo 0); c=$((c+1)); echo $c > cnt; [ $c -ne 2 ]' });
    const t1 = r.tests.find((t) => t.name === 't1')!;
    expect(t1.verdict).toBe('harmful');
    expect(t1.reason).toBe('fails-in-baseline');
  });
});

describe('мягкая остановка и оценка', () => {
  let srv: Server;
  let url: string;
  beforeAll(async () => {
    srv = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => srv.close(() => r())));

  const J2 = '<testsuites><testsuite name="s"><testcase classname="a.spec" name="t1"/><testcase classname="a.spec" name="t2"/></testsuite></testsuites>';
  // каждый запуск дописывает строку в runs.txt и держится ~0.6 с: тест успевает отправить stop «во время» запуска
  const setup = async (extra: { stop?: AbortSignal; onEstimate?: Parameters<typeof runSensitivity>[0]['onEstimate']; minutes?: number } = {}) => {
    await writeFile(join(dir, 'gen.sh'), `echo run >> runs.txt\ncurl -s --noproxy '*' "$BASE_URL/api/x" >/dev/null\nsleep 0.6\ncat > r.xml <<'X'\n${J2}\nX\n`);
    const c = cfg({ command: 'sh gen.sh', single: 'sh gen.sh', junit: 'r.xml' });
    c.app.base_url = url;
    if (extra.minutes !== undefined) c.budget.browser_minutes = extra.minutes;
    c.corruptions = [{ id: 'api-500', match: { method: 'GET', path: '/api/x' }, action: { fail: 500 } }];
    return runSensitivity({
      dir, config: c, workDir: join(dir, 'work'),
      ...(extra.stop ? { stop: extra.stop } : {}),
      ...(extra.onEstimate ? { onEstimate: extra.onEstimate } : {}),
    });
  };
  const runsCount = async () => { try { return (await readFile(join(dir, 'runs.txt'), 'utf8')).trim().split('\n').length; } catch { return 0; } };
  const abortWhenRuns = (ac: AbortController, n: number) => {
    void (async () => { for (let i = 0; i < 400 && (await runsCount()) < n; i++) await new Promise((r) => setTimeout(r, 25)); ac.abort(); })();
  };

  it('onEstimate: число пар, средняя длительность, итог', async () => {
    const seen: { pairs: number; perPairMs: number; totalMs: number }[] = [];
    const r = await setup({ onEstimate: async (e) => { seen.push(e); } });
    expect(r.partial).toBe(false);
    expect(r.partial_reason).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.pairs).toBe(2);
    expect(seen[0]!.perPairMs).toBeGreaterThan(500);
    expect(seen[0]!.totalMs).toBeCloseTo(2 * seen[0]!.perPairMs, 0);
  });

  it('stop из onEstimate: серия не стартует, пары skipped_budget, partial_reason stopped_by_user', async () => {
    const ac = new AbortController();
    const r = await setup({ stop: ac.signal, onEstimate: async () => { ac.abort(); } });
    expect(r.sensitivity.status).toBe('available');
    expect(r.partial).toBe(true);
    expect(r.partial_reason).toBe('stopped_by_user');
    expect(r.attempts).toHaveLength(2);
    expect(r.attempts.every((a) => a.status === 'skipped_budget')).toBe(true);
    expect(await runsCount()).toBe(3); // baseline + 2 трассировки
  });

  it('stop во время серии: текущая попытка доиграна, остальные skipped_budget', async () => {
    const ac = new AbortController();
    abortWhenRuns(ac, 4); // 1 baseline, 2-3 трассировка, 4 — первая попытка
    const r = await setup({ stop: ac.signal });
    expect(r.partial_reason).toBe('stopped_by_user');
    expect(r.attempts).toHaveLength(2);
    expect(r.attempts.filter((a) => a.status === 'skipped_budget')).toHaveLength(1);
    expect(r.attempts.filter((a) => a.status !== 'skipped_budget')).toHaveLength(1);
    expect(await runsCount()).toBe(4);
  });

  it('stop во время трассировки: нетрассированные → indeterminate / stopped_by_user', async () => {
    const ac = new AbortController();
    abortWhenRuns(ac, 2); // baseline + первая трассировка
    const r = await setup({ stop: ac.signal });
    expect(r.partial_reason).toBe('stopped_by_user');
    expect(r.partial).toBe(true);
    const t1 = r.tests.find((t) => t.name === 't1')!;
    const t2 = r.tests.find((t) => t.name === 't2')!;
    expect(t1.reason).not.toBe('stopped_by_user');
    expect(t2.verdict).toBe('indeterminate');
    expect(t2.reason).toBe('stopped_by_user');
    expect(await runsCount()).toBe(2);
  });

  it('stop до конца baseline трактуется как signal: reject aborted, запуск убит', async () => {
    const ac = new AbortController();
    abortWhenRuns(ac, 1);
    await expect(setup({ stop: ac.signal })).rejects.toThrow('aborted');
  });

  it('бюджет кончился: partial_reason budget', async () => {
    const r = await setup({ minutes: 0.001 });
    expect(r.partial).toBe(true);
    expect(r.partial_reason).toBe('budget');
  });
});

describe('onEstimate после остановки', () => {
  it('stop во время трассировки: onEstimate не вызывается', async () => {
    const srv = createServer((_q, res) => { res.setHeader('content-type', 'application/json'); res.end('{}'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const J2 = '<testsuites><testsuite name="s"><testcase classname="a.spec" name="t1"/><testcase classname="a.spec" name="t2"/></testsuite></testsuites>';
      await writeFile(join(dir, 'gen.sh'), `echo run >> runs.txt\ncurl -s --noproxy '*' "$BASE_URL/api/x" >/dev/null\nsleep 0.6\ncat > r.xml <<'X'\n${J2}\nX\n`);
      const c = cfg({ command: 'sh gen.sh', single: 'sh gen.sh', junit: 'r.xml' });
      c.app.base_url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      c.corruptions = [{ id: 'api-500', match: { method: 'GET', path: '/api/x' }, action: { fail: 500 } }];
      const ac = new AbortController();
      void (async () => { for (let i = 0; i < 400; i++) { try { if ((await readFile(join(dir, 'runs.txt'), 'utf8')).trim().split('\n').length >= 2) break; } catch { /* ещё нет */ } await new Promise((r) => setTimeout(r, 25)); } ac.abort(); })();
      let called = 0;
      const r = await runSensitivity({ dir, config: c, workDir: join(dir, 'work'), stop: ac.signal, onEstimate: async () => { called++; } });
      expect(called).toBe(0);
      expect(r.partial_reason).toBe('stopped_by_user');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe('junitFiles', () => {
  it('шаблон совпадает с каталогом и обёрткой Playwright → только обычные файлы, обёртка цела', async () => {
    const d = await mkdtemp(join(tmpdir(), 'gp-junit-'));
    try {
      await mkdir(join(d, '.greenproof'));
      await writeFile(join(d, '.greenproof', 'playwright.config.ts'), 'export default {};');
      await writeFile(join(d, '.greenproof', 'a.xml'), '<x/>');
      await mkdir(join(d, '.greenproof', 'sub.xml'));
      const files = await junitFiles(join(d, '.greenproof', '*'), d);
      expect(files).toEqual([join(d, '.greenproof', 'a.xml')]);
      expect(await junitFiles(join(d, '.greenproof', 'sub.xml'), d)).toEqual([]);
      expect(await junitFiles(join(d, '.greenproof', 'playwright.config.ts'), d)).toEqual([]);
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });
});
