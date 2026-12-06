import { execFile, execFileSync } from 'node:child_process';
import { cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { ExploreReportSchema, OracleReportSchema, loadLaws, loadFindings, saveFindings, findingsPath } from '@greenproof/explore';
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
    const second = await run(['explore', 'dashboard', suite, '--base-url', app.url, '--out', out, '--laws-only'], {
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
    expect(second.stdout).not.toContain('Оракул и истории появятся');
    expect(second.stdout).toContain(join(out, 'explore/dashboard/index.html'));
    expect((await readFile(lawsFile)).equals(before)).toBe(true);
  });

  it('--fail-on с --laws-only: код 2, проверки багов нет', async () => {
    const r = await run(['explore', 'dashboard', suite, '--base-url', app.url, '--out', join(tmp, 'o2b'), '--laws-only', '--fail-on', 'new']);
    expect(r.code, r.stderr).toBe(2);
    expect(r.stderr).toContain('--laws-only');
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


const cartLaws = {
  area: 'cart',
  laws: [
    { id: 'L1', text: 'Итог корзины равен сумме позиций минус скидка', status: 'accepted', endpoints: ['GET /api/cart'], observes: [{ net: 'GET /api/cart', json: '$.total' }, { screen: { role: 'status', name: 'Итог' } }], source: 'walk:/cart' },
    { id: 'L2', text: 'Одна и та же позиция лежит в корзине один раз', status: 'accepted', endpoints: ['GET /api/cart', 'POST /api/cart/items'], observes: [{ net: 'GET /api/cart', json: '$.items' }], source: 'walk:/cart' },
    { id: 'L3', text: 'Счётчик позиций равен числу позиций в списке', status: 'accepted', endpoints: ['GET /api/cart'], observes: [{ net: 'GET /api/cart', json: '$.count' }, { screen: { role: 'status', name: 'Позиций' } }], source: 'walk:/cart' },
  ],
};

describe('greenproof explore: оракул, --replay, --fail-on', () => {
  let copy: string;
  let out: string;
  const reportOf = async () => OracleReportSchema.parse(JSON.parse(await readFile(join(out, 'explore/cart/oracle-report.json'), 'utf8')));
  const noModel = { GREENPROOF_MODEL_MODE: undefined, GREENPROOF_MODEL_CASSETTE: undefined, ...NO_LLM_ENV };

  beforeAll(async () => {
    copy = await mkdtemp(join(root, 'fixtures', '.tmp-cli-'));
    await cp(suite, copy, { recursive: true, filter: (src) => !/[\\/](greenproof|reports|test-results|\.auth)([\\/]|$)/.test(src.slice(suite.length)) });
    out = join(tmp, 'oracle-out');
    await mkdir(join(copy, 'greenproof/laws'), { recursive: true });
    await writeFile(join(copy, 'greenproof/laws/cart.yml'), stringifyYaml(cartLaws));
  });
  afterAll(async () => {
    if (copy) await rm(copy, { recursive: true, force: true });
  });

  it('без принятых законов и без TTY: код 4 и путь к файлу', { timeout: 120_000 }, async () => {
    const other = await mkdtemp(join(root, 'fixtures', '.tmp-cli4-'));
    try {
      await cp(copy, other, { recursive: true });
      const draft = { area: 'cart', laws: cartLaws.laws.map((l) => ({ ...l, status: 'draft' })) };
      await writeFile(join(other, 'greenproof/laws/cart.yml'), stringifyYaml(draft));
      const r = await run(['explore', 'cart', other, '--base-url', app.url, '--out', join(tmp, 'o4x')], noModel);
      expect(r.code, r.stderr).toBe(4);
      expect(r.stderr).toContain(join(other, 'greenproof/laws/cart.yml'));
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it('explore на кассете: код 0, три находки со status new', { timeout: 900_000 }, async () => {
    const r = await run(['explore', 'cart', copy, '--base-url', app.url, '--out', out], {
      GREENPROOF_MODEL_MODE: 'replay',
      GREENPROOF_MODEL_CASSETTE: join(cassette, 'oracle-cart'),
    });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain('Только тестовый стенд');
    const file = await loadFindings(findingsPath(copy, 'cart'), 'cart');
    expect(file!.findings.map((f) => [f.law, f.status]).sort()).toEqual([['L1', 'new'], ['L2', 'new'], ['L3', 'new']]);
    const report = await reportOf();
    expect(report.findings.filter((f) => f.repeat === 'confirmed')).toHaveLength(3);
    expect(r.stdout).toContain(join(out, 'explore/cart/oracle.html'));
  });

  it('--replay без кассеты и ключа: код 0, те же находки; --fail-on new: код 5', { timeout: 900_000 }, async () => {
    const ok = await run(['explore', 'cart', copy, '--base-url', app.url, '--out', out, '--replay'], noModel);
    expect(ok.code, ok.stderr).toBe(0);
    const report = await reportOf();
    expect(report.replay).toBe(true);
    expect(report.model.called).toBe(false);
    expect(report.counts.known).toBe(3);
    const failed = await run(['explore', 'cart', copy, '--base-url', app.url, '--out', out, '--replay', '--fail-on', 'new'], noModel);
    expect(failed.code, failed.stderr).toBe(5);
  });

  it('шаг из forbid не исполняется; починенным такая история не считается', { timeout: 900_000 }, async () => {
    const yml = join(copy, 'greenproof.yml');
    const orig = await readFile(yml, 'utf8');
    await writeFile(yml, `${orig}  forbid:\n    - { role: button, name: "/удалить/i" }\n`);
    try {
      const r = await run(['explore', 'cart', copy, '--base-url', app.url, '--out', out, '--replay'], noModel);
      expect(r.code, r.stderr).toBe(0);
      const report = await reportOf();
      expect(report.stories.notExecuted.some((s) => s.skipped.some((k) => k.reason === 'forbid'))).toBe(true);
      expect(report.fixedFindings.map((f) => f.law)).not.toContain('L1');
    } finally {
      await writeFile(yml, orig);
    }
  });

  it('--fail-on any после false_alarm для всех: код 0; неверное значение: код 2', { timeout: 900_000 }, async () => {
    const path = findingsPath(copy, 'cart');
    const file = (await loadFindings(path, 'cart'))!;
    for (const f of file.findings) {
      f.status = 'false_alarm';
      f.reason = 'проверено вручную';
    }
    await saveFindings(path, file);
    const r = await run(['explore', 'cart', copy, '--base-url', app.url, '--out', out, '--replay', '--fail-on', 'any'], noModel);
    expect(r.code, r.stderr).toBe(0);
    expect((await reportOf()).findings).toEqual([]);
    const bad = await run(['explore', 'cart', copy, '--base-url', app.url, '--out', out, '--fail-on', 'bogus'], noModel);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('--fail-on');
  });

  it('--replay: нет браузера — код 2 с подсказкой, а не 1', { timeout: 300_000 }, async () => {
    const empty = await mkdtemp(join(tmpdir(), 'gp-nobrowser-'));
    try {
      const r = await run(['explore', 'cart', copy, '--base-url', app.url, '--out', out, '--replay'], { ...noModel, PLAYWRIGHT_BROWSERS_PATH: empty });
      expect(r.code, r.stderr).toBe(2);
      expect(r.stderr).toContain('npx playwright install chromium');
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it('--replay: reset завершился с ошибкой — код 2 с текстом ошибки', { timeout: 300_000 }, async () => {
    const yml = join(copy, 'greenproof.yml');
    const orig = await readFile(yml, 'utf8');
    await writeFile(yml, orig.replace('reset: node ../demo-app/scripts/reset.mjs', 'reset: exit 7'));
    try {
      const r = await run(['explore', 'cart', copy, '--base-url', app.url, '--out', out, '--replay'], noModel);
      expect(r.code, r.stderr).toBe(2);
      expect(r.stderr).toContain('reset завершился с кодом 7');
    } finally {
      await writeFile(yml, orig);
    }
  });

  it('нет принятых законов и задан --fail-on: код 4 с пояснением, а не тихий 0', { timeout: 300_000 }, async () => {
    const other = await mkdtemp(join(root, 'fixtures', '.tmp-cli9-'));
    try {
      await cp(suite, other, { recursive: true, filter: (src) => !/[\\/](greenproof|reports|test-results|\.auth)([\\/]|$)/.test(src.slice(suite.length)) });
      const r = await run(['explore', 'dashboard', other, '--base-url', app.url, '--out', join(tmp, 'o9'), '--fail-on', 'new'], {
        GREENPROOF_MODEL_MODE: 'replay',
        GREENPROOF_MODEL_CASSETTE: cassette,
      });
      expect(r.stderr).toContain('--fail-on задан');
      expect(r.code, r.stderr).toBe(4);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});
