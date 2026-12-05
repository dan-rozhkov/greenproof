import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { issueToken } from '../src/auth.js';
import { buildServer } from '../src/server.js';
import { createTestDb, type TestDb } from './helpers.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));

interface Step { id?: string; uses?: string; run?: string; shell?: string; env?: Record<string, string>; with?: Record<string, string>; 'working-directory'?: string }
interface Action {
  name: string;
  description: string;
  inputs: Record<string, { description: string; required?: boolean; default?: string }>;
  outputs: Record<string, { description: string; value: string }>;
  runs: { using: string; steps: Step[] };
}

let action: Action;
let raw: string;
beforeAll(async () => {
  raw = await readFile(join(root, 'action.yml'), 'utf8');
  action = parse(raw) as Action;
});

describe('action.yml', () => {
  it('содержит обязательные поля composite-action', () => {
    expect(action.name).toBeTruthy();
    expect(action.description).toBeTruthy();
    expect(action.runs.using).toBe('composite');
    expect(Object.keys(action.inputs).sort()).toEqual(['api-url', 'base-ref', 'base-url', 'catalog', 'gate', 'out', 'token', 'working-directory']);
    expect(action.inputs.gate!.default).toBe('false');
    expect(action.inputs['base-ref']!.default).toBe('');
    expect(action.inputs.gate!.description).toContain('fetch-depth: 0');
    for (const k of ['api-url', 'base-url', 'token']) expect(action.inputs[k]!.required, k).toBe(true);
    expect(Object.keys(action.outputs)).toEqual(['report-url', 'report-dir']);
    for (const s of action.runs.steps) {
      if (s.run !== undefined) expect(s.shell, 'у run-шага нужен shell').toBe('bash');
      expect(s.uses !== undefined || s.run !== undefined).toBe(true);
    }
    // Node клиента не меняем: ни setup-node, ни GITHUB_PATH
    expect(raw).not.toMatch(/setup-node/);
    expect(raw).not.toMatch(/>>\s*"?\$\{?GITHUB_PATH/);
    expect(action.runs.steps.every((s) => s['working-directory'] === undefined)).toBe(true);
  });

  it('все ссылки на inputs и steps существуют', () => {
    for (const m of raw.matchAll(/\$\{\{\s*inputs\.([\w-]+)\s*\}\}/g)) expect(action.inputs, m[1]).toHaveProperty(m[1]!);
    const ids = new Set(action.runs.steps.map((s) => s.id));
    for (const m of raw.matchAll(/\$\{\{\s*steps\.([\w-]+)\./g)) expect(ids.has(m[1]), m[1]).toBe(true);
    // каждый вход используется
    for (const k of Object.keys(action.inputs)) expect(raw).toMatch(new RegExp(`inputs\\.${k}\\b`));
  });

  it('токен маскируется до запуска CLI и не попадает в argv', () => {
    const run = action.runs.steps.find((s) => s.id === 'run')!;
    expect(run.run!.indexOf('::add-mask::')).toBeGreaterThan(-1);
    expect(run.run!.indexOf('::add-mask::')).toBeLessThan(run.run!.indexOf('greenproof.js'));
    expect(run.env!.GREENPROOF_TOKEN).toBe('${{ inputs.token }}');
    expect(run.run).not.toMatch(/--token/);
  });
});

describe('шаг run: аргументы гейта', () => {
  // подмена CLI: печатает argv, чтобы проверить сборку аргументов без прогона
  let tmp: string;
  let script: string;
  const env = (over: Record<string, string>): Record<string, string> => {
    const base = action.runs.steps.find((s) => s.id === 'run')!.env!;
    const inp: Record<string, string> = { 'api-url': 'http://x', token: 'gp_t', 'base-url': 'http://stand', catalog: '', 'working-directory': '.', out: 'rep', gate: 'false', 'base-ref': '' };
    return Object.fromEntries(Object.entries(base).map(([k, v]) => [k, v.replace(/\$\{\{\s*inputs\.([\w-]+)\s*\}\}/g, (_m, n: string) => over[n] ?? inp[n] ?? '')]));
  };
  const exec = (over: Record<string, string>, extra: Record<string, string> = {}) =>
    new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile('bash', ['-c', script], {
        cwd: tmp,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env(over), ...extra, GP_NODE_BIN: dirname(process.execPath), GITHUB_ACTION_PATH: tmp, GITHUB_WORKSPACE: tmp, RUNNER_TEMP: tmp, GITHUB_OUTPUT: join(tmp, 'out') },
      }, (err, stdout) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout }));
    });
  const argv = (stdout: string): string[] => JSON.parse(stdout.split('\n').find((l) => l.startsWith('['))!) as string[];

  beforeAll(async () => {
    script = action.runs.steps.find((s) => s.id === 'run')!.run!;
    tmp = await mkdtemp(join(tmpdir(), 'gp-action-args-'));
    await mkdir(join(tmp, 'apps/cli/bin'), { recursive: true });
    await writeFile(join(tmp, 'apps/cli/bin/greenproof.js'), 'console.log(JSON.stringify(process.argv.slice(2)));\nif (process.env.FAKE_URL) console.log(`Ссылка на отчёт: ${process.env.FAKE_URL}`);\nprocess.exit(Number(process.env.FAKE_RC ?? 0));\n');
    await writeFile(join(tmp, 'out'), '');
  });
  afterAll(async () => { await rm(tmp, { recursive: true, force: true }); });

  it('gate: true и GITHUB_BASE_REF=main → --gate --base-ref origin/main', async () => {
    const r = await exec({ gate: 'true' }, { GITHUB_BASE_REF: 'main' });
    expect(r.code).toBe(0);
    const a = argv(r.stdout);
    expect(a).toContain('--gate');
    expect(a.slice(a.indexOf('--base-ref'), a.indexOf('--base-ref') + 2)).toEqual(['--base-ref', 'origin/main']);
  });

  it('явный base-ref важнее GITHUB_BASE_REF; значение не интерполируется в скрипт', async () => {
    const r = await exec({ gate: 'true', 'base-ref': 'refs/x; echo pwned' }, { GITHUB_BASE_REF: 'main' });
    expect(argv(r.stdout)).toContain('refs/x; echo pwned');
    expect(r.stdout).not.toMatch(/^pwned$/m);
  });

  it('без gate аргументы как раньше; gate без базы — код 2', async () => {
    const a = argv((await exec({}, { GITHUB_BASE_REF: 'main' })).stdout);
    expect(a).not.toContain('--gate');
    expect(a).not.toContain('--base-ref');
    const r = await exec({ gate: 'true' });
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('::error::');
  });

  it('код 5 (гейт не пускает): report-url записан в GITHUB_OUTPUT, шаг завершается с кодом 5', async () => {
    await writeFile(join(tmp, 'out'), '');
    const r = await exec({ gate: 'true' }, { GITHUB_BASE_REF: 'main', FAKE_RC: '5', FAKE_URL: 'http://gp/r/1/tok' });
    expect(r.code).toBe(5);
    expect(await readFile(join(tmp, 'out'), 'utf8')).toContain('report-url=http://gp/r/1/tok');
  });

  it('gate: true и в run: нет интерполяции входов', () => {
    const run = action.runs.steps.find((s) => s.id === 'run')!.run!;
    expect(run).not.toMatch(/\$\{\{/);
  });
});

describe('шаг run: локальная симуляция', () => {
  let t: TestDb;
  let app: { url: string; stop(): Promise<void> };
  let api: FastifyInstance;
  let apiUrl: string;
  let token: string;
  let tmp: string;
  let script: string;
  let catalog: string;
  let ws: string;

  const inputs = (over: Record<string, string> = {}): Record<string, string> => ({
    'api-url': apiUrl, token, 'base-url': app.url, catalog, 'working-directory': 'fixtures/suite-node', out: 'greenproof-report', ...over,
  });
  // подстановка ${{ inputs.x }} как делает раннер Actions
  const stepEnv = (inp: Record<string, string>): Record<string, string> => {
    const env = action.runs.steps.find((s) => s.id === 'run')!.env!;
    return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace(/\$\{\{\s*inputs\.([\w-]+)\s*\}\}/g, (_m, n: string) => inp[n] ?? '')]));
  };
  const exec = (inp: Record<string, string>, extra: Record<string, string> = {}) =>
    new Promise<{ code: number; stdout: string; stderr: string; output: string }>((resolve) => {
      const outFile = join(tmp, `gh-output-${Math.random().toString(36).slice(2)}`);
      void writeFile(outFile, '').then(() => {
        execFile('bash', ['-c', script], {
          cwd: ws,
          env: {
            // белый список: ничего лишнего из окружения теста
            PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
            ...stepEnv(inp), ...extra,
            GP_NODE_BIN: dirname(process.execPath),
            GITHUB_ACTION_PATH: root, GITHUB_WORKSPACE: ws, RUNNER_TEMP: tmp, GITHUB_OUTPUT: outFile,
            GITHUB_REPOSITORY: 'Acme/Web', GITHUB_SHA: 'cafe', GITHUB_REF: 'refs/heads/main',
          },
          maxBuffer: 64 * 1024 * 1024,
        }, (err, stdout, stderr) => {
          void readFile(outFile, 'utf8').then((output) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr, output }));
        });
      });
    });

  beforeAll(async () => {
    script = action.runs.steps.find((s) => s.id === 'run')!.run!;
    const { execFileSync } = await import('node:child_process');
    execFileSync('npx', ['tsc', '-b'], { cwd: root, stdio: 'inherit' });
    t = await createTestDb();
    await migrate(t.pool);
    const tenant = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'a') RETURNING id`)).rows[0].id;
    token = await issueToken(t.pool, tenant);
    api = buildServer({ db: t.pool, config: loadConfig({ DATABASE_URL: 'x' }) });
    apiUrl = await api.listen({ port: 0, host: '127.0.0.1' });
    app = await startDemoApp(0);
    tmp = await mkdtemp(join(tmpdir(), 'gp-action-'));
    ws = join(tmp, 'workspace');
    await mkdir(ws);
    await cp(join(root, 'fixtures/suite-node'), join(ws, 'fixtures/suite-node'), { recursive: true });
    catalog = join(tmp, 'catalog.yml');
    await writeFile(catalog, '- id: api-500-plan\n  match: { method: GET, path: /api/plan }\n  action: { fail: 500 }\n');
  }, 180_000);
  afterAll(async () => {
    await app?.stop();
    await api?.close();
    await t?.drop();
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  it('прогон, загрузка, report-url в GITHUB_OUTPUT, токен замаскирован', { timeout: 300_000 }, async () => {
    const r = await exec(inputs());
    expect(r.code, r.stderr + r.stdout).toBe(0);
    expect(r.stdout.split('\n')[0]).toBe(`::add-mask::${token}`);
    const m = /^report-url=(http:\/\/\S+\/r\/\S+)$/m.exec(r.output);
    expect(m, r.output).not.toBeNull();
    expect((await fetch(m![1]!)).status).toBe(200);
    const row = (await t.pool.query('SELECT source, status, repo_name, commit_sha FROM runs ORDER BY created_at DESC LIMIT 1')).rows[0];
    expect(row).toEqual({ source: 'agent', status: 'done', repo_name: 'acme/web', commit_sha: 'cafe' });
    // сырой токен встречается только в строке add-mask
    expect(r.stdout.split('\n').filter((l) => l.includes(token))).toEqual([`::add-mask::${token}`]);
    expect(r.stderr).not.toContain(token);
    expect(r.output).not.toContain(token);
    expect(r.stdout).not.toContain('::notice');
    expect(r.output).toContain(`report-dir=${join(ws, 'greenproof-report')}`);
    expect(await readFile(join(ws, 'greenproof-report', 'report.json'), 'utf8')).toContain('api-500-plan');
  });

  it('пустой token: код 2, выходов нет', async () => {
    const r = await exec(inputs({ token: '' }));
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('::error::');
    expect(r.output).toBe('');
  });

  it('ошибка загрузки: код CLI сохраняется, report-url не выставляется', { timeout: 300_000 }, async () => {
    const r = await exec(inputs({ token: 'gp_' + '0'.repeat(32) }));
    expect(r.code).toBe(3);
    expect(r.output).not.toContain('report-url');
  });
});
