import { readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { GreenproofConfig } from '../config.js';
import type { RequestLogEntry, GreenproofProxy } from '../proxy/proxy.js';
import type { CorruptionRule } from '../corruptions/schema.js';
import { parseJunit } from '../junit.js';
import type { TestCase, TestId } from '../ids.js';
import { execCommand } from '../runner/exec.js';
import { buildEnv } from '../runner/env.js';
import { findUserConfig, rewritePlaywrightCommand, writePlaywrightWrapper } from '../runner/playwright-wrap.js';

export const WHOLE_SUITE_ID = 'suite::(whole suite)';

export interface RunCtx {
  dir: string;
  cfg: GreenproofConfig;
  secretValues: string[];
  signal?: AbortSignal;
  /** Путь к обёртке конфига Playwright (режим browser), создаётся один раз на прогон. */
  wrapper?: string;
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

/** Режим browser: подменяет конфиг Playwright обёрткой с прокси (обёртка пишется один раз на прогон). */
async function browserCommand(ctx: RunCtx, command: string): Promise<string> {
  const probe = rewritePlaywrightCommand(command, '');
  const userConfig = probe.userConfig ?? findUserConfig(ctx.dir);
  if (!userConfig) throw new Error('режим proxy.mode: browser: не найден playwright.config.* (укажите --config в run.command)');
  // один конфиг клиента на прогон: обёртка кэшируется в RunCtx
  ctx.wrapper ??= await writePlaywrightWrapper(ctx.dir, userConfig);
  return rewritePlaywrightCommand(command, ctx.wrapper).command;
}

export async function runCommand(
  ctx: RunCtx,
  proxy: GreenproofProxy,
  command: string,
  rule: CorruptionRule | null,
): Promise<RunOutcome> {
  if (ctx.signal?.aborted) throw new Error('aborted');
  const junit = ctx.cfg.run.junit ? resolve(ctx.dir, ctx.cfg.run.junit) : undefined;
  if (junit) await rm(junit, { force: true });
  if (ctx.cfg.proxy.mode === 'browser' && command.includes('playwright test')) command = await browserCommand(ctx, command);
  proxy.takeLog();
  proxy.setActive(rule);
  let res;
  try {
    if (ctx.signal?.aborted) throw new Error('aborted');
    res = await execCommand(command, {
      cwd: ctx.dir,
      env: buildEnv(ctx.cfg, proxy, {}),
      timeoutMs: ctx.cfg.run.timeout_minutes * 60_000,
      secrets: ctx.secretValues,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
  } finally {
    // дожидаемся запросов, ещё идущих после завершения процесса, чтобы они не попали в следующий прогон
    await proxy.idle(2000);
    proxy.setActive(null);
  }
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
