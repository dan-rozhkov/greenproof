import { describe, expect, it } from 'vitest';
import { targetPairs } from '../src/pipeline/targeting.js';
import { targetResult } from '../src/pipeline/single-run.js';
import type { ReportTest } from '../src/report/model.js';

const t: ReportTest = { id: 'a::x', file: 'a', name: 'x', baseline: 'passed', visited: ['GET /api/items/:id'] };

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

describe('targetResult', () => {
  it('whole suite решается по коду выхода, junit игнорируется', () => {
    const o = { exitCode: 1, timedOut: false, durationMs: 1, output: '', log: [], tests: [] };
    expect(targetResult(o, 'suite::(whole suite)').state).toBe('failed');
    expect(targetResult({ ...o, exitCode: 0 }, 'suite::(whole suite)').state).toBe('passed');
  });
});
