import { isStandSuspect } from './stand-suspect.js';
import { join } from 'node:path';
import type { GreenproofConfig } from '../config.js';
import { deriveCatalog } from '../corruptions/derive.js';
import { normalizeUrlPath } from '../corruptions/match.js';
import { hostKey, isLoopbackHost, isLoopbackUrl } from '../local.js';
import { CATALOG_VERSION, type CorruptionRule } from '../corruptions/schema.js';
import { matchTargets } from '../gate/targets.js';
import { startProxy, type GreenproofProxy, type RequestLogEntry } from '../proxy/proxy.js';
import { execCommand, killAllActive } from '../runner/exec.js';
import { buildEnv, maskedSecrets } from '../runner/env.js';
import { defaultSingleTemplate } from '../runner/single.js';
import type { Attempt, Report } from '../report/model.js';
import { maskReport, buildCorruptionRows, buildSummary, buildVerdicts, defaultSignals, sortAttempts, type BaseTest } from '../report/verdict.js';
import { runBaseline } from './baseline.js';
import { Budget } from './budget.js';
import { runSeries, singleCommandFor } from './series.js';
import { ResetFailedError, runCommand, targetResult, type RunCtx } from './single-run.js';
import { targetPairs } from './targeting.js';

export interface RunOptions {
  dir: string;
  config: GreenproofConfig;
  workDir: string;
  now?: () => Date;
  proxyPort?: number;
  /** Upstream-прокси для исходящего трафика (GREENPROOF_EGRESS_PROXY; читает CLI). */
  egressProxy?: string;
  /** Заголовок доступа к стенду (gate.stand_auth); уходит только на хост стенда. */
  standAuth?: { header: string; value: string };
  /**
   * Гейт: baseline идёт по всему набору, трассировка и поломки — только для тестов из этих файлов
   * (сопоставление по суффиксу пути, см. matchTargets); остальные получают `not_targeted`.
   */
  targetFiles?: string[];
  caDir?: string;
  /** Отмена: убивает активные прогоны, останавливает прокси, бросает ошибку 'aborted'. */
  signal?: AbortSignal;
  /**
   * Мягкая остановка: текущий запуск доигрывает, остаток трассировки → `indeterminate / stopped_by_user`,
   * остаток пар → `skipped_budget`; отчёт частичный (`partial_reason: 'stopped_by_user'`).
   * До конца baseline ведёт себя как `signal`.
   */
  stop?: AbortSignal;
  /** После построения пар, до серии: оценка времени; сюда CLI вешает подтверждение. */
  onEstimate?: (e: { pairs: number; perPairMs: number; totalMs: number }) => Promise<void>;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Адрес без логина, пароля, query и fragment: в отчёт не должны попасть секреты. */
export function safeBaseUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '(неверный адрес)';
    return u.origin;
  } catch {
    return '(неверный адрес)';
  }
}

export async function runSensitivity(opts: RunOptions): Promise<Report> {
  const now = opts.now ?? (() => new Date());
  const started = now();
  const cfg = opts.config;
  const budget = new Budget(cfg.budget.browser_minutes * 60_000);
  const secretValues = maskedSecrets();
  const degraded = new Set<Report['degraded'][number]>();
  let baseTests: BaseTest[] = [];
  let rules: CorruptionRule[] = [];
  let attempts: Attempt[] = [];
  const rep: Report = {
    schemaVersion: 1,
    catalogVersion: CATALOG_VERSION,
    startedAt: started.toISOString(),
    finishedAt: '',
    durationMs: 0,
    config: { command: cfg.run.command, mode: cfg.proxy.mode, base_url: safeBaseUrl(cfg.app.base_url) },
    ...(isLoopbackUrl(cfg.app.base_url) ? { local: true } : {}),
    degraded: [],
    partial: false,
    sensitivity: { status: 'available' },
    budget: { limitMinutes: cfg.budget.browser_minutes, usedMinutes: 0 },
    signals: defaultSignals(),
    tests: [],
    corruptions: [],
    attempts: [],
    summary: { tests: 0, harmful: 0, catchesNothing: 0, uncaughtCorruptions: [] },
  };
  let stoppedEarly = false; // stop пришёл до конца baseline: трактуется как signal
  const markPartial = (reason: 'budget' | 'stopped_by_user') => {
    rep.partial = true;
    if (reason === 'stopped_by_user' || rep.partial_reason === undefined) rep.partial_reason = reason;
  };
  const finish = (): Report => {
    if (opts.signal?.aborted || stoppedEarly) throw new Error('aborted'); // прерванный прогон не выдаём за результат
    const end = now();
    rep.finishedAt = end.toISOString();
    rep.durationMs = end.getTime() - started.getTime();
    rep.budget.usedMinutes = budget.usedMinutes;
    rep.degraded = [...degraded].sort(cmp);
    if (rep.sensitivity.status === 'unavailable') {
      // не выдаём ноль за результат: тесты без собственного вердикта помечаем «недоступно»
      const why = rep.sensitivity.reason;
      baseTests = baseTests.map((t) =>
        t.verdict === undefined && t.baseline === 'passed' ? { ...t, verdict: 'unavailable' as const, ...(why !== undefined ? { reason: why } : {}) } : t,
      );
    }
    rep.attempts = sortAttempts(attempts);
    rep.tests = buildVerdicts(rep.attempts, baseTests);
    rep.corruptions = buildCorruptionRows(rules, rep.attempts);
    rep.summary = buildSummary(rep.tests, rep.corruptions, rep.attempts);
    return maskReport(rep, secretValues);
  };
  const unavailable = (reason: string): Report => {
    rep.sensitivity = { status: 'unavailable', reason };
    return finish();
  };

  // workers > 1: у клиентского набора один junit-файл и один cwd, параллельные прогоны затёрли бы друг друга
  if (cfg.budget.workers > 1) degraded.add('workers-clamped');
  const proxies: GreenproofProxy[] = [];
  const onAbort = () => {
    killAllActive();
    void Promise.allSettled(proxies.map((p) => p.stop()));
  };
  // внутренний сигнал для запусков: stop до конца baseline обрывает их так же, как signal
  const early = new AbortController();
  const runSignal = opts.signal ? AbortSignal.any([opts.signal, early.signal]) : early.signal;
  const onStopEarly = () => {
    stoppedEarly = true;
    early.abort();
    onAbort();
  };
  if (opts.signal?.aborted || opts.stop?.aborted) throw new Error('aborted');
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  opts.stop?.addEventListener('abort', onStopEarly, { once: true });
  try {
    const caDir = opts.caDir ?? join(opts.workDir, 'ca');
    try {
      proxies.push(await startProxy({ upstream: cfg.app.base_url, caDir, ...(cfg.app.insecure_tls ? { insecureUpstream: true } : {}), ...(opts.proxyPort !== undefined ? { port: opts.proxyPort } : {}), ...(opts.egressProxy ? { egressProxy: opts.egressProxy } : {}), ...(opts.standAuth ? { standAuth: opts.standAuth } : {}), ...(Array.isArray(cfg.app.origins) && cfg.app.origins.length > 0 ? { appOrigins: cfg.app.origins } : {}), ...(cfg.app.origins === 'auto' ? { loopbackIsApp: true } : {}) }));
    } catch (e) {
      return unavailable(`proxy-failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const proxy = proxies[0]!;
    const ctx: RunCtx = { dir: opts.dir, cfg, secretValues, signal: runSignal };

    if (cfg.run.install) {
      if (opts.signal?.aborted || stoppedEarly) throw new Error('aborted');
      const r = await execCommand(cfg.run.install, {
        cwd: opts.dir,
        env: buildEnv(cfg, proxy, {}),
        timeoutMs: cfg.run.timeout_minutes * 60_000,
        secrets: secretValues,
        inheritEnv: cfg.run.inherit_env,
      });
      if (r.timedOut || r.exitCode !== 0) return unavailable('install-failed');
    }

    let base;
    try {
      base = await runBaseline(ctx, proxy);
    } catch (e) {
      if (stoppedEarly) throw new Error('aborted');
      if (e instanceof ResetFailedError) return unavailable('reset-failed');
      throw e;
    }
    budget.add(base.outcome.durationMs); // baseline — браузерное время; install в минуты не входит
    if (base.degraded) degraded.add(base.degraded);
    baseTests = base.tests
      .map((t): BaseTest => {
        const rt: BaseTest = { id: t.id, file: t.file, name: t.name, baseline: t.status, visited: [] };
        if (t.status === 'failed') {
          rt.verdict = 'harmful';
          rt.reason = 'fails-in-baseline';
        }
        return rt;
      })
      .sort((a, b) => cmp(a.id, b.id));
    // Локальный dev-сервер компилирует страницы при первом запросе: первый тест мог упасть по таймауту
    // на здоровом приложении. Каждый упавший тест гоняем один раз отдельно; без single повтора нет.
    if (cfg.run.retry_baseline_failures) {
      const retryTemplate = cfg.run.single ?? defaultSingleTemplate(cfg.run.command);
      for (const t of baseTests) {
        if (t.baseline !== 'failed') continue;
        const cmd = singleCommandFor(ctx, retryTemplate, t);
        if (cmd === undefined) continue;
        if (!budget.canAfford()) break;
        let o;
        try {
          o = await runCommand(ctx, proxy, cmd, null);
        } catch (e) {
          // reset не прошёл: повтор не помог, тест остаётся harmful/fails-in-baseline
          if (e instanceof ResetFailedError) continue;
          throw e;
        }
        budget.addSample(o.durationMs);
        if (targetResult(o, t.id).state === 'passed') {
          t.baseline = 'passed';
          delete t.verdict;
          t.reason = 'passed-on-retry';
        }
      }
    }
    // считаем после повторов: красный в baseline, но зелёный при повторе — не признак подозрительного стенда
    if (cfg.app.expect === undefined && isStandSuspect(base.outcome.log, baseTests.map((t) => ({ status: t.baseline })))) degraded.add('stand-suspect');
    // с этого места stop мягкий: baseline и повторы позади
    if (stoppedEarly) throw new Error('aborted');
    opts.stop?.removeEventListener('abort', onStopEarly);
    const tests = base.tests;
    if (tests.length === 0) return unavailable('no-tests-found');
    if (opts.targetFiles !== undefined) {
      const { targetIds } = matchTargets(opts.targetFiles, baseTests);
      for (const t of baseTests) {
        if (t.baseline === 'passed' && t.verdict === undefined && !targetIds.has(t.id)) {
          t.verdict = 'not_targeted';
          t.reason = 'outside-target-files';
        }
      }
    }

    // Трассировка: одиночный прогон каждого зелёного теста
    const template = cfg.run.single ?? defaultSingleTemplate(cfg.run.command);
    const green = baseTests.filter((t) => t.baseline === 'passed' && t.verdict === undefined);
    const traceLogs: RequestLogEntry[] = [];
    const rawVisited = new Map<string, string[]>();
    let traced = 0;
    const traceDurations: number[] = [];
    let primaryHost = '';
    try { primaryHost = hostKey(new URL(cfg.app.base_url)); } catch { /* base_url проверен загрузчиком конфига */ }
    const originsSeen = new Set<string>();
    const loopbackThirdParty = new Set<string>();
    const tokenOf = (e: RequestLogEntry, path: string) =>
      e.hostKey !== undefined && e.hostKey !== primaryHost ? `${e.method.toUpperCase()} ${e.hostKey} ${path}` : `${e.method.toUpperCase()} ${path}`;
    for (const t of green) {
      const cmd = singleCommandFor(ctx, template, t);
      if (cmd === undefined) {
        degraded.add('no-single');
        return unavailable('no-single-command');
      }
      if (opts.stop?.aborted) {
        t.verdict = 'indeterminate';
        t.reason = 'stopped_by_user';
        markPartial('stopped_by_user');
        continue;
      }
      if (!budget.canAfford()) {
        t.verdict = 'indeterminate';
        t.reason = 'skipped_budget';
        markPartial('budget');
        continue;
      }
      let o;
      try {
        o = await runCommand(ctx, proxy, cmd, null);
      } catch (e) {
        if (!(e instanceof ResetFailedError)) throw e;
        t.verdict = 'indeterminate';
        t.reason = 'reset-failed';
        continue;
      }
      budget.addSample(o.durationMs);
      traceDurations.push(o.durationMs);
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
      for (const e of own) if (e.hostKey !== undefined) originsSeen.add(e.hostKey);
      // loopback-хост вне приложения: вероятно, забыли app.origins
      for (const e of o.log) {
        if (e.thirdParty && isLoopbackHost((e.hostKey ?? e.host).replace(/:\d+$/, ''))) {
          degraded.add('loopback-third-party');
          loopbackThirdParty.add(e.hostKey ?? e.host);
        }
      }
      rawVisited.set(t.id, [...new Set(own.map((e) => tokenOf(e, e.path)))]);
      t.visited = [...new Set(own.map((e) => tokenOf(e, normalizeUrlPath(e.path))))].sort(cmp);
      if (t.visited.length === 0) {
        t.verdict = 'unavailable';
        t.reason = 'no-traffic-through-proxy';
      }
    }
    if (traced > 0 && traceLogs.length === 0) return unavailable('no-traffic-through-proxy');

    const catalog: CorruptionRule[] =
      cfg.corruptions ?? deriveCatalog(traceLogs, { maxPerArea: cfg.budget.max_corruptions_per_area, primaryHost });
    if (originsSeen.size > 0) rep.app_origins_seen = [...originsSeen].sort(cmp);
    if (loopbackThirdParty.size > 0) rep.loopback_third_party_hosts = [...loopbackThirdParty].sort(cmp);
    rules = catalog;
    const eligible = baseTests.filter((t) => t.baseline === 'passed' && t.verdict === undefined);
    const pairs = targetPairs(catalog, eligible, cfg.budget.max_tests_per_corruption, rawVisited, primaryHost);
    if (opts.onEstimate && !opts.stop?.aborted) {
      const perPairMs = traceDurations.length > 0 ? traceDurations.reduce((a, b) => a + b, 0) / traceDurations.length : 0;
      await opts.onEstimate({ pairs: pairs.length, perPairMs, totalMs: Math.min(pairs.length * perPairMs, budget.remainingMs) });
    }
    const series = await runSeries(ctx, proxy, template, pairs, budget, opts.stop);
    attempts = series.attempts;
    if (series.stopped) markPartial('stopped_by_user');
    else if (series.partial) markPartial('budget');
    return finish();
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    opts.stop?.removeEventListener('abort', onStopEarly);
    await Promise.allSettled(proxies.map((p) => p.stop()));
  }
}
