// Judge for findings: does an explore finding describe the same defect as the e2e-bench bug (or decoy) text?
import { existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createModelClient, type ModelClient } from '@greenproof/explore';
import { latestValid } from './ledger.ts';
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
      maxTokens: judgeMaxTokens(),
    });
    const r = Answer.safeParse(raw);
    if (!r.success) return { match: 'error', why: `bad judge answer: ${oneLine(r.error)}` };
    return r.data;
  } catch (e) {
    return { match: 'error', why: oneLine(e) };
  }
}

export const DEFAULT_JUDGE_MAX_TOKENS = 4000;
const judgeMaxTokens = (): number => {
  const n = Number(process.env.BENCH_JUDGE_MAX_TOKENS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_JUDGE_MAX_TOKENS;
};

/**
 * Judge client from BENCH_JUDGE_*; it is a separate model from the one that hunts for bugs.
 * Budgets are explicit: the client default of 300k tokens would turn every judgement into an error after ~100 findings.
 */
export function createJudgeModel(env: NodeJS.ProcessEnv = process.env, create: typeof createModelClient = createModelClient): ModelClient {
  const missing = ['BENCH_JUDGE_MODEL', 'BENCH_JUDGE_BASE_URL', 'BENCH_JUDGE_API_KEY'].filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`Judge is not configured: set ${missing.join(', ')}`);
  // The client reads the cassette mode from process.env itself and cannot be told to ignore it: refuse instead.
  if (env.GREENPROOF_MODEL_MODE || process.env.GREENPROOF_MODEL_MODE) {
    throw new Error('Judge must call a live model: unset GREENPROOF_MODEL_MODE (and GREENPROOF_MODEL_CASSETTE)');
  }
  return create({
    model: {
      id: env.BENCH_JUDGE_MODEL!,
      base_url: env.BENCH_JUDGE_BASE_URL!,
      api_key_env: 'BENCH_JUDGE_API_KEY',
      structured: 'json_object',
      reasoning_effort: 'low',
    },
    budgetUsd: 50,
    budgetTokens: 50_000_000,
    secrets: [env.BENCH_JUDGE_API_KEY!],
  });
}

const jkey = (j: Pick<Judgement, 'attemptKey' | 'findingId' | 'target'>): string => `${j.attemptKey}\u0000${j.findingId}\u0000${j.target}`;

const JudgementLine = z.object({
  attemptKey: z.string(),
  findingId: z.string(),
  target: z.enum(['bug', 'decoy']),
  match: z.union([z.boolean(), z.literal('error')]),
  why: z.string().default(''),
  source: z.enum(['model', 'human']).default('model'),
});
export const OverrideLine = JudgementLine.extend({ match: z.boolean() });

export function readJsonl(path: string, schema: z.ZodTypeAny = JudgementLine): Judgement[] {
  if (!existsSync(path)) return [];
  const out: Judgement[] = [];
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((l, i) => {
      if (l.trim() === '') return;
      const r = schema.safeParse((() => {
        try {
          return JSON.parse(l);
        } catch {
          return undefined;
        }
      })());
      if (r.success) out.push(r.data as Judgement);
      else console.error(`${path}:${i + 1}: invalid line skipped`);
    });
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
): Promise<{ judgements: Judgement[]; spentUsd: number }> {
  const byCase = new Map(cases.map((c) => [c.id, c]));
  const stored = new Map<string, Judgement>();
  for (const j of readJsonl(judgementsPath)) stored.set(jkey(j), j); // last line wins
  const human = new Map<string, Judgement>();
  for (const j of readJsonl(overridesPath, OverrideLine)) human.set(jkey(j), { ...j, source: 'human' });
  const out: Judgement[] = [];
  const spent0 = model.spentUsd;
  for (const r of latestValid(records)) {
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
      stored.set(k, j);
      out.push(j);
    }
  }
  return { judgements: out, spentUsd: model.spentUsd - spent0 };
}
