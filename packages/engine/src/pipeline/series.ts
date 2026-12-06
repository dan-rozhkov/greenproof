import type { GreenproofProxy } from '../proxy/proxy.js';
import { renderSingleCommand } from '../runner/single.js';
import type { Attempt } from '../report/model.js';
import { explainAttempt } from './attribution.js';
import type { Budget } from './budget.js';
import { ResetFailedError, runCommand, targetResult, WHOLE_SUITE_ID, type RunCtx } from './single-run.js';
import type { Pair } from './targeting.js';

export function singleCommandFor(ctx: RunCtx, template: string | undefined, t: { id: string; file: string; name: string }): string | undefined {
  if (t.id === WHOLE_SUITE_ID) return ctx.cfg.run.command;
  return template === undefined ? undefined : renderSingleCommand(template, { ...t, status: 'passed', durationMs: 0 });
}

const OUTPUT_TAIL = 4000;

async function attempt(ctx: RunCtx, proxy: GreenproofProxy, template: string | undefined, pair: Pair, budget: Budget): Promise<Attempt> {
  const { rule, test } = pair;
  const cmd = singleCommandFor(ctx, template, test)!;
  let o;
  try {
    o = await runCommand(ctx, proxy, cmd, rule);
  } catch (e) {
    if (!(e instanceof ResetFailedError)) throw e;
    return { testId: test.id, corruptionId: rule.id, status: 'indeterminate', reason: 'reset-failed', durationMs: 0, evidence: { requests: [], output: e.message } };
  }
  budget.add(o.durationMs);
  const requests = o.log.filter((e) => !e.thirdParty);
  const base = { testId: test.id, corruptionId: rule.id, durationMs: o.durationMs };
  const tr = targetResult(o, test.id);
  if (tr.state === 'absent') {
    return { ...base, status: 'indeterminate', reason: 'test-not-selected', evidence: { requests, output: o.output.slice(-OUTPUT_TAIL) } };
  }
  const hits = o.log.filter((e) => e.corruptedBy === rule.id).length;
  const failed = tr.state === 'failed' || o.timedOut;
  let cleanRerunFailed: boolean | undefined;
  if (failed && hits > 0) {
    if (!budget.canAfford()) {
      return { ...base, status: 'skipped_budget', reason: 'clean-rerun-skipped', evidence: { requests, ...(tr.failureMessage !== undefined ? { failureMessage: tr.failureMessage } : {}), output: o.output.slice(-OUTPUT_TAIL) } };
    }
    let c;
    try {
      c = await runCommand(ctx, proxy, cmd, null);
    } catch (e) {
      if (!(e instanceof ResetFailedError)) throw e;
      return { ...base, status: 'indeterminate', reason: 'reset-failed', evidence: { requests, output: e.message } };
    }
    budget.add(c.durationMs);
    const cr = targetResult(c, test.id);
    if (cr.state === 'absent') {
      return { ...base, status: 'indeterminate', reason: 'test-not-selected', evidence: { requests, output: c.output.slice(-OUTPUT_TAIL) } };
    }
    cleanRerunFailed = cr.state === 'failed' || c.timedOut;
  }
  const { status, reason } = explainAttempt({
    failed,
    timedOut: o.timedOut,
    ...(tr.failureMessage !== undefined ? { failureMessage: tr.failureMessage } : {}),
    corruptedHits: hits,
    rule,
    ...(cleanRerunFailed !== undefined ? { cleanRerunFailed } : {}),
  });
  const evidence: Attempt['evidence'] = { requests };
  if (tr.failureMessage !== undefined) evidence.failureMessage = tr.failureMessage;
  const a: Attempt = { ...base, status, evidence };
  if (reason !== undefined) a.reason = reason;
  if (status === 'indeterminate') evidence.output = o.output.slice(-OUTPUT_TAIL);
  return a;
}

/** Шаги 3–4: серия по порядку пар; перед каждой попыткой проверка бюджета. */
export async function runSeries(
  ctx: RunCtx,
  proxy: GreenproofProxy,
  template: string | undefined,
  pairs: Pair[],
  budget: Budget,
  stop?: AbortSignal,
): Promise<{ attempts: Attempt[]; partial: boolean; stopped: boolean }> {
  const attempts: Attempt[] = [];
  let partial = false;
  let stopped = false;
  for (const pair of pairs) {
    // мягкая остановка: текущая попытка доиграна, остальные пары не запускаются
    if (stop?.aborted) {
      stopped = true;
      attempts.push({ testId: pair.test.id, corruptionId: pair.rule.id, status: 'skipped_budget', durationMs: 0, evidence: { requests: [] } });
      continue;
    }
    if (!budget.canAfford()) {
      partial = true;
      attempts.push({ testId: pair.test.id, corruptionId: pair.rule.id, status: 'skipped_budget', durationMs: 0, evidence: { requests: [] } });
      continue;
    }
    const a = await attempt(ctx, proxy, template, pair, budget);
    if (a.status === 'skipped_budget') partial = true;
    attempts.push(a);
  }
  return { attempts, partial: partial || stopped, stopped };
}
