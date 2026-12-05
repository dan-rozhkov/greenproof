import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { GreenproofConfig } from '../config.js';
import type { RequestLogEntry, GreenproofProxy } from '../proxy/proxy.js';
import type { CorruptionRule } from '../corruptions/schema.js';
import { parseJunit } from '../junit.js';
import type { TestCase, TestId } from '../ids.js';
import { execCommand } from '../runner/exec.js';
import { buildEnv } from '../runner/env.js';

export const WHOLE_SUITE_ID = 'suite::(whole suite)';

export interface RunCtx {
  dir: string;
  cfg: GreenproofConfig;
  secretValues: string[];
}

export interface RunOutcome {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  output: string;
  log: RequestLogEntry[];
  /** undefined — junit не найден или не разобрался. */
  tests?: TestCase[];
}

export async function runCommand(
  ctx: RunCtx,
  proxy: GreenproofProxy,
  command: string,
  rule: CorruptionRule | null,
): Promise<RunOutcome> {
  const junit = ctx.cfg.run.junit ? join(ctx.dir, ctx.cfg.run.junit) : undefined;
  if (junit) await rm(junit, { force: true });
  proxy.takeLog();
  proxy.setActive(rule);
  let res;
  try {
    res = await execCommand(command, {
      cwd: ctx.dir,
      env: buildEnv(ctx.cfg, proxy, {}),
      timeoutMs: ctx.cfg.run.timeout_minutes * 60_000,
      secrets: ctx.secretValues,
    });
  } finally {
    proxy.setActive(null);
  }
  // добираем хвост запросов убитого/завершённого процесса, чтобы они не попали в следующий прогон
  await new Promise((r) => setTimeout(r, 200));
  const log = proxy.takeLog();
  let tests: TestCase[] | undefined;
  if (junit) {
    try {
      tests = parseJunit(await readFile(junit, 'utf8'), { root: ctx.dir });
    } catch {
      tests = undefined;
    }
  }
  const out: RunOutcome = { ...res, log };
  if (tests) out.tests = tests;
  return out;
}

export type TargetState = { state: 'passed' | 'failed' | 'absent'; failureMessage?: string };

/** Результат только целевого теста (grep мог выбрать лишние тесты-суффиксы). */
export function targetResult(o: RunOutcome, id: TestId): TargetState {
  if (id === WHOLE_SUITE_ID || !o.tests) return { state: o.timedOut || o.exitCode !== 0 ? 'failed' : 'passed' };
  const t = o.tests.find((x) => x.id === id);
  if (!t || t.status === 'skipped') return { state: 'absent' };
  if (t.status === 'failed') return { state: 'failed', ...(t.failureMessage ? { failureMessage: t.failureMessage } : {}) };
  return { state: 'passed' };
}
