import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { GreenproofConfig } from '../src/config.js';
import type { TestCase } from '../src/ids.js';
import { buildEnv } from '../src/runner/env.js';
import { execCommand } from '../src/runner/exec.js';
import { defaultSingleTemplate, renderSingleCommand } from '../src/runner/single.js';

function alive(marker: string): boolean {
  try {
    return execFileSync('pgrep', ['-f', marker], { encoding: 'utf8' }).trim() !== '';
  } catch {
    return false;
  }
}

describe('execCommand', () => {
  it('убивает всё дерево по таймауту', async () => {
    const t0 = Date.now();
    const r = await execCommand("sh -c 'sleep 7311 & sleep 7311'", { cwd: process.cwd(), env: {}, timeoutMs: 1000, secrets: [] });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(4000);
    await new Promise((res) => setTimeout(res, 200));
    expect(alive('sleep 7311')).toBe(false);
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

  it('возвращает код выхода', async () => {
    const r = await execCommand('exit 3', { cwd: process.cwd(), env: {}, timeoutMs: 10000, secrets: [] });
    expect(r.exitCode).toBe(3);
  });
});

const cfg = (mode: 'base_url' | 'system' | 'both'): GreenproofConfig => ({
  app: { base_url: 'http://app.test', base_url_env: 'APP_ORIGIN' },
  run: { command: 'x', timeout_minutes: 1 },
  env: { TOKEN: 'abc' },
  budget: { max_corruptions_per_area: 8, max_tests_per_corruption: 10, browser_minutes: 60, workers: 1 },
  proxy: { mode },
});
const proxy = { port: 4321, caCertPath: '/tmp/ca.pem' };

describe('buildEnv', () => {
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
  it('defaultSingleTemplate', () => {
    expect(defaultSingleTemplate('npx playwright test --reporter=junit')).toBe('npx playwright test --reporter=junit {file} -g {grep}');
    expect(defaultSingleTemplate('node --test tests/')).toBe('node --test tests/ --test-name-pattern {grep}');
    expect(defaultSingleTemplate('pytest')).toBeUndefined();
  });
});
