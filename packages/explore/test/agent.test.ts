import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { AGENT_MAX_TOKENS, GOALS_SYSTEM_PROMPT, MAX_SCREENS, ORACLE_SYSTEM_PROMPT, MAX_SCREENS_PER_STORY, MAX_SCREEN_ARIA_CHARS, newScreens, proposeGoals, proposeStories, writeOracle } from '../src/agent.js';
import { AGENT_RULES, agentNote } from '../src/recorder.js';
import type { AreaContext } from '../src/context.js';
import type { ExploreConfig } from '../src/config.js';
import type { Law } from '../src/laws.js';
import { createModelClient, ModelOutputError, type Transport } from '../src/model.js';
import { MAX_ARIA_CHARS, TRUNCATED_MARK, truncateAria, type Observation, type Step } from '../src/observe.js';

const honest = await readFile(fileURLToPath(new URL('./fixtures/oracles/cart-honest.ts', import.meta.url)), 'utf8');
const model: ExploreConfig['model'] = { base_url: 'http://llm.test/v1', id: 'm', api_key_env: 'K', structured: 'json_schema' };

const ok = (value: unknown): ReturnType<Transport> => Promise.resolve({ value, inputTokens: 10, outputTokens: 10, stop: 'end_turn' });
const client = (values: unknown[], secrets: string[] = []) => {
  let i = 0;
  const spy = vi.fn<Transport>(() => ok(values[Math.min(i++, values.length - 1)]));
  return { spy, model: createModelClient({ model, budgetUsd: 5, secrets, transport: spy }) };
};

const laws: Law[] = [
  { id: 'L1', text: 'Итог корзины равен сумме позиций минус скидка', status: 'accepted', endpoints: ['GET /api/cart'], observes: [{ net: 'GET /api/cart', json: '$.total' }], source: 'walk:/cart' },
  { id: 'L2', text: 'Дублей позиций нет', status: 'draft', endpoints: [], observes: [], source: 'walk:/cart' },
];
const walk = { pages: [{ path: '/cart', aria: '- heading "Корзина"' }], responses: [] };
const ctx: AreaContext = { tests: [], source: [], walk, truncated: [], sources: ['walk:/cart'] };
const obs = (total: number, extra: Record<string, unknown> = {}): Observation => ({
  path: '/cart',
  aria: `- status "Итог": "${total}"`,
  net: [{ method: 'GET', path: '/api/cart', status: 200, json: { items: [], discount: 0, total, count: 0, ...extra } }],
});
const throwing = "export default { initial() { return {}; }, apply(s) { return s; }, check() { throw new Error('boom'); } };";

describe('writeOracle', () => {
  it('writeOracle asks for low reasoning', async () => {
    const { spy, model: m } = client([{ source: throwing }, { source: honest }]);
    await writeOracle(ctx, laws, [obs(0)], m, 'cart');
    await writeOracle(ctx, laws, [obs(0)], m, 'cart', { purposePrefix: 'oracle2' });
    const calls = spy.mock.calls.map((c) => [c[0].purpose, c[0].reasoningEffort]);
    expect(calls.some(([p]) => /^oracle-/.test(p as string))).toBe(true);
    expect(calls.some(([p]) => /^oracle2-/.test(p as string))).toBe(true);
    for (const [, r] of calls) expect(r).toBe('low');
  });
  it('writeOracle asks for the fastest provider', async () => {
    const { model: m } = client([{ source: honest }]);
    const gen = vi.spyOn(m, 'generate');
    await writeOracle(ctx, laws, [obs(0)], m, 'cart');
    expect(gen.mock.calls.length).toBeGreaterThan(0);
    for (const c of gen.mock.calls) expect(c[0].fast).toBe(true);
  });
  it('оракул с исключением переписывается: 2 вызова, attempts 2, ошибка идёт в следующий запрос', async () => {
    const { spy, model: m } = client([{ source: throwing }, { source: honest }]);
    const r = await writeOracle(ctx, laws, [obs(0)], m, 'cart');
    expect(r).toMatchObject({ attempts: 2, built: true, source: honest });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]![0].purpose).toBe('oracle-cart-1');
    expect(spy.mock.calls[1]![0].purpose).toBe('oracle-cart-2');
    expect(spy.mock.calls[1]![0].user).toContain('boom');
  });

  it('расхождение на обходе не причина править: 1 вызов', async () => {
    const { spy, model: m } = client([{ source: honest }]);
    // total 5 при пустой корзине: оракул видит нарушение, но не падает
    const r = await writeOracle(ctx, laws, [obs(5)], m, 'cart');
    expect(r).toMatchObject({ attempts: 1, built: true });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('три неудачи подряд: built false', async () => {
    const { spy, model: m } = client([{ source: 'export default {' }, { source: throwing }, { source: 'const x = ;' }]);
    const r = await writeOracle(ctx, laws, [obs(0)], m, 'cart');
    expect(r).toMatchObject({ attempts: 3, built: false });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('в запрос не попадают секреты и поля session', async () => {
    const { spy, model: m } = client([{ source: honest }], ['s3cr3t-val-42']);
    await writeOracle(ctx, laws, [obs(0, { session: 'abc-session', note: 'x s3cr3t-val-42 y' })], m, 'cart');
    const user = spy.mock.calls[0]![0].user;
    expect(user).not.toContain('s3cr3t-val-42');
    expect(user).not.toContain('abc-session');
    expect(user).toContain('"total": 0');
  });
});

describe('writeOracle: проверка на записях историй', () => {
  const applyThrows = "export default { initial() { return {}; }, apply(s, step) { if (step.kind === 'click') throw new Error('нет модели клика'); return s; }, check() { return []; } };";
  const clickRec = { steps: [{ kind: 'goto', path: '/cart' }, { kind: 'click', role: 'button', name: 'Удалить Яблоко' }] as Step[], observations: [obs(0), obs(0)] };
  it('оракул, падающий на клике из записи истории, — неудачная попытка; ошибка идёт в следующий запрос', async () => {
    const { spy, model: m } = client([{ source: applyThrows }, { source: honest }]);
    const r = await writeOracle(ctx, laws, [obs(0)], m, 'cart', { validate: [clickRec] });
    expect(r).toMatchObject({ attempts: 2, built: true, source: honest });
    const second = JSON.parse(spy.mock.calls[1]![0].user);
    expect(second.previous.error).toContain('№1');
    expect(second.previous.error).toContain('нет модели клика');
  });
  it('без validate тот же оракул принимается (обход только goto)', async () => {
    const { model: m } = client([{ source: applyThrows }]);
    expect(await writeOracle(ctx, laws, [obs(0)], m, 'cart')).toMatchObject({ attempts: 1, built: true });
  });
  it('падает на всех трёх попытках: built false', async () => {
    const { model: m } = client([{ source: applyThrows }]);
    expect(await writeOracle(ctx, laws, [obs(0)], m, 'cart', { validate: [clickRec] })).toMatchObject({ attempts: 3, built: false });
  });
});

describe('writeOracle: негодный ответ модели', () => {
  it('обрезанный ответ — неудачная попытка: следующая получает previous с ошибкой и строит оракул', async () => {
    let i = 0;
    const spy = vi.fn<Transport>(() => (i++ === 0
      ? Promise.resolve({ value: null, inputTokens: 1, outputTokens: 1, stop: 'max_tokens' as const })
      : ok({ source: honest })));
    const m = createModelClient({ model, budgetUsd: 5, secrets: [], transport: spy });
    const r = await writeOracle(ctx, laws, [obs(0)], m, 'cart');
    expect(r).toMatchObject({ attempts: 2, built: true, source: honest });
    const second = JSON.parse(spy.mock.calls[1]![0].user);
    expect(second.previous.error).toMatch(/обрезан/);
  });
  it('обрезан во всех трёх попытках -> ModelOutputError наружу', async () => {
    const spy = vi.fn<Transport>(() => Promise.resolve({ value: null, inputTokens: 1, outputTokens: 1, stop: 'max_tokens' as const }));
    const m = createModelClient({ model, budgetUsd: 5, secrets: [], transport: spy });
    await expect(writeOracle(ctx, laws, [obs(0)], m, 'cart')).rejects.toBeInstanceOf(ModelOutputError);
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

describe('лимит ответа агента', () => {
  it('оракул и истории просят AGENT_MAX_TOKENS (48000), а не 16000 по умолчанию', async () => {
    const o = client([{ source: honest }]);
    await writeOracle(ctx, laws, [obs(0)], o.model, 'cart');
    expect(o.spy.mock.calls[0]![0].maxTokens).toBe(AGENT_MAX_TOKENS);
    const s = client([{ stories: [] }]);
    await proposeStories(laws, honest, walk, s.model, 'cart', 2);
    expect(s.spy.mock.calls[0]![0].maxTokens).toBe(48000);
  });
});

describe('proposeStories', () => {
  it('отбрасывает wait.ms 5000, неизвестный закон и пустые истории; id идут S1, S2', async () => {
    const goto = { kind: 'goto', path: '/cart' };
    const { spy, model: m } = client([
      {
        stories: [
          { laws: ['L1'], steps: [goto, { kind: 'wait', ms: 5000 }] },
          { laws: ['L9'], steps: [goto] },
          { laws: ['L2'], steps: [goto] },
          { laws: ['L1'], steps: [] },
          { laws: ['L1'], steps: [goto, { kind: 'click', role: 'button', name: 'Добавить яблоко' }, { kind: 'wait', ms: 300 }] },
          { laws: ['L1'], steps: [{ kind: 'click', role: 'button' }] },
          { laws: ['L1'], steps: [goto, { kind: 'back' }] },
        ],
      },
    ]);
    const s = await proposeStories(laws, honest, walk, m, 'cart', 10);
    expect(s.map((x) => x.id)).toEqual(['S1', 'S2']);
    expect(s[0]!.steps).toEqual([goto, { kind: 'click', role: 'button', name: 'Добавить яблоко' }, { kind: 'wait', ms: 300 }]);
    expect(s[1]!.steps).toEqual([goto, { kind: 'back' }]);
    expect(spy.mock.calls[0]![0].purpose).toBe('stories-cart-1');
  });

  it('limit обрезает список; секреты не попадают в запрос', async () => {
    const st = { laws: ['L1'], steps: [{ kind: 'goto', path: '/cart' }] };
    const { spy, model: m } = client([{ stories: [st, st, st] }], ['s3cr3t-val-42']);
    const s = await proposeStories(laws, 'const k = "s3cr3t-val-42";', walk, m, 'cart', 2);
    expect(s).toHaveLength(2);
    expect(spy.mock.calls[0]![0].user).not.toContain('s3cr3t-val-42');
  });
});

describe('newScreens', () => {
  const goto: Step = { kind: 'goto', path: '/cart' };
  const add: Step = { kind: 'click', role: 'button', name: 'Добавить яблоко' };
  const del: Step = { kind: 'click', role: 'button', name: 'Удалить Яблоко' };
  const o = (aria: string, path = '/cart'): Observation => ({ path, aria, net: [] });
  const rec = (steps: Step[], observations: Observation[]) => ({ steps, observations });

  it('экран с aria из обхода (после trim) не новый; новый получает префикс шагов до себя включительно', () => {
    const story = { id: 'S1', laws: ['L1'], steps: [goto, add, del] };
    const r = newScreens(walk, [{ story, recorded: rec(story.steps, [o('- heading "Корзина"\n'), o('- button "Удалить Яблоко"'), o('- text "пусто"')]) }]);
    expect(r).toEqual([
      { path: '/cart', aria: '- button "Удалить Яблоко"', steps: [goto, add] },
      { path: '/cart', aria: '- text "пусто"', steps: [goto, add, del] },
    ]);
  });

  it('дубли по тексту отбрасываются, остаётся первое появление (в порядке историй)', () => {
    const a = { id: 'S1', laws: ['L1'], steps: [goto, add] };
    const b = { id: 'S2', laws: ['L1'], steps: [goto, add, add] };
    const r = newScreens(walk, [
      { story: a, recorded: rec(a.steps, [o('- heading "Корзина"'), o('- x "1"')]) },
      { story: b, recorded: rec(b.steps, [o('- heading "Корзина"'), o(' - x "1" '), o('- x "2"')]) },
    ]);
    expect(r.map((s) => s.aria)).toEqual(['- x "1"', '- x "2"']);
    expect(r[0]!.steps).toEqual([goto, add]);
    expect(r[1]!.steps).toEqual([goto, add, add]);
  });

  it('из истории берутся последние 3 новых экрана; всего не больше 12; длинная aria обрезается с маркером', () => {
    const steps: Step[] = Array.from({ length: 20 }, () => add);
    const one = { id: 'S1', laws: ['L1'], steps };
    const r1 = newScreens(walk, [{ story: one, recorded: rec(steps, steps.map((_, i) => o(`- x "${i}"`))) }]);
    expect(MAX_SCREENS_PER_STORY).toBe(3);
    expect(r1.map((s) => s.aria)).toEqual(['- x "17"', '- x "18"', '- x "19"']);
    expect(r1[2]!.steps).toHaveLength(20);
    const many = Array.from({ length: 6 }, (_, k) => ({ id: `S${k}`, laws: ['L1'], steps: [add, add, add, add] }));
    const r = newScreens(walk, many.map((st, k) => ({ story: st, recorded: rec(st.steps, st.steps.map((_, i) => o(`- y "${k}-${i}"`))) })));
    expect(r).toHaveLength(MAX_SCREENS);
    expect(r.map((s) => s.aria)).toEqual(many.slice(0, 4).flatMap((_, k) => [1, 2, 3].map((i) => `- y "${k}-${i}"`)));
    const long = newScreens(walk, [{ story: { id: 'S1', laws: ['L1'], steps: [goto] }, recorded: rec([goto], [o('- x ' + 'я'.repeat(MAX_SCREEN_ARIA_CHARS + 50))]) }]);
    expect(long[0]!.aria.endsWith(TRUNCATED_MARK)).toBe(true);
    expect(long[0]!.aria).toHaveLength(MAX_SCREEN_ARIA_CHARS + TRUNCATED_MARK.length);
  });

  it('aria обхода приводится к виду наблюдений: обрезка и маскирование секретов не делают страницу «новой»', () => {
    const big = '- text "' + 'я'.repeat(MAX_ARIA_CHARS + 500) + '"';
    const w = { ...walk, pages: [...walk.pages, { path: '/big', aria: big }, { path: '/me', aria: '- text "token s3cret-xyz"' }] } as typeof walk;
    const st = { id: 'S1', laws: ['L1'], steps: [goto, add] };
    const r = newScreens(w, [{ story: st, recorded: rec(st.steps, [o(truncateAria(big), '/big'), o('- text "token ***"', '/me')]) }], ['s3cret-xyz']);
    expect(r).toEqual([]);
  });
});

describe('proposeStories, раунд 2', () => {
  it('purpose stories-cart-2, screens в запросе; в раунде 1 screens нет', async () => {
    const screens = [{ path: '/cart', aria: '- button "Удалить Яблоко"', steps: [{ kind: 'goto', path: '/cart' } as Step] }];
    const st = { laws: ['L1'], steps: [{ kind: 'goto', path: '/cart' }] };
    const r2 = client([{ stories: [st] }]);
    await proposeStories(laws, honest, walk, r2.model, 'cart', 3, { screens, round: 2 });
    expect(r2.spy.mock.calls[0]![0].purpose).toBe('stories-cart-2');
    expect(r2.spy.mock.calls[0]![0].user).toContain('Удалить Яблоко');
    expect(r2.spy.mock.calls[0]![0].maxTokens).toBe(AGENT_MAX_TOKENS);
    const r1 = client([{ stories: [st] }]);
    await proposeStories(laws, honest, walk, r1.model, 'cart', 3);
    expect(r1.spy.mock.calls[0]![0].user).not.toContain('"screens"');
  });
});

describe('proposeStories: повтор слабого ответа', () => {
  const goto = { kind: 'goto', path: '/cart' };
  const act = (n: string) => ({ laws: ['L1'], steps: [goto, { kind: 'click', role: 'button', name: n }] });
  const trivial = { laws: ['L1'], steps: [goto] };
  const trivial2 = { laws: ['L1'], steps: [goto, { kind: 'wait', ms: 1 }] };
  const trivial3 = { laws: ['L1'], steps: [goto, { kind: 'wait', ms: 2 }] };

  it('одна тривиальная история: второй запрос stories-cart-1-retry с previous, результаты объединены без дублей', async () => {
    const { spy, model: m } = client([{ stories: [trivial] }, { stories: [trivial, act('A'), act('B'), act('C')] }]);
    const s = await proposeStories(laws, honest, walk, m, 'cart', 10);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]![0].purpose).toBe('stories-cart-1-retry');
    const payload = JSON.parse(spy.mock.calls[1]![0].user);
    expect(payload.previous.stories).toEqual([trivial]);
    expect(payload.previous.problem).toMatch(/не меньше 3 историй с click\/fill/);
    expect(s.map((x) => x.id)).toEqual(['S1', 'S2', 'S3', 'S4']);
    expect(s).toHaveLength(4);
  });

  it('достаточно историй с действиями: повтора нет; раунд 2 даёт purpose …-2-retry', async () => {
    const ok3 = client([{ stories: [act('A'), act('B'), act('C')] }]);
    await proposeStories(laws, honest, walk, ok3.model, 'cart', 10);
    expect(ok3.spy).toHaveBeenCalledTimes(1);
    const r2 = client([{ stories: [trivial] }]);
    await proposeStories(laws, honest, walk, r2.model, 'cart', 10, { round: 2 });
    expect(r2.spy.mock.calls[1]![0].purpose).toBe('stories-cart-2-retry');
  });

  it('бюджет 2 (limit 3): две хорошие истории не вызывают повтор', async () => {
    const r = client([{ stories: [act('A'), act('B')] }]);
    const s = await proposeStories(laws, honest, walk, r.model, 'cart', 3);
    expect(r.spy).toHaveBeenCalledTimes(1);
    expect(s).toHaveLength(2);
  });

  it('повтор не даёт переполнения: объединённый список режется до реального бюджета (limit - 1)', async () => {
    const r = client([{ stories: [trivial] }, { stories: [act('A'), act('B'), act('C'), act('D')] }]);
    const s = await proposeStories(laws, honest, walk, r.model, 'cart', 4);
    expect(r.spy).toHaveBeenCalledTimes(2);
    expect(s).toHaveLength(3);
  });

  it('переполнение первым ответом сохраняется (длина больше бюджета), повтора нет', async () => {
    const r = client([{ stories: [trivial, trivial2, trivial3] }]);
    const s = await proposeStories(laws, honest, walk, r.model, 'cart', 3);
    expect(r.spy).toHaveBeenCalledTimes(1);
    expect(s).toHaveLength(3);
  });

  it('ошибка повтора нефатальна: остаётся первый ответ, причина в onRetryError', async () => {
    let n = 0;
    const spy = vi.fn<Transport>(() => (n++ === 0 ? ok({ stories: [trivial] }) : Promise.resolve({ value: null, inputTokens: 1, outputTokens: 1, stop: 'max_tokens' as const })));
    const m = createModelClient({ model, budgetUsd: 5, secrets: [], transport: spy });
    const errs: unknown[] = [];
    const s = await proposeStories(laws, honest, walk, m, 'cart', 10, { onRetryError: (e) => errs.push(e) });
    expect(s).toHaveLength(1);
    expect(errs).toHaveLength(1);
  });

  it('отмена на повторе выходит наружу', async () => {
    let n = 0;
    const spy = vi.fn<Transport>(() => (n++ === 0 ? ok({ stories: [trivial] }) : Promise.reject(new Error('aborted'))));
    const m = createModelClient({ model, budgetUsd: 5, secrets: [], transport: spy });
    const ac = new AbortController();
    ac.abort();
    await expect(proposeStories(laws, honest, walk, m, 'cart', 10, { signal: ac.signal })).rejects.toThrow();
  });
});

describe('proposeGoals', () => {
  const gctx: AreaContext = { ...ctx, hints: 'Создай заказ с дробным количеством', tests: [{ file: 'cart.spec.ts', text: 'test-body-42' }], source: [{ file: 'cart.ts', text: 'src-body-7' }] };

  it('payload содержит hints, tests, source и только принятые законы; purpose goals-case-1', async () => {
    const { spy, model: m } = client([{ goals: [{ goal: 'Добавить яблоко и открыть корзину', laws: ['L1'] }] }]);
    const g = await proposeGoals(laws, gctx, walk, m, 'case', 5);
    expect(g).toEqual([{ goal: 'Добавить яблоко и открыть корзину', laws: ['L1'] }]);
    const call = spy.mock.calls[0]![0];
    expect(call.purpose).toBe('goals-case-1');
    expect(call.maxTokens).toBe(AGENT_MAX_TOKENS);
    expect(call.user).toContain('Создай заказ с дробным количеством');
    expect(call.user).toContain('test-body-42');
    expect(call.user).toContain('src-body-7');
    expect(call.user).toContain('Корзина');
    expect(call.user).not.toContain('Дублей позиций нет');
  });

  it('неизвестный закон и пустая цель отброшены, limit соблюдён, round уходит в purpose', async () => {
    const ok1 = { goal: 'Цель', laws: ['L1'] };
    const { spy, model: m } = client([{ goals: [{ goal: 'Чужая', laws: ['L9'] }, { goal: '  ', laws: ['L1'] }, { goal: 'Без законов', laws: [] }, ok1, ok1, ok1] }]);
    const g = await proposeGoals(laws, gctx, walk, m, 'case', 2, { round: 2, screens: [{ path: '/x', aria: '- main', steps: [] }] });
    expect(g).toHaveLength(2);
    expect(spy.mock.calls[0]![0].purpose).toBe('goals-case-2');
    expect(spy.mock.calls[0]![0].user).toContain('/x');
  });
});

describe('proposeGoals suspicions', () => {
  const gctx: AreaContext = { ...ctx, tests: [], source: [] };
  const susp = [
    { id: 'S1', title: 'Rounding', where: 'a.ts:1', field: 'Hours', input: '1.5', expected: '1:30', truth: 'code', steps: ['open /hours', 'fill'], confidence: 'high' as const },
    { id: 'S2', title: 'Bare', where: 'b.ts:2', field: '', truth: 'code', steps: ['open /x'], confidence: 'low' as const, unproven: true },
  ];
  it('round 2 passes suspicions with only the allowed keys; absent otherwise', async () => {
    const { spy, model: m } = client([{ goals: [] }, { goals: [] }]);
    await proposeGoals(laws, gctx, walk, m, 'case', 2, { round: 2, suspicions: susp });
    const user = spy.mock.calls[0]![0].user as string;
    const payload = JSON.parse(user.slice(user.indexOf('{')));
    expect(payload.suspicions).toEqual([
      { id: 'S1', title: 'Rounding', field: 'Hours', input: '1.5', expected: '1:30', steps: ['open /hours', 'fill'] },
      { id: 'S2', title: 'Bare', steps: ['open /x'] },
    ]);
    await proposeGoals(laws, gctx, walk, m, 'case', 2, { round: 2 });
    expect(spy.mock.calls[1]![0].user).not.toContain('suspicions');
    expect(GOALS_SYSTEM_PROMPT).toContain('suspicions');
  });
  it('suspicion goal with a known law is kept in order; one with no laws is dropped', async () => {
    const { model: m } = client([{ goals: [{ goal: 'Подозрение', laws: ['L1'] }, { goal: 'Без закона', laws: [] }, { goal: 'Другая', laws: ['L1'] }] }]);
    const g = await proposeGoals(laws, gctx, walk, m, 'case', 5, { round: 2, suspicions: susp });
    expect(g.map((x) => x.goal)).toEqual(['Подозрение', 'Другая']);
  });
});

describe('relation laws in prompts', () => {
  const loc = { kind: 'label', value: 'Hours' } as const;
  const rel: Law = {
    id: 'L3', text: 'Часы переводятся в формат ч:мм', status: 'draft', endpoints: [], observes: [], source: 's', kind: 'relation',
    input: { page: '/hours', locator: loc }, rule: '3.40 -> 3:24', output: 'строка списка', probes: [{ values: ['1.5'] }], examples: ['3.40 -> 3:24'], stories: ['S1'],
  };
  const o = (net: Observation['net'] = [], aria = '- row "x"'): Observation => ({ path: '/hours', aria, net });
  const played = [{
    story: { id: 'S1', laws: ['L3'], steps: [] },
    recorded: {
      steps: [{ kind: 'goto', path: '/hours' }, { kind: 'fill', locator: loc, value: '3.40' }, { kind: 'click', role: 'button', name: 'Save' }, { kind: 'goto', path: '/list' }] as Step[],
      observations: [o(), o(), o([{ method: 'POST', path: '/api/t', status: 201 }]), o()],
    },
  }];

  it('ORACLE_SYSTEM_PROMPT не говорит об отношениях: их проверяет код', () => {
    expect(ORACLE_SYSTEM_PROMPT).not.toContain("kind 'relation'");
    expect(ORACLE_SYSTEM_PROMPT).not.toContain('step.value');
  });

  it('writeOracle не передаёт модели законы-отношения', async () => {
    const { spy, model: m } = client([{ source: honest }]);
    await writeOracle(ctx, [rel, laws[0]!], [obs(0)], m, 'cart', {});
    const user = spy.mock.calls[0]![0].user;
    expect(user).not.toContain('"relations"');
    expect(user).not.toContain('"rule"');
    expect(user).not.toContain('L3');
    expect(user).toContain(laws[0]!.id);
  });

  it('GOALS_SYSTEM_PROMPT и proposeGoals с probes', async () => {
    expect(GOALS_SYSTEM_PROMPT).toContain('ожидаемый результат');
    const { spy, model: m } = client([{ goals: [{ goal: 'g', laws: ['L3'] }] }]);
    const probes = [{ law: 'L3', input: rel.input!, values: ['1.5'] }];
    const r = await proposeGoals([rel], ctx, walk, m, 'cart', 3, { probes });
    expect(r).toEqual([{ goal: 'g', laws: ['L3'] }]);
    expect(spy.mock.calls[0]![0].user).toContain('"probes"');
  });

  it('AGENT_RULES: свидетельствует, а не чинит', () => {
    expect(AGENT_RULES).toContain('не исправляй');
    expect(AGENT_RULES).toContain('заполни форму и сохрани');
  });

  it('agentNote: обрезка и маскирование', () => {
    const n = agentNote(`пароль hunter2 ${'я'.repeat(3000)}`, { v: 'hunter2' }, ['hunter2']);
    expect(n.answer.length).toBe(2000);
    expect(n.answer).not.toContain('hunter2');
    expect(n.qa).toEqual({ v: '***' });
    expect(agentNote('ok', undefined, [])).toEqual({ answer: 'ok' });
  });
});
