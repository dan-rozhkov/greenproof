import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig, stripVolatile, type GreenproofConfig } from '@greenproof/engine';
import { ModelOutputError } from '../src/model.js';
import { loadExploreConfig, type ExploreConfig } from '../src/config.js';
import { runExplore, runReplay, loadStories, oracleFingerprint, type ExploreRunOptions } from '../src/explore.js';
import { findingsPath, loadFindings, saveFindings } from '../src/findings.js';
import type { Law } from '../src/laws.js';
import { createModelClient, type ModelClient } from '../src/model.js';
import { oraclePath } from '../src/oracle.js';
import type { OracleReport } from '../src/oracle-report.js';
// @ts-expect-error: фикстура на чистом JS без типов
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const cassettes = fileURLToPath(new URL('./fixtures/cassette/', import.meta.url));

type App = { url: string; stop(): Promise<void> };
const apps: App[] = [];
const copies: string[] = [];

/** Копия набора рядом с демо-приложением (путь reset `../demo-app/...` остаётся верным): explore пишет в неё greenproof/. */
async function suiteCopy(): Promise<string> {
  const dir = await mkdtemp(join(root, 'fixtures', '.tmp-explore-'));
  await cp(join(root, 'fixtures/suite-playwright'), dir, {
    recursive: true,
    filter: (src) => !/[\\/](greenproof|reports|test-results|\.auth)([\\/]|$)/.test(src),
  });
  copies.push(dir);
  return dir;
}

async function start(fixed: number[]): Promise<App> {
  const a: App = await startDemoApp(0, { fixed });
  apps.push(a);
  return a;
}

const laws = (ids: string[] = ['L1', 'L2', 'L3']): Law[] =>
  ([
    { id: 'L1', text: 'Итог корзины равен сумме позиций минус скидка', status: 'accepted', endpoints: ['GET /api/cart'], observes: [{ net: 'GET /api/cart', json: '$.total' }, { screen: { role: 'status', name: 'Итог' } }], source: 'walk:/cart' },
    { id: 'L2', text: 'Одна и та же позиция лежит в корзине один раз', status: 'accepted', endpoints: ['GET /api/cart', 'POST /api/cart/items'], observes: [{ net: 'GET /api/cart', json: '$.items' }], source: 'walk:/cart' },
    { id: 'L3', text: 'Счётчик позиций равен числу позиций в списке', status: 'accepted', endpoints: ['GET /api/cart'], observes: [{ net: 'GET /api/cart', json: '$.count' }, { screen: { role: 'status', name: 'Позиций' } }], source: 'walk:/cart' },
  ] as Law[]).filter((l) => ids.includes(l.id));

interface Env { dir: string; app: App; config: GreenproofConfig; cfg: ExploreConfig }
async function env(dir: string, app: App, patch?: (raw: Record<string, unknown>) => void): Promise<Env> {
  vi.stubEnv('BASE_URL', app.url);
  const config = await loadConfig(dir);
  const raw = structuredClone(config.explore) as Record<string, unknown>;
  patch?.(raw);
  return { dir, app, config, cfg: loadExploreConfig(raw) };
}

function opts(e: Env, over: Partial<ExploreRunOptions> = {}): ExploreRunOptions {
  return { dir: e.dir, area: 'cart', areaCfg: e.cfg.areas.cart!, cfg: e.cfg, config: e.config, baseUrl: e.app.url, laws: laws(), secrets: [], stepTimeoutMs: 20_000, ...over };
}

function cassetteModel(e: Env, name: string, extra: { budgetTokens?: number; spy?: (req: unknown) => void } = {}): ModelClient {
  vi.stubEnv('GREENPROOF_MODEL_MODE', 'replay');
  vi.stubEnv('GREENPROOF_MODEL_CASSETTE', join(cassettes, name));
  const real = createModelClient({ model: e.cfg.model, budgetUsd: 5, ...(extra.budgetTokens ? { budgetTokens: extra.budgetTokens } : {}), secrets: [] });
  const wrapped: ModelClient = {
    generate: (req) => {
      extra.spy?.(req);
      return real.generate(req);
    },
    get spentUsd() { return real.spentUsd; },
    get spentTokens() { return real.spentTokens; },
    get costKnown() { return real.costKnown; },
    get warnings() { return real.warnings; },
  };
  return wrapped;
}

const noModelEnv = () => {
  vi.stubEnv('GREENPROOF_MODEL_MODE', '');
  vi.stubEnv('GREENPROOF_MODEL_CASSETTE', '');
  for (const k of ['GREENPROOF_LLM_API_KEY', 'GREENPROOF_LLM_BASE_URL', 'GREENPROOF_LLM_MODEL', 'OPENROUTER_API_KEY']) vi.stubEnv(k, '');
};

let stderr: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  // «запрос не совпадает с кассетой»: рукописные кассеты, предупреждение ожидаемо
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterAll(async () => {
  stderr.mockRestore();
  vi.unstubAllEnvs();
  for (const a of apps) await a.stop();
  for (const c of copies) await rm(c, { recursive: true, force: true });
});

const byLaw = (r: OracleReport) => Object.fromEntries(r.findings.filter((f) => f.repeat === 'confirmed').map((f) => [f.law, f]));

describe('explore на демо-корзине (кассета)', () => {
  let dir: string;
  let app: App;
  let first: OracleReport;

  it('находит 3 бага, 0 ложных; для бага 2 набор ловит тестом «добавить позицию»', { timeout: 900_000 }, async () => {
    dir = await suiteCopy();
    app = await start([]);
    const e = await env(dir, app);
    first = await runExplore(opts(e, { model: cassetteModel(e, 'oracle-cart') }));
    expect(first.partial).toBe(false);
    expect(first.findings.filter((f) => f.repeat === 'doubtful')).toEqual([]);
    const f = byLaw(first);
    expect(Object.keys(f).sort()).toEqual(['L1', 'L2', 'L3']);
    expect(first.findings).toHaveLength(3);
    expect(f.L1!.suite).toEqual({ kind: 'unverifiable', reason: 'screen-only' });
    expect(f.L3!.suite).toEqual({ kind: 'unverifiable', reason: 'screen-only' });
    expect(f.L2!.suite!.kind).toBe('catches');
    if (f.L2!.suite!.kind === 'catches') expect(f.L2!.suite!.tests.some((t) => t.endsWith('::добавить позицию'))).toBe(true);
    expect(first.blindLaws).toEqual([]);
    const file = await loadFindings(findingsPath(dir, 'cart'), 'cart');
    expect(file!.findings.map((x) => [x.law, x.status]).sort()).toEqual([['L1', 'new'], ['L2', 'new'], ['L3', 'new']]);
    expect(existsSync(oraclePath(dir, 'cart'))).toBe(true);
    expect((await loadStories(dir, 'cart')).length).toBeGreaterThanOrEqual(4);
    expect(first.degraded).not.toContain('no-reset');
  });

  it('--replay без модели и ключа: те же баги; два прогона равны после stripVolatile', { timeout: 900_000 }, async () => {
    noModelEnv();
    const e = await env(dir, app);
    const a = await runReplay(opts(e));
    const b = await runReplay(opts(e));
    expect(a.model.called).toBe(false);
    expect(a.counts).toEqual({ known: 3, fixed: 0, regressed: 0 });
    expect(Object.keys(byLaw(a)).sort()).toEqual(['L1', 'L2', 'L3']);
    expect(a.findings.every((x) => x.replay === 'known')).toBe(true);
    expect(stripVolatile(a)).toEqual(stripVolatile(b));
  });

  it('после DEMO_FIXED=2 баг 2 становится fixed, файл findings обновлён', { timeout: 900_000 }, async () => {
    noModelEnv();
    const fixedApp = await start([2]);
    const e = await env(dir, fixedApp);
    const r = await runReplay(opts(e));
    expect(r.counts).toMatchObject({ known: 2, fixed: 1, regressed: 0 });
    expect(r.fixedFindings.map((x) => x.law)).toEqual(['L2']);
    expect(Object.keys(byLaw(r)).sort()).toEqual(['L1', 'L3']);
    const file = await loadFindings(findingsPath(dir, 'cart'), 'cart');
    expect(file!.findings.find((x) => x.law === 'L2')!.status).toBe('fixed');
  });

  it('false_alarm не показывается в --replay, ручные status и reason не затираются', { timeout: 900_000 }, async () => {
    noModelEnv();
    const fixedApp = apps[apps.length - 1]!;
    const path = findingsPath(dir, 'cart');
    const file = (await loadFindings(path, 'cart'))!;
    const l1 = file.findings.find((x) => x.law === 'L1')!;
    l1.status = 'false_alarm';
    l1.reason = 'оракул ошибся';
    await saveFindings(path, file);
    const e = await env(dir, fixedApp);
    const r = await runReplay(opts(e));
    expect(Object.keys(byLaw(r))).toEqual(['L3']);
    const after = (await loadFindings(path, 'cart'))!.findings.find((x) => x.law === 'L1')!;
    expect(after).toMatchObject({ status: 'false_alarm', reason: 'оракул ошибся' });
  });

  it('повторный explore не затирает ручные status и reason', { timeout: 900_000 }, async () => {
    const path = findingsPath(dir, 'cart');
    const file = (await loadFindings(path, 'cart'))!;
    const l3 = file.findings.find((x) => x.law === 'L3')!;
    l3.status = 'confirmed';
    l3.reason = 'настоящий баг';
    await saveFindings(path, file);
    const e = await env(dir, app);
    const r = await runExplore(opts(e, { model: cassetteModel(e, 'oracle-cart') }));
    const after = (await loadFindings(path, 'cart'))!.findings;
    expect(after.find((x) => x.law === 'L3')).toMatchObject({ status: 'confirmed', reason: 'настоящий баг' });
    expect(after.find((x) => x.law === 'L1')).toMatchObject({ status: 'false_alarm', reason: 'оракул ошибся' });
    expect(r.findings.some((x) => x.law === 'L1')).toBe(false);
    // L2 был fixed, а на стенде с багом снова виден: вернулся в new
    expect(after.find((x) => x.law === 'L2')!.status).toBe('new');
  });

  it('повторный explore с теми же законами и ложными тревогами не переписывает оракул', { timeout: 900_000 }, async () => {
    const before = await readFile(oraclePath(dir, 'cart'), 'utf8');
    const purposes: string[] = [];
    const e = await env(dir, app);
    const r = await runExplore(opts(e, { model: cassetteModel(e, 'oracle-cart', { spy: (req) => purposes.push((req as { purpose: string }).purpose) }) }));
    expect(purposes.filter((p) => p.startsWith('oracle-'))).toEqual([]);
    expect(r.oracle.reused).toBe(true);
    expect(await readFile(oraclePath(dir, 'cart'), 'utf8')).toBe(before);
  });

  it('в --replay регрессия получает настоящий id из файла, а не F0', { timeout: 900_000 }, async () => {
    noModelEnv();
    const path = findingsPath(dir, 'cart');
    const file = (await loadFindings(path, 'cart'))!;
    const l2 = file.findings.find((x) => x.law === 'L2')!;
    l2.status = 'fixed';
    await saveFindings(path, file);
    const e = await env(dir, app);
    const r = await runReplay(opts(e));
    const reg = r.findings.find((x) => x.replay === 'regressed');
    expect(reg).toMatchObject({ law: 'L2', id: l2.id });
    expect(reg!.id).not.toBe('F0');
    expect((await loadFindings(path, 'cart'))!.findings.find((x) => x.law === 'L2')!.status).toBe('new');
  });

  it('в --replay находка обхода не становится fixed, если обход не проигрывался', { timeout: 900_000 }, async () => {
    noModelEnv();
    const path = findingsPath(dir, 'cart');
    const file = (await loadFindings(path, 'cart'))!;
    file.findings.push({ id: 'F99', law: 'L3', story: 'walk', step: 0, expected: 'не проигрывалось', actual: 'не проигрывалось', facts: [], evidence: [], status: 'new' });
    await saveFindings(path, file);
    const e = await env(dir, app);
    const r = await runReplay(opts(e));
    expect(r.fixedFindings.map((x) => x.id)).not.toContain('F99');
    expect((await loadFindings(path, 'cart'))!.findings.find((x) => x.id === 'F99')!.status).toBe('new');
  });
});

describe('отпечаток оракула', () => {
  it('меняется от текста закона, observes и ложной тревоги; не зависит от порядка', () => {
    const base = laws();
    const fp = oracleFingerprint(base, []);
    expect(oracleFingerprint([...base].reverse(), [])).toBe(fp);
    expect(oracleFingerprint(base.map((l) => (l.id === 'L2' ? { ...l, text: `${l.text}!` } : l)), [])).not.toBe(fp);
    expect(oracleFingerprint(base.map((l) => (l.id === 'L2' ? { ...l, observes: [] } : l)), [])).not.toBe(fp);
    const fa = { law: 'L1', expected: 'a', actual: 'b', reason: 'r' };
    expect(oracleFingerprint(base, [fa])).not.toBe(fp);
    expect(oracleFingerprint(base, [{ ...fa, reason: 'r2' }])).not.toBe(oracleFingerprint(base, [fa]));
  });
});

describe('explore: слепые законы, обход, бюджеты', () => {
  it('тавтологичный оракул: закон L1 слепой, находок по нему нет', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const r = await runExplore(opts(e, { laws: laws(['L1']), model: cassetteModel(e, 'oracle-cart-tautology') }));
    expect(r.blindLaws).toEqual([{ lawId: 'L1', reason: 'no-consistent-detected' }]);
    expect(r.findings.filter((f) => f.law === 'L1')).toEqual([]);
    expect(r.findings).toEqual([]);
  });

  it('расхождение на пути обхода остаётся находкой, оракул не переписан', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    await fetch(`${app.url}/api/cart/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sku: 'apple' }) });
    // без reset: стенд с позицией «как есть»
    const e = await env(dir, app, (raw) => {
      delete raw.reset;
    });
    const purposes: string[] = [];
    const r = await runExplore(opts(e, { laws: laws(['L3']), model: cassetteModel(e, 'oracle-cart-walkbug', { spy: (req) => purposes.push((req as { purpose: string }).purpose) }) }));
    expect(purposes.filter((p) => p.startsWith('oracle-'))).toEqual(['oracle-cart-1']);
    const cassette = JSON.parse(await readFile(join(cassettes, 'oracle-cart-walkbug/oracle-cart-1.json'), 'utf8')) as { value: { source: string } };
    const written = await readFile(oraclePath(dir, 'cart'), 'utf8');
    expect(written.split('\n')[0]).toMatch(/^\/\/ greenproof-fingerprint: [0-9a-f]+$/);
    expect(written.split('\n').slice(1).join('\n').trim()).toBe(cassette.value.source.trim());
    expect(r.degraded).toContain('no-reset');
    const f = r.findings.filter((x) => x.repeat === 'confirmed');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ law: 'L3', story: 'walk', step: 0 });
  });

  it('второй раунд: новые экраны уходят модели, его истории играются, id продолжаются', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const reqs: { purpose: string; payload?: unknown }[] = [];
    const r = await runExplore(opts(e, { model: cassetteModel(e, 'oracle-cart', { spy: (req) => reqs.push(req as { purpose: string; payload?: unknown }) }) }));
    expect(reqs.filter((q) => q.purpose.startsWith('stories-')).map((q) => q.purpose)).toEqual(['stories-cart-1', 'stories-cart-2']);
    const r2 = reqs.find((q) => q.purpose === 'stories-cart-2')!;
    const payload = JSON.stringify(r2.payload);
    expect(payload).toContain('"screens"');
    expect(payload).toContain('Удалить Яблоко');
    const stories = await loadStories(dir, 'cart');
    expect(stories.map((x) => x.id)).toEqual(['S1', 'S2', 'S3', 'S4', 'S5']);
    expect(stories[4]!.steps.at(-1)).toEqual({ kind: 'click', role: 'button', name: 'Удалить Яблоко' });
    expect(r.stories.total).toBe(5);
    expect(r.stories.played).toBe(5);
  });

  it('второй раунд упал (ModelOutputError): находки первого раунда есть, degraded stories-round2, не partial', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const lines: string[] = [];
    const model = cassetteModel(e, 'oracle-cart', {
      spy: (req) => {
        if ((req as { purpose: string }).purpose === 'stories-cart-2') throw new ModelOutputError('Ответ модели обрезан по лимиту токенов\nвторая строка');
      },
    });
    const r = await runExplore(opts(e, { model, onProgress: (l) => lines.push(l) }));
    expect(r.degraded).toContain('stories-round2');
    expect(r.degraded).not.toContain('model-budget');
    expect(r.partial).toBe(false);
    expect(r.stories.total).toBe(4);
    expect(r.findings.length).toBeGreaterThan(0);
    const warn = lines.find((l) => l.includes('второй раунд историй пропущен'));
    expect(warn).toContain('Ответ модели обрезан');
    expect(warn).not.toContain('вторая строка');
  });

  it('второй раунд: бюджет минут браузера исчерпан после первого -> модель не зовётся, browser-budget', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const purposes: string[] = [];
    const realNow = Date.now.bind(Date);
    let jump = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + jump);
    try {
      const model = cassetteModel(e, 'oracle-cart', { spy: (req) => purposes.push((req as { purpose: string }).purpose) });
      const r = await runExplore(opts(e, { model, onProgress: (l) => { if (/^История S4:/.test(l)) setTimeout(() => { jump = 3_600_000; }, 0); } }));
      expect(purposes.filter((p) => p.startsWith('stories-'))).toEqual(['stories-cart-1']);
      expect(r.degraded).toContain('browser-budget');
    } finally {
      now.mockRestore();
    }
  });

  it('второй раунд не запускается, если корзина историй исчерпана (stories: 4)', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app, (raw) => {
      raw.budget = { ...(raw.budget as object), stories: 4 };
    });
    const purposes: string[] = [];
    await runExplore(opts(e, { model: cassetteModel(e, 'oracle-cart', { spy: (req) => purposes.push((req as { purpose: string }).purpose) }) }));
    expect(purposes.filter((p) => p.startsWith('stories-'))).toEqual(['stories-cart-1']);
  });

  it('второй раунд не запускается, если новых экранов нет (история только goto)', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const purposes: string[] = [];
    // кассета с одной историей из одного goto: экран совпадает со снимком обхода
    const tmp = await mkdtemp(join(tmpdir(), 'gp-cassette-'));
    copies.push(tmp);
    await cp(join(cassettes, 'oracle-cart'), tmp, { recursive: true });
    await writeFile(join(tmp, 'stories-cart-1.json'), JSON.stringify({ promptHash: 'handwritten', value: { stories: [{ laws: ['L1'], steps: [{ kind: 'goto', path: '/cart' }] }] }, inputTokens: 1000, outputTokens: 500 }));
    vi.stubEnv('GREENPROOF_MODEL_MODE', 'replay');
    vi.stubEnv('GREENPROOF_MODEL_CASSETTE', tmp);
    const real = createModelClient({ model: e.cfg.model, budgetUsd: 5, secrets: [] });
    const model: ModelClient = {
      generate: (req) => {
        purposes.push((req as { purpose: string }).purpose);
        return real.generate(req);
      },
      get spentUsd() { return real.spentUsd; },
      get spentTokens() { return real.spentTokens; },
      get costKnown() { return real.costKnown; },
      get warnings() { return real.warnings; },
    };
    await runExplore(opts(e, { model }));
    expect(purposes.filter((p) => p.startsWith('stories-'))).toEqual(['stories-cart-1']);
  });

  it('model_tokens 1: отчёт создан, partial; секрет формы входа не доходит до модели', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    vi.stubEnv('GREENPROOF_SECRET_E2E_USER', 'demo');
    vi.stubEnv('GREENPROOF_SECRET_E2E_PASSWORD', 'pw-secret-777');
    const e = await env(dir, app, (raw) => {
      raw.login = { form: { url: '/login', user: 'secret:e2e-user', password: 'secret:e2e-password' } };
    });
    const calls: string[] = [];
    const model = cassetteModel(e, 'oracle-cart', { budgetTokens: 1, spy: (req) => calls.push(JSON.stringify(req)) });
    const r = await runExplore(opts(e, { model, secrets: ['pw-secret-777'] }));
    expect(r.partial).toBe(true);
    expect(r.degraded).toContain('model-budget');
    expect(r.stories.total).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.join('\n')).not.toContain('pw-secret-777');
    expect(JSON.stringify(r)).not.toContain('pw-secret-777');
    vi.stubEnv('GREENPROOF_SECRET_E2E_USER', '');
    vi.stubEnv('GREENPROOF_SECRET_E2E_PASSWORD', '');
  });

  it('runReplay без оракула и корпуса: понятная ошибка', { timeout: 120_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    await expect(runReplay(opts(e))).rejects.toThrow(/Нет оракула/);
    await writeFile(join(dir, 'unused'), '');
  });
});
