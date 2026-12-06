import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { GreenproofConfig } from '../src/config.js';
import type { TestCase } from '../src/ids.js';
import { buildEnv, maskedSecrets } from '../src/runner/env.js';
import { execCommand, killAllActive } from '../src/runner/exec.js';
import { defaultSingleTemplate, renderSingleCommand } from '../src/runner/single.js';

function alive(marker: string): boolean {
  try {
    return execFileSync('pgrep', ['-f', marker], { encoding: 'utf8' }).trim() !== '';
  } catch {
    return false;
  }
}

describe('execCommand: inheritEnv и секреты', () => {
  it('inheritEnv не отдаёт GREENPROOF_* из process.env, остальное наследует', async () => {
    vi.stubEnv('GREENPROOF_TOKEN', 'tok-123');
    vi.stubEnv('GREENPROOF_LLM_API_KEY', 'llm-456');
    vi.stubEnv('MY_DB_URL', 'db://x');
    try {
      const r = await execCommand('echo "[$GREENPROOF_TOKEN][$GREENPROOF_LLM_API_KEY][$MY_DB_URL]"', { cwd: process.cwd(), env: {}, timeoutMs: 5000, secrets: [], inheritEnv: true });
      expect(r.output.trim()).toBe('[][][db://x]');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('значения GREENPROOF_TOKEN и ключа LLM маскируются в выводе', async () => {
    vi.stubEnv('GREENPROOF_TOKEN', 'tok-123');
    vi.stubEnv('GREENPROOF_LLM_API_KEY', 'llm-456');
    try {
      expect(maskedSecrets()).toEqual(expect.arrayContaining(['tok-123', 'llm-456']));
      const r = await execCommand('echo tok-123 llm-456', { cwd: process.cwd(), env: {}, timeoutMs: 5000, secrets: maskedSecrets() });
      expect(r.output.trim()).toBe('*** ***');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('execCommand', () => {
  it('убивает всё дерево по таймауту', async () => {
    const t0 = Date.now();
    const r = await execCommand("sh -c 'sleep 7311 & sleep 7311'", { cwd: process.cwd(), env: {}, timeoutMs: 1000, secrets: [] });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(4000);
    await new Promise((res) => setTimeout(res, 200));
    expect(alive('sleep 7311')).toBe(false);
  });

  it('таймаут после выхода процесса не помечает прогон как timedOut', async () => {
    const r = await execCommand("sh -c 'sleep 7313 & echo hi'", { cwd: process.cwd(), env: {}, timeoutMs: 500, secrets: [] });
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
  });

  it('killAllActive убивает активные группы процессов', async () => {
    const p = execCommand("sh -c 'sleep 7314 & sleep 7314'", { cwd: process.cwd(), env: {}, timeoutMs: 60_000, secrets: [] });
    for (let i = 0; i < 100 && !alive('sleep 7314'); i++) await new Promise((res) => setTimeout(res, 100));
    expect(alive('sleep 7314')).toBe(true);
    killAllActive();
    const r = await p;
    expect(r.timedOut).toBe(false);
    await new Promise((res) => setTimeout(res, 200));
    expect(alive('sleep 7314')).toBe(false);
  });

  it('уже прерванный signal: команда не остаётся запущенной', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await execCommand('sleep 7318', { cwd: process.cwd(), env: {}, timeoutMs: 60_000, secrets: [], signal: ac.signal });
    expect(r.timedOut).toBe(false);
    await new Promise((res) => setTimeout(res, 200));
    expect(alive('sleep 7318')).toBe(false);
  });

  it('маскирует секреты и обрезает вывод', async () => {
    const r = await execCommand('echo token=s3cr3t-value; echo "$X"', { cwd: process.cwd(), env: { X: 's3cr3t-value' }, timeoutMs: 10000, secrets: ['s3cr3t-value'] });
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
    expect(r.output).not.toContain('s3cr3t-value');
    expect(r.output).toContain('token=***');
    const big = await execCommand('head -c 500000 /dev/zero | tr "\\0" a', { cwd: process.cwd(), env: {}, timeoutMs: 10000, secrets: [] });
    expect(big.output.length).toBe(200 * 1024);
  });

  it('не ждёт фоновый процесс, держащий пайпы, и убивает его', async () => {
    const t0 = Date.now();
    const r = await execCommand("sh -c 'sleep 7312 & echo done'", { cwd: process.cwd(), env: {}, timeoutMs: 30000, secrets: [] });
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
    expect(r.output).toContain('done');
    expect(Date.now() - t0).toBeLessThan(4000);
    await new Promise((res) => setTimeout(res, 200));
    expect(alive('sleep 7312')).toBe(false);
  });

  it('не наследует process.env целиком', async () => {
    process.env.GP_SENTINEL_SECRET = 'leak';
    try {
      const r = await execCommand('echo "[$GP_SENTINEL_SECRET][$X][$PATH]"', { cwd: process.cwd(), env: { X: 'y' }, timeoutMs: 10000, secrets: [] });
      expect(r.output).toContain('[][y][');
      expect(r.output).not.toContain('[][y][]');
    } finally {
      delete process.env.GP_SENTINEL_SECRET;
    }
  });

  it('не оставляет обрезок секрета на границе обрезки', async () => {
    const secret = 'S'.repeat(50);
    const cmd = `printf 'a%.0s' $(seq 1 ${200 * 1024 - 20}); printf '${secret}'; printf 'b%.0s' $(seq 1 20)`;
    const r = await execCommand(cmd, { cwd: process.cwd(), env: {}, timeoutMs: 20000, secrets: [secret] });
    expect(r.output).not.toContain('SSS');
    expect(r.output.length).toBeLessThanOrEqual(200 * 1024);
  });

  it('возвращает код выхода', async () => {
    const r = await execCommand('exit 3', { cwd: process.cwd(), env: {}, timeoutMs: 10000, secrets: [] });
    expect(r.exitCode).toBe(3);
  });
});

const cfg = (mode: 'base_url' | 'system' | 'both'): GreenproofConfig => ({
  app: { base_url: 'http://app.test', base_url_env: 'APP_ORIGIN', insecure_tls: false, origins: [] },
  run: { command: 'x', timeout_minutes: 1, reset_timeout_sec: 120, inherit_env: false, retry_baseline_failures: false },
  env: { TOKEN: 'abc' },
  budget: { max_corruptions_per_area: 8, max_tests_per_corruption: 10, browser_minutes: 60, workers: 1 },
  proxy: { mode },
});
const proxy = { port: 4321, caCertPath: '/tmp/ca.pem' };

describe('buildEnv', () => {
  it('служебные ключи сильнее cfg.env и secrets', () => {
    const c = cfg('base_url');
    c.env = { APP_ORIGIN: 'http://evil', GREENPROOF_BASE_URL: 'x', TOKEN: 'abc' };
    const e = buildEnv(c, proxy, { APP_ORIGIN: 'http://evil2' });
    expect(e.APP_ORIGIN).toBe('http://127.0.0.1:4321');
    expect(e.GREENPROOF_BASE_URL).toBe('http://127.0.0.1:4321');
    expect(e.TOKEN).toBe('abc');
    const s = cfg('system');
    s.env = { HTTP_PROXY: 'http://evil' };
    expect(buildEnv(s, proxy, {}).HTTP_PROXY).toBe('http://127.0.0.1:4321');
  });
  it('base_url', () => {
    const e = buildEnv(cfg('base_url'), proxy, {});
    expect(e.APP_ORIGIN).toBe('http://127.0.0.1:4321');
    expect(e.GREENPROOF_BASE_URL).toBe('http://127.0.0.1:4321');
    expect(e.TOKEN).toBe('abc');
    expect(e.HTTP_PROXY).toBeUndefined();
    expect(e.NODE_EXTRA_CA_CERTS).toBeUndefined();
  });
  it('system', () => {
    const e = buildEnv(cfg('system'), proxy, {});
    expect(e.APP_ORIGIN).toBe('http://app.test');
    expect(e.GREENPROOF_BASE_URL).toBeUndefined();
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'GREENPROOF_PROXY']) expect(e[k]).toBe('http://127.0.0.1:4321');
    expect(e.NO_PROXY).toBe('');
    expect(e.no_proxy).toBe('');
    expect(e.NODE_USE_ENV_PROXY).toBe('1');
    for (const k of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE']) expect(e[k]).toBe('/tmp/ca.pem');
    expect(e.GREENPROOF_UPSTREAM).toBe('http://app.test');
  });
  it('both', () => {
    const e = buildEnv(cfg('both'), proxy, { EXTRA: '1' });
    expect(e.APP_ORIGIN).toBe('http://127.0.0.1:4321');
    expect(e.GREENPROOF_BASE_URL).toBe('http://127.0.0.1:4321');
    expect(e.HTTPS_PROXY).toBe('http://127.0.0.1:4321');
    expect(e.GREENPROOF_UPSTREAM).toBe('http://app.test');
    expect(e.EXTRA).toBe('1');
  });
});

const tc = (name: string, file = 'tests/a b.spec.ts'): TestCase => ({ id: `${file}::${name}`, file, name, status: 'passed', durationMs: 1 });
const sh = (s: string) => execFileSync('sh', ['-c', 'printf %s ' + s], { encoding: 'utf8' });

describe('renderSingleCommand', () => {
  const name = 'a (b) › "c" [d]';
  it('{name} возвращается через shell дословно', () => {
    expect(sh(renderSingleCommand('{name}', tc(name)))).toBe(name);
    expect(sh(renderSingleCommand('{file}', tc(name)))).toBe('tests/a b.spec.ts');
    expect(sh(renderSingleCommand('{name}', tc("it's $HOME `x`")))).toBe("it's $HOME `x`");
  });
  it('{grep} матчит имя целиком и только его', () => {
    const grep = sh(renderSingleCommand('{grep}', tc(name)));
    expect(new RegExp(grep).test(name)).toBe(true);
    expect(new RegExp(grep).test('x' + name)).toBe(false);
    expect(new RegExp(grep).test(name + 'x')).toBe(false);
  });
  it('{grep} матчит и Playwright-заголовок (части через пробел)', () => {
    const grep = sh(renderSingleCommand('{grep}', tc('grp › inner t')));
    expect(new RegExp(grep).test('chromium f.spec.ts grp inner t')).toBe(true);
    expect(new RegExp(grep).test('chromium f.spec.ts grp xinner t')).toBe(false);
  });
  it('{grep} допускает хвостовые теги Playwright', () => {
    const grep = sh(renderSingleCommand('{grep}', tc('shows pro plan')));
    expect(new RegExp(grep).test('chromium d.spec.ts shows pro plan @smoke @slow')).toBe(true);
  });
  it('defaultSingleTemplate', () => {
    expect(defaultSingleTemplate('npx playwright test --reporter=junit')).toBe('npx playwright test --reporter=junit {file} -g {grep}');
    expect(defaultSingleTemplate('node --test tests/')).toBe('node --test --test-name-pattern {grep} tests/');
    expect(defaultSingleTemplate('mkdir -p r && node --test --test-reporter=junit tests/')).toBe('mkdir -p r && node --test --test-name-pattern {grep} --test-reporter=junit tests/');
    expect(defaultSingleTemplate('pytest')).toBeUndefined();
  });
});
