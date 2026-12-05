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
  if ('fail' in a) out.push(new RegExp(`(?<![\\w]|\\d\\.)${a.fail}(?![\\w]|\\.\\d)`));
  const p = rule.match.path;
  if (p !== '' && !p.includes('*')) out.push(new RegExp(escapeRe(p)));
  if ('json_path' in a && typeof a.value === 'string' && a.value.length >= 3) out.push(new RegExp(escapeRe(a.value)));
  if ('redirect' in a && a.redirect !== '') out.push(new RegExp(escapeRe(a.redirect)));
  return out;
}

export function hasCorruptionMarker(rule: CorruptionRule, message: string): boolean {
  return indicators(rule).some((re) => re.test(message));
}

/** Текст ошибки без code-frame и стека. */
export function headlineOf(message: string): string {
  return message
    .split('\n')
    .filter((l) => l.trim() !== '' && !/^\s*(>|\|)/.test(l) && !/^\s*\d+\s*\|/.test(l) && !/^\s+at\s/.test(l))
    .join('\n');
}

const ASSERT_TIMEOUT_RE = /Timed out \d+ms waiting for expect/;
const ASSERT_FAILED_RE = /expect\(.*\)\.\w+\(.*\) failed/;
const OTHER_TIMEOUT_RE = /TimeoutError|Test timeout of|Timeout \d+ms exceeded|ETIMEDOUT/i;

function hasActualReceived(h: string): boolean {
  const m = /Received:?[ \t]*(.*)/.exec(h);
  if (!m) return false;
  const v = m[1]!.trim();
  return v !== '' && !/element\(s\) not found|^undefined$/.test(v);
}

export interface AttemptExplanation { status: AttemptStatus; reason?: string }

export function explainAttempt(input: {
  failed: boolean;
  timedOut: boolean;
  failureMessage?: string;
  corruptedHits: number;
  rule: CorruptionRule;
  cleanRerunFailed?: boolean;
}): AttemptExplanation {
  if (input.corruptedHits === 0) return { status: 'not_applicable', reason: 'no-corrupted-hits' };
  if (!input.failed && !input.timedOut) return { status: 'missed' };
  if (input.cleanRerunFailed) return { status: 'indeterminate', reason: 'clean-rerun-failed' };
  const raw = input.failureMessage ?? '';
  if (raw.trim() === '') {
    return input.timedOut ? { status: 'accidental', reason: 'timeout' } : { status: 'caught', reason: 'hits-no-message' };
  }
  const h = headlineOf(raw);
  if (hasCorruptionMarker(input.rule, h)) return { status: 'caught', reason: 'marker' };
  const assertTimeout = ASSERT_TIMEOUT_RE.test(h) || (ASSERT_FAILED_RE.test(h) && /Timeout:\s*\d+ms/.test(h));
  if (assertTimeout) {
    return hasActualReceived(h)
      ? { status: 'caught', reason: 'assertion-mismatch' }
      : { status: 'accidental', reason: 'assertion-timeout' };
  }
  if (input.timedOut || OTHER_TIMEOUT_RE.test(h)) return { status: 'accidental', reason: 'timeout' };
  if (ASSERTION_RE.test(h)) return { status: 'caught', reason: 'assertion' };
  return { status: 'caught', reason: 'error-after-corruption' };
}

export function classifyAttempt(input: Parameters<typeof explainAttempt>[0]): AttemptStatus {
  return explainAttempt(input).status;
}
