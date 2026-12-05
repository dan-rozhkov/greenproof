import type { TestCase } from '../ids.js';
import type { GreenproofProxy } from '../proxy/proxy.js';
import { runCommand, type RunCtx, type RunOutcome } from './single-run.js';

export const WHOLE_SUITE_ID = 'suite::(whole suite)';

export interface BaselineResult {
  tests: TestCase[];
  degraded?: 'no-junit';
  outcome: RunOutcome;
}

/** Шаг 1: полный прогон без поломки. */
export async function runBaseline(ctx: RunCtx, proxy: GreenproofProxy): Promise<BaselineResult> {
  const outcome = await runCommand(ctx, proxy, ctx.cfg.run.command, null);
  if (outcome.tests) return { tests: outcome.tests, outcome };
  const failed = outcome.timedOut || outcome.exitCode !== 0;
  const whole: TestCase = {
    id: WHOLE_SUITE_ID,
    file: 'suite',
    name: '(whole suite)',
    status: failed ? 'failed' : 'passed',
    durationMs: outcome.durationMs,
    ...(failed ? { failureMessage: outcome.timedOut ? 'timeout' : `exit code ${outcome.exitCode}` } : {}),
  };
  return { tests: [whole], degraded: 'no-junit', outcome };
}
