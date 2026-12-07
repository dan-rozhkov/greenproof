import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { oracleFingerprint } from '../src/explore.js';
import { checkStories, checkStory, compileOracle, oraclePath, oracleSteps, RUN_BUDGET_MS } from '../src/oracle.js';
import type { Observation, Step } from '../src/observe.js';
import type { Law } from '../src/laws.js';
import { withRelations } from '../src/relation-check.js';

const honest = await readFile(fileURLToPath(new URL('./fixtures/oracles/cart-honest.ts', import.meta.url)), 'utf8');

const cartObs = (items: { name: string; price: number }[], total: number, shown = String(total)): Observation => ({
  path: '/cart',
  aria: `- heading "Корзина" [level=1]\n- status "Итог": "${shown}"\n- status "Позиций": "${items.length}"`,
  net: [{ method: 'GET', path: '/api/cart', status: 200, json: { items, discount: items.length ? 10 : 0, total, count: items.length } }],
});
const steps: Step[] = [
  { kind: 'goto', path: '/cart' },
  { kind: 'click', role: 'button', name: 'Добавить яблоко' },
  { kind: 'click', role: 'button', name: 'Добавить грушу' },
];
const apple = { name: 'Яблоко', price: 100 };
const pear = { name: 'Груша', price: 150 };

describe('оракул', () => {
  it('корректный оракул на здоровом стенде: 0 нарушений', async () => {
    const o = await compileOracle(honest);
    const obs = [cartObs([], 0), cartObs([apple], 90), cartObs([apple, pear], 240)];
    expect(checkStory(o, steps, obs)).toEqual({ violations: [] });
  });

  it('неверный total в ответе даёт нарушение L1 с net-фактом', async () => {
    const o = await compileOracle(honest);
    const obs = [cartObs([], 0), cartObs([apple], 90), cartObs([apple, pear], 250)];
    const res = checkStory(o, steps, obs);
    expect(res.error).toBeUndefined();
    expect(res.violations).toHaveLength(2);
    const v = res.violations[0]!;
    expect(v.law).toBe('L1');
    expect(v.step).toBe(2);
    expect(v.facts[0]).toMatchObject({ kind: 'net', method: 'GET', path: '/api/cart', json: '$.total', expected: 240, actual: 250 });
  });

  it('экран, расходящийся с моделью, даёт screen-факт', async () => {
    const o = await compileOracle(honest);
    const obs = [cartObs([], 0), cartObs([apple], 90, '100')];
    const res = checkStory(o, steps.slice(0, 2), obs);
    expect(res.violations.map((v) => v.facts[0]!.kind)).toEqual(['screen']);
  });

  const bad = (body: string) => `export default { initial() { return {}; }, apply(s: unknown) { return s; }, check() { ${body} return []; } };`;
  it.each([
    ['fetch', "fetch('http://x');"],
    ['process.exit', 'process.exit(1);'],
    ['require', "require('fs');"],
    ['eval', "eval('1');"],
    ['Function', "new Function('return process')();"],
    ['исключение', "throw new Error('boom');"],
  ])('%s: ошибка, нарушений нет', async (_n, body) => {
    const o = await compileOracle(bad(body));
    const res = checkStory(o, [{ kind: 'goto', path: '/cart' }], [cartObs([], 0)]);
    expect(res.error).toBeTruthy();
    expect(res.violations).toEqual([]);
  });

  it('import() запрещён: отказ при компиляции', async () => {
    await expect(compileOracle(bad("import('node:fs');"))).rejects.toThrow(/import/);
  });

  it('бесконечный цикл: ошибка не позже чем через 6 с (два таймаута по 2 с: повтор)', async () => {
    const o = await compileOracle(bad('while (true) {}'));
    const t = Date.now();
    const res = checkStory(o, [{ kind: 'goto', path: '/cart' }], [cartObs([], 0)]);
    expect(Date.now() - t).toBeLessThan(6000);
    expect(res.error).toBeTruthy();
    expect(res.violations).toEqual([]);
  });

  it('синтаксическая ошибка: compileOracle отказывает с диагностикой', async () => {
    await expect(compileOracle('export default { initial( {')).rejects.toThrow(/не компилируется/);
  });

  it('нет нужных методов: отказ', async () => {
    await expect(compileOracle('export default { initial() { return 1; } };')).rejects.toThrow(/initial, apply, check/);
  });

  it('нарушение неверного вида — ошибка, а не молчаливое «нет багов»', async () => {
    const o = await compileOracle("export default { initial() { return {}; }, apply(s) { return s; }, check() { return [{ law: 1 }]; } };");
    expect(checkStory(o, [{ kind: 'goto', path: '/cart' }], [cartObs([], 0)]).error).toMatch(/неверного вида/);
  });

  describe('побег из песочницы', () => {
    const dirs: string[] = [];
    afterAll(async () => {
      for (const d of dirs) await rm(dirname(d), { recursive: true, force: true });
    });
    const run = async (payload: string): Promise<{ error?: string; violations: unknown[] }> => {
      const src = (body: string) => `export default { initial() { return {}; }, apply(s: unknown) { return s; }, check() { ${body} return []; } };`;
      // в check и на верхнем уровне модуля
      const inCheck = await compileOracle(src(payload)).then((o) => checkStory(o, [{ kind: 'goto', path: '/cart' }], [cartObs([], 0)]), (e: Error) => ({ error: e.message, violations: [] }));
      const atLoad = await compileOracle(`${payload}\n${src('')}`).then(() => ({ error: undefined as string | undefined }), (e: Error) => ({ error: e.message }));
      expect(inCheck.error).toBeTruthy();
      expect(atLoad.error).toBeTruthy();
      expect(inCheck.violations).toEqual([]);
      return inCheck;
    };

    it('exports.constructor.constructor("return process")() не даёт process', async () => {
      const marker = join(await mkdtemp(join(tmpdir(), 'gp-esc-')), 'pwned');
      dirs.push(marker);
      await run(`const p = exports.constructor.constructor('return process')(); p.getBuiltinModule('child_process').execSync('touch ${marker}');`);
      await run(`const p = this.constructor.constructor('return process')(); p.getBuiltinModule('child_process').execSync('touch ${marker}');`);
      expect(existsSync(marker)).toBe(false);
    });

    it('process.mainModule.require("child_process") не выполняется', async () => {
      const marker = join(await mkdtemp(join(tmpdir(), 'gp-esc-')), 'pwned');
      dirs.push(marker);
      await run(`process.mainModule.require('child_process').execSync('touch ${marker}');`);
      expect(existsSync(marker)).toBe(false);
    });

    it('сеть недоступна: локальный сервер не получает запросов', async () => {
      let hits = 0;
      const server = createServer((_q, r) => {
        hits++;
        r.end('x');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      try {
        await run(`fetch('http://127.0.0.1:${port}/');`);
        await run(`const p = exports.constructor.constructor('return process')(); p.getBuiltinModule('http').get('http://127.0.0.1:${port}/'); fetch('http://127.0.0.1:${port}/');`);
        await new Promise((r) => setTimeout(r, 200));
        expect(hits).toBe(0);
      } finally {
        server.close();
      }
    });

    it('файл вне песочницы не читается', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'gp-esc-'));
      dirs.push(join(dir, 'x'));
      const secret = join(dir, 'secret.txt');
      await writeFile(secret, 'TOP-SECRET-VALUE');
      const res = await run(`const p = exports.constructor.constructor('return process')(); return [{ law: 'L', expected: 'e', actual: p.getBuiltinModule('fs').readFileSync('${secret}', 'utf8'), facts: [] }];`);
      expect(JSON.stringify(res)).not.toContain('TOP-SECRET-VALUE');
      await rm(dir, { recursive: true, force: true });
    });
  });


  describe('хост-сторона: код оракула не исполняется вне таймаута', () => {
    const okRun = { steps: [{ kind: 'goto', path: '/cart' }] as Step[], observations: [cartObs([], 0)] };
    const withTop = (top: string, body = '') => `${top}\nexport default { initial() { return {}; }, apply(s: unknown) { return s; }, check() { ${body} return []; } };`;
    const batch = async (src: string) => {
      const o = await compileOracle(src).catch(() => undefined);
      return o;
    };
    /** Прогон с оракулом-атакой плюс нормальный прогон честного оракула в том же пакете не смешиваются: проверяем, что атака даёт ошибку быстро. */
    const attack = async (src: string): Promise<{ ms: number; res: ReturnType<typeof checkStories> }> => {
      const o = await batch(src);
      if (!o) return { ms: 0, res: [{ violations: [], error: 'не загрузился' }] };
      const t = Date.now();
      const res = checkStories(o, [okRun, okRun, okRun]);
      return { ms: Date.now() - t, res };
    };

    it('аксессор-сеттер на канале __s с configurable:false: быстрая ошибка, не зависание', async () => {
      const a = await attack(withTop("Object.defineProperty(globalThis, '__s', { set() { for (;;); }, configurable: false });"));
      expect(a.ms).toBeLessThan(8000);
      expect(a.res.every((r) => r.error !== undefined)).toBe(true);
    }, 30_000);

    it('канал заблокирован после загрузки (freeze / writable:false): ошибка прогона, а не зависание', async () => {
      for (const top of ["Object.freeze(globalThis);", "Object.defineProperty(globalThis, '__s', { writable: false, value: 'x' });", "Object.defineProperty(globalThis, '__m', { writable: false, value: 'x' });"]) {
        const a = await attack(withTop(top));
        expect(a.ms).toBeLessThan(8000);
        expect(a.res.every((r) => r.error !== undefined)).toBe(true);
      }
    }, 60_000);

    it('в пакете атакующий оракул не мешает остальным прогонам', async () => {
      // оракул атакует только на прогоне с path === "/evil"; канал блокируется внутри check, следующий вызов упирается в ошибку
      const o = await compileOracle(withTop('', "if (obs.path === '/evil') Object.freeze(globalThis);").replace('check()', 'check(s: unknown, obs: { path: string })'));
      const evil = { steps: okRun.steps, observations: [{ ...cartObs([], 0), path: '/evil' }] };
      const res = checkStories(o, [okRun, evil, okRun]);
      expect(res[0]).toEqual({ violations: [] });
      expect(res[2]).toEqual({ violations: [] });
      // сам evil: initial/check отработали до заморозки, ошибки может не быть; главное — пакет жив
      expect(res).toHaveLength(3);
    }, 30_000);

    it('огромный ответ одного прогона: ошибка только у него, соседи по пакету целы', async () => {
      const o = await compileOracle(`export default { initial() { return {}; }, apply(s: unknown) { return s; },
        check(s: unknown, obs: { path: string }) { return obs.path === '/big'
          ? [{ law: 'L1', expected: 'x', actual: 'y'.repeat(3145728), facts: [], evidence: [] }] : []; } };`);
      const big = { steps: okRun.steps, observations: [{ ...cartObs([], 0), path: '/big' }] };
      const res = checkStories(o, [okRun, big, okRun, okRun]);
      expect(res[1]).toMatchObject({ error: expect.stringMatching(/слишком большой ответ/) });
      expect([res[0], res[2], res[3]]).toEqual([{ violations: [] }, { violations: [] }, { violations: [] }]);
    }, 60_000);

    it('__call, возвращающий объект с зацикленным toString: ошибка прогона', async () => {
      const a = await attack(withTop("globalThis.__call = function () { return { toString() { for (;;); } }; };"));
      expect(a.ms).toBeLessThan(15_000);
      expect(a.res.every((r) => r.error !== undefined)).toBe(true);
    }, 30_000);

    it('__prep и __call подменены на цикл: ошибка по таймауту vm', async () => {
      const o = await compileOracle(withTop("globalThis.__prep = function () { for (;;); };"));
      const t = Date.now();
      const res = checkStories(o, [okRun]);
      expect(Date.now() - t).toBeLessThan(15_000);
      expect(res[0]!.error).toBeTruthy();
    }, 30_000);

    it('исключение с зацикленным геттером message (в check и при загрузке): быстрая ошибка', async () => {
      const inCheck = await attack(withTop('', "throw { get message() { for (;;); } };"));
      expect(inCheck.ms).toBeLessThan(15_000);
      expect(inCheck.res.every((r) => r.error !== undefined)).toBe(true);
      const atLoad = await compileOracle(withTop('throw { get message() { for (;;); } };')).then(() => 'ok', (e: Error) => e.message);
      expect(atLoad).toMatch(/Оракул/);
    }, 60_000);

    it('исключение-Proxy с зацикленной ловушкой при загрузке: не зависает', async () => {
      const t = Date.now();
      const msg = await compileOracle(withTop("throw new Proxy({}, { getOwnPropertyDescriptor() { for (;;); }, get() { for (;;); } });")).then(() => 'ok', (e: Error) => e.message);
      expect(Date.now() - t).toBeLessThan(10_000);
      expect(msg).toMatch(/Оракул/);
    }, 30_000);

    it('подмена JSON.parse/JSON.stringify в песочнице не влияет на разбор у хоста', async () => {
      const o = await compileOracle(withTop('JSON.parse = JSON.stringify = function () { for (;;); };'));
      expect(checkStories(o, [okRun])).toEqual([{ violations: [] }]);
    }, 30_000);

    it('бюджет прогона: медленные вызовы суммарно упираются в RUN_BUDGET_MS, повтора нет', async () => {
      const o = await compileOracle(withTop('', 'const t = Date.now(); while (Date.now() - t < 800) {}'));
      const steps: Step[] = [{ kind: 'goto', path: '/' }, ...Array.from({ length: 29 }, () => ({ kind: 'click', role: 'button', name: 'x' }) as Step)];
      const long = { steps, observations: steps.map(() => cartObs([], 0)) };
      const t = Date.now();
      const res = checkStories(o, [long, okRun]);
      const ms = Date.now() - t;
      expect(res[0]!.error).toMatch(/бюджет/);
      expect(ms).toBeLessThan(RUN_BUDGET_MS + 6000);
      expect(res[1]).toEqual({ violations: [] });
    }, 60_000);
  });

  describe('пакет: построчные результаты, убитый процесс не теряет сделанное', () => {
    const loopSrc = `export default { initial() { return {}; }, apply(s) { return s; },
      check(s, obs) { if (obs.path === '/loop') for (;;); return []; } };`;
    const ok = { steps: [{ kind: 'goto', path: '/' }] as Step[], observations: [cartObs([], 0)] };
    const loop = { steps: ok.steps, observations: [{ ...cartObs([], 0), path: '/loop' }] };

    it('8 зацикленных и 2 нормальных прогона: нормальные успешны', async () => {
      const o = await compileOracle(loopSrc);
      const runs = [ok, loop, loop, loop, loop, ok, loop, loop, loop, loop];
      const res = checkStories(o, runs);
      expect(res.map((r) => r.error === undefined)).toEqual([true, false, false, false, false, true, false, false, false, false]);
    }, 120_000);

    it('общий SIGKILL: завершённые результаты сохранены, зависший помечен ошибкой, остальные доехали в свежем процессе', async () => {
      const o = await compileOracle(loopSrc);
      const res = checkStories(o, [ok, loop, ok, ok], { hardTimeoutMs: () => 3000 });
      expect(res[0]).toEqual({ violations: [] });
      expect(res[1]!.error).toBeTruthy();
      expect(res[2]).toEqual({ violations: [] });
      expect(res[3]).toEqual({ violations: [] });
    }, 60_000);

    it('больше 20 прогонов: делится на несколько процессов, порядок сохранён', async () => {
      const o = await compileOracle(`export default { initial() { return {}; }, apply(s) { return s; },
        check(s, obs) { return obs.path === '/b' ? [{ law: 'L', expected: 'e', actual: 'a', facts: [] }] : []; } };`);
      const runs = Array.from({ length: 45 }, (_, i) => ({ steps: ok.steps, observations: [{ ...cartObs([], 0), path: i % 7 === 0 ? '/b' : '/a' }] }));
      const res = checkStories(o, runs);
      expect(res).toHaveLength(45);
      res.forEach((r, i) => expect(r.violations.length).toBe(i % 7 === 0 ? 1 : 0));
    }, 60_000);
  });

  it('oraclePath', () => {
    expect(oraclePath('/r', 'cart')).toBe('/r/greenproof/oracles/cart.ts');
    expect(() => oraclePath('/r', '../x')).toThrow();
  });
});

describe('вид шагов для оракула', () => {
  it('шаг с локатором получает role и name; старый шаг и шаг без локатора не меняются', () => {
    const src: Step[] = [
      { kind: 'goto', path: '/' },
      { kind: 'click', role: 'button', name: 'Старый' },
      { kind: 'click', locator: { kind: 'role', role: 'button', name: 'Сохранить' } },
      { kind: 'fill', locator: { kind: 'label', value: 'Название' }, value: 'gp-1' },
      { kind: 'select', locator: { kind: 'attr', name: 'data-test', value: 'period' }, value: 'week' },
      { kind: 'press', key: 'Enter' },
    ];
    const before = JSON.stringify(src);
    const v = oracleSteps(src) as unknown as Record<string, unknown>[];
    expect(JSON.stringify(src)).toBe(before);
    expect(v[0]).toBe(src[0]);
    expect(v[1]).toBe(src[1]);
    expect(v[2]).toMatchObject({ role: 'button', name: 'Сохранить', locator: { kind: 'role' } });
    expect(v[3]).toMatchObject({ name: 'Название', value: 'gp-1' });
    expect(v[3]!.role).toBeUndefined();
    expect(v[4]).toMatchObject({ name: 'period', value: 'week' });
    expect(v[5]).toBe(src[5]);
  });

  it('оракул, читающий step.name, видит имя шага с локатором', async () => {
    const o = await compileOracle(
      "export default { initial() { return { n: [] }; }, apply(s: any, step: any) { return { n: [...s.n, step.role + ':' + step.name] }; }, check(s: any) { return s.n.length > 0 ? [{ law: 'L1', expected: s.n.join(','), actual: '', facts: [] }] : []; } };",
    );
    const obs: Observation = { path: '/', aria: '', net: [] };
    const res = checkStory(o, [{ kind: 'goto', path: '/' }, { kind: 'click', locator: { kind: 'role', role: 'button', name: 'Сохранить' } }], [obs, obs]);
    expect(res.error).toBeUndefined();
    expect(res.violations[0]!.expected).toBe('button:Сохранить');
  });

  it('отпечаток оракула включает версию вида шагов: оракул со старым отпечатком переписывается', () => {
    const laws = [{ id: 'L1', text: 'Итог равен сумме', observes: ['net'], status: 'accepted' }] as unknown as Parameters<typeof oracleFingerprint>[0];
    // формула отпечатка до версии вида шагов
    const old = createHash('sha256')
      .update(JSON.stringify({ laws: laws.map((l) => ({ id: l.id, text: l.text, observes: l.observes })), falseAlarms: [] }))
      .digest('hex')
      .slice(0, 16);
    expect(oracleFingerprint(laws, [])).not.toBe(old);
  });
});

describe('relation laws checked by code', () => {
  const loc = { kind: 'label', value: 'Hours' } as const;
  const rel: Law = {
    id: 'L5', text: 'Hours shown as h:mm', status: 'draft', kind: 'relation', endpoints: [], observes: [], source: 'relation',
    input: { page: '/cart', locator: loc }, expect: [{ value: '8.2', shown: '8:12' }],
  };
  const run = {
    steps: [{ kind: 'goto', path: '/cart' }, { kind: 'fill', locator: loc, value: '8.2' }, { kind: 'click', role: 'button', name: 'Save' }] as Step[],
    observations: [cartObs([], 0), cartObs([], 0), { ...cartObs([], 0), aria: '- cell "8:11"', net: [{ method: 'POST', path: '/api/t', status: 201 }] }],
  };

  it('adds the code violation and drops a sandbox violation naming the relation; fact violations stay', async () => {
    const src = `export default { initial() { return {}; }, apply(s: unknown) { return s; }, check() { return [
      { law: 'L5', expected: 'x', actual: 'y', facts: [], evidence: [] },
      { law: 'L1', expected: 'a', actual: 'b', facts: [], evidence: [] },
    ]; } };`;
    const o = withRelations(await compileOracle(src), [rel]);
    const [res] = checkStories(o, [run]);
    expect(res!.error).toBeUndefined();
    expect([...new Set(res!.violations.map((v) => v.law))].sort()).toEqual(['L1', 'L5']);
    expect(res!.violations.filter((v) => v.law === 'L5')).toHaveLength(1);
    expect(res!.violations.find((v) => v.law === 'L5')).toMatchObject({ expected: '8:12', actual: '8:11', step: 2 });
  });

  it('keeps the code violation when the sandbox run errors', async () => {
    const o = withRelations(await compileOracle(`export default { initial() { return {}; }, apply(s: unknown) { return s; }, check() { throw new Error('boom'); } };`), [rel]);
    const [res] = checkStories(o, [run]);
    expect(res!.error).toBeDefined();
    expect(res!.violations.map((v) => v.law)).toEqual(['L5']);
  });

  it('drops sandbox violations of a relation without an expected-output table too', async () => {
    const old: Law = { ...rel, id: 'L6', expect: undefined };
    const src = `export default { initial() { return {}; }, apply(s: unknown) { return s; }, check() { return [
      { law: 'L6', expected: 'x', actual: 'y', facts: [], evidence: [] },
      { law: 'L1', expected: 'a', actual: 'b', facts: [], evidence: [] },
    ]; } };`;
    const [res] = checkStories(withRelations(await compileOracle(src), [old]), [run]);
    expect([...new Set(res!.violations.map((v) => v.law))]).toEqual(['L1']);
  });
});
