// `suspect`: the code reader alone, no browser. For every case with a repo it reads the buggy release and the judge
// checks whether any suspicion names the real bug. This is the upper bound of the code-reading approach: a bug the
// reader never suspects cannot be confirmed later in the browser.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { createModelClient, loadExploreConfig, startCodeReading, type ModelClient } from '@greenproof/explore';
import { ensureAppRepo } from './apprepo.ts';
import type { BenchCase, ManifestCase } from './source.ts';

export type SuspectRecord = {
  key: string;
  caseId: string;
  repeat: number;
  model: string;
  outcome: string;
  error?: string;
  seconds: number;
  costUsd: number;
  facts: number;
  suspicions: { title: string; where: string; input?: string; expected?: string; steps: string; match: boolean | 'error'; why: string }[];
  judgeUsd: number;
  finishedAt: string;
};

const Answer = z.object({ match: z.boolean(), why: z.string() });

const JUDGE_SYSTEM = [
  'You judge whether a suspicion written by a code reviewer describes the same defect as a reference bug description.',
  'It is the same defect when it concerns the same screen or data and the same wrong behaviour; the inputs may differ.',
  'A shared topic or the same field without the same wrong behaviour is not a match.',
  'Answer with JSON: {"match": boolean, "why": "one short sentence"}.',
].join(' ');

const oneLine = (e: unknown): string => String((e as Error)?.message ?? e).split('\n').slice(0, 2).join(' | ').slice(0, 300);

export async function judgeSuspicion(judge: ModelClient, bug: string, s: Omit<SuspectRecord['suspicions'][number], 'match' | 'why'>): Promise<{ match: boolean | 'error'; why: string }> {
  try {
    const raw = await judge.generate({ purpose: 'bench-judge-suspicion', system: JUDGE_SYSTEM, payload: { reference: bug, suspicion: s }, schema: Answer, maxTokens: 4000 });
    const r = Answer.safeParse(raw);
    return r.success ? r.data : { match: 'error', why: `bad judge answer: ${oneLine(r.error)}` };
  } catch (e) {
    return { match: 'error', why: oneLine(e) };
  }
}

export const suspectKey = (caseId: string, model: string, repeat: number): string => `${caseId}|suspect|${model}|${repeat}`;

export function readSuspects(path: string): SuspectRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as SuspectRecord);
}

/** One reader run on the buggy release of `c`; judged at once. */
export async function suspectOnce(o: { c: ManifestCase; bug: string; repeat: number; cacheDir: string; judge: ModelClient; model: string }): Promise<SuspectRecord> {
  const repo = await ensureAppRepo(o.cacheDir, o.c, 'buggy');
  if (!repo) throw new Error(`${o.c.id}: no repo in cases.yml`);
  // A fresh empty project folder per run: no code cache is ever reused, and the reader sees only `repo`.
  const dir = await mkdtemp(join(tmpdir(), 'gp-suspect-'));
  try {
    const cfg = loadExploreConfig({ areas: { case: { entry: o.c.entry.split('#')[0] } }, repo });
    const secrets = [process.env[cfg.model.api_key_env ?? 'GREENPROOF_LLM_API_KEY'] ?? ''].filter(Boolean);
    const client = createModelClient({ model: cfg.model, budgetUsd: 1, budgetTokens: 20_000_000, secrets });
    const reading = startCodeReading({ dir, area: 'case', areaCfg: { entry: o.c.entry.split('#')[0]! }, cfg, client, secrets, exclude: [join(dir, 'greenproof')] });
    const r = await reading.result;
    const judgeUsd0 = o.judge.spentUsd;
    const suspicions: SuspectRecord['suspicions'] = [];
    for (const s of r.evidence?.suspicions ?? []) {
      const plain = { title: s.title, where: s.where, ...(s.input !== undefined ? { input: s.input } : {}), ...(s.expected !== undefined ? { expected: s.expected } : {}), steps: s.steps };
      suspicions.push({ ...plain, ...(await judgeSuspicion(o.judge, o.bug, plain)) });
    }
    return {
      key: suspectKey(o.c.id, o.model, o.repeat),
      caseId: o.c.id,
      repeat: o.repeat,
      model: o.model,
      outcome: r.outcome,
      ...(r.error ? { error: r.error } : {}),
      seconds: r.seconds,
      costUsd: r.costUsd,
      facts: r.evidence?.facts.length ?? 0,
      suspicions,
      judgeUsd: o.judge.spentUsd - judgeUsd0,
      finishedAt: new Date().toISOString(),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A run counts when the reader finished (done) and was judged without errors. */
const valid = (r: SuspectRecord): boolean => (r.outcome === 'done' || r.outcome === 'cached') && r.suspicions.every((s) => s.match !== 'error');

export function summarize(records: SuspectRecord[], caseIds: string[]): { lines: string[]; caughtAny: number; caughtMajority: number } {
  const lines: string[] = ['| case | runs | caught | suspicions | $ reader |', '|---|---|---|---|---|'];
  let caughtAny = 0;
  let caughtMajority = 0;
  for (const id of caseIds) {
    const rs = records.filter((r) => r.caseId === id);
    const hit = rs.filter((r) => r.suspicions.some((s) => s.match === true)).length;
    if (hit > 0) caughtAny++;
    if (rs.length > 0 && hit * 2 > rs.length) caughtMajority++;
    const bad = rs.filter((r) => !valid(r)).length;
    lines.push(`| ${id} | ${rs.length}${bad ? ` (${bad} not done)` : ''} | ${hit}/${rs.length} | ${rs.map((r) => r.suspicions.length).join(', ')} | ${rs.reduce((a, r) => a + r.costUsd, 0).toFixed(2)} |`);
  }
  lines.push('', `caught in at least one run: ${caughtAny}/${caseIds.length}; in most runs: ${caughtMajority}/${caseIds.length}`);
  return { lines, caughtAny, caughtMajority };
}

export async function runSuspect(o: {
  cases: ManifestCase[];
  bench: BenchCase[];
  repeats: number;
  cacheDir: string;
  journal: string;
  judge: ModelClient;
  model: string;
  out: (line: string) => void;
}): Promise<void> {
  const bugs = new Map(o.bench.map((b) => [b.id, b.bug]));
  const done = new Set(readSuspects(o.journal).filter(valid).map((r) => r.key));
  const todo = o.cases.filter((c) => c.repo).flatMap((c) => Array.from({ length: o.repeats }, (_, i) => ({ c, repeat: i + 1 }))).filter((t) => !done.has(suspectKey(t.c.id, o.model, t.repeat)));
  const skipped = o.cases.filter((c) => !c.repo).map((c) => c.id);
  o.out(`# suspect model=${o.model}: ${todo.length} to run${skipped.length ? `, no repo: ${skipped.join(', ')}` : ''}`);
  let n = 0;
  for (const t of todo) {
    n++;
    const bug = bugs.get(t.c.id);
    if (!bug) {
      o.out(`[${n}/${todo.length}] ${t.c.id} #${t.repeat} skipped: no bug text`);
      continue;
    }
    let rec: SuspectRecord;
    try {
      rec = await suspectOnce({ c: t.c, bug, repeat: t.repeat, cacheDir: o.cacheDir, judge: o.judge, model: o.model });
    } catch (e) {
      o.out(`[${n}/${todo.length}] ${t.c.id} #${t.repeat} error: ${oneLine(e)}`);
      continue;
    }
    mkdirSync(dirname(o.journal), { recursive: true });
    appendFileSync(o.journal, `${JSON.stringify(rec)}\n`);
    const hits = rec.suspicions.filter((s) => s.match === true).length;
    o.out(`[${n}/${todo.length}] ${t.c.id} #${t.repeat} ${rec.outcome} suspicions ${rec.suspicions.length} match ${hits} ${Math.round(rec.seconds)}s $${rec.costUsd.toFixed(2)}`);
  }
  const all = readSuspects(o.journal).filter((r) => r.model === o.model);
  // the last record per key wins (a re-run after an error)
  const last = [...new Map(all.map((r) => [r.key, r])).values()];
  o.out('');
  for (const l of summarize(last, o.cases.filter((c) => c.repo).map((c) => c.id)).lines) o.out(l);
}
