import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { stripVolatile } from '@greenproof/engine';
import { ModelAuthError, ModelBudgetError, ModelConfigError, ModelOutputError, createModelClient, type ModelClient } from '../src/model.js';
import { isFatalModelError, runExplore, loadStories } from '../src/explore.js';
import { findingsPath, loadFindings, saveFindings } from '../src/findings.js';
import { oraclePath } from '../src/oracle.js';
import { byLaw, cassetteModel, cassetteWithOracle2, cassettes, copies, env, laws, modelFromDir, noModelEnv, opts, root, start, suiteCopy, useExploreLifecycle } from './explore-helpers.js';
import { withBrowserCassette } from './browser-cassette.js';

useExploreLifecycle();

describe('explore: обновление оракула перед вторым раундом', () => {
  it('оракул обновляется по новым экранам: purpose oracle2-cart-1, в запросе current и screens; потом истории раунда 2', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const reqs: { purpose: string; payload?: Record<string, unknown> }[] = [];
    const r = await runExplore(await withBrowserCassette('round2-1', opts(e, { model: cassetteModel(e, 'oracle-cart', { spy: (req) => reqs.push(req as { purpose: string; payload?: Record<string, unknown> }) }) })));
    const purposes = reqs.map((q) => q.purpose);
    expect(purposes.indexOf('oracle2-cart-1')).toBeGreaterThan(purposes.indexOf('stories-cart-1'));
    expect(purposes.indexOf('oracle2-cart-1')).toBeLessThan(purposes.indexOf('stories-cart-2'));
    const q = reqs.find((x) => x.purpose === 'oracle2-cart-1')!;
    expect(typeof q.payload!.current).toBe('string');
    expect(JSON.stringify(q.payload!.screens)).toContain('Удалить Яблоко');
    // the refresh runs in the background: round-2 stories are proposed with the round-1 oracle
    const s2 = reqs.find((x) => x.purpose === 'stories-cart-2')!;
    expect(String(s2.payload!.oracle)).not.toContain('обновлён по экранам');
    expect(r.oracle.refreshed).toBe(true);
    expect(r.degraded).not.toContain('oracle-round2');
    expect(await readFile(oraclePath(dir, 'cart'), 'utf8')).toContain('обновлён по экранам');
    expect(Object.keys(byLaw(r)).sort()).toEqual(['L1', 'L2', 'L3']);
    // обновлённый оракул заменил прежний: не reused, в файле вторая строка с хешем экранов
    expect(r.oracle.reused).toBe(false);
    const file = await readFile(oraclePath(dir, 'cart'), 'utf8');
    expect(file.split('\n')[1]).toMatch(/^\/\/ greenproof-screens: [0-9a-f]{64}$/);

    // второй прогон: корпус теперь с историей S5, набор экранов шире — оракул обновляется ещё раз; третий — с тем же набором экранов
    await runExplore(await withBrowserCassette('round2-2', opts(e, { model: cassetteModel(e, 'oracle-cart') })));
    const settled = await readFile(oraclePath(dir, 'cart'), 'utf8');
    expect(settled.split('\n')[1]).toMatch(/^\/\/ greenproof-screens: [0-9a-f]{64}$/);
    // повторный прогон с теми же экранами: оракул не переписывается и не обновляется, истории раунда 2 идут с ним
    const reqs2: string[] = [];
    const r2 = await runExplore(await withBrowserCassette('round2-3', opts(e, { model: cassetteModel(e, 'oracle-cart', { spy: (req) => reqs2.push((req as { purpose: string }).purpose) }) })));
    expect(reqs2.filter((x) => x.startsWith('oracle'))).toEqual([]);
    expect(reqs2).toContain('stories-cart-2');
    expect(r2.oracle).toMatchObject({ reused: true, refreshed: false });
    expect(await readFile(oraclePath(dir, 'cart'), 'utf8')).toBe(settled);
  });

  it('обновлённый оракул используется в раунде 2 и пересчитывает находки первого раунда', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    // оракул раунда 2 помечает любое состояние после «Удалить …» маркерным нарушением L1
    const cassette = await cassetteWithOracle2((src) =>
      src
        .replace('return { skus };\n  },\n  check', "return { skus, removed: (state as any).removed || (step.kind === 'click' && /^Удалить/.test(step.name)) } as any;\n  },\n  check")
        .replace('    return out;\n  },\n};', "    if ((state as any).removed && state.skus.length === 0) out.push({ law: 'L1', expected: 'REFRESHED', actual: 'после удаления', facts: [{ kind: 'net', method: 'GET', path: '/api/cart', json: '$.marker', expected: 1, actual: 2 }], evidence: [] });\n    return out;\n  },\n};"),
    );
    const r = await runExplore(await withBrowserCassette('round2-4', opts(e, { model: modelFromDir(e, cassette) })));
    expect(r.oracle.refreshed).toBe(true);
    const marked = r.findings.filter((f) => f.expected === 'REFRESHED');
    expect(marked.length).toBeGreaterThan(0);
    // маркер только на истории, где после удаления корзина пуста (история раунда 2): одна находка, один повтор
    // маркер сработал на историях с удалением, а не на обходе
    expect(marked.every((f) => f.steps.some((s) => s.kind === 'click' && 'name' in s && s.name.startsWith('Удалить')))).toBe(true);
  });

  it('находка первого раунда, которую обновлённый оракул уже не видит, исчезает', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const cassette = await cassetteWithOracle2((src) => src.replace('if (cart.items.length !== state.skus.length) {', 'if (false) {'));
    const r = await runExplore(await withBrowserCassette('round2-5', opts(e, { model: modelFromDir(e, cassette) })));
    expect(r.oracle.refreshed).toBe(true);
    expect(r.findings.some((f) => f.law === 'L2')).toBe(false);
    expect(Object.keys(byLaw(r)).sort()).toEqual(['L1', 'L3']);
    expect(await readFile(oraclePath(dir, 'cart'), 'utf8')).toContain('if (false) {');
  });

  it('обновление не удалось (ModelOutputError): degraded oracle-round2, раунд 2 всё равно идёт с оракулом первого раунда, прогон успешен', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const purposes: string[] = [];
    const lines: string[] = [];
    const model = cassetteModel(e, 'oracle-cart', {
      spy: (req) => {
        purposes.push((req as { purpose: string }).purpose);
        if ((req as { purpose: string }).purpose.startsWith('oracle2-cart-')) throw new ModelOutputError('Ответ модели обрезан\nвторая строка');
      },
    });
    const r = await runExplore(await withBrowserCassette('round2-6', opts(e, { model, onProgress: (l) => lines.push(l) })));
    expect(r.degraded).toContain('oracle-round2');
    expect(r.degraded).not.toContain('stories-round2');
    expect(r.partial).toBe(false);
    expect(r.oracle).toMatchObject({ built: true, refreshed: false });
    expect(purposes).toContain('stories-cart-2');
    expect(r.stories.total).toBeGreaterThan(12); // 4 истории кассеты + 8 базовых + раунд 2
    expect(Object.keys(byLaw(r)).sort()).toEqual(['L1', 'L2', 'L3']);
    const warn = lines.find((l) => l.includes('оракул не обновлён'));
    expect(warn).toContain('Ответ модели обрезан');
    expect(warn).not.toContain('вторая строка');
    expect(warn).not.toContain('второй раунд историй пропущен');
  });

  it('бюджет модели исчерпан на обновлении: degraded model-budget, раунд 2 идёт с оракулом первого раунда, не partial', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const purposes: string[] = [];
    const model = cassetteModel(e, 'oracle-cart', {
      spy: (req) => {
        purposes.push((req as { purpose: string }).purpose);
        if ((req as { purpose: string }).purpose === 'oracle2-cart-1') throw new ModelBudgetError('бюджет');
      },
    });
    const r = await runExplore(await withBrowserCassette('round2-7', opts(e, { model })));
    expect(r.degraded).toContain('model-budget');
    expect(r.degraded).not.toContain('oracle-round2');
    expect(r.partial).toBe(false);
    expect(r.oracle.refreshed).toBe(false);
    expect(purposes).toContain('stories-cart-2');
    expect(r.findings.length).toBeGreaterThan(0);
  });

  it('браузерный бюджет кончается, пока обновление оракула в полёте: прогон завершается browser-budget, обновление дожидается, необработанных отказов нет', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const model = cassetteModel(e, 'oracle-cart', {
      spy: (req) => {
        if ((req as { purpose: string }).purpose.startsWith('oracle2-cart-')) {
          e.cfg.budget.browser_minutes = 0;
          throw new ModelOutputError('сбой обновления');
        }
      },
    });
    const r = await runExplore(await withBrowserCassette('round2-6', opts(e, { model })));
    expect(r.degraded).toContain('browser-budget');
    expect(r.degraded).toContain('oracle-round2');
    expect(r.oracle.refreshed).toBe(false);
  });

  it('ModelConfigError (контекст слишком длинный) на обновлении не убивает прогон: degraded oracle-round2 с первой строкой, находки первого раунда есть', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const lines: string[] = [];
    const model = cassetteModel(e, 'oracle-cart', {
      spy: (req) => {
        if ((req as { purpose: string }).purpose.startsWith('oracle2-')) throw new ModelConfigError('maximum context length exceeded\nвторая строка');
      },
    });
    const r = await runExplore(await withBrowserCassette('round2-8', opts(e, { model, onProgress: (l) => lines.push(l) })));
    expect(r.degraded).toContain('oracle-round2');
    expect(r.partial).toBe(false);
    expect(r.oracle.refreshed).toBe(false);
    expect(Object.keys(byLaw(r)).sort()).toEqual(['L1', 'L2', 'L3']);
    const warn = lines.find((l) => l.includes('оракул не обновлён'));
    expect(warn).toContain('maximum context length exceeded');
    expect(warn).not.toContain('вторая строка');
    expect(warn).not.toContain('второй раунд историй пропущен');
  });

  it('политика ошибок модели: фатальна только ModelAuthError, но не ModelConfigError; сырые ошибки провайдера не фатальны', () => {
    expect(isFatalModelError(new ModelAuthError('нет ключа'))).toBe(true);
    expect(isFatalModelError(new ModelConfigError('400'))).toBe(false);
    expect(isFatalModelError(new ModelOutputError('x'))).toBe(false);
    expect(isFatalModelError(Object.assign(new Error('413 payload too large'), { status: 413 }))).toBe(false);
  });

  it('обновлённый оракул падает на клике «Удалить …» из записи истории: ошибка уходит в следующую попытку, оракул не принят и не сохранён', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const cassette = await cassetteWithOracle2((src) => src.replace('if (target) {', "if (target) {\n        throw new Error('нет модели удаления');"));
    const reqs: { purpose: string; payload?: Record<string, unknown> }[] = [];
    const r = await runExplore(await withBrowserCassette('round2-9', opts(e, { model: modelFromDir(e, cassette, (req) => reqs.push(req as { purpose: string; payload?: Record<string, unknown> })) })));
    const retry = reqs.find((q) => q.purpose === 'oracle2-cart-2');
    expect(JSON.stringify(retry?.payload?.previous)).toContain('нет модели удаления');
    expect(r.oracle.refreshed).toBe(false);
    expect(r.degraded).toContain('oracle-round2');
    expect(await readFile(oraclePath(dir, 'cart'), 'utf8')).not.toContain('нет модели удаления');
    expect(r.findings.length).toBeGreaterThan(0);
  });

  it('обновлённый оракул ослеп на законе L1 (зрячих на обходе меньше): отвергнут, прежний оракул остаётся, раунд 2 идёт с ним', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const cassette = await cassetteWithOracle2((src) => src.replace('if (cart.total !== want) {', 'if (false) {').replace("shown !== String(want)", 'false'));
    const purposes: string[] = [];
    const r = await runExplore(await withBrowserCassette('round2-10', opts(e, { model: modelFromDir(e, cassette, (req) => purposes.push((req as { purpose: string }).purpose)) })));
    expect(r.degraded).toContain('oracle-round2');
    expect(r.oracle.refreshed).toBe(false);
    expect(purposes).toContain('stories-cart-2');
    expect(await readFile(oraclePath(dir, 'cart'), 'utf8')).not.toContain('if (false) {');
    expect(Object.keys(byLaw(r)).sort()).toEqual(['L1', 'L2', 'L3']);
  });
});

describe('explore: второй раунд историй', () => {
  it('второй раунд: новые экраны уходят модели, его истории играются, id продолжаются', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const reqs: { purpose: string; payload?: unknown }[] = [];
    const r = await runExplore(await withBrowserCassette('round2-11', opts(e, { model: cassetteModel(e, 'oracle-cart', { spy: (req) => reqs.push(req as { purpose: string; payload?: unknown }) }) })));
    expect(reqs.filter((q) => q.purpose.startsWith('stories-')).map((q) => q.purpose)).toEqual(['stories-cart-1', 'stories-cart-2', 'stories-cart-2-retry']); // в раунде 2 одна история с действием: слабый ответ, повтор (кассеты нет — сбой нефатален)
    const r2 = reqs.find((q) => q.purpose === 'stories-cart-2')!;
    const payload = JSON.stringify(r2.payload);
    expect(payload).toContain('"screens"');
    expect(payload).toContain('Удалить Яблоко');
    const stories = await loadStories(dir, 'cart');
    // id продолжаются без пропусков: 4 истории кассеты раунда 1, базовые раунда 1, история кассеты раунда 2, базовые раунда 2
    expect(stories.map((x) => x.id)).toEqual(stories.map((_, i) => `S${i + 1}`));
    expect(stories.slice(0, 4).every((x) => x.steps.length > 0)).toBe(true);
    // история кассеты раунда 2 целиком (S2 кассеты раунда 1 тоже кончается «Удалить Яблоко»)
    const round2Steps = [{ kind: 'goto', path: '/cart' }, { kind: 'click', role: 'button', name: 'Добавить яблоко' }, { kind: 'click', role: 'button', name: 'Удалить Яблоко' }];
    const viaModel2 = stories.find((x) => JSON.stringify(x.steps) === JSON.stringify(round2Steps));
    expect(viaModel2).toBeDefined();
    expect(viaModel2!.id).toBe('S13'); // раньше была S5: теперь между ними 8 базовых историй раунда 1
    expect(r.stories.total).toBe(stories.length);
    expect(r.stories.played).toBe(stories.length);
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
    const r = await runExplore(await withBrowserCassette('round2-12', opts(e, { model, onProgress: (l) => lines.push(l) })));
    expect(r.degraded).toContain('stories-round2');
    expect(r.degraded).not.toContain('model-budget');
    expect(r.partial).toBe(false);
    expect(r.stories.total).toBe(30); // 4 истории кассеты + базовые: 8 в раунде 1 и 18 в раунде 2 (потолок max(4, 25% от 120) = 30 на раунд, остаток бюджета)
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
      const r = await runExplore(await withBrowserCassette('round2-13', opts(e, { model, onProgress: (l) => { if (/^История S4:/.test(l)) setTimeout(() => { jump = 3_600_000; }, 0); } })));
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
    await runExplore(await withBrowserCassette('round2-14', opts(e, { model: cassetteModel(e, 'oracle-cart', { spy: (req) => purposes.push((req as { purpose: string }).purpose) }) })));
    expect(purposes.filter((p) => p.startsWith('stories-'))).toEqual(['stories-cart-1']);
  });

  it('история модели только goto: базовые истории дают экраны, поэтому раунд 2 всё же идёт (оба ответа слабые, оба раза повтор)', { timeout: 900_000 }, async () => {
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
      charge: (u) => real.charge(u),
      exhausted: () => real.exhausted(),
      get spentUsd() { return real.spentUsd; },
      get spentTokens() { return real.spentTokens; },
      get costKnown() { return real.costKnown; },
      get warnings() { return real.warnings; },
    };
    await runExplore(await withBrowserCassette('round2-15', opts(e, { model })));
    expect(purposes.filter((p) => p.startsWith('stories-'))).toEqual(['stories-cart-1', 'stories-cart-1-retry', 'stories-cart-2', 'stories-cart-2-retry']);
  });
});

describe('explore: базовые истории без модели', () => {
  it('после историй модели проигрываются базовые: прогресс «Базовые истории: N», id продолжают корпус, законы — все зрячие', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const lines: string[] = [];
    const r = await runExplore(await withBrowserCassette('round2-16', opts(e, { model: cassetteModel(e, 'oracle-cart'), onProgress: (l) => lines.push(l) })));
    const line = lines.find((l) => /^Базовые истории: \d+$/.test(l));
    expect(line).toBeDefined();
    const n = Number(/\d+/.exec(line!)![0]);
    expect(n).toBeGreaterThan(0);
    const stories = await loadStories(dir, 'cart');
    const ids = stories.map((s) => Number(s.id.slice(1)));
    expect(new Set(ids).size).toBe(ids.length);
    // базовая история: двойное нажатие одной кнопки и пауза 300 в конце
    const dbl = stories.find((s) => s.steps.length === 4 && s.steps[1]!.kind === 'click' && JSON.stringify(s.steps[1]) === JSON.stringify(s.steps[2]) && s.steps[3]!.kind === 'wait');
    expect(dbl).toBeDefined();
    expect(dbl!.laws).toEqual(['L1', 'L2', 'L3']);
    expect(r.stories.total).toBeGreaterThanOrEqual(5);
  });
});
