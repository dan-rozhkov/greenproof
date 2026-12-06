import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { CorruptionRule } from '../src/corruptions/schema.js';
import { runSensitivity } from '../src/pipeline/run.js';
import { writeReport } from '../src/report/html.js';
import { ReportSchema, type Report } from '../src/report/model.js';
import { stripVolatile } from '../src/report/verdict.js';
import { copySuite as copySuiteTo } from './suite-copy.js';
// @ts-expect-error plain ESM without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';
// @ts-expect-error plain ESM without types
import { startSplitDemo } from '../../../fixtures/demo-split/server.mjs';
// @ts-expect-error plain ESM without types
import { copySuite } from '../../../fixtures/suite-copy.mjs';

// Свои копии наборов: другие файлы e2e гоняют те же наборы параллельно и затирают reports/junit.xml.
const copies = new Map<string, { dir: string; remove(): Promise<void> }>();
const fixtureDir = (n: string) => copies.get(n)?.dir ?? fileURLToPath(new URL(`../../../fixtures/${n}`, import.meta.url));

let app: { url: string; stop(): Promise<void> };
let work: string;
beforeAll(async () => {
  app = await startDemoApp(0);
  work = await mkdtemp(join(tmpdir(), 'greenproof-e2e-'));
  for (const n of ['suite-playwright', 'suite-node']) copies.set(n, await copySuite(n));
});
afterAll(async () => {
  await app?.stop();
  vi.unstubAllEnvs();
  if (work) await rm(work, { recursive: true, force: true });
  for (const c of copies.values()) await c.remove();
});

const rules: CorruptionRule[] = [
  { id: 'api-500-plan', match: { method: 'GET', path: '/api/plan' }, action: { fail: 500 } },
  { id: 'plan-downgraded', match: { method: 'GET', path: '/api/plan' }, action: { json_path: '$.plan', value: 'free' } },
  { id: 'redirect-wrong', match: { method: 'GET', path: '/dashboard' }, action: { redirect: '/login' } },
];

const status = (r: Report, test: string, rule: string) =>
  r.attempts.find((a) => a.testId.endsWith(`::${test}`) && a.corruptionId === rule)?.status;

describe('pipeline e2e', () => {
  it('Playwright: base_url', { timeout: 600_000 }, async () => {
    vi.stubEnv('BASE_URL', app.url);
    const cfg = await loadConfig(fixtureDir('suite-playwright'));
    cfg.corruptions = rules;
    const r = await runSensitivity({ dir: fixtureDir('suite-playwright'), config: cfg, workDir: join(work, 'pw') });
    console.log(JSON.stringify({ tests: r.tests, attempts: r.attempts.map((a) => ({ t: a.testId, c: a.corruptionId, s: a.status, reason: a.reason, msg: a.evidence.failureMessage?.slice(0, 300) })) }, null, 1));
    expect(r.sensitivity.status).toBe('available');
    expect(ReportSchema.safeParse(r).success).toBe(true);
    expect(r.tests.find((t) => t.name === 'expects broken page ok')?.verdict).toBe('harmful');
    expect(r.tests.find((t) => t.name === 'url only')?.verdict).toBe('catches_nothing');
    expect(r.tests.find((t) => t.name === 'shows pro plan')?.score.caught).toBeGreaterThan(0);
    expect(r.summary.harmful).toBe(1);
    const out = await writeReport(join(work, 'pw-report'), r);
    if (process.env.GREENPROOF_SAMPLE_HTML) await copyFile(out.html, process.env.GREENPROOF_SAMPLE_HTML);
    expect(r.attempts.some((a) => a.testId.includes('expects broken'))).toBe(false);
    expect(status(r, 'shows pro plan', 'api-500-plan')).toBe('caught');
    expect(status(r, 'shows pro plan', 'plan-downgraded')).toBe('caught');
    // `url only` ничего не ловит ни по одному правилу каталога
    const urlOnly = r.attempts.filter((a) => a.testId.endsWith('::url only'));
    expect(urlOnly.filter((a) => a.status === 'caught' || a.status === 'accidental')).toHaveLength(0);
    expect(urlOnly.length).toBeGreaterThan(0);
    expect(status(r, 'waits for plan with short timeout', 'api-500-plan')).toBe('accidental');
  });

  it('node:test: system proxy', { timeout: 600_000 }, async () => {
    vi.stubEnv('APP_ORIGIN', app.url);
    const cfg = await loadConfig(fixtureDir('suite-node'));
    cfg.corruptions = rules;
    cfg.budget.browser_minutes = 10_000; // бюджет не должен влиять на состав отчёта в проверке повторяемости
    const r = await runSensitivity({ dir: fixtureDir('suite-node'), config: cfg, workDir: join(work, 'node') });
    console.log(JSON.stringify({ tests: r.tests, attempts: r.attempts.map((a) => ({ t: a.testId, c: a.corruptionId, s: a.status, reason: a.reason, msg: a.evidence.failureMessage?.slice(0, 300) })) }, null, 1));
    expect(r.sensitivity.status).toBe('available');
    const caught = r.attempts.filter((a) => a.testId.endsWith('::plan is pro') && a.status === 'caught');
    expect(caught.length).toBeGreaterThan(0);
    expect(status(r, 'plan is pro', 'api-500-plan')).toBe('caught');
    expect(ReportSchema.safeParse(r).success).toBe(true);

    // повторяемость: второй прогон даёт тот же JSON без времён и вывода команд
    const r2 = await runSensitivity({ dir: fixtureDir('suite-node'), config: cfg, workDir: join(work, 'node2') });
    expect(stripVolatile(r2)).toEqual(stripVolatile(r));
  });
});

describe('targetFiles', () => {
  it('Playwright: только тесты целевого файла гоняются с поломками', { timeout: 600_000 }, async () => {
    vi.stubEnv('BASE_URL', app.url);
    const cfg = await loadConfig(fixtureDir('suite-playwright'));
    cfg.corruptions = rules;
    const r = await runSensitivity({ dir: fixtureDir('suite-playwright'), config: cfg, workDir: join(work, 'pw-target'), targetFiles: ['tests/dashboard.spec.ts'] });
    expect(r.sensitivity.status).toBe('available');
    const outside = r.tests.filter((t) => !t.file.endsWith('dashboard.spec.ts') && t.baseline === 'passed');
    expect(outside.length).toBeGreaterThan(0);
    for (const t of outside) expect(t).toMatchObject({ verdict: 'not_targeted', reason: 'outside-target-files' });
    expect(r.tests.find((t) => t.name === 'url only')?.verdict).toBe('catches_nothing');
    expect(r.tests.find((t) => t.name === 'shows pro plan')?.score.caught).toBeGreaterThan(0);
    for (const a of r.attempts) expect(a.testId).toContain('dashboard.spec.ts');
  });

  it('node:test: целевой файл даёт прежний отчёт; секрет стенда не попадает в отчёт', { timeout: 600_000 }, async () => {
    vi.stubEnv('APP_ORIGIN', app.url);
    vi.stubEnv('GREENPROOF_SECRET_X', 's3cret-value');
    const cfg = await loadConfig(fixtureDir('suite-node'));
    cfg.corruptions = rules;
    cfg.budget.browser_minutes = 10_000;
    const plain = await runSensitivity({ dir: fixtureDir('suite-node'), config: cfg, workDir: join(work, 'node-plain') });
    const all = await runSensitivity({ dir: fixtureDir('suite-node'), config: cfg, workDir: join(work, 'node-all'), targetFiles: ['tests/plan.test.mjs'], standAuth: { header: 'x-bypass', value: 's3cret-value' } });
    expect(stripVolatile(all)).toEqual(stripVolatile(plain));
    expect(JSON.stringify(all)).not.toContain('s3cret-value');
    const none = await runSensitivity({ dir: fixtureDir('suite-node'), config: cfg, workDir: join(work, 'node-none'), targetFiles: ['nope.test.mjs'] });
    expect(none.attempts).toHaveLength(0);
    expect(none.tests.every((t) => t.verdict === 'not_targeted')).toBe(true);
  });
});

describe('stand identity', () => {
  it('чужой сервер на порту без app.expect: отчёт degraded stand-suspect', { timeout: 300_000 }, async () => {
    const { createServer } = await import('node:http');
    const foreign = createServer((_q, s) => { s.writeHead(404); s.end('Not Found'); });
    await new Promise<void>((r) => foreign.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(foreign.address() as { port: number }).port}`;
    try {
      vi.stubEnv('APP_ORIGIN', url);
      const cfg = await loadConfig(fixtureDir('suite-node'));
      cfg.corruptions = rules;
      const r = await runSensitivity({ dir: fixtureDir('suite-node'), config: cfg, workDir: join(work, 'foreign') });
      expect(r.degraded).toContain('stand-suspect');
      expect(ReportSchema.safeParse(r).success).toBe(true);
      const { renderHtml } = await import('../src/report/html.js');
      expect(renderHtml(r)).toContain(`Похоже, на ${url} отвечает не то приложение`);
    } finally {
      await new Promise<void>((r) => foreign.close(() => r()));
    }
  });

  it('демо-приложение: без stand-suspect', { timeout: 300_000 }, async () => {
    vi.stubEnv('APP_ORIGIN', app.url);
    const cfg = await loadConfig(fixtureDir('suite-node'));
    cfg.corruptions = rules;
    const r = await runSensitivity({ dir: fixtureDir('suite-node'), config: cfg, workDir: join(work, 'real') });
    expect(r.degraded).not.toContain('stand-suspect');
  });
});

describe('два порта (фронт и API на разных origin)', () => {
  const splitRules: CorruptionRule[] = [
    { id: 'plan-500', match: { method: 'GET', path: '/plan' }, action: { fail: 500 } },
    { id: 'plan-downgraded', match: { method: 'GET', path: '/plan' }, action: { json_path: '$.plan', value: 'free' } },
  ];
  let demo: { front: string; api: string; stop(): Promise<void> };
  beforeAll(async () => { demo = await startSplitDemo(); });
  afterAll(async () => { await demo?.stop(); });
  // в команду клиента попадают только PATH/HOME и т.п. и cfg.env: порты передаём как в настоящем greenproof.yml
  const stubPorts = () => {
    vi.stubEnv('FRONT_PORT', new URL(demo.front).port);
    vi.stubEnv('API_PORT', new URL(demo.api).port);
  };
  let splitN = 0;
  const loadSplit = async () => {
    stubPorts();
    const dir = await copySuiteTo('suite-split', join(work, `split-${++splitN}`));
    const cfg = await loadConfig(dir);
    cfg.env = { ...cfg.env, FRONT_PORT: new URL(demo.front).port, API_PORT: new URL(demo.api).port };
    return { cfg, dir };
  };

  it('browser: прокси в браузере, origin и cookie целы, ловится поломка API', { timeout: 600_000 }, async () => {
    const { cfg, dir } = await loadSplit();
    expect(cfg.proxy.mode).toBe('browser');
    cfg.corruptions = splitRules;
    const r = await runSensitivity({ dir, config: cfg, workDir: join(work, 'split-browser') });
    expect(ReportSchema.safeParse(r).success).toBe(true);
    expect(r.config.mode).toBe('browser');
    const plan = r.tests.find((t) => t.name === 'показывает план')!;
    expect(plan.baseline).toBe('passed');
    expect(['strong', 'partial']).toContain(plan.verdict);
    expect(r.tests.find((t) => t.name === 'только url')?.verdict).toBe('catches_nothing');
    expect(r.app_origins_seen).toEqual(expect.arrayContaining([`localhost:${new URL(demo.front).port}`, `localhost:${new URL(demo.api).port}`]));
  });

  it('browser, origins: []: API-хост сторонний — попадает в loopback_third_party_hosts', { timeout: 600_000 }, async () => {
    const { cfg, dir } = await loadSplit();
    cfg.app.origins = [];
    cfg.corruptions = splitRules;
    const r = await runSensitivity({ dir, config: cfg, workDir: join(work, 'split-browser-noorigins') });
    expect(r.degraded).toContain('loopback-third-party');
    expect(r.loopback_third_party_hosts).toEqual([`localhost:${new URL(demo.api).port}`]);
    expect(ReportSchema.safeParse(r).success).toBe(true);
  });

  it('base_url, origins: []: подмена origin ломает страницу, вердикт не strong', { timeout: 600_000 }, async () => {
    const { cfg, dir } = await loadSplit();
    cfg.proxy.mode = 'base_url';
    cfg.app.origins = [];
    cfg.corruptions = splitRules;
    const r = await runSensitivity({ dir, config: cfg, workDir: join(work, 'split-base-url') });
    const plan = r.tests.find((t) => t.name === 'показывает план')!;
    expect(plan.verdict).not.toBe('strong');
    // Наблюдаемая ветка: baseURL зашит в конфиге клиента, подмена BASE_URL ни на что не влияет, браузер ходит
    // на фронт и API мимо прокси (loopback Chromium не проксирует). Ни одного запроса к прокси: baseline зелёный,
    // но применимых поломок нет — вердикт 'unavailable', набор помечен stand-suspect. Ни 'loopback-third-party'
    // (запросов к прокси не было), ни 'harmful' (страница не ломается) здесь не возникают.
    expect(plan.baseline).toBe('passed');
    expect(plan.verdict).toBe('unavailable');
    expect(r.degraded).toContain('stand-suspect');
    expect(r.degraded).not.toContain('loopback-third-party');
  });
});
