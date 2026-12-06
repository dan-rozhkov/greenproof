import { execFileSync, spawn } from 'node:child_process';
import { cp, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReportSchema } from '@greenproof/engine';
// @ts-expect-error plain ESM without types
import { startSplitDemo } from '../../../fixtures/demo-split/server.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const cli = join(root, 'apps/cli/dist/cli.js');
const suite = join(root, 'fixtures/suite-split');

let demo: { front: string; api: string; stop(): Promise<void> };
let tmp: string;
let catalog: string;
beforeAll(async () => {
  execFileSync('npx', ['tsc', '-b'], { cwd: root, stdio: 'inherit' });
  demo = await startSplitDemo();
  tmp = await mkdtemp(join(tmpdir(), 'gp-local-'));
  catalog = join(tmp, 'catalog.yml');
  await writeFile(catalog, '- id: plan-500\n  match: { method: GET, path: /plan }\n  action: { fail: 500 }\n- id: plan-downgraded\n  match: { method: GET, path: /plan }\n  action: { json_path: $.plan, value: free }\n');
}, 120_000);
afterAll(async () => {
  await demo?.stop();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

// демо-серверы живут в процессе vitest: CLI запускаем асинхронно
const start = (out: string) => {
  const child = spawn('node', [cli, 'run', suite, '--catalog', catalog, '--out', out], {
    env: { ...process.env, FRONT_PORT: new URL(demo.front).port, API_PORT: new URL(demo.api).port },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const waiters: (() => void)[] = [];
  const onData = (d: Buffer) => { output += d.toString(); waiters.splice(0).forEach((w) => w()); };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const exit = new Promise<number | null>((res) => child.on('exit', (c) => res(c)));
  const waitFor = (re: RegExp) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`не дождались ${re}: ${output}`)), 240_000);
      const check = () => { if (re.test(output)) { clearTimeout(timer); resolve(); } else waiters.push(check); };
      check();
    });
  return { child, exit, waitFor, output: () => output };
};

describe('greenproof run: мягкая остановка', () => {
  it('SIGINT после «Оценка»: частичный отчёт, код 130', { timeout: 300_000 }, async () => {
    const out = join(tmp, 'out-soft');
    const p = start(out);
    await p.waitFor(/Оценка: \d+/);
    p.child.kill('SIGINT');
    expect(await p.exit, p.output()).toBe(130);
    expect(p.output()).toContain('Останавливаюсь после текущей проверки, пишу частичный отчёт. Ещё раз Ctrl-C — выйти сразу');
    const report = ReportSchema.parse(JSON.parse(await readFile(join(out, 'report.json'), 'utf8')));
    expect(report.partial).toBe(true);
    expect(report.partial_reason).toBe('stopped_by_user');
    expect(report.config.mode).toBe('browser');
  });

  it('два SIGINT подряд: отчёта нет, код 130', { timeout: 300_000 }, async () => {
    const out = join(tmp, 'out-hard');
    const p = start(out);
    await p.waitFor(/Оценка: \d+/);
    p.child.kill('SIGINT');
    await p.waitFor(/Останавливаюсь/);
    await new Promise((r) => setTimeout(r, 300)); // первая попытка серии ещё идёт
    p.child.kill('SIGINT');
    expect(await p.exit, p.output()).toBe(130);
    expect(existsSync(join(out, 'report.json'))).toBe(false);
  });
});

describe('greenproof run: SIGTERM', () => {
  it('SIGTERM всегда жёсткий: отчёта нет, код 143', { timeout: 300_000 }, async () => {
    const out = join(tmp, 'out-term');
    const p = start(out);
    await p.waitFor(/Оценка: \d+/);
    p.child.kill('SIGTERM');
    expect(await p.exit, p.output()).toBe(143);
    expect(p.output()).not.toContain('Останавливаюсь');
    expect(existsSync(join(out, 'report.json'))).toBe(false);
  });
});

describe('greenproof run --changed', () => {
  it('гоняет поломки только для изменённого spec, остальные — not_targeted', { timeout: 300_000 }, async () => {
    const copy = join(tmp, 'suite-changed');
    await cp(suite, copy, { recursive: true, filter: (src) => !/node_modules|reports|test-results/.test(src) });
    await symlink(join(root, 'node_modules'), join(copy, 'node_modules'));
    const other = join(copy, 'tests/other.spec.ts');
    await writeFile(other, (await readFile(join(copy, 'tests/plan.spec.ts'), 'utf8')).replace(/показывает план/, 'другой файл').replace(/только url/, 'другой url'));
    await writeFile(join(copy, '.gitignore'), 'node_modules\nreports\ntest-results\n');
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: copy, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    await writeFile(other, (await readFile(other, 'utf8')) + '\n// правка\n');
    const out = join(tmp, 'out-changed');
    const child = spawn('node', [cli, 'run', copy, '--changed', '--no-open', '--catalog', catalog, '--out', out], {
      env: { ...process.env, FRONT_PORT: new URL(demo.front).port, API_PORT: new URL(demo.api).port },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d: Buffer) => { output += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { output += d.toString(); });
    const code = await new Promise<number | null>((res) => child.on('exit', res));
    expect(code, output).toBe(0);
    const report = ReportSchema.parse(JSON.parse(await readFile(join(out, 'report.json'), 'utf8')));
    const byFile = (f: string) => report.tests.filter((t) => t.file.endsWith(f));
    expect(byFile('plan.spec.ts').length).toBeGreaterThan(0);
    expect(byFile('plan.spec.ts').every((t) => t.verdict === 'not_targeted')).toBe(true);
    expect(byFile('other.spec.ts').some((t) => t.verdict !== 'not_targeted')).toBe(true);
    expect(output).toContain('Локальный прогон');
  });

  it('нет изменённых тестов: сообщение и код 0', { timeout: 120_000 }, async () => {
    const copy = join(tmp, 'suite-clean');
    await mkdir(copy);
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: copy, stdio: 'pipe' });
    await writeFile(join(copy, 'greenproof.yml'), 'app:\n  base_url: http://localhost:1\nrun:\n  command: echo\n');
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const out = execFileSync('node', [cli, 'run', copy, '--changed', '--no-open'], { encoding: 'utf8' });
    expect(out).toContain('Изменённых тестов нет');
  });
});

describe('greenproof check', () => {
  const runCheck = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: string; stdout: string }>((resolve) => {
      const child = spawn('node', [cli, 'check', ...args], {
        env: { ...process.env, FRONT_PORT: new URL(demo.front).port, API_PORT: new URL(demo.api).port, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let stdout = '';
      child.stdout.on('data', (d: Buffer) => { out += d.toString(); stdout += d.toString(); });
      child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
      child.on('exit', (code) => resolve({ code, out, stdout }));
    });

  it('suite-split: оба хоста — приложение, правила и оценка; код 0', { timeout: 240_000 }, async () => {
    const r = await runCheck([suite]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`localhost:${new URL(demo.front).port}`);
    expect(r.out).toContain(`localhost:${new URL(demo.api).port}`);
    expect(r.out).toContain('сюда пойдут поломки');
    expect(r.out).toMatch(/Поломки, которые будут применены: \d+ правил/);
    expect(r.out).toMatch(/Оценка полного прогона: ~\d+ мин \(2 тестов × до \d+ поломок\)/);
  });

  it('--json печатает результат в stdout', { timeout: 240_000 }, async () => {
    const r = await runCheck([suite, '--json', '--test', 'tests/plan.spec.ts']);
    expect(r.code, r.out).toBe(0);
    const j = JSON.parse(r.stdout) as { hosts: { app: boolean }[]; rules: number };
    expect(j.hosts.some((h) => h.app)).toBe(true);
    expect(j.rules).toBeGreaterThan(0);
  });

  it('трафик мимо прокси: код 6 и причина', { timeout: 240_000 }, async () => {
    const copy = join(tmp, 'suite-bypass');
    await cp(suite, copy, { recursive: true, filter: (src) => !/node_modules|reports|test-results/.test(src) });
    await symlink(join(root, 'node_modules'), join(copy, 'node_modules'));
    const yml = (await readFile(join(suite, 'greenproof.yml'), 'utf8')).replace('app:\n', 'app:\n  origins: []\n') + 'proxy:\n  mode: base_url\n';
    await writeFile(join(copy, 'greenproof.yml'), yml);
    const r = await runCheck([copy]);
    expect(r.code, r.out).toBe(6);
    expect(r.out).toContain('трафик прошёл мимо greenproof');
    expect(r.out).toContain('proxy.mode');
  });

  it('стенд выключен: код 2', { timeout: 60_000 }, async () => {
    const r = await runCheck([suite], { FRONT_PORT: '1' });
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain('Стенд недоступен');
  });
});

describe('greenproof check: сбои запуска', () => {
  const run = (dir: string) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn('node', [cli, 'check', dir], { env: { ...process.env, FRONT_PORT: new URL(demo.front).port }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
      child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
      child.on('exit', (code) => resolve({ code, out }));
    });
  const mk = async (name: string, yml: string) => {
    const d = join(tmp, name);
    await mkdir(d);
    await writeFile(join(d, 'greenproof.yml'), yml);
    return d;
  };

  it('нет playwright.config: код 2 без стека', { timeout: 120_000 }, async () => {
    const d = await mk('no-pw-config', 'app:\n  base_url: http://localhost:${FRONT_PORT}\nrun:\n  command: npx playwright test\n');
    const r = await run(d);
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain('playwright.config');
    expect(r.out).not.toContain('Внутренняя ошибка');
  });

  it('SIGINT во время check: первый же сигнал останавливает, код 130', { timeout: 120_000 }, async () => {
    const d = await mk('slow-check', 'app:\n  base_url: http://localhost:${FRONT_PORT}\nrun:\n  command: sleep 60\n');
    const child = spawn('node', [cli, 'check', d], { env: { ...process.env, FRONT_PORT: new URL(demo.front).port }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let ready!: () => void;
    const started = new Promise<void>((r) => { ready = r; });
    const onData = (b: Buffer) => { out += b.toString(); if (/Не Playwright/.test(out)) ready(); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const exit = new Promise<number | null>((res) => child.on('exit', (c) => res(c)));
    await started;
    await new Promise((r) => setTimeout(r, 1500)); // команда уже запущена
    child.kill('SIGINT');
    expect(await exit, out).toBe(130);
  });

  it('run (browser-режим) без playwright.config: код 2, без «Внутренней ошибки»', { timeout: 120_000 }, async () => {
    const d = await mk('run-no-pw-config', 'app:\n  base_url: http://localhost:${FRONT_PORT}\nrun:\n  command: npx playwright test\n');
    const child = spawn('node', [cli, 'run', d, '--yes', '--no-open', '--out', join(tmp, 'out-nopw')], { env: { ...process.env, FRONT_PORT: new URL(demo.front).port }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b: Buffer) => { out += b.toString(); });
    child.stderr.on('data', (b: Buffer) => { out += b.toString(); });
    const code = await new Promise<number | null>((res) => child.on('exit', (c) => res(c)));
    expect(code, out).toBe(2);
    expect(out).toContain('playwright.config');
    expect(out).not.toContain('Внутренняя ошибка');
  });

  it('run.reset упал: код 2', { timeout: 120_000 }, async () => {
    const d = await mk('bad-reset', 'app:\n  base_url: http://localhost:${FRONT_PORT}\nrun:\n  command: echo hi\n  reset: exit 1\n');
    const r = await run(d);
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain('run.reset');
  });

  it('команда упала до трафика: код 2 и код команды', { timeout: 120_000 }, async () => {
    const d = await mk('cmd-fails', 'app:\n  base_url: http://localhost:${FRONT_PORT}\nrun:\n  command: echo boom; exit 3\n');
    const r = await run(d);
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain('команда завершилась с кодом 3');
    expect(r.out).toContain('boom');
    expect(r.out).not.toContain('мимо greenproof');
  });
});

describe('greenproof init', () => {
  const exec = (args: string[]) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn('node', [cli, ...args], {
        env: { ...process.env, FRONT_PORT: new URL(demo.front).port, API_PORT: new URL(demo.api).port },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
      child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
      child.on('exit', (code) => resolve({ code, out }));
    });

  it('suite-split без greenproof.yml: init --yes (код 0), затем run даёт отчёт, где «показывает план» не harmful', { timeout: 600_000 }, async () => {
    const copy = join(tmp, 'suite-init');
    await cp(suite, copy, { recursive: true, filter: (src) => !/node_modules|reports|test-results|greenproof\.yml|\.greenproof/.test(src.replace(suite, '')) });
    await symlink(join(root, 'node_modules'), join(copy, 'node_modules'));
    // адрес фронта в конфиге Playwright собирается из окружения, поэтому init берёт его из .env
    await writeFile(join(copy, '.env'), `BASE_URL=${demo.front}\n`);
    const i = await exec(['init', copy, '--yes']);
    expect(i.code, i.out).toBe(0);
    expect(existsSync(join(copy, 'greenproof.yml'))).toBe(true);
    expect(existsSync(join(copy, '.greenproof'))).toBe(true);
    const out = join(tmp, 'out-init');
    const r = await exec(['run', copy, '--yes', '--no-open', '--catalog', catalog, '--out', out]);
    expect(r.code, r.out).toBe(0);
    const report = ReportSchema.parse(JSON.parse(await readFile(join(out, 'report.json'), 'utf8')));
    const plan = report.tests.filter((t) => t.name.includes('показывает план'));
    expect(plan.length).toBeGreaterThan(0);
    expect(plan.every((t) => t.verdict !== 'harmful')).toBe(true);
    expect(existsSync(join(copy, '.greenproof/junit.xml'))).toBe(true);
  });
});
