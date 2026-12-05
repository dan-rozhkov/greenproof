import { join } from 'node:path';
import type { GreenproofConfig } from '../config.js';
import { deriveCatalog } from '../corruptions/derive.js';
import { normalizeUrlPath } from '../corruptions/match.js';
import { CATALOG_VERSION, type CorruptionRule } from '../corruptions/schema.js';
import { startProxy, type GreenproofProxy, type RequestLogEntry } from '../proxy/proxy.js';
import { execCommand } from '../runner/exec.js';
import { buildEnv } from '../runner/env.js';
import { defaultSingleTemplate } from '../runner/single.js';
import type { Report, ReportTest } from '../report/model.js';
import { runBaseline } from './baseline.js';
import { Budget } from './budget.js';
import { runSeries, singleCommandFor } from './series.js';
import { runCommand, targetResult, type RunCtx } from './single-run.js';
import { targetPairs } from './targeting.js';

export interface RunOptions {
  dir: string;
  config: GreenproofConfig;
  workDir: string;
  now?: () => Date;
  proxyPort?: number;
  caDir?: string;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export async function runSensitivity(opts: RunOptions): Promise<Report> {
  const now = opts.now ?? (() => new Date());
  const started = now();
  const cfg = opts.config;
  const budget = new Budget(cfg.budget.browser_minutes * 60_000);
  const rep: Report = {
    catalogVersion: CATALOG_VERSION,
    startedAt: started.toISOString(),
    finishedAt: '',
    durationMs: 0,
    partial: false,
    sensitivity: { status: 'ok' },
    budget: { limitMinutes: cfg.budget.browser_minutes, usedMinutes: 0 },
    tests: [],
    corruptions: [],
    attempts: [],
  };
  const finish = (): Report => {
    const end = now();
    rep.finishedAt = end.toISOString();
    rep.durationMs = end.getTime() - started.getTime();
    rep.budget.usedMinutes = budget.usedMinutes;
    return rep;
  };
  const unavailable = (reason: string): Report => {
    rep.sensitivity = { status: 'unavailable', reason };
    return finish();
  };

  // workers > 1: у клиентского набора один junit-файл и один cwd, параллельные прогоны затёрли бы друг друга
  if (cfg.budget.workers > 1) rep.degraded = ['workers-clamped'];
  const proxies: GreenproofProxy[] = [];
  try {
    const caDir = opts.caDir ?? join(opts.workDir, 'ca');
    try {
      proxies.push(await startProxy({ upstream: cfg.app.base_url, caDir, ...(opts.proxyPort !== undefined ? { port: opts.proxyPort } : {}) }));
    } catch (e) {
      return unavailable(`proxy-failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const proxy = proxies[0]!;
    const secretValues = Object.entries(process.env)
      .filter(([k, v]) => k.startsWith('GREENPROOF_SECRET_') && v)
      .map(([, v]) => v!);
    const ctx: RunCtx = { dir: opts.dir, cfg, secretValues };

    if (cfg.run.install) {
      const r = await execCommand(cfg.run.install, {
        cwd: opts.dir,
        env: buildEnv(cfg, proxy, {}),
        timeoutMs: cfg.run.timeout_minutes * 60_000,
        secrets: secretValues,
      });
      if (r.timedOut || r.exitCode !== 0) return unavailable('install-failed');
    }

    const base = await runBaseline(ctx, proxy);
    budget.add(base.outcome.durationMs); // baseline — браузерное время; install в минуты не входит
    if (base.degraded) rep.degraded = [...(rep.degraded ?? []), base.degraded];
    rep.tests = base.tests
      .map((t): ReportTest => {
        const rt: ReportTest = { id: t.id, file: t.file, name: t.name, baseline: t.status, visited: [] };
        if (t.status === 'failed') {
          rt.verdict = 'harmful';
          rt.reason = 'fails-in-baseline';
        }
        return rt;
      })
      .sort((a, b) => cmp(a.id, b.id));
    const tests = base.tests;
    if (tests.length === 0) return unavailable('no-tests-found');

    // Трассировка: одиночный прогон каждого зелёного теста
    const template = cfg.run.single ?? defaultSingleTemplate(cfg.run.command);
    const green = rep.tests.filter((t) => t.baseline === 'passed');
    const traceLogs: RequestLogEntry[] = [];
    const rawVisited = new Map<string, string[]>();
    let traced = 0;
    for (const t of green) {
      const cmd = singleCommandFor(ctx, template, t);
      if (cmd === undefined) return unavailable('no-single-command');
      if (!budget.canAfford()) {
        t.verdict = 'indeterminate';
        t.reason = 'skipped_budget';
        rep.partial = true;
        continue;
      }
      const o = await runCommand(ctx, proxy, cmd, null);
      budget.addSample(o.durationMs);
      const tr = targetResult(o, t.id);
      if (tr.state === 'absent') {
        t.verdict = 'indeterminate';
        t.reason = 'test-not-selected';
        continue;
      }
      if (tr.state === 'failed') {
        t.verdict = 'indeterminate';
        t.reason = 'fails-in-isolation';
        continue;
      }
      traced++;
      const own = o.log.filter((e) => !e.thirdParty);
      traceLogs.push(...own);
      rawVisited.set(t.id, [...new Set(own.map((e) => `${e.method.toUpperCase()} ${e.path}`))]);
      t.visited = [...new Set(own.map((e) => `${e.method.toUpperCase()} ${normalizeUrlPath(e.path)}`))].sort(cmp);
      if (t.visited.length === 0) {
        t.verdict = 'unavailable';
        t.reason = 'no-traffic-through-proxy';
      }
    }
    if (traced > 0 && traceLogs.length === 0) return unavailable('no-traffic-through-proxy');

    const catalog: CorruptionRule[] =
      cfg.corruptions ?? deriveCatalog(traceLogs, { maxPerArea: cfg.budget.max_corruptions_per_area });
    rep.corruptions = catalog;
    const eligible = rep.tests.filter((t) => t.baseline === 'passed' && t.verdict === undefined);
    const pairs = targetPairs(catalog, eligible, cfg.budget.max_tests_per_corruption, rawVisited);
    const series = await runSeries(ctx, proxy, template, pairs, budget);
    rep.attempts = series.attempts;
    rep.partial = rep.partial || series.partial;
    return finish();
  } finally {
    await Promise.allSettled(proxies.map((p) => p.stop()));
  }
}
