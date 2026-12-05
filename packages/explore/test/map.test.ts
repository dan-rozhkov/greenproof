import { describe, it, expect } from 'vitest';
import type { CorruptionRule, Report } from '@greenproof/engine';
import { buildLawRules, buildRows } from '../src/map.js';
import type { Law } from '../src/laws.js';
import type { WalkResult } from '../src/walk.js';

const law = (id: string, observes: Law['observes'], over: Partial<Law> = {}): Law => ({
  id,
  text: `закон ${id}`,
  status: 'accepted',
  endpoints: [],
  observes,
  source: 'walk:/x',
  ...over,
});

const walk: WalkResult = {
  pages: [],
  responses: [
    { method: 'GET', path: '/api/x', status: 200, contentType: 'application/json', json: { n: 5, z: 0, s: 'a', b: true, arr: [1, 2], e: [], o: { k: 1 }, nul: null, items: [{ id: 7 }] } },
    { method: 'GET', path: '/api/text', status: 200, contentType: 'text/plain' },
  ],
};
const net = (json: string) => ({ net: 'GET /api/x', json });

describe('buildLawRules', () => {
  const val = (rules: CorruptionRule[], id: string) => (rules.find((r) => r.id === id)!.action as { value: unknown }).value;

  it('null и shift для каждого типа значения', () => {
    const laws = [law('L1', [net('$.n'), net('$.z'), net('$.s'), net('$.b'), net('$.arr'), net('$.e'), net('$.o'), net('$.items[0].id')])];
    const { rules, dropped } = buildLawRules(laws, walk);
    expect(dropped.size).toBe(0);
    expect(val(rules, 'law:L1:0:null')).toBeNull();
    expect(val(rules, 'law:L1:0:shift')).toBe(6);
    expect(val(rules, 'law:L1:1:shift')).toBe(1);
    expect(val(rules, 'law:L1:2:shift')).toBe('a (greenproof)');
    expect(val(rules, 'law:L1:3:shift')).toBe(false);
    expect(val(rules, 'law:L1:4:shift')).toEqual([]);
    expect(rules.some((r) => r.id === 'law:L1:5:shift')).toBe(false);
    expect(val(rules, 'law:L1:6:shift')).toEqual({});
    expect(val(rules, 'law:L1:7:shift')).toBe(8);
    const r = rules.find((x) => x.id === 'law:L1:0:null')!;
    expect(r.match).toEqual({ method: 'GET', path: '/api/x' });
    expect(r.area).toBe('L1');
    expect(r.action).toEqual({ json_path: '$.n', value: null });
  });

  it('null без shift', () => {
    const { rules } = buildLawRules([law('L1', [net('$.nul')])], walk);
    expect(rules.map((r) => r.id)).toEqual(['law:L1:0:null']);
  });

  it('нет образца: пути нет, не-JSON ответ, нет ответа — в dropped, правило не строится', () => {
    const laws = [law('L1', [net('$.missing'), { net: 'GET /api/text', json: '$.a' }, { net: 'GET /api/none', json: '$.a' }])];
    const { rules, dropped } = buildLawRules(laws, walk);
    expect(rules).toEqual([]);
    expect(dropped.get('L1')!.map((d) => d.reason)).toEqual(['json-path-not-observed', 'json-path-not-observed', 'json-path-not-observed']);
  });

  it('только accepted; screen-наблюдения правил не дают', () => {
    const laws = [law('L1', [net('$.n')], { status: 'draft' }), law('L2', [{ screen: { role: 'heading', name: 'Pro' } }]), law('L3', [net('$.n')], { status: 'rejected' })];
    expect(buildLawRules(laws, walk).rules).toEqual([]);
  });
});

describe('buildRows', () => {
  const rule = (lawId: string): CorruptionRule => ({ id: `law:${lawId}:0:null`, area: lawId, match: { method: 'GET', path: '/api/x' }, action: { json_path: '$.n', value: null } });
  const test = (id: string, visited: string[]) => ({ id, file: 'f', name: id, baseline: 'passed', verdict: 'strong', score: { caught: 0, accidental: 0, applicable: 0, value: null }, visited });
  const report = {
    tests: [test('f::b', ['GET /api/x']), test('f::a', ['GET /api/x', 'GET /api/y']), test('f::c', ['GET /api/z'])],
    corruptions: [
      { id: 'law:L1:0:null', rule: rule('L1'), caughtBy: ['f::b'], accidentalBy: [] },
      { id: 'law:L2:0:null', rule: rule('L2'), caughtBy: [], accidentalBy: ['f::a'] },
      { id: 'law:L3:0:null', rule: rule('L3'), caughtBy: [], accidentalBy: [] },
    ],
  } as unknown as Report;
  const laws = [
    law('L1', [net('$.n')]),
    law('L2', [net('$.n')]),
    law('L3', [net('$.n')]),
    law('L4', [{ screen: { role: 'heading', name: 'Pro' } }], { endpoints: ['GET /api/y'] }),
    law('L5', [], { endpoints: ['GET /api/nowhere'] }),
    law('L6', [net('$.n')], { status: 'draft' }),
  ];
  const rules = [rule('L1'), rule('L2'), rule('L3')];

  it('статусы и тесты по алфавиту', () => {
    const rows = buildRows(laws, report, rules, new Map([['L5', [{ observe: 'x', reason: 'json-path-not-observed' }]]]));
    expect(rows.map((r) => [r.lawId, r.status])).toEqual([
      ['L1', 'caught'],
      ['L2', 'caught_accidental'],
      ['L3', 'touched'],
      ['L4', 'touched_unverifiable'],
      ['L5', 'hole'],
    ]);
    expect(rows[0]!.tests).toEqual(['f::a', 'f::b']);
    expect(rows[0]!.caughtBy).toEqual(['f::b']);
    expect(rows[3]!.tests).toEqual(['f::a']);
    expect(rows[4]!.dropped).toHaveLength(1);
  });
});
