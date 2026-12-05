import type { CorruptionRule } from '../corruptions/schema.js';
import type { Attempt, Report, TestReport, Verdict } from './model.js';
import { SIGNAL_NAMES } from './model.js';

export const STRONG_THRESHOLD = 0.7;
export const ACCIDENTAL_WEIGHT = 0.5;

/** Тест до расчёта вердикта; `verdict`/`reason` заданы, если пайплайн уже всё решил (harmful, indeterminate, unavailable). */
export interface BaseTest {
  id: string;
  file: string;
  name: string;
  baseline: 'passed' | 'failed' | 'skipped';
  visited: string[];
  verdict?: Verdict;
  reason?: string;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function buildVerdicts(attempts: Attempt[], tests: BaseTest[]): TestReport[] {
  return tests
    .map((t): TestReport => {
      let caught = 0;
      let accidental = 0;
      let applicable = 0;
      for (const a of attempts) {
        if (a.testId !== t.id) continue;
        if (a.status === 'caught') caught++;
        else if (a.status === 'accidental') accidental++;
        else if (a.status !== 'missed') continue;
        applicable++;
      }
      const value = applicable === 0 ? null : (caught + ACCIDENTAL_WEIGHT * accidental) / applicable;
      const mine = attempts.filter((a) => a.testId === t.id);
      const unresolved = mine.find((a) => a.status === 'skipped_budget') ?? mine.find((a) => a.status === 'indeterminate');
      let verdict: Verdict;
      if (t.verdict !== undefined) verdict = t.verdict;
      else if (t.baseline === 'failed') verdict = 'harmful';
      else if (t.baseline === 'skipped') verdict = 'indeterminate';
      else if (value === null) verdict = unresolved ? 'indeterminate' : 'not_targeted';
      else if (value >= STRONG_THRESHOLD) verdict = 'strong';
      else if (value === 0) verdict = 'catches_nothing';
      else verdict = 'partial';
      const out: TestReport = {
        id: t.id,
        file: t.file,
        name: t.name,
        baseline: t.baseline,
        verdict,
        score: { caught, accidental, applicable, value },
        visited: [...t.visited].sort(cmp),
      };
      let reason = t.reason;
      if (reason === undefined && t.verdict === undefined) {
        if (t.baseline === 'failed') reason = 'fails-in-baseline';
        else if (t.baseline === 'skipped') reason = 'skipped-in-baseline';
        else if (value === null && unresolved) reason = unresolved.status === 'skipped_budget' ? 'skipped_budget' : (unresolved.reason ?? 'indeterminate');
      }
      if (reason !== undefined) out.reason = reason;
      return out;
    })
    .sort((a, b) => cmp(a.id, b.id));
}

export function buildCorruptionRows(rules: CorruptionRule[], attempts: Attempt[]): Report['corruptions'] {
  return rules
    .map((rule) => ({
      id: rule.id,
      rule,
      caughtBy: attempts.filter((a) => a.corruptionId === rule.id && a.status === 'caught').map((a) => a.testId).sort(cmp),
      accidentalBy: attempts.filter((a) => a.corruptionId === rule.id && a.status === 'accidental').map((a) => a.testId).sort(cmp),
    }))
    .sort((a, b) => cmp(a.id, b.id));
}

export function buildSummary(tests: TestReport[], corruptions: Report['corruptions'], attempts: Attempt[]): Report['summary'] {
  const tried = (id: string) =>
    attempts.some((a) => a.corruptionId === id && (a.status === 'caught' || a.status === 'accidental' || a.status === 'missed'));
  return {
    tests: tests.length,
    harmful: tests.filter((t) => t.verdict === 'harmful').length,
    catchesNothing: tests.filter((t) => t.verdict === 'catches_nothing').length,
    // поломки, к которым применимы проверки, но ни один тест не поймал по-настоящему
    uncaughtCorruptions: corruptions.filter((c) => c.caughtBy.length === 0 && tried(c.id)).map((c) => c.id),
  };
}

export const defaultSignals = (): Report['signals'] => SIGNAL_NAMES.map((name) => ({ name, status: 'not_in_v1' as const }));

const cmpAttempt = (a: Attempt, b: Attempt) => cmp(a.testId, b.testId) || cmp(a.corruptionId, b.corruptionId);
export const sortAttempts = (attempts: Attempt[]): Attempt[] =>
  attempts
    .map((a) => ({
      ...a,
      evidence: {
        ...a.evidence,
        requests: [...a.evidence.requests].sort((x, y) =>
          cmp(`${x.method} ${x.host} ${x.path} ${x.status}`, `${y.method} ${y.host} ${y.path} ${y.status}`),
        ),
      },
    }))
    .sort(cmpAttempt);

const VOLATILE_KEYS = new Set(['startedAt', 'finishedAt', 'durationMs', 'usedMinutes']);

/** Убирает всё, что меняется от прогона к прогону: времена, израсходованные минуты, вывод команд. */
const maskString = (s: string, secrets: string[]): string => {
  let out = s;
  for (const sec of [...secrets].filter((x) => x !== '').sort((a, b) => b.length - a.length)) out = out.split(sec).join('***');
  return out;
};

/** Маскирует значения секретов во всех строках отчёта (и в ключах значений-объектов не трогает). */
export function maskReport<T>(report: T, secrets: string[]): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return maskString(v, secrets);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(report) as T;
}

export function stripVolatile<T>(report: T): T {
  const walk = (v: unknown, parent: string | undefined): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, parent));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        if (VOLATILE_KEYS.has(k)) continue;
        if (k === 'output' && parent === 'evidence') continue;
        out[k] = k === 'failureMessage' && typeof x === 'string' ? x.replace(/\d+ms/g, 'Nms') : walk(x, k);
      }
      return out;
    }
    return v;
  };
  return walk(report, undefined) as T;
}
