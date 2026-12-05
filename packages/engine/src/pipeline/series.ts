import type { GreenproofProxy } from '../proxy/proxy.js';
import { renderSingleCommand } from '../runner/single.js';
import type { Attempt } from '../report/model.js';
import { classifyAttempt, TIMEOUT_RE } from './attribution.js';
import type { Budget } from './budget.js';
import { runCommand, targetResult, WHOLE_SUITE_ID, type RunCtx } from './single-run.js';
import type { Pair } from './targeting.js';

export function singleCommandFor(ctx: RunCtx, template: string | undefined, t: { id: string; file: string; name: string }): string | undefined {
  if (t.id === WHOLE_SUITE_ID) return ctx.cfg.run.command;
  return template === undefined ? undefined : renderSingleCommand(template, { ...t, status: 'passed', durationMs: 0 });
}

const OUTPUT_TAIL = 4000;

async function attempt(ctx: RunCtx, proxy: GreenproofProxy, template: string | undefined, pair: Pair, budget: Budget): Promise<Attempt> {
  const { rule, test } = pair;
  const cmd = singleCommandFor(ctx, template, test)!;
  const o = await runCommand(ctx, proxy, cmd, rule);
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
      return { ...base, status: 'indeterminate', reason: 'skipped_budget', evidence: { requests, ...(tr.failureMessage !== undefined ? { failureMessage: tr.failureMessage } : {}) } };
    }
    const c = await runCommand(ctx, proxy, cmd, null);
    budget.add(c.durationMs);
    const cr = targetResult(c, test.id);
    if (cr.state === 'absent') {
      return { ...base, status: 'indeterminate', reason: 'test-not-selected', evidence: { requests, output: c.output.slice(-OUTPUT_TAIL) } };
    }
    cleanRerunFailed = cr.state === 'failed' || c.timedOut;
  }
  const status = classifyAttempt({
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
  if (status === 'indeterminate') {
    a.reason = 'clean-rerun-failed';
    evidence.output = o.output.slice(-OUTPUT_TAIL);
  } else if (status === 'accidental') {
    a.reason = o.timedOut || TIMEOUT_RE.test(tr.failureMessage ?? '') ? 'timeout' : 'unrelated-failure';
  } else if (status === 'not_applicable') a.reason = 'no-corrupted-hits';
  return a;
}

/** Шаги 3–4: серия по порядку пар; перед каждой попыткой проверка бюджета. */
export async function runSeries(
  ctx: RunCtx,
  proxy: GreenproofProxy,
  template: string | undefined,
  pairs: Pair[],
  budget: Budget,
): Promise<{ attempts: Attempt[]; partial: boolean }> {
  const attempts: Attempt[] = [];
  let partial = false;
  for (const pair of pairs) {
    if (!budget.canAfford()) {
      partial = true;
      attempts.push({ testId: pair.test.id, corruptionId: pair.rule.id, status: 'skipped_budget', durationMs: 0, evidence: { requests: [] } });
      continue;
    }
    const a = await attempt(ctx, proxy, template, pair, budget);
    if (a.reason === 'skipped_budget') partial = true;
    attempts.push(a);
  }
  return { attempts, partial };
}
