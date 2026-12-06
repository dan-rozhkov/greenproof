import { describe, expect, it } from 'vitest';
import type { AttemptRecord } from '../src/attempt.ts';
import type { Judgement } from '../src/judge.ts';
import { renderSummary, score } from '../src/score.ts';
import type { ManifestCase } from '../src/source.ts';

const man = (id: string, split: 'dev' | 'heldout' = 'dev'): ManifestCase => ({
  id, app: 'a', entry: '/', login: { form: { url: '/l', user: 'u', password: 'p' } }, split, status: 'ok',
});
const F = (id: string, status = 'new') => ({ id, law: 'l', expected: 'e', actual: 'a', status });
const rec = (caseId: string, variant: AttemptRecord['variant'], repeat: number, findings: AttemptRecord['findings'], o: Partial<AttemptRecord> = {}): AttemptRecord => ({
  key: `${caseId}|${variant}|${repeat}`, caseId, variant, level: 'blind', mode: 'hunt', repeat, model: 'm', valid: true, exit: 0,
  findings, laws: 1, blindLaws: 0, spentUsd: 0.5, durationMs: 1, finishedAt: 'x', ...o,
});
const J = (key: string, id: string, match: Judgement['match'], source: Judgement['source'] = 'model', target: Judgement['target'] = 'bug'): Judgement => ({
  attemptKey: key, findingId: id, target, match, why: '', source,
});
const flt = { level: 'blind', mode: 'hunt', model: 'm' } as const;
const pick = (s: ReturnType<typeof score>, id: string, v: string) => s.cases.find((c) => c.caseId === id && c.variant === v)!;

describe('score', () => {
  it('1 repeat: strict null, strictScore null, summary says n/a', () => {
    const s = score([rec('a', 'clean', 1, []), rec('a', 'buggy', 1, [])], [], [man('a')], flt);
    expect(pick(s, 'a', 'clean').strict).toBeNull();
    expect(s.strictScore).toBeNull();
    expect(renderSummary(s)).toContain('strict: n/a (needs 3 repeats)');
  });
  it('3 repeats all correct: strict true', () => {
    const rs = [1, 2, 3].flatMap((n) => [rec('a', 'clean', n, []), rec('a', 'buggy', n, [F('F1')])]);
    const s = score(rs, [1, 2, 3].map((n) => J(`a|buggy|${n}`, 'F1', true)), [man('a')], flt);
    expect(pick(s, 'a', 'clean').strict).toBe(true);
    expect(s.strictScore).toBe(1);
  });
  it('buggy with 2 of 3 correct: not strict, lenient', () => {
    const rs = [
      rec('a', 'buggy', 1, [F('F1')]),
      rec('a', 'buggy', 2, [F('F1')]),
      rec('a', 'buggy', 3, [F('F1')]),
    ];
    const js = [J('a|buggy|1', 'F1', true), J('a|buggy|2', 'F1', true), J('a|buggy|3', 'F1', false)];
    const c = pick(score(rs, js, [man('a')], flt), 'a', 'buggy');
    expect([c.correct, c.attempts, c.strict, c.lenient]).toEqual([2, 3, false, true]);
  });
  it('clean with one finding in each of 3 repeats: not strict, lenient', () => {
    const rs = [1, 2, 3].map((n) => rec('a', 'clean', n, [F('F1')]));
    const c = pick(score(rs, [], [man('a')], flt), 'a', 'clean');
    expect([c.strict, c.lenient]).toEqual([false, true]);
  });
  it('clean with 2 findings in one repeat: not lenient', () => {
    const rs = [rec('a', 'clean', 1, [F('F1'), F('F2')]), rec('a', 'clean', 2, [])];
    expect(pick(score(rs, [], [man('a')], flt), 'a', 'clean').lenient).toBe(false);
  });
  it('only new and confirmed findings count', () => {
    const rs = [rec('a', 'clean', 1, [F('F1', 'false_alarm'), F('F2', 'fixed'), F('F3', 'weird')])];
    expect(pick(score(rs, [], [man('a')], flt), 'a', 'clean').lenient).toBe(true);
    const c = score([rec('a', 'buggy', 1, [F('F1', 'false_alarm')])], [J('a|buggy|1', 'F1', true)], [man('a')], flt);
    expect(pick(c, 'a', 'buggy').correct).toBe(0);
  });
  it('invalid attempts are not counted, nor their cost', () => {
    const rs = [rec('a', 'clean', 1, [F('F1')], { valid: false }), rec('a', 'clean', 2, [])];
    const s = score(rs, [], [man('a')], flt);
    expect(pick(s, 'a', 'clean')).toMatchObject({ attempts: 1, lenient: true });
    expect(s.countedCostUsd).toBe(0.5);
  });
  it('judge error or missing judgement is pending, not a miss', () => {
    const rs = [rec('a', 'buggy', 1, [F('F1')]), rec('a', 'buggy', 2, [F('F1')])];
    const s = score(rs, [J('a|buggy|1', 'F1', 'error')], [man('a')], flt);
    const c = pick(s, 'a', 'buggy');
    expect([s.pending, c.attempts, c.pending, c.strict, c.lenient]).toEqual([2, 0, 2, null, false]);
  });
  it('strictScore example: 0.5*0.5 + 0.5*1 = 0.75', () => {
    const rs = [1, 2, 3].flatMap((n) => [
      rec('a', 'buggy', n, [F('F1')]), rec('a', 'clean', n, []), rec('a', 'decoy', n, []),
      rec('b', 'buggy', n, []), rec('b', 'clean', n, []), rec('b', 'decoy', n, []),
    ]);
    const s = score(rs, [1, 2, 3].map((n) => J(`a|buggy|${n}`, 'F1', true)), [man('a'), man('b')], flt);
    expect(s.strictScore).toBe(0.75);
    expect(s.lenientScore).toBe(0.75);
    expect(s.costUsd).toBe(9);
  });
  it('human override beats the model', () => {
    const rs = [rec('a', 'buggy', 1, [F('F1')])];
    const js = [J('a|buggy|1', 'F1', false), J('a|buggy|1', 'F1', true, 'human')];
    expect(pick(score(rs, js, [man('a')], flt), 'a', 'buggy').lenient).toBe(true);
  });
  it('bench oracle reached is diagnostic only', () => {
    const rs = [rec('a', 'buggy', 1, [], { benchOracle: { reached: true, oracleHolds: false } })];
    const c = pick(score(rs, [], [man('a')], flt), 'a', 'buggy');
    expect([c.reached, c.strict, c.lenient]).toEqual([1, null, false]);
  });
  it('filters by level, mode, model and split', () => {
    const rs = [rec('a', 'clean', 1, []), rec('b', 'clean', 1, []), rec('a', 'clean', 2, [], { model: 'other' })];
    const s = score(rs, [], [man('a'), man('b', 'heldout')], { ...flt, split: 'dev' });
    expect(s.cases.map((c) => c.caseId)).toEqual(['a']);
  });
  it('renderSummary labels the bench oracle column', () => {
    const s = score([rec('a', 'clean', 1, [])], [], [man('a')], flt);
    expect(renderSummary(s)).toContain('their oracle, last entry only');
  });
  it('last model judgement wins; human still wins over a later model one', () => {
    const rs = [rec('a', 'buggy', 1, [F('F1')])];
    const k = 'a|buggy|1';
    expect(pick(score(rs, [J(k, 'F1', 'error'), J(k, 'F1', true)], [man('a')], flt), 'a', 'buggy').correct).toBe(1);
    expect(pick(score(rs, [J(k, 'F1', true), J(k, 'F1', 'error')], [man('a')], flt), 'a', 'buggy').pending).toBe(1);
    expect(pick(score(rs, [J(k, 'F1', true, 'human'), J(k, 'F1', false)], [man('a')], flt), 'a', 'buggy').correct).toBe(1);
  });
  it('3 correct + 1 pending: strict null; 2 correct + 1 wrong + pending: false', () => {
    const rs = [1, 2, 3, 4].map((n) => rec('a', 'buggy', n, [F('F1')]));
    const ok = [1, 2, 3].map((n) => J(`a|buggy|${n}`, 'F1', true));
    expect(pick(score(rs, ok, [man('a')], flt), 'a', 'buggy').strict).toBeNull();
    const mixed = [J('a|buggy|1', 'F1', true), J('a|buggy|2', 'F1', true), J('a|buggy|3', 'F1', false), J('a|buggy|4', 'F1', 'error')];
    expect(pick(score(rs, mixed, [man('a')], flt), 'a', 'buggy').strict).toBe(false);
  });
  it('cost: all attempts vs counted', () => {
    const rs = [rec('a', 'clean', 1, [], { valid: false, spentUsd: 1 }), rec('a', 'clean', 2, [])];
    const s = score(rs, [], [man('a')], flt);
    expect([s.costUsd, s.countedCostUsd]).toEqual([1.5, 0.5]);
    expect(renderSummary(s, 0.2)).toContain('Judge spend: $0.20');
  });
  it('empty half: scores null and the summary names the missing half', () => {
    const rs = [1, 2, 3].map((n) => rec('a', 'clean', n, []));
    const s = score(rs, [], [man('a')], flt);
    expect([s.strictScore, s.lenientScore, s.missing]).toEqual([null, null, ['buggy']]);
    expect(renderSummary(s)).toContain('no buggy versions');
  });
  it('summary tells pending judgements from too few repeats', () => {
    const pend = score([rec('a', 'buggy', 1, [F('F1')]), rec('a', 'clean', 1, [])], [], [man('a')], flt);
    expect(renderSummary(pend)).toMatch(/1 pending judgements, re-run judge/);
    expect(renderSummary(score([rec('a', 'buggy', 1, []), rec('a', 'clean', 1, [])], [], [man('a')], flt))).toContain('needs 3 repeats');
  });
});
