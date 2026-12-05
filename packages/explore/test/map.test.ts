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
    { method: 'GET', path: '/api/x', status: 200, contentType: 'application/json', json: { n: 5, z: 0, s: 'a', b: true, arr: [1, 2], e: [], o: { k: 1 }, nul: null, neg: -3, items: [{ id: 7 }] } },
    { method: 'GET', path: '/api/items/5', status: 200, contentType: 'application/json', json: { v: 1 } },
    { method: 'GET', path: '/api/text', status: 200, contentType: 'text/plain' },
  ],
};
const net = (json: string) => ({ net: 'GET /api/x', json });

describe('buildLawRules', () => {
  const val = (rules: CorruptionRule[], id: string) => (rules.find((r) => r.id === id)!.action as { value: unknown }).value;

  it('null и shift для каждого типа значения; id и area с областью', () => {
    const laws = [law('L1', [net('$.n'), net('$.z'), net('$.s'), net('$.b'), net('$.arr'), net('$.e'), net('$.o'), net('$.items[0].id'), net('$.neg')])];
    const { rules, dropped } = buildLawRules(laws, walk, 'dash');
    expect(dropped.size).toBe(0);
    expect(val(rules, 'law:dash:L1:0:null')).toBeNull();
    expect(val(rules, 'law:dash:L1:0:shift')).toBe(-5);
    expect(val(rules, 'law:dash:L1:1:shift')).toBe(1);
    expect(val(rules, 'law:dash:L1:2:shift')).toBe('greenproof-shifted');
    expect(val(rules, 'law:dash:L1:3:shift')).toBe(false);
    expect(val(rules, 'law:dash:L1:4:shift')).toEqual([]);
    expect(rules.some((r) => r.id === 'law:dash:L1:5:shift')).toBe(false);
    expect(val(rules, 'law:dash:L1:6:shift')).toEqual({});
    expect(val(rules, 'law:dash:L1:7:shift')).toBe(-7);
    expect(val(rules, 'law:dash:L1:8:shift')).toBe(3);
    const r = rules.find((x) => x.id === 'law:dash:L1:0:null')!;
    expect(r.match).toEqual({ method: 'GET', path: '/api/x' });
    expect(r.area).toBe('law:dash:L1');
    expect(r.action).toEqual({ json_path: '$.n', value: null });
  });

  it('строка, равная подмене, получает -2', () => {
    const w: WalkResult = { pages: [], responses: [{ method: 'GET', path: '/api/x', status: 200, contentType: 'json', json: { s: 'greenproof-shifted' } }] };
    expect(val(buildLawRules([law('L1', [net('$.s')])], w, 'd').rules, 'law:d:L1:0:shift')).toBe('greenproof-shifted-2');
  });

  it('числовые сегменты пути правила становятся *', () => {
    const laws = [law('L1', [{ net: 'GET /api/items/5', json: '$.v' }])];
    expect(buildLawRules(laws, walk, 'd').rules[0]!.match.path).toBe('/api/items/*');
  });

  it('null-образец: правил нет, наблюдение в dropped', () => {
    const { rules, dropped } = buildLawRules([law('L1', [net('$.nul')])], walk, 'd');
    expect(rules).toEqual([]);
    expect(dropped.get('L1')).toEqual([{ observe: 'GET /api/x $.nul', reason: 'sample-is-null' }]);
  });

  it('нет образца: пути нет, не-JSON ответ, нет ответа — в dropped, правило не строится', () => {
    const laws = [law('L1', [net('$.missing'), { net: 'GET /api/text', json: '$.a' }, { net: 'GET /api/none', json: '$.a' }])];
    const { rules, dropped } = buildLawRules(laws, walk, 'd');
    expect(rules).toEqual([]);
    expect(dropped.get('L1')!.map((d) => d.reason)).toEqual(['json-path-not-observed', 'json-path-not-observed', 'json-path-not-observed']);
  });

  it('только accepted; screen-наблюдения правил не дают', () => {
    const laws = [law('L1', [net('$.n')], { status: 'draft' }), law('L2', [{ screen: { role: 'heading', name: 'Pro' } }]), law('L3', [net('$.n')], { status: 'rejected' })];
    expect(buildLawRules(laws, walk, 'd').rules).toEqual([]);
  });
});

describe('buildRows', () => {
  const A = 'd';
  const rule = (lawId: string, n = 0): CorruptionRule => ({ id: `law:${A}:${lawId}:${n}:null`, area: `law:${A}:${lawId}`, match: { method: 'GET', path: '/api/x' }, action: { json_path: '$.n', value: null } });
  const test = (id: string, visited: string[]) => ({ id, file: 'f', name: id, baseline: 'passed', verdict: 'strong', score: { caught: 0, accidental: 0, applicable: 0, value: null }, visited });
  const att = (testId: string, rule: CorruptionRule, status: string) => ({ testId, corruptionId: rule.id, status, durationMs: 1, evidence: { requests: [] } });
  const mk = (over: Record<string, unknown>) => ({
    sensitivity: { status: 'available' },
    partial: false,
    tests: [test('f::b', ['GET /api/x']), test('f::a', ['GET /api/x', 'GET /api/y']), test('f::c', ['GET /api/z'])],
    corruptions: [],
    attempts: [],
    ...over,
  }) as unknown as Report;
  const statusOf = (laws: Law[], report: Report, rules: CorruptionRule[]) => buildRows(laws, report, rules, new Map(), A).map((r) => [r.lawId, r.status]);

  it('статусы и тесты по алфавиту', () => {
    const [r1, r2, r3] = [rule('L1'), rule('L2'), rule('L3')];
    const report = mk({
      corruptions: [
        { id: r1.id, rule: r1, caughtBy: ['f::b'], accidentalBy: [] },
        { id: r2.id, rule: r2, caughtBy: [], accidentalBy: ['f::a'] },
        { id: r3.id, rule: r3, caughtBy: [], accidentalBy: [] },
      ],
      attempts: [att('f::b', r1, 'caught'), att('f::a', r1, 'missed'), att('f::a', r2, 'accidental'), att('f::b', r2, 'missed'), att('f::a', r3, 'missed'), att('f::b', r3, 'missed')],
    });
    const laws = [
      law('L1', [net('$.n')]),
      law('L2', [net('$.n')]),
      law('L3', [net('$.n')]),
      law('L4', [{ screen: { role: 'heading', name: 'Pro' } }], { endpoints: ['GET /api/y'] }),
      law('L5', [], { endpoints: ['GET /api/nowhere'] }),
      law('L6', [net('$.n')], { status: 'draft' }),
    ];
    const rows = buildRows(laws, report, [r1, r2, r3], new Map([['L5', [{ observe: 'x', reason: 'json-path-not-observed' }]]]), A);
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

  it('sensitivity unavailable: все строки unknown, не hole', () => {
    const laws = [law('L1', [net('$.n')]), law('L5', [], { endpoints: ['GET /api/nowhere'] })];
    expect(statusOf(laws, mk({ sensitivity: { status: 'unavailable', reason: 'x' }, tests: [] }), [rule('L1')])).toEqual([['L1', 'unknown'], ['L5', 'unknown']]);
  });

  it('partial: indeterminate вместо hole и touched, но caught остаётся', () => {
    const r1 = rule('L1');
    const laws = [law('L1', [net('$.n')]), law('L5', [], { endpoints: ['GET /api/nowhere'] })];
    const base = { partial: true, attempts: [att('f::b', r1, 'missed'), att('f::a', r1, 'missed')] };
    expect(statusOf(laws, mk(base), [r1])).toEqual([['L1', 'indeterminate'], ['L5', 'indeterminate']]);
    const caught = mk({ ...base, corruptions: [{ id: r1.id, rule: r1, caughtBy: ['f::b'], accidentalBy: [] }] });
    expect(statusOf([laws[0]!], caught, [r1])).toEqual([['L1', 'caught']]);
  });

  it('тест без попыток или правило без реальной попытки: indeterminate', () => {
    const r1 = rule('L1');
    const laws = [law('L1', [net('$.n')])];
    expect(statusOf(laws, mk({ attempts: [att('f::b', r1, 'skipped_budget'), att('f::a', r1, 'missed')] }), [r1])).toEqual([['L1', 'indeterminate']]);
    expect(statusOf(laws, mk({ attempts: [att('f::b', r1, 'not_applicable'), att('f::a', r1, 'not_applicable')] }), [r1])).toEqual([['L1', 'indeterminate']]);
    expect(statusOf(laws, mk({ attempts: [att('f::b', r1, 'missed')] }), [r1])).toEqual([['L1', 'indeterminate']]);
  });
});
