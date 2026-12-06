// Judge for findings: does an explore finding describe the same defect as the e2e-bench bug (or decoy) text?
import { existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createModelClient, type ModelClient } from '@greenproof/explore';
import { z } from 'zod';
import type { AttemptRecord } from './attempt.ts';
import type { BenchCase } from './source.ts';

export type Target = 'bug' | 'decoy';
export type Finding = AttemptRecord['findings'][number];

export type Judgement = {
  attemptKey: string;
  findingId: string;
  target: Target;
  /** 'error': the judge failed (bad JSON, schema mismatch, provider error). Never a miss, see `pending` in score. */
  match: boolean | 'error';
  why: string;
  source: 'model' | 'human';
};

/** Statuses that count as a reported finding (decision 6). Anything else (false_alarm, fixed, unknown) is ignored. */
export const COUNTED_STATUSES: ReadonlySet<string> = new Set(['new', 'confirmed']);
export const isCounted = (f: Finding): boolean => COUNTED_STATUSES.has(f.status);

const Answer = z.object({ match: z.boolean(), why: z.string() });

const SYSTEM = [
  'You judge whether a finding from an automated exploratory tester describes the same defect as a reference description.',
  'The finding describes the same defect when it concerns the same screen or data and the same wrong behaviour.',
  'A shared topic without the same defect is not a match.',
  'Answer with JSON: {"match": boolean, "why": "one short sentence"}.',
].join(' ');

const oneLine = (e: unknown): string => String((e as Error)?.message ?? e).split('\n').slice(0, 2).join(' | ').slice(0, 300);

/** Never throws: any failure of the model or its answer becomes `match: 'error'`. */
export async function judgeFinding(
  model: ModelClient,
  c: BenchCase,
  f: Finding,
  target: Target,
): Promise<{ match: boolean | 'error'; why: string }> {
  try {
    const raw = await model.generate({
      purpose: 'bench-judge',
      system: SYSTEM,
      payload: {
        reference: target === 'bug' ? c.bug : c.decoy,
        finding: { law: f.law, expected: f.expected, actual: f.actual },
      },
      schema: Answer,
      maxTokens: 1000,
    });
    const r = Answer.safeParse(raw);
    if (!r.success) return { match: 'error', why: `bad judge answer: ${oneLine(r.error)}` };
    return r.data;
  } catch (e) {
    return { match: 'error', why: oneLine(e) };
  }
}

/** Judge client from BENCH_JUDGE_*; it is a separate model from the one that hunts for bugs. */
export function createJudgeModel(env: NodeJS.ProcessEnv = process.env): ModelClient {
  const missing = ['BENCH_JUDGE_MODEL', 'BENCH_JUDGE_BASE_URL', 'BENCH_JUDGE_API_KEY'].filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`Judge is not configured: set ${missing.join(', ')}`);
  return createModelClient({
    model: { id: env.BENCH_JUDGE_MODEL!, base_url: env.BENCH_JUDGE_BASE_URL!, api_key_env: 'BENCH_JUDGE_API_KEY', structured: 'json_object' },
    budgetUsd: 50,
    secrets: [env.BENCH_JUDGE_API_KEY!],
  });
}

const jkey = (j: Pick<Judgement, 'attemptKey' | 'findingId' | 'target'>): string => `${j.attemptKey}\u0000${j.findingId}\u0000${j.target}`;

function readJsonl(path: string): Judgement[] {
  if (!existsSync(path)) return [];
  const out: Judgement[] = [];
  for (const l of readFileSync(path, 'utf8').split('\n')) {
    if (l.trim() === '') continue;
    try {
      out.push(JSON.parse(l) as Judgement);
    } catch {
      console.error(`${path}: unreadable line skipped`);
    }
  }
  return out;
}

export const overridesPathFor = (judgementsPath: string): string => `${dirname(judgementsPath)}/overrides.jsonl`;

/**
 * Judges counted findings: `buggy` against the bug, `decoy` against the decoy (diagnostic: did it bite).
 * Entries already in `judgementsPath` are kept, except 'error' ones, which are judged again.
 * Human entries from overrides.jsonl (next to it) win and are never sent to the model.
 * Returns the effective judgement for every finding of `records`.
 */
export async function judgeAll(
  records: AttemptRecord[],
  cases: BenchCase[],
  model: ModelClient,
  judgementsPath: string,
  overridesPath: string = overridesPathFor(judgementsPath),
): Promise<Judgement[]> {
  const byCase = new Map(cases.map((c) => [c.id, c]));
  const stored = new Map<string, Judgement>();
  for (const j of readJsonl(judgementsPath)) stored.set(jkey(j), j);
  const human = new Map<string, Judgement>();
  for (const j of readJsonl(overridesPath)) human.set(jkey(j), { ...j, source: 'human' });
  const out: Judgement[] = [];
  for (const r of records) {
    if (!r.valid || r.variant === 'clean') continue;
    const c = byCase.get(r.caseId);
    if (!c) continue;
    const target: Target = r.variant === 'buggy' ? 'bug' : 'decoy';
    for (const f of r.findings) {
      if (!isCounted(f)) continue;
      const id = { attemptKey: r.key, findingId: f.id, target };
      const k = jkey(id);
      const h = human.get(k);
      if (h) {
        out.push(h);
        continue;
      }
      const prev = stored.get(k);
      if (prev && prev.match !== 'error') {
        out.push(prev);
        continue;
      }
      const res = await judgeFinding(model, c, f, target);
      const j: Judgement = { ...id, match: res.match, why: res.why, source: 'model' };
      mkdirSync(dirname(judgementsPath), { recursive: true });
      appendFileSync(judgementsPath, `${JSON.stringify(j)}\n`);
      out.push(j);
    }
  }
  return out;
}
