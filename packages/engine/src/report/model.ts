import { z } from 'zod';
import { corruptionRuleSchema } from '../corruptions/schema.js';

export type AttemptStatus = 'caught' | 'accidental' | 'missed' | 'indeterminate' | 'not_applicable';

const attemptStatus = z.enum(['caught', 'accidental', 'missed', 'indeterminate', 'not_applicable', 'skipped_budget']);
export type StoredAttemptStatus = z.infer<typeof attemptStatus>;

const requestLogEntry = z.object({
  method: z.string(),
  host: z.string(),
  hostKey: z.string().optional(),
  path: z.string(),
  status: z.number(),
  corruptedBy: z.string().optional(),
  contentType: z.string().optional(),
  thirdParty: z.boolean().optional(),
});

const attemptSchema = z.object({
  testId: z.string(),
  corruptionId: z.string(),
  status: attemptStatus,
  reason: z.string().optional(),
  durationMs: z.number(),
  evidence: z.object({
    requests: z.array(requestLogEntry),
    failureMessage: z.string().optional(),
    output: z.string().optional(),
  }),
});
export type Attempt = z.infer<typeof attemptSchema>;

export const verdictSchema = z.enum([
  'strong',
  'partial',
  'catches_nothing',
  'harmful',
  'indeterminate',
  'unavailable',
  'not_targeted',
]);
export type Verdict = z.infer<typeof verdictSchema>;

const testReportSchema = z.object({
  id: z.string(),
  file: z.string(),
  name: z.string(),
  baseline: z.enum(['passed', 'failed', 'skipped']),
  verdict: verdictSchema,
  score: z.object({
    caught: z.number(),
    accidental: z.number(),
    applicable: z.number(),
    value: z.number().nullable(),
  }),
  /** `METHOD normalizedPath`, отсортировано, без повторов. */
  visited: z.array(z.string()),
  reason: z.string().optional(),
});
export type TestReport = z.infer<typeof testReportSchema>;

export const SIGNAL_NAMES = ['стабильность', 'утверждения', 'адресность', 'полнота по законам', 'экономика'] as const;

export const ReportSchema = z.object({
  schemaVersion: z.literal(1),
  catalogVersion: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number(),
  config: z.object({ command: z.string(), mode: z.enum(['base_url', 'system', 'both', 'browser']), base_url: z.string() }),
  degraded: z.array(z.enum(['no-junit', 'no-single', 'workers-clamped', 'stand-suspect', 'loopback-third-party'])),
  /** Отсортированные `hostname:port` хостов приложения из журнала трассировки. */
  app_origins_seen: z.array(z.string()).optional(),
  /** Отсортированные `hostname:port` сторонних loopback-хостов (вероятно, забыли app.origins); есть вместе с degraded `loopback-third-party`. */
  loopback_third_party_hosts: z.array(z.string()).optional(),
  /** base_url — loopback: локальный прогон. */
  local: z.boolean().optional(),
  partial: z.boolean(),
  /** Почему отчёт частичный: кончился бюджет или пользователь остановил прогон. */
  partial_reason: z.enum(['budget', 'stopped_by_user']).optional(),
  sensitivity: z.object({ status: z.enum(['available', 'unavailable']), reason: z.string().optional() }),
  budget: z.object({ limitMinutes: z.number(), usedMinutes: z.number() }),
  signals: z.array(z.object({ name: z.string(), status: z.literal('not_in_v1') })),
  tests: z.array(testReportSchema),
  corruptions: z.array(
    z.object({ id: z.string(), rule: corruptionRuleSchema, caughtBy: z.array(z.string()), accidentalBy: z.array(z.string()) }),
  ),
  attempts: z.array(attemptSchema),
  summary: z.object({
    tests: z.number(),
    harmful: z.number(),
    catchesNothing: z.number(),
    uncaughtCorruptions: z.array(z.string()),
  }),
});
export type Report = z.infer<typeof ReportSchema>;

/**
 * Схема приёма отчётов сервисом (API, воркер): строгая во всём, что влияет на вердикты и расчёты
 * (статусы попыток, вердикты, baseline, числа), и снисходительная к перечням, которые более новый CLI
 * может расширить: `config.mode`, `degraded` (флаги ограничений), `partial_reason`, `sensitivity.status` и `signals[].status`.
 * Старый сервис не должен отвечать 400 на отчёт нового CLI из-за нового флага.
 */
export const UploadReportSchema = ReportSchema.extend({
  config: z.object({ command: z.string(), mode: z.string(), base_url: z.string() }),
  degraded: z.array(z.string()),
  partial_reason: z.string().optional(),
  sensitivity: z.object({ status: z.string(), reason: z.string().optional() }),
  signals: z.array(z.object({ name: z.string(), status: z.string() })),
});
export type UploadReport = z.infer<typeof UploadReportSchema>;
