import type { CorruptionRule } from '../corruptions/schema.js';
import type { TestId } from '../ids.js';
import type { RequestLogEntry } from '../proxy/proxy.js';

export type AttemptStatus = 'caught' | 'accidental' | 'missed' | 'indeterminate' | 'not_applicable';
export type StoredAttemptStatus = AttemptStatus | 'skipped_budget';

export interface Attempt {
  testId: TestId;
  corruptionId: string;
  status: StoredAttemptStatus;
  reason?: string;
  durationMs: number;
  evidence: { requests: RequestLogEntry[]; failureMessage?: string; output?: string };
}

export interface ReportTest {
  id: TestId;
  file: string;
  name: string;
  baseline: 'passed' | 'failed' | 'skipped';
  /** `METHOD normalizedPath`, отсортировано, без повторов. */
  visited: string[];
  verdict?: 'harmful' | 'indeterminate' | 'unavailable';
  reason?: string;
}

export interface Report {
  catalogVersion: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  partial: boolean;
  degraded?: ('no-junit' | 'workers-clamped')[];
  sensitivity: { status: 'ok' } | { status: 'unavailable'; reason: string };
  budget: { limitMinutes: number; usedMinutes: number };
  tests: ReportTest[];
  corruptions: CorruptionRule[];
  attempts: Attempt[];
}
