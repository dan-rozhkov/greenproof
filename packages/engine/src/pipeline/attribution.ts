import type { CorruptionRule } from '../corruptions/schema.js';
import type { AttemptStatus } from '../report/model.js';

export type { AttemptStatus };

export const TIMEOUT_RE = /timeout|timed out|exceeded|ETIMEDOUT/i;

/** Признаки поломки, которые могут оказаться в тексте ошибки. */
function indicators(rule: CorruptionRule): string[] {
  const out: string[] = [];
  const a = rule.action;
  if ('fail' in a) out.push(String(a.fail));
  const p = rule.match.path;
  if (p !== '' && !p.includes('*')) out.push(p);
  if ('json_path' in a && (typeof a.value === 'string' || typeof a.value === 'number' || typeof a.value === 'boolean')) {
    const v = String(a.value);
    if (v !== '') out.push(v);
  }
  if ('redirect' in a && a.redirect !== '') out.push(a.redirect);
  return out;
}

export function hasCorruptionMarker(rule: CorruptionRule, message: string): boolean {
  return indicators(rule).some((m) => message.includes(m));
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
  const marker = hasCorruptionMarker(input.rule, msg);
  if (marker) return 'caught';
  if (input.timedOut || TIMEOUT_RE.test(msg)) return 'accidental';
  return 'caught';
}
