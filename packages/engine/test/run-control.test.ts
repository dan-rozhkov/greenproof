import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GreenproofConfig } from '../src/config.js';
import { runSensitivity } from '../src/pipeline/run.js';
import { runCommand } from '../src/pipeline/single-run.js';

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
  it('reset падает при повторе → остаётся harmful', async () => {
    // reset: проходит на 1-м вызове (baseline), падает на 2-м (повтор)
    const r = await run(true, false, { reset: 'c=$(cat cnt 2>/dev/null || echo 0); c=$((c+1)); echo $c > cnt; [ $c -ne 2 ]' });
    const t1 = r.tests.find((t) => t.name === 't1')!;
    expect(t1.verdict).toBe('harmful');
    expect(t1.reason).toBe('fails-in-baseline');
  });
});
