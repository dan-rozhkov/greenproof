import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { finalSelfCheck } from '../src/explore.js';
import type { Law } from '../src/laws.js';
import type { Observation, Step } from '../src/observe.js';
import { compileOracle } from '../src/oracle.js';

const src = (n: string) => readFile(fileURLToPath(new URL(`./fixtures/oracles/${n}.ts`, import.meta.url)), 'utf8');
const cartObs = (items: { name: string; price: number }[], total: number): Observation => ({
  path: '/cart',
  aria: `- heading "Корзина" [level=1]\n- list "Позиции"\n- status "Итог": "${total}"\n- status "Позиций": "${items.length}"`,
  net: [{ method: 'GET', path: '/api/cart', status: 200, json: { items, discount: items.length ? 10 : 0, total, count: items.length } }],
});
const apple = { name: 'Яблоко', price: 100 };
const pear = { name: 'Груша', price: 150 };
const rec = {
  steps: [
    { kind: 'goto', path: '/cart' },
    { kind: 'click', role: 'button', name: 'Добавить яблоко' },
    { kind: 'click', role: 'button', name: 'Добавить грушу' },
  ] as Step[],
  observations: [cartObs([], 0), cartObs([apple], 90), cartObs([apple, pear], 240)],
};
const law: Law = {
  id: 'L1',
  text: 'Итог корзины равен сумме позиций минус скидка',
  status: 'accepted',
  endpoints: ['GET /api/cart'],
  observes: [{ net: 'GET /api/cart', json: '$.total' }, { screen: { role: 'status', name: 'Итог' } }],
  source: 'walk:/cart',
};

describe('итоговая самопроверка', () => {
  it('закон с oracle-error на обходе не становится зрячим: его находки не собирались', async () => {
    const o = await compileOracle(await src('cart-honest'));
    const walkRows = [{ lawId: 'L1', sighted: false, reason: 'oracle-error' as const }];
    expect(finalSelfCheck(o, [law], walkRows, [rec], new Set())).toEqual(walkRows);
    // тот же закон, если находки по нему собирались, зрячий
    expect(finalSelfCheck(o, [law], [{ lawId: 'L1', sighted: false, reason: 'no-consistent-detected' }], [rec], new Set(['L1']))).toEqual([{ lawId: 'L1', sighted: true }]);
  });
});
