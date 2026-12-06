import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelClient } from '@greenproof/explore';
import { describe, expect, it, vi } from 'vitest';
import type { AttemptRecord } from '../src/attempt.ts';
import { createJudgeModel, judgeAll, judgeFinding } from '../src/judge.ts';
import type { BenchCase } from '../src/source.ts';

const bc: BenchCase = { id: 'k1', app: 'a', title: 't', bug: 'SYNTHETIC BUG', decoy: 'SYNTHETIC DECOY', context: '' };
const f = (id: string, status = 'new') => ({ id, law: 'l', expected: 'e', actual: 'a', status });
const rec = (key: string, variant: AttemptRecord['variant'], findings: AttemptRecord['findings']): AttemptRecord => ({
  key, caseId: 'k1', variant, level: 'blind', mode: 'hunt', repeat: 1, model: 'm', valid: true, exit: 0,
  findings, laws: 1, blindLaws: 0, spentUsd: 0.1, durationMs: 1, finishedAt: 'x',
});
const fake = (impl: (req: any) => unknown): ModelClient & { generate: ReturnType<typeof vi.fn> } =>
  ({ generate: vi.fn(async (req: any) => impl(req)), spentUsd: 0 }) as never;

describe('judgeFinding', () => {
  it('returns the model answer', async () => {
    const m = fake(() => ({ match: true, why: 'same' }));
    expect(await judgeFinding(m, bc, f('F1'), 'bug')).toEqual({ match: true, why: 'same' });
    expect(m.generate.mock.calls[0]![0].payload.reference).toBe('SYNTHETIC BUG');
  });
  it('garbage answer gives match: error', async () => {
    expect((await judgeFinding(fake(() => ({ nope: 1 })), bc, f('F1'), 'bug')).match).toBe('error');
  });
  it('provider error gives match: error', async () => {
    const m = fake(() => {
      throw new Error('503');
    });
    expect((await judgeFinding(m, bc, f('F1'), 'bug')).match).toBe('error');
  });
});

describe('createJudgeModel', () => {
  it('names the missing variables', () => {
    expect(() => createJudgeModel({})).toThrow(/BENCH_JUDGE_MODEL, BENCH_JUDGE_BASE_URL, BENCH_JUDGE_API_KEY/);
  });
});

describe('judgeAll', () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'judge-'));
    return { dir, jp: join(dir, 'judgements.jsonl') };
  };
  it('judges counted findings of buggy and decoy only, skips clean and other statuses', async () => {
    const { jp } = setup();
    const m = fake(() => ({ match: false, why: 'no' }));
    const rs = [
      rec('b', 'buggy', [f('F1'), f('F2', 'false_alarm')]),
      rec('d', 'decoy', [f('F1', 'confirmed')]),
      rec('c', 'clean', [f('F1')]),
    ];
    const js = await judgeAll(rs, [bc], m, jp);
    expect(js.map((j) => [j.attemptKey, j.target])).toEqual([['b', 'bug'], ['d', 'decoy']]);
    expect(m.generate).toHaveBeenCalledTimes(2);
  });
  it('does not rejudge stored entries but rejudges errors', async () => {
    const { jp } = setup();
    const rs = [rec('b', 'buggy', [f('F1')])];
    await judgeAll(rs, [bc], fake(() => ({ bad: 1 })), jp);
    const ok = fake(() => ({ match: true, why: 'y' }));
    const second = await judgeAll(rs, [bc], ok, jp);
    expect(ok.generate).toHaveBeenCalledTimes(1);
    expect(second[0]!.match).toBe(true);
    const third = await judgeAll(rs, [bc], ok, jp);
    expect(ok.generate).toHaveBeenCalledTimes(1);
    expect(third[0]!.match).toBe(true);
  });
  it('human override wins and skips the model', async () => {
    const { dir, jp } = setup();
    writeFileSync(join(dir, 'overrides.jsonl'), `${JSON.stringify({ attemptKey: 'b', findingId: 'F1', target: 'bug', match: true, why: 'checked', source: 'human' })}\n`);
    const m = fake(() => ({ match: false, why: 'no' }));
    const js = await judgeAll([rec('b', 'buggy', [f('F1')])], [bc], m, jp);
    expect(js[0]).toMatchObject({ match: true, source: 'human' });
    expect(m.generate).not.toHaveBeenCalled();
    expect(() => readFileSync(jp)).toThrow();
  });
});
