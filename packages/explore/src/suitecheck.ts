import { runSensitivity, type CorruptionRule, type GreenproofConfig, type Report } from '@greenproof/engine';
import type { Finding } from './findings.js';
import { rulePath } from './map.js';

export type SuiteVerdict =
  | { kind: 'catches'; tests: string[] }
  | { kind: 'misses' }
  | { kind: 'unverifiable'; reason: 'screen-only' | 'not-applicable' | 'sensitivity-unavailable' | 'incomplete' };

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Первый `net`-факт → правило `json_path`, подставляющее на здоровом приложении фактическое ошибочное значение; только `screen` → `null`. */
export function ruleFromFacts(f: Finding, area: string): CorruptionRule | null {
  const fact = f.facts.find((x) => x.kind === 'net');
  if (!fact || fact.kind !== 'net') return null;
  return {
    id: `finding:${area}:${f.id}`,
    area: `finding:${area}:${f.id}`,
    match: { method: fact.method.toUpperCase(), path: rulePath(fact.path) },
    action: { json_path: fact.json, value: fact.actual },
  };
}

export interface CheckSuiteOptions {
  dir: string;
  config: GreenproofConfig;
  area: string;
  finding: Finding;
  workDir: string;
  signal?: AbortSignal;
  proxyPort?: number;
  egressProxy?: string;
  /** Для тестов: подмена движка. */
  run?: typeof runSensitivity;
}

/** Разбор отчёта чувствительности по одному правилу: «ловит тестом X / не ловит / проверить нельзя». */
export function verdictFromReport(report: Report, rule: CorruptionRule): SuiteVerdict {
  if (report.sensitivity.status === 'unavailable') return { kind: 'unverifiable', reason: 'sensitivity-unavailable' };
  const corr = report.corruptions.find((c) => c.id === rule.id);
  const caughtBy = [...new Set(corr?.caughtBy ?? [])].sort(cmp);
  if (caughtBy.length > 0) return { kind: 'catches', tests: caughtBy };
  const attempts = report.attempts.filter((a) => a.corruptionId === rule.id);
  const ruleEp = `${rule.match.method} ${rule.match.path}`;
  const touching = report.tests.filter((t) =>
    t.visited.some((v) => {
      const i = v.indexOf(' ');
      return `${v.slice(0, i)} ${rulePath(v.slice(i + 1))}` === ruleEp;
    }),
  );
  const unfinished = attempts.some((a) => a.status === 'indeterminate' || a.status === 'skipped_budget') ||
    touching.some((t) => !attempts.some((a) => a.testId === t.id));
  if (report.partial || unfinished) return { kind: 'unverifiable', reason: 'incomplete' };
  if (touching.length > 0 && attempts.every((a) => a.status === 'not_applicable')) return { kind: 'unverifiable', reason: 'not-applicable' };
  // ни один тест не ходит в эндпоинт, либо ходит и не падает (в том числе падает случайно): набор баг не ловит
  return { kind: 'misses' };
}

export async function checkSuite(opts: CheckSuiteOptions): Promise<SuiteVerdict> {
  const rule = ruleFromFacts(opts.finding, opts.area);
  if (!rule) return { kind: 'unverifiable', reason: 'screen-only' };
  const config: GreenproofConfig = {
    ...opts.config,
    corruptions: [rule],
    budget: { ...opts.config.budget, max_tests_per_corruption: Number.MAX_SAFE_INTEGER },
  };
  const run = opts.run ?? runSensitivity;
  const report = await run({
    dir: opts.dir,
    config,
    workDir: opts.workDir,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.proxyPort !== undefined ? { proxyPort: opts.proxyPort } : {}),
    ...(opts.egressProxy ? { egressProxy: opts.egressProxy } : {}),
  });
  return verdictFromReport(report, rule);
}
