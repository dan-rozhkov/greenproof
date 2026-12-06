import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GreenproofConfig } from '../src/config.js';
import { runSensitivity } from '../src/pipeline/run.js';
import { runCommand } from '../src/pipeline/single-run.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gp-ctl-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const cfg = (over: Partial<GreenproofConfig['run']> & { command: string }): GreenproofConfig => ({
  app: { base_url: 'http://127.0.0.1:9', base_url_env: 'BASE_URL', insecure_tls: false, origins: [] },
  run: { timeout_minutes: 1, ...over },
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
