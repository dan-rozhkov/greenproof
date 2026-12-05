import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { ExploreReportSchema, loadLaws } from '@greenproof/explore';
// @ts-expect-error plain ESM without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const cli = join(root, 'apps/cli/dist/cli.js');
const suite = join(root, 'fixtures/suite-playwright');
const lawsFile = join(suite, 'greenproof/laws/dashboard.yml');
const cassette = join(root, 'packages/explore/test/fixtures/cassette');

interface Res { code: number; stdout: string; stderr: string }
const run = (args: string[], env: Record<string, string | undefined> = {}): Promise<Res> =>
  new Promise((resolve) => {
    execFile('node', [cli, ...args], { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? ((err as { code?: number }).code ?? 1) : 0;
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr });
    });
  });

const NO_LLM_ENV = { GREENPROOF_LLM_API_KEY: undefined, GREENPROOF_LLM_BASE_URL: undefined, GREENPROOF_LLM_MODEL: undefined, OPENROUTER_API_KEY: undefined };

let app: { url: string; stop(): Promise<void> };
let tmp: string;
beforeAll(async () => {
  execFileSync('npx', ['tsc', '-b'], { cwd: root, stdio: 'inherit' });
  app = await startDemoApp(0);
  tmp = await mkdtemp(join(tmpdir(), 'gp-explore-'));
  await rm(join(suite, 'greenproof'), { recursive: true, force: true });
}, 120_000);
afterAll(async () => {
  await app?.stop();
  await rm(join(suite, 'greenproof'), { recursive: true, force: true });
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe('greenproof explore', () => {
  it('без законов: черновик из кассеты, код 4; принятые законы: карта без модели, код 0', { timeout: 600_000 }, async () => {
    const out = join(tmp, 'out');
    const first = await run(['explore', 'dashboard', suite, '--base-url', app.url, '--out', out, '--laws-only'], {
      GREENPROOF_MODEL_MODE: 'replay',
      GREENPROOF_MODEL_CASSETTE: cassette,
    });
    expect(first.code, first.stderr).toBe(4);
    expect(first.stderr).toContain('Законы ждут проверки');
    const drafted = await loadLaws(lawsFile, 'dashboard');
    expect(drafted!.laws.length).toBeGreaterThan(0);
    expect(drafted!.laws.every((l) => l.status === 'draft')).toBe(true);

    // человек принимает L1 и L2, L3 остаётся черновиком
    const raw = parseYaml(await readFile(lawsFile, 'utf8')) as { laws: { id: string; status: string }[] };
    for (const l of raw.laws) if (l.id === 'L1' || l.id === 'L2') l.status = 'accepted';
    await writeFile(lawsFile, stringifyYaml(raw));
    const before = await readFile(lawsFile);

    // без кассеты и без ключа модели
    const second = await run(['explore', 'dashboard', suite, '--base-url', app.url, '--out', out], {
      GREENPROOF_MODEL_MODE: undefined,
      GREENPROOF_MODEL_CASSETTE: undefined,
      ...NO_LLM_ENV,
    });
    expect(second.code, second.stderr).toBe(0);
    const report = ExploreReportSchema.parse(JSON.parse(await readFile(join(out, 'explore/dashboard/report.json'), 'utf8')));
    expect(report.model.called).toBe(false);
    expect(report.sensitivity.status).toBe('available');
    expect(report.map!.find((r) => r.lawId === 'L1')!.status).toBe('caught');
    expect(report.map!.find((r) => r.lawId === 'L2')!.status).toBe('touched');
    expect(report.map!.some((r) => r.lawId === 'L3')).toBe(false);
    expect(second.stdout).toContain('Оракул и истории появятся в следующей версии');
    expect(second.stdout).toContain(join(out, 'explore/dashboard/index.html'));
    expect((await readFile(lawsFile)).equals(before)).toBe(true);
  });

  it('несуществующая область: код 2 и список областей', async () => {
    const r = await run(['explore', 'nope', suite, '--base-url', app.url, '--out', join(tmp, 'o2')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('dashboard');
  });

  it('стенд недоступен: код 2', async () => {
    const r = await run(['explore', 'dashboard', suite, '--base-url', 'http://127.0.0.1:1', '--out', join(tmp, 'o3')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Стенд недоступен');
  });

  it('сломанный файл законов: код 2, файл не перезаписан', async () => {
    const broken = 'area: dashboard\nlaws:\n  - id: L1\n    text: x\n    status: maybe\n';
    try {
      await mkdir(dirname(lawsFile), { recursive: true });
      await writeFile(lawsFile, broken);
      const r = await run(['explore', 'dashboard', suite, '--base-url', app.url, '--out', join(tmp, 'o4')]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('laws.0.status');
      expect(await readFile(lawsFile, 'utf8')).toBe(broken);
    } finally {
      await rm(join(suite, 'greenproof'), { recursive: true, force: true });
    }
  });

  it('модель не настроена: код 2, файл законов не создан', { timeout: 120_000 }, async () => {
    await rm(join(suite, 'greenproof'), { recursive: true, force: true });
    const r = await run(['explore', 'dashboard', suite, '--base-url', app.url, '--out', join(tmp, 'o5')], {
      GREENPROOF_MODEL_MODE: undefined,
      GREENPROOF_MODEL_CASSETTE: undefined,
      ...NO_LLM_ENV,
    });
    expect(r.code, r.stderr).toBe(2);
    expect(r.stderr).toContain('GREENPROOF_LLM_MODEL');
    expect(existsSync(lawsFile)).toBe(false);
  });

  it('неизвестный GREENPROOF_MODEL_MODE: код 2', { timeout: 120_000 }, async () => {
    const r = await run(['explore', 'dashboard', suite, '--base-url', app.url, '--out', join(tmp, 'o6')], { GREENPROOF_MODEL_MODE: 'bogus' });
    expect(r.code, r.stderr).toBe(2);
    expect(r.stderr).toContain('GREENPROOF_MODEL_MODE');
  });
});
