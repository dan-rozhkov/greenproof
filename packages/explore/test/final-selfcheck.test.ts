import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { finalSelfCheck, relationSelfCheck } from '../src/explore.js';
import type { Law } from '../src/laws.js';
import type { Observation, Step } from '../src/observe.js';
import { checkStories, compileOracle, DEADLINE_ERROR } from '../src/oracle.js';
import { selfCheck } from '../src/selfcheck.js';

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
    const res = finalSelfCheck(o, [law], walkRows, [rec], new Set());
    expect(res.rows).toEqual(walkRows);
    expect(res.exhausted).toBe(false);
    // тот же закон, если находки по нему собирались, зрячий
    expect(finalSelfCheck(o, [law], [{ lawId: 'L1', sighted: false, reason: 'no-consistent-detected' }], [rec], new Set(['L1'])).rows).toEqual([{ lawId: 'L1', sighted: true }]);
  });

  it('исчерпанный бюджет: записи не проверяются, закон остаётся слепым, exhausted', async () => {
    const o = await compileOracle(await src('cart-honest'));
    const walkRows = [{ lawId: 'L1', sighted: false, reason: 'no-consistent-detected' as const }];
    const res = finalSelfCheck(o, [law], walkRows, [rec, rec], new Set(['L1']), 0);
    expect(res).toEqual({ rows: walkRows, exhausted: true });
  });

  it('checkStories и selfCheck с прошедшим сроком не запускают процесс', async () => {
    const o = await compileOracle(await src('cart-honest'));
    const t = Date.now();
    expect(checkStories(o, [rec, rec], { deadline: t - 1 })).toEqual([
      { violations: [], error: DEADLINE_ERROR },
      { violations: [], error: DEADLINE_ERROR },
    ]);
    expect(selfCheck(o, [law], rec, { deadline: t - 1 })).toEqual([{ lawId: 'L1', sighted: false, reason: 'oracle-error' }]);
    expect(Date.now() - t).toBeLessThan(500);
  });
});

describe('самопроверка отношений на проигранных историях', () => {
  const hoursObs = (cell?: string, seconds?: number): Observation => ({
    path: '/hours',
    aria: `- heading "Hours" [level=1]${cell ? `\n- table\n  - row\n    - cell "${cell}"` : ''}`,
    net: seconds === undefined ? [] : [{ method: 'POST', path: '/api/hours', status: 201, json: { seconds } }],
  });
  const fill = (value: string): Step => ({ kind: 'fill', locator: { kind: 'label', value: 'Hours' }, value }) as Step;
  const save = { kind: 'click', locator: { kind: 'role', role: 'button', name: 'Save' } } as Step;
  const withInput = { steps: [{ kind: 'goto', path: '/hours' } as Step, fill('3.4'), save], observations: [hoursObs(), hoursObs(), hoursObs('3:24', 12240)] };
  const noInput = { steps: [{ kind: 'goto', path: '/hours' } as Step, save], observations: [hoursObs(), hoursObs('3:24', 12240)] };
  const rel: Law = {
    id: 'L1', text: 'Hours typed become h:mm', status: 'draft', kind: 'relation', endpoints: ['POST /api/hours'], observes: [], source: 'relation',
    input: { page: '/hours', locator: { kind: 'label', value: 'Hours' } }, probes: [{ same: ['3.4', '3:24'] }, { values: ['2'] }],
  };

  it('ввод был, порча не замечена — no-consistent-detected, а не no-input-story', async () => {
    const o = await compileOracle(await src('hours-ignores-input'));
    const { rows } = relationSelfCheck(o, [rel], [noInput, withInput]);
    expect(rows.get('L1')).toEqual({ lawId: 'L1', sighted: false, reason: 'no-consistent-detected' });
    expect(relationSelfCheck(o, [rel], [noInput]).rows.get('L1')).toEqual({ lawId: 'L1', sighted: false, reason: 'no-input-story' });
    // finalSelfCheck: the walk's no-input-story gives way to the story's reason
    const fin = finalSelfCheck(o, [rel], [{ lawId: 'L1', sighted: false, reason: 'no-input-story' }], [withInput], new Set(['L1']));
    expect(fin.rows).toEqual([{ lawId: 'L1', sighted: false, reason: 'no-consistent-detected' }]);
  });

  it('честный оракул: зрячее; исчерпанный срок — непроверенные слепы с oracle-error', async () => {
    const o = await compileOracle(await src('hours-honest'));
    expect(relationSelfCheck(o, [rel], [withInput]).rows.get('L1')).toEqual({ lawId: 'L1', sighted: true });
    expect(relationSelfCheck(o, [rel], [withInput], 0)).toEqual({ rows: new Map([['L1', { lawId: 'L1', sighted: false, reason: 'oracle-error' }]]), exhausted: true });
  });
});
