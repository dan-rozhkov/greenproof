import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pc from 'picocolors';
import { ProbeUsageError, loadConfig, parseStandTarget, resolveStandAuth, runProbe, safeBaseUrl, type GreenproofConfig, type ProbeResult } from '@greenproof/engine';
import { UserError, assertStandReachable, installStopHandlers } from './local.js';

export interface CheckOptions {
  test?: string;
  json?: boolean;
  baseUrl?: string;
  egressProxy?: string;
  proxyPort?: number;
}

/** Причины, по которым запросы к приложению не дошли до прокси; перечисляются все подходящие. */
export function noTrafficReasons(cfg: GreenproofConfig, r: ProbeResult): string[] {
  const why: string[] = [];
  if (cfg.run.command.includes('playwright test') && cfg.proxy.mode !== 'browser') {
    why.push(`режим proxy.mode: ${cfg.proxy.mode}, для Playwright нужен browser: браузер не знает про прокси`);
  }
  if (r.test !== undefined && r.test.status !== 'passed') why.push('тест не прошёл или не был выбран: смотрите вывод тестовой команды');
  let loopback = false;
  try { loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(cfg.app.base_url).hostname); } catch { /* base_url проверен */ }
  if (!loopback && Array.isArray(cfg.app.origins) && cfg.app.origins.length === 0) {
    why.push('приложение не на loopback-адресе и не указано в app.origins');
  }
  if (cfg.app.origins === 'auto' || loopback) why.push('тест не открыл ни одной страницы приложения или ходит на адрес, который не в app.origins');
  return why;
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(1).replace('.', ',');
}

function hostNote(h: ProbeResult['hosts'][number]): string {
  if (!h.app) return 'сторонний, не трогаем';
  return h.json > 0 ? 'JSON — сюда пойдут поломки' : 'страницы, статика — сюда пойдут поломки';
}

/** Оценка полного прогона: тесты × min(правил, max_corruptions_per_area) × время одного теста. */
export function estimateMinutes(cfg: GreenproofConfig, r: ProbeResult): { minutes: number; perTest: number } | undefined {
  if (r.testsTotal === undefined || r.test === undefined) return undefined;
  const perTest = Math.min(r.rules, cfg.budget.max_corruptions_per_area);
  const ms = r.testsTotal * perTest * r.test.durationMs;
  return { minutes: Math.max(r.rules > 0 ? 1 : 0, Math.round(ms / 60_000)), perTest };
}

/** `greenproof check`: короткий прогон без поломок; 0 — трафик идёт через прокси, 2 — конфиг или стенд, 6 — трафик мимо прокси. */
export async function runCheck(dirArg: string, o: CheckOptions): Promise<number> {
  const dir = resolve(dirArg);
  let config: GreenproofConfig;
  try {
    config = await loadConfig(dir, o.baseUrl !== undefined ? { base_url: o.baseUrl } : {});
  } catch (e) {
    throw new UserError((e as Error).message);
  }
  try {
    parseStandTarget(config.app.base_url);
  } catch {
    throw new UserError('Некорректный base_url');
  }
  let standAuth: { header: string; value: string } | undefined;
  if (config.gate) {
    try {
      standAuth = resolveStandAuth(config.gate);
    } catch (e) {
      throw new UserError((e as Error).message);
    }
  }
  const out = o.json ? console.error : console.log;
  const url = safeBaseUrl(config.app.base_url);
  const t0 = Date.now();
  await assertStandReachable(config, url, o.egressProxy, standAuth);
  out(`Стенд ${url} отвечает (${Date.now() - t0} мс)`);
  if (!config.run.command.includes('playwright test')) {
    out(pc.yellow('Не Playwright: запускается весь run.command, это займёт время полного прогона'));
  }

  const workDir = await mkdtemp(join(tmpdir(), 'greenproof-check-'));
  const handlers = installStopHandlers({ onForceExit: () => { void rm(workDir, { recursive: true, force: true }); } });
  handlers.escalate(); // у check нет частичного отчёта: первый сигнал сразу жёсткий
  let r: ProbeResult;
  try {
    r = await runProbe({
      dir,
      config,
      workDir,
      signal: handlers.hard,
      ...(o.test !== undefined ? { test: o.test } : {}),
      ...(o.egressProxy ? { egressProxy: o.egressProxy } : {}),
      ...(o.proxyPort !== undefined ? { proxyPort: o.proxyPort } : {}),
      ...(standAuth ? { standAuth } : {}),
    });
  } catch (e) {
    if (e instanceof ProbeUsageError) throw new UserError(e.message);
    if (handlers.signalled()) {
      console.error('Прервано');
      return handlers.signalled() === 'SIGTERM' ? 143 : 130;
    }
    throw e;
  } finally {
    handlers.dispose();
    await rm(workDir, { recursive: true, force: true });
  }

  if (handlers.signalled()) {
    // жёсткий abort убивает команду, runProbe возвращает результат с кодом null: это остановка, а не сбой запуска
    console.error('Прервано');
    return handlers.signalled() === 'SIGTERM' ? 143 : 130;
  }

  const appRequests = r.hosts.filter((h) => h.app).reduce((n, h) => n + h.requests, 0);
  const total = r.hosts.reduce((n, h) => n + h.requests, 0);
  if (o.json) console.log(JSON.stringify(r, null, 2));
  else {
    if (r.test) out(`Тест ${r.test.id}: ${r.test.status === 'passed' ? 'прошёл' : r.test.status === 'failed' ? pc.red('не прошёл') : pc.red('не найден в результатах')} за ${seconds(r.test.durationMs)} с`);
    out(`Трафик через greenproof: ${total} запросов`);
    const width = Math.max(0, ...r.hosts.map((h) => h.host.length));
    for (const h of r.hosts) out(`  ${h.host.padEnd(width)}  ${String(h.requests).padStart(3)}  (${hostNote(h)})`);
  }
  if (appRequests === 0) {
    const failed = r.run.timedOut || (r.run.exitCode !== 0 && r.test?.status !== 'passed');
    if (failed) {
      // команда упала до трафика: это проблема запуска, а не прокси
      console.error(pc.red(r.run.timedOut ? 'greenproof: команда не уложилась в таймаут' : `greenproof: команда завершилась с кодом ${r.run.exitCode}`));
      if (r.run.outputTail) console.error(r.run.outputTail.split('\n').map((l) => `  | ${l}`).join('\n'));
      return 2;
    }
    console.error(pc.red('greenproof: трафик прошёл мимо greenproof — запросов к хостам приложения 0'));
    for (const why of noTrafficReasons(config, r)) console.error(`  - ${why}`);
    return 6;
  }
  if (!o.json) {
    out(`Поломки, которые будут применены: ${r.rules} правил по ${r.paths} путям`);
    const est = estimateMinutes(config, r);
    if (est) out(`Оценка полного прогона: ~${est.minutes} мин (${r.testsTotal} тестов × до ${est.perTest} поломок). Быстрее: greenproof run --changed`);
  }
  return 0;
}
