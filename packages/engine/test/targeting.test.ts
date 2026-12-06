import { describe, expect, it } from 'vitest';
import { targetPairs } from '../src/pipeline/targeting.js';
import { targetResult } from '../src/pipeline/single-run.js';
import type { BaseTest } from '../src/report/verdict.js';

const t: BaseTest = { id: 'a::x', file: 'a', name: 'x', baseline: 'passed', visited: ['GET /api/items/:id'] };

describe('targetPairs', () => {
  it('правило с конкретным id матчится по сырым путям', () => {
    const rule = { id: 'r', match: { method: 'GET', path: '/api/items/42' }, action: { fail: 500 } };
    expect(targetPairs([rule], [t], 5)).toHaveLength(0);
    const raw = new Map([[t.id, ['GET /api/items/42']]]);
    expect(targetPairs([rule], [t], 5, raw)).toHaveLength(1);
  });
  it('правило со * матчится по нормализованным', () => {
    const rule = { id: 'r', match: { method: 'GET', path: '/api/items/*' }, action: { fail: 500 } };
    expect(targetPairs([rule], [t], 5)).toHaveLength(1);
  });
});

describe('targetPairs: несколько хостов', () => {
  const t2: BaseTest = { id: 'b::y', file: 'b', name: 'y', baseline: 'passed', visited: ['GET localhost:8080 /plan'] };
  const mk = (host: string) => ({ id: 'r:' + host, match: { method: 'GET', path: '/plan', host }, action: { fail: 500 } });
  it('трёхтокенная запись связывает правило с host', () => {
    expect(targetPairs([mk('localhost:8080')], [t2], 5)).toHaveLength(1);
    expect(targetPairs([mk('localhost:9999')], [t2], 5)).toHaveLength(0);
  });
  it('правило с host основного хоста совпадает с двухтокенной записью при primaryHost', () => {
    const r = mk('localhost:3000');
    const t3: BaseTest = { id: 'c::z', file: 'c', name: 'z', baseline: 'passed', visited: ['GET /plan'] };
    expect(targetPairs([r], [t3], 5)).toHaveLength(0);
    expect(targetPairs([r], [t3], 5, undefined, 'localhost:3000')).toHaveLength(1);
    expect(targetPairs([r], [t3], 5, undefined, 'localhost:4000')).toHaveLength(0);
  });
  it('двухтокенная запись основного хоста не совпадает с правилом другого host', () => {
    expect(targetPairs([mk('localhost:8080')], [t], 5)).toHaveLength(0);
  });
});

describe('targetResult', () => {
  it('whole suite решается по коду выхода, junit игнорируется', () => {
    const o = { exitCode: 1, timedOut: false, durationMs: 1, output: '', log: [], tests: [] };
    expect(targetResult(o, 'suite::(whole suite)').state).toBe('failed');
    expect(targetResult({ ...o, exitCode: 0 }, 'suite::(whole suite)').state).toBe('passed');
  });
});
