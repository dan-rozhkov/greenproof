import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Law } from '../src/laws.js';
import type { Observation, Step } from '../src/observe.js';
import { checkStories, checkStory, compileOracle, isRetryableFailure } from '../src/oracle.js';
import * as oracleMod from '../src/oracle.js';
import { withRelations } from '../src/relation-check.js';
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

    it('локальные порчи: суффиксы и одиночные вперемешку, без повторов, исходное не меняется', () => {
      const before = JSON.stringify(countStory.observations);
      const locals = localCorruptions(lawCount(), countStory.observations);
      expect(JSON.stringify(countStory.observations)).toBe(before);
      // чередование: суффикс k=1, одиночный k=0, суффикс k=2, одиночный k=1 (одиночный k=2 дублирует суффикс)
      expect(locals).toHaveLength(4);
      const diff = (a: Observation[]): number[] => a.flatMap((x, i) => (JSON.stringify(x) !== JSON.stringify(countStory.observations[i]) ? [i] : []));
      expect(locals.map(diff)).toEqual([[1, 2], [0], [2], [1]]);
    });

    it('лимит: оракул, который ничего не замечает, проверяется не более 1 + 1 + MAX_LOCAL_CORRUPTIONS раз', async () => {
      const n = 100;
      const steps: Step[] = Array.from({ length: n }, (_, i) => (i === 0 ? { kind: 'goto', path: '/cart' } : { kind: 'click', role: 'button', name: 'Добавить яблоко' }));
      const observations = Array.from({ length: n }, (_, i) => cartObs(Array.from({ length: i }, () => apple), 0));
      const blind = await compileOracle("export default { initial() { return {}; }, apply(s) { return s; }, check() { return []; } };");
      const spy = vi.spyOn(oracleMod, 'checkStories');
      try {
        const rows = selfCheck(blind, [lawCount()], { steps, observations });
        expect(rows[0]).toMatchObject({ sighted: false, reason: 'no-consistent-detected' });
        expect(localCorruptions(lawCount(), observations)).toHaveLength(MAX_LOCAL_CORRUPTIONS);
        // прогонов оракула не больше 1 + 1 + MAX, и всего два процесса (пакет с полной порчей и пакет с локальными)
        expect(spy.mock.calls.reduce((a, c) => a + c[1].length, 0)).toBeLessThanOrEqual(2 + MAX_LOCAL_CORRUPTIONS);
        expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('пакетный прогон и устойчивость', () => {
    const lawCount = (): Law => law({
      id: 'L4',
      text: 'после «Добавить яблоко» статус «Позиций» показывает 1',
      observes: [{ net: 'GET /api/cart', json: '$.count' }, { screen: { role: 'status', name: 'Позиций' } }],
    });
    const countObs = [cartObs([], 0), cartObs([apple], 90), cartObs([apple, pear], 240)];

    it('чередование на длинной записи: одиночные шаги доходят до проверки', () => {
      const n = 60;
      const obs = Array.from({ length: n }, (_, i) => cartObs(Array.from({ length: i }, () => apple), 0));
      const locals = localCorruptions(lawCount(), obs);
      expect(locals).toHaveLength(MAX_LOCAL_CORRUPTIONS);
      const diff = (a: Observation[]): number[] => a.flatMap((x, i) => (JSON.stringify(x) !== JSON.stringify(obs[i]) ? [i] : []));
      const singles = locals.map(diff).filter((d) => d.length === 1);
      expect(singles.length).toBe(MAX_LOCAL_CORRUPTIONS / 2);
      expect(singles[0]).toEqual([0]);
    });

    it('шаги за пределом исполняемых (нет steps[i]) и суффикс, равный полной порче, пропускаются', () => {
      // оракул выполнит только шаги 0..1: наблюдение 2 недостижимо
      const steps = [{ kind: 'goto', path: '/cart' }, { kind: 'click', role: 'button', name: 'Добавить яблоко' }] as Step[];
      const diff = (a: Observation[]): number[] => a.flatMap((x, i) => (JSON.stringify(x) !== JSON.stringify(countObs[i]) ? [i] : []));
      const locals = localCorruptions(lawCount(), countObs, steps);
      expect(locals.map(diff)).toEqual([[1], [0]]);
    });

    it('checkStories: результаты по прогонам, сбой одного не роняет остальных', async () => {
      const o = await compileOracle(`export default { initial() { return {}; }, apply(s) { return s; },
        check(s, obs) { if (obs.path === '/boom') throw new Error('бум'); return obs.net[0].json.count > 1 ? [{ law: 'L1', expected: 'e', actual: 'a', facts: [], evidence: [] }] : []; } };`);
      const bad = { steps: story.steps, observations: [{ ...story.observations[0]!, path: '/boom' }, story.observations[1]!, story.observations[2]!] };
      const res = checkStories(o, [story, bad, story]);
      expect(res).toHaveLength(3);
      expect(res[0]).toEqual(checkStory(o, story.steps, story.observations));
      expect(res[1]!.error).toBeDefined();
      expect(res[2]).toEqual(res[0]);
      expect(checkStories(o, [])).toEqual([]);
    });

    it('checkStories: состояние модуля оракула не перетекает между прогонами', async () => {
      const o = await compileOracle(`let calls = 0;
        export default { initial() { return {}; }, apply(s) { return s; }, check() { calls++; return calls > 1 ? [{ law: 'L', expected: 'e', actual: String(calls), facts: [], evidence: [] }] : []; } };`);
      const one = { steps: [{ kind: 'goto', path: '/' }] as Step[], observations: [cartObs([], 0)] };
      expect(checkStories(o, [one, one]).map((r) => r.violations.length)).toEqual([0, 0]);
    });

    it('медленный вызов (1,5 с) укладывается в таймаут', async () => {
      const o = await compileOracle(`export default { initial() { return {}; }, apply(s) { return s; },
        check() { const t = Date.now(); while (Date.now() - t < 1500); return []; } };`);
      const one = { steps: [{ kind: 'goto', path: '/' }] as Step[], observations: [cartObs([], 0)] };
      expect(checkStories(o, [one])[0]).toEqual({ violations: [] });
    }, 20_000);

    it('решение о повторе пакета: убитый по лимиту и упавший процесс — да; ошибка запуска и исключение оракула — нет', () => {
      expect(isRetryableFailure('процесс оракула превысил общий лимит времени')).toBe(true);
      // таймаут vm одного вызова повторяет сам дочерний процесс в бюджете прогона, родителю он не виден
      expect(isRetryableFailure('check упал: Script execution timed out after 2000ms')).toBe(false);
      expect(isRetryableFailure('процесс оракула завершился без ответа (код null)')).toBe(true);
      expect(isRetryableFailure('check упал: Cannot read properties of undefined')).toBe(false);
      expect(isRetryableFailure('процесс оракула не отработал: spawnSync node ETIMEDOUT')).toBe(false);
    });

    it('вечный цикл даёт error только своему прогону', async () => {
      const o = await compileOracle(`export default { initial() { return {}; }, apply(s) { return s; },
        check(s, obs) { if (obs.path === '/loop') for (;;); return []; } };`);
      const ok = { steps: [{ kind: 'goto', path: '/' }] as Step[], observations: [cartObs([], 0)] };
      const loop = { steps: ok.steps, observations: [{ ...cartObs([], 0), path: '/loop' }] };
      const res = checkStories(o, [loop, ok]);
      expect(res[0]!.error).toMatch(/timed out/);
      expect(res[1]).toEqual({ violations: [] });
    }, 30_000);

    // Подмена второго пакета (локальные порчи): первые `errored` прогонов (или все) заменяются ошибкой оракула.
    const withLocalErrors = (errored: number): (() => void) => {
      const real = oracleMod.checkStories;
      let call = 0;
      const spy = vi.spyOn(oracleMod, 'checkStories').mockImplementation((o, runs) => {
        const res = real(o, runs);
        return ++call === 2 ? res.map((r, i) => (i < errored ? { violations: [], error: 'бум' } : r)) : res;
      });
      return () => spy.mockRestore();
    };
    const distrustful = `export default {
      initial(obs) { return { n: 0, known: obs.net[0].json.count === 0 }; },
      apply(s, step) { return { n: s.n + 1, known: s.known }; },
      check(s, obs) {
        const got = obs.net[0].json.count;
        if (!s.known || got === s.n) return [];
        return [{ law: 'L4', expected: 'позиций ' + s.n, actual: 'позиций ' + got, facts: [], evidence: [] }];
      },
    };`;

    it('ошибка одной локальной попытки пропускается: закон остаётся зрячим', async () => {
      const o = await compileOracle(distrustful);
      const restore = withLocalErrors(1);
      try {
        expect(selfCheck(o, [lawCount()], { steps: story.steps, observations: countObs })).toEqual([{ lawId: 'L4', sighted: true }]);
      } finally {
        restore();
      }
    });

    it('если ошиблись все локальные попытки — oracle-error; если часть отработала без находки — обычная слепота', async () => {
      const blindO = await compileOracle("export default { initial() { return {}; }, apply(s) { return s; }, check() { return []; } };");
      const st = { steps: story.steps, observations: countObs };
      let restore = withLocalErrors(99);
      try {
        expect(selfCheck(blindO, [lawCount()], st)[0]).toMatchObject({ sighted: false, reason: 'oracle-error' });
      } finally {
        restore();
      }
      restore = withLocalErrors(1);
      try {
        expect(selfCheck(blindO, [lawCount()], st)[0]).toMatchObject({ sighted: false, reason: 'no-consistent-detected' });
      } finally {
        restore();
      }
    });

    it('ошибка записи (base) даёт oracle-error всем законам с observes', async () => {
      const bad = await compileOracle("export default { initial() { throw new Error('x'); }, apply(s) { return s; }, check() { return []; } };");
      const rows = selfCheck(bad, [lawCount(), law({ id: 'L9', observes: [] })], { steps: story.steps, observations: countObs });
      expect(rows).toEqual([
        { lawId: 'L4', sighted: false, reason: 'oracle-error' },
        { lawId: 'L9', sighted: false, reason: 'no-observes' },
      ]);
    });

    it('прямая тавтология (ожидание поплыло вслед за порчей): слепой и на локальных порчах', async () => {
      // нарушение на каждом шаге, ожидание считается из ответа, факт постоянен
      const o = await compileOracle(`export default { initial() { return {}; }, apply(s) { return s; },
        check(s, obs) { return [{ law: 'L4', expected: 'count ' + obs.net[0].json.count, actual: 'const', facts: [], evidence: [] }]; } };`);
      const spy = vi.spyOn(oracleMod, 'checkStories');
      try {
        const one: Law = { ...lawCount(), observes: [{ net: 'GET /api/cart', json: '$.count' }] }; // один источник
        const rows = selfCheck(o, [one], { steps: story.steps, observations: countObs });
        expect(rows[0]).toMatchObject({ sighted: false, reason: 'no-consistent-detected' });
        expect(spy.mock.calls).toHaveLength(2); // пропуска больше нет: локальные порчи пробуются и тоже не замечены
      } finally {
        spy.mockRestore();
      }
    });

    describe('закон с несколькими источниками и историей в модели оракула', () => {
      // Модель помнит наблюдение предыдущего шага: на шаге 2 ожидание зависит от шага 1, а факт берётся с экрана.
      // В записи нарушение на шаге 2 уже есть (оракул так устроен), полная порча сдвигает и ожидание (через историю),
      // а порча только шага 2 оставляет ожидание прежним и меняет факт: оракул зрячий.
      const historySrc = `export default {
        initial(obs) { const c = obs.net[0].json.count; return { n: 0, prev: c, last: c }; },
        apply(s, step, obs) { return { n: s.n + 1, prev: s.last, last: obs.net[0].json.count }; },
        check(s, obs) {
          if (s.n !== 2) return [];
          const scr = /"Позиций": "(-?\\d+)"/.exec(obs.aria)[1];
          return [{ law: 'L4', expected: 'prev ' + s.prev, actual: 'экран ' + scr, facts: [], evidence: [] }];
        },
      };`;
      const two = (): Law => law({
        id: 'L4',
        text: 'счётчик позиций',
        observes: [{ net: 'GET /api/cart', json: '$.count' }, { screen: { role: 'status', name: 'Позиций' } }],
      });
      const st = { steps: story.steps, observations: [cartObs([], 0), cartObs([apple], 90), cartObs([apple, pear], 240)] };

      it('несколько источников: ожидание поплыло от порчи других шагов, но локальная порча шага даёт зрячесть', async () => {
        const o = await compileOracle(historySrc);
        const base = checkStory(o, st.steps, st.observations);
        expect(base.violations.map((v) => v.step)).toEqual([2]);
        const full = corruptions(two(), st.observations).find((c) => c.kind === 'consistent')!;
        const fv = checkStory(o, st.steps, full.apply(st.observations)).violations;
        expect(fv[0]!.expected).not.toBe(base.violations[0]!.expected);
        expect(selfCheck(o, [two()], st)).toEqual([{ lawId: 'L4', sighted: true }]);
      });

      it('один источник с историей в модели: ожидание из соседнего шага, локальная порча делает закон зрячим', async () => {
        const o = await compileOracle(historySrc.replace('/"Позиций": "(-?\\d+)"/.exec(obs.aria)[1]', 'obs.net[0].json.count'));
        const one: Law = { ...two(), observes: [{ net: 'GET /api/cart', json: '$.count' }] };
        const spy = vi.spyOn(oracleMod, 'checkStories');
        try {
          expect(selfCheck(o, [one], st)).toEqual([{ lawId: 'L4', sighted: true }]);
          expect(spy.mock.calls).toHaveLength(2); // запись и полная порча, затем локальные
        } finally {
          spy.mockRestore();
        }
      });
    });
  });
});

describe('самопроверка законов-отношений', () => {
  const hoursObs = (cell?: string, seconds?: number): Observation => ({
    path: '/hours',
    aria: `- heading "Hours" [level=1]${cell ? `\n- table\n  - row\n    - cell "${cell}"` : ''}`,
    net: seconds === undefined ? [] : [{ method: 'POST', path: '/api/hours', status: 201, json: { seconds } }],
  });
  const fill = (value: string): Step => ({ kind: 'fill', locator: { kind: 'label', value: 'Hours' }, value }) as Step;
  const save: Step = { kind: 'click', locator: { kind: 'role', role: 'button', name: 'Save' } } as Step;
  const hoursStory = {
    steps: [{ kind: 'goto', path: '/hours' } as Step, fill('3.4'), save],
    observations: [hoursObs(), hoursObs(), hoursObs('3:24', 12240)],
  };
  const rel = (over: Partial<Law> = {}): Law => ({
    id: 'L1',
    text: 'Hours typed become h:mm',
    status: 'draft',
    kind: 'relation',
    endpoints: ['POST /api/hours'],
    observes: [],
    source: 'relation',
    input: { page: '/hours', locator: { kind: 'label', value: 'Hours' } },
    probes: [{ same: ['3.4', '3:24'] }, { values: ['2'] }],
    ...over,
  });

  it('отношение: честный оракул зрячий', async () => {
    const o = await compileOracle(await src('hours-honest'));
    expect(selfCheck(o, [rel()], hoursStory)).toEqual([{ lawId: 'L1', sighted: true }]);
  });

  it('оракул без опоры на ввод слепой', async () => {
    const o = await compileOracle(await src('hours-ignores-input'));
    expect(selfCheck(o, [rel()], hoursStory)).toEqual([{ lawId: 'L1', sighted: false, reason: 'no-consistent-detected' }]);
  });

  it('история без поля: no-input-story', async () => {
    const o = await compileOracle(await src('hours-honest'));
    const noField = { steps: [hoursStory.steps[0]!, save], observations: [hoursObs(), hoursObs('3:24', 12240)] };
    expect(selfCheck(o, [rel()], noField)).toEqual([{ lawId: 'L1', sighted: false, reason: 'no-input-story' }]);
  });

  it('unseen-наблюдение не делает факт зрячим на обходе', async () => {
    const o = await compileOracle(await src('cart-honest'));
    const l = law({ observes: [{ screen: { role: 'status', name: 'Нет такого' }, unseen: true }] });
    expect(selfCheck(o, [l], story)).toEqual([{ lawId: 'L1', sighted: false, reason: 'no-consistent-detected' }]);
  });

  it('смешанный набор: факт корзины и отношение — вердикты независимы', async () => {
    const o = await compileOracle(await src('hours-ignores-input'));
    const rows = selfCheck(o, [rel({ id: 'L2' }), law({ id: 'L3', observes: [] })], hoursStory);
    expect(rows).toEqual([
      { lawId: 'L2', sighted: false, reason: 'no-consistent-detected' },
      { lawId: 'L3', sighted: false, reason: 'no-observes' },
    ]);
    const honest = await compileOracle(await src('hours-honest'));
    expect(selfCheck(honest, [rel(), rel({ id: 'L2' })], hoursStory)).toEqual([{ lawId: 'L1', sighted: true }, { lawId: 'L2', sighted: false, reason: 'no-consistent-detected' }]);
    const cart = await compileOracle(await src('cart-honest'));
    expect(selfCheck(cart, [law(), rel({ id: 'L2' })], story)).toEqual([
      { lawId: 'L1', sighted: true },
      { lawId: 'L2', sighted: false, reason: 'no-input-story' },
    ]);
  });

  it('отношение на баге приложения: честный оракул зрячий, тавтологичный слепой', async () => {
    const buggy = {
      steps: [hoursStory.steps[0]!, fill('3.40'), save],
      observations: [hoursObs(), hoursObs(), hoursObs('3:23', 12239)],
    };
    const honest = await compileOracle(await src('hours-honest'));
    expect(checkStory(honest, buggy.steps, buggy.observations).violations).toHaveLength(1);
    expect(selfCheck(honest, [rel()], buggy)).toEqual([{ lawId: 'L1', sighted: true }]);
    const taut = await compileOracle(await src('hours-ignores-input'));
    expect(selfCheck(taut, [rel()], buggy)).toEqual([{ lawId: 'L1', sighted: false, reason: 'no-consistent-detected' }]);
  });

  it('relation with an expected-output table: sighted by code through input corruption', async () => {
    const withTable = rel({ expect: [{ value: '3.4', shown: '3:24' }, { value: '2', shown: '2:00' }] });
    const o = withRelations(await compileOracle(await src('cart-honest')), [withTable]);
    expect(selfCheck(o, [withTable], hoursStory)).toEqual([{ lawId: 'L1', sighted: true }]);
  });

  it('relation stays sighted when the sandbox run throws: its violations come from code', async () => {
    const withTable = rel({ expect: [{ value: '3.4', shown: '3:24' }, { value: '2', shown: '2:00' }] });
    const o = withRelations(await compileOracle(`export default { initial() { return {}; }, apply(s: unknown) { return s; }, check() { throw new Error('boom'); } };`), [withTable]);
    expect(selfCheck(o, [withTable], hoursStory)).toEqual([{ lawId: 'L1', sighted: true }]);
  });
});
