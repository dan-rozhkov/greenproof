import type { CorruptionRule } from '../corruptions/schema.js';
import type { AttemptStatus } from '../report/model.js';

export type { AttemptStatus };

export const TIMEOUT_RE = /timeout|timed out|exceeded|ETIMEDOUT/i;
/** Падение утверждения: поломка изменила наблюдаемое значение, а не просто «не дождались». */
export const ASSERTION_RE = /expect\(.*\)\.\w+|AssertionError|Expected[:\s]|Received[:\s]|assert\./;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Признаки поломки, которые могут оказаться в тексте ошибки. */
function indicators(rule: CorruptionRule): RegExp[] {
  const out: RegExp[] = [];
  const a = rule.action;
  if ('fail' in a) out.push(new RegExp(`(?<![\\w.])${a.fail}(?![\\w.])`));
  const p = rule.match.path;
  if (p !== '' && !p.includes('*')) out.push(new RegExp(escapeRe(p)));
  if ('json_path' in a && typeof a.value === 'string' && a.value.length >= 3) out.push(new RegExp(escapeRe(a.value)));
  if ('redirect' in a && a.redirect !== '') out.push(new RegExp(escapeRe(a.redirect)));
  return out;
}

export function hasCorruptionMarker(rule: CorruptionRule, message: string): boolean {
  return indicators(rule).some((re) => re.test(message));
}

export function classifyAttempt(input: {
  failed: boolean;
  timedOut: boolean;
  failureMessage?: string;
  corruptedHits: number;
  rule: CorruptionRule;
  cleanRerunFailed?: boolean;
}): AttemptStatus {
  if (input.corruptedHits === 0) return 'not_applicable';
  if (!input.failed && !input.timedOut) return 'missed';
  if (input.cleanRerunFailed) return 'indeterminate';
  const msg = input.failureMessage ?? '';
  if (ASSERTION_RE.test(msg) || hasCorruptionMarker(input.rule, msg)) return 'caught';
  return 'accidental';
}
