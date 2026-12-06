import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Law } from '../src/laws.js';
import type { Observation, Step } from '../src/observe.js';
import { checkStory, compileOracle } from '../src/oracle.js';
import * as oracleMod from '../src/oracle.js';
import { corruptions, localCorruptions, MAX_LOCAL_CORRUPTIONS, selfCheck } from '../src/selfcheck.js';

const src = (n: string) => readFile(fileURLToPath(new URL(`./fixtures/oracles/${n}.ts`, import.meta.url)), 'utf8');

const cartObs = (items: { name: string; price: number }[], total: number): Observation => ({
  path: '/cart',
  aria: `- heading "Корзина" [level=1]\n- list "Позиции"\n- status "Итог": "${total}"\n- status "Позиций": "${items.length}"`,
  net: [{ method: 'GET', path: '/api/cart', status: 200, json: { items, discount: items.length ? 10 : 0, total, count: items.length } }],
});
const apple = { name: 'Яблоко', price: 100 };
const pear = { name: 'Груша', price: 150 };
const story = {
  steps: [
    { kind: 'goto', path: '/cart' },
    { kind: 'click', role: 'button', name: 'Добавить яблоко' },
    { kind: 'click', role: 'button', name: 'Добавить грушу' },
  ] as Step[],
  observations: [cartObs([], 0), cartObs([apple], 90), cartObs([apple, pear], 240)],
};
const law = (over: Partial<Law> = {}): Law => ({
  id: 'L1',
  text: 'Итог корзины равен сумме позиций минус скидка',
  status: 'accepted',
  endpoints: ['GET /api/cart'],
  observes: [{ net: 'GET /api/cart', json: '$.total' }, { screen: { role: 'status', name: 'Итог' } }],
  source: 'walk:/cart',
  ...over,
});

describe('самопроверка оракула', () => {
  it('честный оракул: закон зрячий', async () => {
    const o = await compileOracle(await src('cart-honest'));
    expect(selfCheck(o, [law()], story)).toEqual([{ lawId: 'L1', sighted: true }]);
  });

  it('тавтологичный оракул: слепой на согласованной порче, хотя одиночные замечает', async () => {
    const o = await compileOracle(await src('cart-tautology'));
    expect(selfCheck(o, [law()], story)).toEqual([{ lawId: 'L1', sighted: false, reason: 'no-consistent-detected' }]);
    const cs = corruptions(law(), story.observations);
    const single = cs.filter((c) => c.kind === 'single');
    expect(single).toHaveLength(2);
    // одиночная порча расщепляет ответ и экран, поэтому тавтологичный оракул её «замечает»: по ней зрячесть не судим
    for (const c of single) expect(checkStory(o, story.steps, c.apply(story.observations)).violations.length).toBeGreaterThan(0);
    const consistent = corruptions(law(), story.observations).find((c) => c.kind === 'consistent')!;
    expect(checkStory(o, story.steps, consistent.apply(story.observations)).violations).toEqual([]);
  });

  it('закон без observes: no-observes', async () => {
    const o = await compileOracle(await src('cart-honest'));
    expect(selfCheck(o, [law({ observes: [] })], story)).toEqual([{ lawId: 'L1', sighted: false, reason: 'no-observes' }]);
  });

  it('оракул с исключением: oracle-error', async () => {
    const o = await compileOracle("export default { initial() { return {}; }, apply(s) { return s; }, check() { throw new Error('x'); } };");
    expect(selfCheck(o, [law()], story)).toEqual([{ lawId: 'L1', sighted: false, reason: 'oracle-error' }]);
  });

  it('порча не трогает исходные наблюдения и детерминирована', () => {
    const before = JSON.stringify(story.observations);
    const a = corruptions(law(), story.observations).map((c) => c.apply(story.observations));
    const b = corruptions(law(), story.observations).map((c) => c.apply(story.observations));
    expect(a).toEqual(b);
    expect(JSON.stringify(story.observations)).toBe(before);
    const consistent = corruptions(law(), story.observations).find((c) => c.kind === 'consistent')!.apply(story.observations);
    // и ответ сервера, и экран изменены согласованно
    expect((consistent[1]!.net[0]!.json as { total: number }).total).toBe(-90);
    expect(consistent[1]!.aria).toContain('- status "Итог": "-90"');
  });

  it('закон, чей факт не встречается в записи: порч нет, закон слепой', async () => {
    const o = await compileOracle(await src('cart-honest'));
    const l = law({ observes: [{ net: 'GET /api/nothing', json: '$.x' }] });
    expect(corruptions(l, story.observations)).toEqual([]);
    expect(selfCheck(o, [l], story)[0]).toMatchObject({ sighted: false, reason: 'no-consistent-detected' });
  });

  describe('локальная порча', () => {
    const lawCount = (): Law => law({
      id: 'L4',
      text: 'после «Добавить яблоко» статус «Позиций» показывает 1',
      observes: [{ net: 'GET /api/cart', json: '$.count' }, { screen: { role: 'status', name: 'Позиций' } }],
    });
    // Недоверчивый оракул: если первое наблюдение расходится с моделью, считает модель «неизвестной» и больше не проверяет.
    const distrustfulSrc = `export default {
      initial(obs) { return { n: 0, known: obs.net[0].json.count === 0 }; },
      apply(s, step) { return { n: s.n + (step.kind === 'click' ? 1 : 0), known: s.known }; },
      check(s, obs) {
        const got = obs.net[0].json.count;
        if (!s.known || got === s.n) return [];
        return [{ law: 'L4', expected: 'позиций ' + s.n, actual: 'позиций ' + got, facts: [], evidence: [] }];
      },
    };`;
    const countStory = {
      steps: story.steps,
      observations: [cartObs([], 0), cartObs([apple], 90), cartObs([apple, pear], 240)],
    };

    it('недоверчивый оракул: полная порча не замечена, локальная даёт зрячесть', async () => {
      const o = await compileOracle(distrustfulSrc);
      const full = corruptions(lawCount(), countStory.observations).find((c) => c.kind === 'consistent')!;
      expect(checkStory(o, countStory.steps, full.apply(countStory.observations)).violations).toEqual([]);
      expect(selfCheck(o, [lawCount()], countStory)).toEqual([{ lawId: 'L4', sighted: true }]);
    });

    it('тавтологичный оракул остаётся слепым и на локальных порчах', async () => {
      const o = await compileOracle(await src('cart-tautology'));
      expect(selfCheck(o, [law()], story)).toEqual([{ lawId: 'L1', sighted: false, reason: 'no-consistent-detected' }]);
      expect(localCorruptions(law(), story.observations).length).toBeGreaterThan(0);
    });

    it('локальные порчи: суффиксы, затем одиночные, без повторов, исходное не меняется', () => {
      const before = JSON.stringify(countStory.observations);
      const locals = localCorruptions(lawCount(), countStory.observations);
      expect(JSON.stringify(countStory.observations)).toBe(before);
      // суффиксы k=1, k=2, затем одиночные k=0, k=1 (k=2 дублирует суффикс)
      expect(locals).toHaveLength(4);
      const diff = (a: Observation[]): number[] => a.flatMap((x, i) => (JSON.stringify(x) !== JSON.stringify(countStory.observations[i]) ? [i] : []));
      expect(locals.map(diff)).toEqual([[1, 2], [2], [0], [1]]);
    });

    it('лимит: оракул, который ничего не замечает, проверяется не более 1 + 1 + MAX_LOCAL_CORRUPTIONS раз', async () => {
      const n = 100;
      const steps: Step[] = Array.from({ length: n }, (_, i) => (i === 0 ? { kind: 'goto', path: '/cart' } : { kind: 'click', role: 'button', name: 'Добавить яблоко' }));
      const observations = Array.from({ length: n }, (_, i) => cartObs(Array.from({ length: i }, () => apple), 0));
      const blind = await compileOracle("export default { initial() { return {}; }, apply(s) { return s; }, check() { return []; } };");
      const spy = vi.spyOn(oracleMod, 'checkStory');
      try {
        const rows = selfCheck(blind, [lawCount()], { steps, observations });
        expect(rows[0]).toMatchObject({ sighted: false, reason: 'no-consistent-detected' });
        expect(localCorruptions(lawCount(), observations)).toHaveLength(MAX_LOCAL_CORRUPTIONS);
        expect(spy.mock.calls.length).toBeLessThanOrEqual(2 + MAX_LOCAL_CORRUPTIONS);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
