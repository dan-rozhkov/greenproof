import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkStory, compileOracle, oraclePath } from '../src/oracle.js';
import type { Observation, Step } from '../src/observe.js';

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

  it('бесконечный цикл: ошибка не позже чем через 2 с', async () => {
    const o = await compileOracle(bad('while (true) {}'));
    const t = Date.now();
    const res = checkStory(o, [{ kind: 'goto', path: '/cart' }], [cartObs([], 0)]);
    expect(Date.now() - t).toBeLessThan(2000);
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

  it('oraclePath', () => {
    expect(oraclePath('/r', 'cart')).toBe('/r/greenproof/oracles/cart.ts');
    expect(() => oraclePath('/r', '../x')).toThrow();
  });
});
