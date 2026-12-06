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
  const env = { BENCH_JUDGE_MODEL: 'jm', BENCH_JUDGE_BASE_URL: 'https://x.test/v1', BENCH_JUDGE_API_KEY: 'k' };
  it('passes explicit large budgets and low reasoning effort, not the client defaults', () => {
    const create = vi.fn((_o: unknown) => ({}) as never);
    createJudgeModel(env, create);
    const o = create.mock.calls[0]![0] as any;
    expect(o.budgetTokens).toBeGreaterThanOrEqual(10_000_000);
    expect(o.budgetUsd).toBeGreaterThan(0);
    expect(o.model.reasoning_effort).toBe('low');
    expect(o.model.api_key_env).toBe('BENCH_JUDGE_API_KEY');
  });
  it('refuses cassette mode', () => {
    expect(() => createJudgeModel({ ...env, GREENPROOF_MODEL_MODE: 'replay' }, vi.fn())).toThrow(/GREENPROOF_MODEL_MODE/);
  });
  it('maxTokens defaults to 4000 and BENCH_JUDGE_MAX_TOKENS overrides it', async () => {
    const m = fake(() => ({ match: true, why: '' }));
    await judgeFinding(m, bc, f('F1'), 'bug');
    expect(m.generate.mock.calls[0]![0].maxTokens).toBe(4000);
    vi.stubEnv('BENCH_JUDGE_MAX_TOKENS', '9000');
    await judgeFinding(m, bc, f('F1'), 'bug');
    vi.unstubAllEnvs();
    expect(m.generate.mock.calls[1]![0].maxTokens).toBe(9000);
  });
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
    const { judgements: js } = await judgeAll(rs, [bc], m, jp);
    expect(js.map((j) => [j.attemptKey, j.target])).toEqual([['b', 'bug'], ['d', 'decoy']]);
    expect(m.generate).toHaveBeenCalledTimes(2);
  });
  it('does not rejudge stored entries but rejudges errors', async () => {
    const { jp } = setup();
    const rs = [rec('b', 'buggy', [f('F1')])];
    await judgeAll(rs, [bc], fake(() => ({ bad: 1 })), jp);
    const ok = fake(() => ({ match: true, why: 'y' }));
    const second = (await judgeAll(rs, [bc], ok, jp)).judgements;
    expect(ok.generate).toHaveBeenCalledTimes(1);
    expect(second[0]!.match).toBe(true);
    const third = (await judgeAll(rs, [bc], ok, jp)).judgements;
    expect(ok.generate).toHaveBeenCalledTimes(1);
    expect(third[0]!.match).toBe(true);
  });
  it('human override wins and skips the model', async () => {
    const { dir, jp } = setup();
    writeFileSync(join(dir, 'overrides.jsonl'), `${JSON.stringify({ attemptKey: 'b', findingId: 'F1', target: 'bug', match: true, why: 'checked', source: 'human' })}\n`);
    const m = fake(() => ({ match: false, why: 'no' }));
    const js = (await judgeAll([rec('b', 'buggy', [f('F1')])], [bc], m, jp)).judgements;
    expect(js[0]).toMatchObject({ match: true, source: 'human' });
    expect(m.generate).not.toHaveBeenCalled();
    expect(() => readFileSync(jp)).toThrow();
  });
  it('dedupes duplicate keys: the model is called once per finding', async () => {
    const { jp } = setup();
    const m = fake(() => ({ match: true, why: 'y' }));
    const r = rec('b', 'buggy', [f('F1')]);
    await judgeAll([r, { ...r }], [bc], m, jp);
    expect(m.generate).toHaveBeenCalledTimes(1);
  });
  it('reports the judge spend', async () => {
    const { jp } = setup();
    const m = fake(() => ({ match: true, why: 'y' }));
    m.generate.mockImplementation(async () => {
      (m as any).spentUsd += 0.25;
      return { match: true, why: 'y' };
    });
    expect((await judgeAll([rec('b', 'buggy', [f('F1')])], [bc], m, jp)).spentUsd).toBeCloseTo(0.25);
  });
  it('skips invalid override lines with a warning', async () => {
    const { dir, jp } = setup();
    const bad = { attemptKey: 'b', findingId: 'F1', target: 'bug', match: 'yes', why: '', source: 'human' };
    writeFileSync(join(dir, 'overrides.jsonl'), `${JSON.stringify(bad)}\nnot json\n`);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const m = fake(() => ({ match: false, why: 'no' }));
    const js = (await judgeAll([rec('b', 'buggy', [f('F1')])], [bc], m, jp)).judgements;
    expect(js[0]).toMatchObject({ match: false, source: 'model' });
    expect(err.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringContaining('overrides.jsonl:1'), expect.stringContaining('overrides.jsonl:2')]);
    err.mockRestore();
  });
});
