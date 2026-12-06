// Scoring by e2e-bench rules (plan decisions 6-8) from deduplicated attempt records and judgements.
import type { AttemptRecord, Level, Mode } from './attempt.ts';
import type { Variant } from './host.ts';
import { isCounted, type Judgement } from './judge.ts';
import type { ManifestCase } from './source.ts';

export type CaseScore = {
  caseId: string;
  split: 'dev' | 'heldout';
  variant: Variant;
  /** Valid attempts that are decided: they count toward the score. */
  attempts: number;
  correct: number;
  /** Attempts waiting for a judge answer (error or none): outside `attempts`. */
  pending: number;
  /** 3 of 3 (e2e-bench rule): null when fewer than 3 attempts are decided. */
  strict: boolean | null;
  lenient: boolean;
  /**
   * Diagnostic only: attempts where e2e-bench's own oracle said reached. It looks at the last created
   * entry only, so it can say false after the bug path was walked. Never used for strict, lenient or the verdict.
   */
  reached: number;
  /** Findings (counted statuses) the judge matched to the decoy text. Diagnostic. */
  decoyHits: number;
};

export const STRICT_REPEATS = 3;

/** strictScore is null unless every version has at least 3 decided attempts. */
export type Score = {
  cases: CaseScore[];
  strictScore: number | null;
  lenientScore: number | null;
  pending: number;
  /** Spend of all attempts in the filter, valid and invalid. */
  costUsd: number;
  /** Spend of the valid attempts only (the ones that can count). */
  countedCostUsd: number;
  /** Halves with no versions at all ('buggy' and/or 'clean/decoy'): the score is null then. */
  missing: string[];
};

/** Pending attempts are never misses: false only with a decided wrong attempt among >= 3 decided. */
function strictOf(attempts: number, correct: number, pending: number): boolean | null {
  if (attempts < STRICT_REPEATS) return null;
  if (correct < attempts) return false;
  return pending === 0 ? true : null;
}

export type ScoreFilter = { level: Level; mode: Mode; model: string; split?: 'dev' | 'heldout' };

const ORDER: Variant[] = ['buggy', 'clean', 'decoy'];

/** Decision 6: only new/confirmed findings count; buggy is right if one matches the bug (human edit wins over model). */
type Verdict = { state: 'correct' | 'wrong' | 'pending'; counted: number; decoyHits: number };

function verdict(r: AttemptRecord, byKey: Map<string, Judgement>): Verdict {
  const counted = r.findings.filter(isCounted);
  const j = (id: string, target: 'bug' | 'decoy') => byKey.get(`${r.key}\u0000${id}\u0000${target}`);
  if (r.variant === 'buggy') {
    const js = counted.map((f) => j(f.id, 'bug'));
    if (js.some((x) => x?.match === true)) return { state: 'correct', counted: counted.length, decoyHits: 0 };
    if (js.some((x) => x === undefined || x.match === 'error')) return { state: 'pending', counted: counted.length, decoyHits: 0 };
    return { state: 'wrong', counted: counted.length, decoyHits: 0 };
  }
  const decoyHits = r.variant === 'decoy' ? counted.filter((f) => j(f.id, 'decoy')?.match === true).length : 0;
  return { state: counted.length === 0 ? 'correct' : 'wrong', counted: counted.length, decoyHits };
}

export function score(records: AttemptRecord[], judgements: Judgement[], manifest: ManifestCase[], filter: ScoreFilter, allRecords: AttemptRecord[] = records): Score {
  const split = new Map(manifest.map((m) => [m.id, m.split]));
  const byKey = new Map<string, Judgement>();
  // Append-only journal: the last model entry wins ('error' first, real answer later); a human entry always wins.
  for (const j of judgements) {
    const k = `${j.attemptKey}\u0000${j.findingId}\u0000${j.target}`;
    if (byKey.get(k)?.source === 'human' && j.source !== 'human') continue;
    byKey.set(k, j);
  }
  const groups = new Map<string, { caseId: string; variant: Variant; rs: AttemptRecord[] }>();
  // Cost covers every attempt ever made (superseded and invalid ones too); verdicts use the deduped records.
  let costUsd = 0;
  for (const r of allRecords) {
    if (r.level !== filter.level || r.mode !== filter.mode || r.model !== filter.model) continue;
    const sp = split.get(r.caseId);
    if (!sp || (filter.split && sp !== filter.split)) continue;
    costUsd += r.spentUsd;
  }
  let countedCostUsd = 0;
  for (const r of records) {
    if (r.level !== filter.level || r.mode !== filter.mode || r.model !== filter.model) continue;
    const sp = split.get(r.caseId);
    if (!sp || (filter.split && sp !== filter.split)) continue;
    if (!r.valid) continue;
    countedCostUsd += r.spentUsd;
    const k = `${r.caseId}|${r.variant}`;
    const g = groups.get(k) ?? { caseId: r.caseId, variant: r.variant, rs: [] };
    g.rs.push(r);
    groups.set(k, g);
  }
  const cases: CaseScore[] = [];
  let pending = 0;
  for (const g of groups.values()) {
    let attempts = 0;
    let correct = 0;
    let pend = 0;
    let reached = 0;
    let decoyHits = 0;
    let lenientOk = true;
    for (const r of g.rs) {
      const v = verdict(r, byKey);
      decoyHits += v.decoyHits;
      if (r.benchOracle?.reached) reached++;
      if (v.state === 'pending') {
        pend++;
        continue;
      }
      attempts++;
      if (v.state === 'correct') correct++;
      if (g.variant !== 'buggy' && v.counted > 1) lenientOk = false;
    }
    pending += pend;
    const buggy = g.variant === 'buggy';
    cases.push({
      caseId: g.caseId,
      split: split.get(g.caseId)!,
      variant: g.variant,
      attempts,
      correct,
      pending: pend,
      strict: strictOf(attempts, correct, pend),
      lenient: attempts > 0 && (buggy ? correct >= 1 : lenientOk),
      reached,
      decoyHits,
    });
  }
  cases.sort((a, b) => a.caseId.localeCompare(b.caseId) || ORDER.indexOf(a.variant) - ORDER.indexOf(b.variant));
  const frac = (xs: CaseScore[], p: (c: CaseScore) => boolean): number | null => (xs.length === 0 ? null : xs.filter(p).length / xs.length);
  const bugs = cases.filter((c) => c.variant === 'buggy');
  const rest = cases.filter((c) => c.variant !== 'buggy');
  const missing = [...(bugs.length === 0 ? ['buggy'] : []), ...(rest.length === 0 ? ['clean/decoy'] : [])];
  const half = (f: (c: CaseScore) => boolean): number | null => {
    const a = frac(bugs, f);
    const b = frac(rest, f);
    return a === null || b === null ? null : 0.5 * a + 0.5 * b;
  };
  const strictKnown = cases.every((c) => c.strict !== null);
  return {
    cases,
    strictScore: strictKnown ? half((c) => c.strict === true) : null,
    lenientScore: half((c) => c.lenient),
    pending,
    costUsd,
    countedCostUsd,
    missing,
  };
}

export function renderSummary(s: Score, judgeSpentUsd?: number): string {
  const mark = (b: boolean | null) => (b === null ? 'n/a' : b ? 'yes' : 'no');
  const missingNote = s.missing.length > 0 ? ` (no ${s.missing.join(' and ')} versions)` : '';
  const short = s.cases.filter((c) => c.attempts < STRICT_REPEATS).length;
  let strictLine: string;
  if (s.missing.length > 0) strictLine = `strict: n/a${missingNote}`;
  else if (s.strictScore !== null) strictLine = `Strict score: ${s.strictScore.toFixed(3)}`;
  else if (s.pending > 0) {
    strictLine = `strict: n/a (${s.pending} pending judgements, re-run judge${short > 0 ? `; ${short} versions have fewer than 3 decided repeats` : ''})`;
  } else strictLine = 'strict: n/a (needs 3 repeats)';
  const lines = [
    '| case | variant | correct/attempts | pending | strict | lenient | reached (their oracle, last entry only) | decoy hits |',
    '|---|---|---|---|---|---|---|---|',
    ...s.cases.map(
      (c) => `| ${c.caseId} | ${c.variant} | ${c.correct}/${c.attempts} | ${c.pending} | ${mark(c.strict)} | ${mark(c.lenient)} | ${c.reached} | ${c.decoyHits} |`,
    ),
    '',
    strictLine,
    s.lenientScore === null ? `lenient: n/a${missingNote}` : `Lenient score: ${s.lenientScore.toFixed(3)}`,
    `Pending (no judge answer, not counted): ${s.pending}`,
    `Cost, all attempts: $${s.costUsd.toFixed(2)}; counted attempts: $${s.countedCostUsd.toFixed(2)}`,
    ...(judgeSpentUsd !== undefined ? [`Judge spend: $${judgeSpentUsd.toFixed(2)}`] : []),
  ];
  return lines.join('\n');
}
