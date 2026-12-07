import { describe, expect, it } from 'vitest';
import { summarize, suspectKey, type SuspectRecord } from '../src/suspect.ts';

const rec = (caseId: string, repeat: number, matches: (boolean | 'error')[], outcome = 'done'): SuspectRecord => ({
  key: suspectKey(caseId, 'm', repeat),
  caseId,
  repeat,
  model: 'm',
  outcome,
  seconds: 1,
  costUsd: 0.1,
  facts: 3,
  suspicions: matches.map((match, i) => ({ title: `s${i}`, where: 'w', steps: 'st', match, why: '' })),
  judgeUsd: 0,
  finishedAt: '',
});

describe('summarize', () => {
  it('counts a case caught in any run and in most runs separately', () => {
    const r = summarize([rec('a', 1, [false, true]), rec('a', 2, [false]), rec('a', 3, [true]), rec('b', 1, [false]), rec('b', 2, [true]), rec('b', 3, [])], ['a', 'b', 'c']);
    expect(r.caughtAny).toBe(2);
    expect(r.caughtMajority).toBe(1);
    expect(r.lines.at(-1)).toBe('caught in at least one run: 2/3; in most runs: 1/3');
  });

  it('marks runs that did not finish', () => {
    const r = summarize([rec('a', 1, [], 'budget'), rec('a', 2, ['error'])], ['a']);
    expect(r.lines[2]).toContain('(2 not done)');
    expect(r.caughtAny).toBe(0);
  });
});
