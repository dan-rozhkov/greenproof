import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const cli = join(root, 'apps/cli/dist/cli.js');

interface Res { code: number; stdout: string; stderr: string }
const run = (args: string[], env: Record<string, string> = {}): Promise<Res> =>
  new Promise((resolve) => {
    execFile('node', [cli, ...args], { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? ((err as { code?: number }).code ?? 1) : 0;
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr });
    });
  });

const CONFIG = (gate: string) => `app:
  base_url: \${APP_ORIGIN}
  base_url_env: APP_ORIGIN
proxy:
  mode: system
run:
  command: mkdir -p reports && node --test --test-reporter=junit --test-reporter-destination=reports/junit.xml 'tests/**/*.test.mjs'
  junit: reports/junit.xml
  single: mkdir -p reports && node --test --test-reporter=junit --test-reporter-destination=reports/junit.xml --test-name-pattern {grep} 'tests/**/*.test.mjs'
corruptions:
  - id: api-500-plan
    match: { method: GET, path: /api/plan }
    action: { fail: 500 }
  - id: plan-downgraded
    match: { method: GET, path: /api/plan }
    action: { json_path: '$.plan', value: free }
${gate}`;

const HEAD = `import { test } from 'node:test';
import assert from 'node:assert/strict';
const origin = process.env.APP_ORIGIN;
const get = () => fetch(\`\${origin}/api/plan\`, { headers: { authorization: 'Bearer demo' } });
`;
const WEAK = (name: string) => `test(${JSON.stringify(name)}, async () => { await get(); });\n`;
const STRONG = (name: string) => `test(${JSON.stringify(name)}, async () => { const b = await (await get()).json(); assert.equal(b.plan, 'pro'); });\n`;

let app: { url: string; stop(): Promise<void> };
let tmp: string;
beforeAll(async () => {
  execFileSync('npx', ['tsc', '-b'], { cwd: root, stdio: 'inherit' });
  app = await startDemoApp(0);
  tmp = await mkdtemp(join(tmpdir(), 'gp-gate-'));
}, 120_000);
afterAll(async () => {
  await app?.stop();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
let seq = 0;

/** Репозиторий: база (main) с одним слабым тестом `old weak`, ветка pr с правкой `change`. */
async function repo(change: (dir: string) => Promise<void>, gate = 'gate: {}\n'): Promise<string> {
  const dir = join(tmp, `repo-${++seq}`);
  await mkdir(join(dir, 'tests'), { recursive: true });
  await writeFile(join(dir, '.gitignore'), 'reports/\n');
  await writeFile(join(dir, 'greenproof.yml'), CONFIG(gate));
  await writeFile(join(dir, 'README.md'), 'base\n');
  await writeFile(join(dir, 'tests/base.test.mjs'), HEAD + WEAK('old weak'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'pr');
  await change(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'pr');
  return dir;
}

const gate = (dir: string, extra: string[] = [], env: Record<string, string> = {}) =>
  run(['run', dir, '--gate', '--base-ref', 'main', '--base-url', app.url, '--out', join(dir, 'out'), ...extra], { APP_ORIGIN: app.url, ...env });

describe('stand_auth без --gate (так запускает воркер)', () => {
  it('--target-files без --gate тоже читает stand_auth: нет секрета → код 2', { timeout: 120_000 }, async () => {
    const dir = await repo(async (d) => writeFile(join(d, 'README.md'), 'x\n'), 'gate:\n  stand_auth: { header: x-bypass, secret: bypass }\n');
    const r = await run(['run', dir, '--base-url', app.url, '--out', join(dir, 'out'), '--target-files=tests/base.test.mjs'], { APP_ORIGIN: app.url, GREENPROOF_SECRET_BYPASS: '' });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Не задан секрет "bypass"');
  });
});

describe('greenproof run --gate', () => {
  it('в базе конфиг без gate, PR добавляет gate в head: политика умолчаний, stand_auth из head не читается', { timeout: 300_000 }, async () => {
    const dir = await repo(
      async (d) => {
        await writeFile(join(d, 'greenproof.yml'), CONFIG('gate:\n  stand_auth: { header: x-bypass, secret: bypass }\n'));
        await writeFile(join(d, 'tests/new.test.mjs'), HEAD + STRONG('plan is pro'));
      },
      '',
    );
    const r = await gate(dir, [], { GREENPROOF_SECRET_BYPASS: '' });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('Не задан секрет');
  });

  it('новый тест, который ничего не ловит → код 5, в stdout имя теста и «ничего не ловит»', { timeout: 300_000 }, async () => {
    const dir = await repo(async (d) => writeFile(join(d, 'tests/new.test.mjs'), HEAD + WEAK('url only')));
    const r = await gate(dir);
    expect(r.code, r.stderr).toBe(5);
    expect(r.stdout).toContain('url only');
    expect(r.stdout).toContain('ничего не ловит');
    expect(r.stdout).not.toContain('old weak');
    expect(JSON.parse(await readFile(join(dir, 'out/report.json'), 'utf8')).tests.length).toBe(2);
  });

  it('новый сильный тест → код 0', { timeout: 300_000 }, async () => {
    const dir = await repo(async (d) => writeFile(join(d, 'tests/new.test.mjs'), HEAD + STRONG('plan is pro')));
    const r = await gate(dir);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('plan is pro');
    expect(r.stdout).toContain('успех');
  });

  it('правка README.md → 0 и «PR не меняет тесты», стенд не зондируется (base-url на закрытый порт)', async () => {
    const dir = await repo(async (d) => writeFile(join(d, 'README.md'), 'changed\n'));
    const r = await run(['run', dir, '--gate', '--base-ref', 'main', '--base-url', 'http://127.0.0.1:1', '--out', join(dir, 'out')], { APP_ORIGIN: 'http://127.0.0.1:1' });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('PR не меняет тесты');
  });

  it('правка одного теста в файле со старым слабым → 0 (старый «был до PR»)', { timeout: 300_000 }, async () => {
    const dir = await repo(async (d) => writeFile(join(d, 'tests/base.test.mjs'), HEAD + WEAK('old weak') + STRONG('plan is pro')));
    const r = await gate(dir);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('был до PR');
  });

  it('--gate без --base-ref и --target-files → код 2', async () => {
    const dir = await repo(async (d) => writeFile(join(d, 'README.md'), 'x\n'));
    const r = await run(['run', dir, '--gate', '--base-url', app.url]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--gate требует');
  });

  it('--target-files файл, которого нет в junit → 0, neutral', { timeout: 300_000 }, async () => {
    const dir = await repo(async (d) => writeFile(join(d, 'README.md'), 'x\n'));
    const r = await run(['run', dir, '--gate', '--base-url', app.url, '--out', join(dir, 'out'), '--target-files', 'x.test.mjs'], { APP_ORIGIN: app.url });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('нейтрально');
    expect(r.stdout).toContain('сопоставить');
  });

  it('--target-files без --base-ref: тесты целевого файла считаются новыми → слабый тест даёт код 5', { timeout: 300_000 }, async () => {
    const dir = await repo(async (d) => writeFile(join(d, 'README.md'), 'x\n'));
    const r = await run(['run', dir, '--gate', '--base-url', app.url, '--out', join(dir, 'out'), '--target-files', 'tests/base.test.mjs'], { APP_ORIGIN: app.url });
    expect(r.code, r.stderr).toBe(5);
    expect(r.stdout).toContain('old weak');
  });

  it('политика из базы: блок gate удалён в PR — fail_on базы всё равно действует', { timeout: 300_000 }, async () => {
    // в базе fail_on пуст (ничего не блокирует), PR добавляет блок с жёстким порогом — в силу не вступает
    const dir = await repo(async (d) => {
      await writeFile(join(d, 'tests/new.test.mjs'), HEAD + WEAK('url only'));
      await writeFile(join(d, 'greenproof.yml'), CONFIG('gate: { fail_on: [harmful, catches_nothing] }\n'));
    }, 'gate: { fail_on: [] }\n');
    const r = await gate(dir);
    expect(r.code, r.stderr).toBe(0);
  });

  it('--json: stdout остаётся чистым JSON, сводка гейта в stderr; код 5', { timeout: 300_000 }, async () => {
    const dir = await repo(async (d) => writeFile(join(d, 'tests/new.test.mjs'), HEAD + WEAK('url only')));
    const r = await gate(dir, ['--json']);
    expect(r.code, r.stderr).toBe(5);
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(r.stderr).toContain('url only');
  });

  it('секрет stand_auth не встречается в stdout, stderr и report.json; нет секрета → код 2', { timeout: 300_000 }, async () => {
    const gateYml = 'gate:\n  stand_auth: { header: x-bypass, secret: bypass }\n';
    const dir = await repo(async (d) => writeFile(join(d, 'tests/new.test.mjs'), HEAD + STRONG('plan is pro')), gateYml);
    const SECRET = 's3cr3t-bypass-value';
    const r = await gate(dir, [], { GREENPROOF_SECRET_BYPASS: SECRET });
    expect(r.code, r.stderr).toBe(0);
    const files = await readFile(join(dir, 'out/report.json'), 'utf8');
    for (const text of [r.stdout, r.stderr, files]) expect(text).not.toContain(SECRET);
    const no = await gate(dir, [], { GREENPROOF_SECRET_BYPASS: '' });
    expect(no.code).toBe(2);
    expect(no.stderr).toContain('Не задан секрет "bypass"');
  });
});

