#!/usr/bin/env node
import { rmSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Command } from 'commander';
import pc from 'picocolors';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  ReportSchema,
  corruptionRuleSchema,
  checkStand,
  evaluateGate,
  loadConfig,
  matchTargets,
  needsRun,
  parseGatePolicy,
  resolveStandAuth,
  type GatePolicy,
  type GateResult,
  parseStandTarget,
  uniqueCorruptionIds,
  ConfigError,
  killAllActive,
  runSensitivity,
  safeBaseUrl,
  writeReport,
  type Report,
  type StandCheck,
} from '@greenproof/engine';
import { runCheck } from './check.js';
import { runInit } from './init.js';
import { UserError, changedTestFiles, confirmEstimate, defaultBaseRef, gitBase, installStopHandlers, localSummaryLines, openReport, probeStand, shouldOpenReport, softStopAllowed, stopExitCode } from './local.js';
import {
  LoginError,
  ModelAuthError,
  ModelBudgetError,
  ModelOutputError,
  ModelRefusalError,
  collectContext,
  createModelClient,
  draftLaws,
  loadExploreConfig,
  loadLaws,
  lawsPath,
  mergeDraft,
  ReplayError,
  ResetError,
  runExplore,
  runLawMap,
  runReplay,
  saveLaws,
  walkArea,
  writeExploreReport,
  writeOracleReport,
  suiteText,
  type DroppedObserve,
  type ExploreReport,
  type LawMapRow,
  type LawsFile,
  type OracleReport,
  type WalkResult,
} from '@greenproof/explore';

/** Ошибка конфигурации или стенда: код выхода 2. */

/** Не удалось загрузить отчёт в API: код выхода 3, локальный отчёт остаётся. */
class UploadError extends Error {}

interface UploadEnv { apiUrl: string; token: string; repo?: string; commitSha?: string; ref?: string }

/** GREENPROOF_EGRESS_PROXY: http(s)-адрес upstream-прокси; через него идут и зонд стенда, и выгрузка отчёта, и трафик движка. */
function egressProxyEnv(): string | undefined {
  const raw = process.env.GREENPROOF_EGRESS_PROXY?.trim();
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) throw new Error('protocol');
  } catch {
    throw new UserError('GREENPROOF_EGRESS_PROXY: ожидается адрес http(s), например http://egress:3128');
  }
  return raw;
}

function uploadEnv(): UploadEnv {
  const apiUrl = process.env.GREENPROOF_API_URL?.trim();
  const token = process.env.GREENPROOF_TOKEN?.trim();
  if (!apiUrl || !token) throw new UserError('--upload: задайте GREENPROOF_API_URL и GREENPROOF_TOKEN');
  try {
    const u = new URL(apiUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
  } catch {
    throw new UserError('--upload: GREENPROOF_API_URL должен быть адресом http(s)');
  }
  const opt = (v: string | undefined) => (v && v.trim() !== '' ? v.trim() : undefined);
  const env: UploadEnv = { apiUrl: apiUrl.replace(/\/+$/, ''), token };
  const repo = opt(process.env.GITHUB_REPOSITORY);
  const commitSha = opt(process.env.GITHUB_SHA);
  const ref = opt(process.env.GITHUB_REF);
  if (repo) env.repo = repo;
  if (commitSha) env.commitSha = commitSha;
  if (ref) env.ref = ref;
  return env;
}

async function uploadReport(env: UploadEnv, report: Report, signal: AbortSignal, egressProxy?: string): Promise<string> {
  const { apiUrl, token, ...meta } = env;
  let res: Response;
  let text: string;
  let agent: ProxyAgent | undefined;
  try {
    const doFetch = (egressProxy ? undiciFetch : fetch) as typeof fetch;
    agent = egressProxy ? new ProxyAgent(egressProxy) : undefined;
    res = await doFetch(`${apiUrl}/v1/reports`, {
      ...(agent ? { dispatcher: agent } : {}),
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ report, ...meta }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    });
    text = await res.text();
  } catch (e) {
    if (signal.aborted) throw e;
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    throw new UploadError(`Не удалось загрузить отчёт: ${apiUrl} недоступен${egressProxy ? ' (через egress-прокси)' : ''} (${cause?.code ?? cause?.message ?? (e as Error).message})`);
  } finally {
    void agent?.close();
  }
  const egressMark = res.headers.get('x-greenproof-egress');
  if (egressMark) throw new UploadError(`Не удалось загрузить отчёт: egress-прокси ${egressMark === 'denied' ? 'запретил доступ' : 'не смог достучаться'} к ${apiUrl}. Добавьте хост API в список egress.`);
  let data: { url?: unknown; message?: unknown } = {};
  try { data = JSON.parse(text) as typeof data; } catch { /* не JSON */ }
  if (res.status !== 201 || typeof data.url !== 'string') {
    const reason = typeof data.message === 'string' ? data.message : text.slice(0, 300);
    throw new UploadError(`Не удалось загрузить отчёт: ответ ${res.status}${reason ? `: ${reason}` : ''}. Локальный отчёт сохранён.`);
  }
  return data.url;
}


/**
 * Политика гейта в CLI: из базового коммита; конфиг базы без блока gate — умолчания (PR не ослабляет и не включает гейт сам).
 * Политика head — только когда базового коммита нет вовсе (`--target-files` без `--base-ref`).
 */
async function resolveGatePolicy(dir: string, base: { show(path: string, rel?: boolean): Promise<string | null> } | undefined, head: GatePolicy | undefined): Promise<GatePolicy> {
  if (base) {
    for (const f of ['greenproof.yml', 'vgate.yml']) {
      const text = await base.show(f, true);
      if (text === null) continue;
      try {
        const p = parseGatePolicy(text);
        if (p) return p;
      } catch (e) {
        throw new UserError((e as Error).message);
      }
      break;
    }
    return parseGatePolicy('gate: {}\n')!;
  }
  if (head) return head;
  return parseGatePolicy('gate: {}\n')!;
}

const GATE_STATUS_RU = { success: 'успех', failure: 'не пускаем', neutral: 'нейтрально' } as const;

function gateText(g: GateResult): string {
  return [pc.bold(`greenproof / test strength — ${GATE_STATUS_RU[g.conclusion]}: ${g.title}`), '', g.summaryMarkdown].join('\n');
}

const MODES = ['base_url', 'system', 'both', 'browser'] as const;

async function readCatalog(file: string) {
  let raw: unknown;
  try {
    raw = parseYaml(await readFile(file, 'utf8'));
  } catch (e) {
    throw new UserError(`Не удалось прочитать каталог ${file}: ${(e as Error).message}`);
  }
  const list = Array.isArray(raw) ? raw : (raw as { corruptions?: unknown } | null)?.corruptions;
  const res = z.array(corruptionRuleSchema).superRefine(uniqueCorruptionIds).safeParse(list);
  if (!res.success) {
    const msg = res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new UserError(`Некорректный каталог ${file}: ${msg}`);
  }
  return res.data;
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  const n = Number(t);
  if (!/^\d+$/.test(t) || n < 1 || n > 65535) throw new UserError(`GREENPROOF_PROXY_PORT: ожидается порт 1..65535, получено "${raw}"`);
  return n;
}

function summary(r: Report, htmlPath: string): string {
  const s = r.summary;
  const scored = r.tests.filter((t) => t.verdict === 'strong' || t.verdict === 'partial' || t.verdict === 'catches_nothing').length;
  const lines = [pc.bold(`greenproof: тестов — ${s.tests}`)];
  if (r.sensitivity.status === 'unavailable') {
    lines.push(pc.yellow(`Чувствительность недоступна: ${r.sensitivity.reason ?? 'причина не указана'}`));
  } else {
    lines.push(`${s.catchesNothing} тестов из ${scored} ничего не ловят`);
    lines.push(
      s.uncaughtCorruptions.length
        ? `Поломок, которые не поймал никто: ${s.uncaughtCorruptions.length} (${s.uncaughtCorruptions.join(', ')})`
        : 'Поломок, которые не поймал никто: 0',
    );
  }
  if (r.degraded.includes('stand-suspect')) lines.push(pc.yellow(`Похоже, на ${r.config.base_url} отвечает не то приложение: базовый прогон не дошёл до стенда или упал целиком. Задайте app.expect в greenproof.yml.`));
  if (r.partial) lines.push(pc.yellow('Проверено частично: бюджет закончился раньше, чем проверены все пары.'));
  // локальный прогон: шапка и предупреждения сверху, «Дальше» — последней строкой
  const local = localSummaryLines(r);
  const headerAt = local.findIndex((l) => l.startsWith('Локальный прогон'));
  lines.splice(1, 0, ...local.slice(0, headerAt + 1));
  lines.push(`Отчёт: ${htmlPath}`);
  lines.push(...local.slice(headerAt + 1));
  return lines.join('\n');
}

const program = new Command().name('greenproof').description('Отчёт о доверии к e2e-набору');
// ошибки использования (неверные флаги) — тоже ошибка конфигурации: код 2
program.exitOverride((e) => process.exit(e.exitCode === 0 ? 0 : 2));

program
  .command('run')
  .argument('[dir]', 'каталог набора с greenproof.yml', '.')
  .option('--out <dir>', 'куда писать отчёт', 'greenproof-report')
  .option('--base-url <url>', 'перекрывает app.base_url')
  .option('--mode <mode>', `режим прокси: ${MODES.join('|')}`)
  .option('--catalog <file>', 'YAML со списком правил, заменяет corruptions из конфига')
  .option('--insecure-tls', 'не проверять TLS-сертификат стенда (самоподписанный или внутренний CA)')
  .option('--keep-work', 'не удалять рабочий каталог')
  .option('--yes', 'не ждать подтверждения после оценки времени')
  .option('--upload', 'загрузить отчёт в API (GREENPROOF_API_URL, GREENPROOF_TOKEN) и напечатать ссылку')
  .option('--json', 'печатать JSON отчёта вместо сводки')
  .option('--gate', 'гейт: оценить только новые тесты PR, код выхода 5 при failure (нужен --target-files или --base-ref)')
  .option('--target-files <files...>', 'гонять поломки только для тестов из этих файлов (после списка не ставьте каталог набора)')
  .option('--changed', 'только тесты, изменённые относительно основной ветки (origin/HEAD, main, master; иначе --base-ref)')
  .option('--no-open', 'не открывать отчёт в браузере')
  .option('--base-ref <ref>', 'базовый коммит PR (origin/main): файлы PR — git diff <ref>...HEAD, тексты базы — git show')
  .action(async (dirArg: string, o: { out: string; baseUrl?: string; mode?: string; catalog?: string; insecureTls?: boolean; keepWork?: boolean; yes?: boolean; upload?: boolean; json?: boolean; gate?: boolean; targetFiles?: string[]; baseRef?: string; changed?: boolean; open?: boolean }) => {
    const egressProxy = egressProxyEnv();
    const upload = o.upload ? uploadEnv() : undefined;
    const dir = resolve(dirArg);
    if (o.mode !== undefined && !(MODES as readonly string[]).includes(o.mode)) {
      throw new UserError(`--mode: ожидается ${MODES.join('|')}, получено "${o.mode}"`);
    }
    if (o.changed && o.targetFiles !== undefined) throw new UserError('--changed несовместим с --target-files');
    if (o.gate && o.targetFiles === undefined && o.baseRef === undefined && !o.changed) {
      throw new UserError('--gate требует --target-files <файлы> или --base-ref <ref>');
    }
    // файлы PR и база для гейта; --target-files без --base-ref: базы нет, все тесты целевых файлов считаются новыми
    const baseRef = o.baseRef ?? (o.changed ? await defaultBaseRef(dir) : undefined);
    const base = baseRef !== undefined && (o.baseRef !== undefined || o.gate) ? await gitBase(dir, baseRef) : undefined;
    const targetFiles = o.changed ? await changedTestFiles(dir, baseRef!) : (o.targetFiles ?? base?.changed);
    if (o.changed && targetFiles!.length === 0) {
      (o.json ? console.error : console.log)('Изменённых тестов нет');
      return;
    }
    if (targetFiles !== undefined && !needsRun(targetFiles) && o.gate) {
      // до зонда стенда: нечего проверять
      (o.json ? console.error : console.log)('PR не меняет тесты');
      return;
    }
    let config;
    try {
      config = await loadConfig(dir, o.baseUrl !== undefined ? { base_url: o.baseUrl } : {});
    } catch (e) {
      throw new UserError((e as Error).message);
    }
    if (o.insecureTls) config.app.insecure_tls = true;
    if (o.mode !== undefined) config.proxy.mode = o.mode as (typeof MODES)[number];
    if (o.catalog !== undefined) config.corruptions = await readCatalog(o.catalog);
    const url = config.app.base_url;
    try {
      parseStandTarget(url);
    } catch {
      throw new UserError('Некорректный base_url');
    }
    let policy: GatePolicy | undefined;
    let standAuth: { header: string; value: string } | undefined;
    if (o.gate) policy = await resolveGatePolicy(dir, base, config.gate);
    // stand_auth нужен и хостед-раннеру (он зовёт CLI без --gate): берём из политики гейта или из конфига head
    const authPolicy = policy ?? config.gate;
    if (authPolicy) {
      try {
        standAuth = resolveStandAuth(authPolicy);
      } catch (e) {
        throw new UserError((e as Error).message);
      }
    }
    const probe = await probeStand(config, egressProxy, standAuth);
    if (!probe.ok) {
      if (probe.code === 'stand_mismatch') throw new UserError(probe.message);
      if (probe.tls !== undefined) {
        throw new UserError(`Сертификат стенда не принят: ${probe.tls}. Если это тестовый стенд, добавьте --insecure-tls`);
      }
      throw new UserError(`Стенд недоступен: ${safeBaseUrl(url)}. Укажите доступный base_url или запустите агента в CI (модель B)`);
    }
    const proxyPort = parsePort(process.env.GREENPROOF_PROXY_PORT);
    const workDir = await mkdtemp(join(tmpdir(), 'greenproof-run-'));
    const handlers = installStopHandlers({ soft: softStopAllowed({ isTTY: process.stdin.isTTY === true, baseUrl: config.app.base_url }), onForceExit: () => { if (!o.keepWork) rmSync(workDir, { recursive: true, force: true }); } });
    let finished: Report | undefined;
    try {
      const report = await runSensitivity({ dir, config, workDir, signal: handlers.hard, stop: handlers.stop, onEstimate: (e) => confirmEstimate(e, { yes: o.yes === true }), ...(proxyPort !== undefined ? { proxyPort } : {}), ...(egressProxy ? { egressProxy } : {}), ...(targetFiles !== undefined ? { targetFiles } : {}), ...(standAuth ? { standAuth } : {}) });
      finished = report;
      handlers.escalate();
      const out = await writeReport(resolve(o.out), report);
      console.log(o.json ? JSON.stringify(report, null, 2) : summary(report, out.html));
      if (shouldOpenReport({ isTTY: process.stdout.isTTY === true, noOpen: o.open === false, json: o.json === true, ci: process.env.CI })) openReport(out.html);
      if (report.sensitivity.reason === 'reset-failed') { console.error('Команда run.reset упала или превысила reset_timeout_sec (отчёт записан)'); process.exitCode = 2; }
      if (o.gate && policy && stopExitCode(handlers.signalled(), report, handlers.hard.aborted) === undefined) {
        const changed = targetFiles ?? [];
        const baseSources: Record<string, string | null> = {};
        for (const path of new Set(matchTargets(changed, report.tests).byTest.values())) baseSources[path] = base ? await base.show(path) : null;
        const g = evaluateGate(report, policy, { changedFiles: changed, baseSources });
        // с --json stdout остаётся чистым JSON
        (o.json ? console.error : console.log)(gateText(g));
        if (g.conclusion === 'failure') process.exitCode = 5;
      }
      if (upload && stopExitCode(handlers.signalled(), report, handlers.hard.aborted) === undefined) {
        const url = await uploadReport(upload, report, handlers.hard, egressProxy);
        // с --json stdout остаётся чистым JSON
        (o.json ? console.error : console.log)(`Ссылка на отчёт: ${url}`);
      }
    } catch (e) {
      // глотаем только ошибку, вызванную сигналом: жёсткий abort или остановка до отчёта
      if (!(handlers.hard.aborted || (handlers.signalled() && finished === undefined))) throw e;
    } finally {
      handlers.dispose();
      if (o.keepWork) console.error(`Рабочий каталог: ${workDir}`);
      else await rm(workDir, { recursive: true, force: true });
    }
    const code = stopExitCode(handlers.signalled(), finished, handlers.hard.aborted);
    if (code !== undefined) {
      console.error('Прервано');
      process.exit(code);
    }
  });

program
  .command('check')
  .description('короткий прогон без поломок: идёт ли трафик через greenproof, какие хосты приложение, оценка времени')
  .argument('[dir]', 'каталог набора с greenproof.yml', '.')
  .option('--test <file>', 'проверить первый тест этого файла (Playwright)')
  .option('--base-url <url>', 'перекрывает app.base_url')
  .option('--json', 'печатать результат в JSON')
  .action(async (dirArg: string, o: { test?: string; baseUrl?: string; json?: boolean }) => {
    const egressProxy = egressProxyEnv();
    const proxyPort = parsePort(process.env.GREENPROOF_PROXY_PORT);
    process.exitCode = await runCheck(dirArg, { ...o, ...(egressProxy ? { egressProxy } : {}), ...(proxyPort !== undefined ? { proxyPort } : {}) });
  });

program
  .command('init')
  .description('определить фреймворк и адрес приложения, создать greenproof.yml и .greenproof/, запустить check')
  .argument('[dir]', 'каталог e2e-набора', '.')
  .option('--force', 'перезаписать существующий greenproof.yml')
  .option('--yes', 'не задавать вопросов')
  .action(async (dirArg: string, o: { force?: boolean; yes?: boolean }) => {
    const egressProxy = egressProxyEnv();
    const proxyPort = parsePort(process.env.GREENPROOF_PROXY_PORT);
    process.exitCode = await runInit(dirArg, { ...o, ...(egressProxy ? { egressProxy } : {}), ...(proxyPort !== undefined ? { proxyPort } : {}) });
  });

const STATUS_LINE: Record<LawMapRow['status'], string> = {
  caught: 'пойман',
  caught_accidental: 'пойман случайно',
  touched: 'тронут, не пойман',
  touched_unverifiable: 'тронут, проверить нельзя без оракула',
  hole: 'дыра',
  unknown: 'неизвестно: чувствительность недоступна',
  indeterminate: 'не определено: прогон неполный',
};

function exploreSummary(r: ExploreReport, htmlPath: string, laws: boolean): string {
  const n = (s: string) => r.laws.filter((l) => l.status === s).length;
  const lines = [pc.bold(`Законы области ${r.area}: ${n('accepted')} принято, ${n('draft')} черновиков, ${n('rejected')} отклонено`)];
  if (r.sensitivity.status === 'unavailable') {
    lines.push(pc.yellow(`Чувствительность недоступна: ${r.sensitivity.reason ?? 'причина не указана'}`));
  }
  for (const row of r.map ?? []) lines.push(`${row.lawId}: ${STATUS_LINE[row.status]}${row.tests.length ? ` (тесты: ${row.tests.length})` : ''}`);
  if (r.model.called) {
    const m = r.model;
    lines.push(`Модель ${m.id}: ${m.costKnown ? `$${m.spentUsd.toFixed(4)} из $${m.budgetUsd}` : 'стоимость неизвестна'}; ${m.spentTokens ?? 0} токенов из ${m.budgetTokens ?? 0}`);
    for (const w of m.warnings ?? []) lines.push(pc.yellow(`Предупреждение модели: ${w}`));
  }
  if (r.degraded.includes('model-budget')) lines.push(pc.yellow('Бюджет модели исчерпан: отчёт частичный.'));
  if (r.partial && !r.degraded.includes('model-budget')) lines.push(pc.yellow('Проверено частично: бюджет закончился раньше, чем проверены все пары.'));
  lines.push(`Отчёт: ${htmlPath}`);
  return lines.join('\n');
}

function oracleSummary(r: OracleReport, htmlPath: string): string {
  const main = r.findings.filter((f) => f.repeat === 'confirmed');
  const doubtful = r.findings.length - main.length;
  const lines = [pc.bold(`Оракул области ${r.area}${r.replay ? ' (повтор без модели)' : ''}: историй ${r.stories.played} из ${r.stories.total}, багов ${main.length}`)];
  if (!r.oracle.built) lines.push(pc.yellow('Оракул не построен: законы проверить не удалось.'));
  for (const f of main) {
    lines.push(`${f.id} (закон ${f.law}, история ${f.story}): ${f.expected} -> ${f.actual}; ${suiteText(f.suite)}${f.replay === 'regressed' ? ' [регрессия]' : ''}`);
  }
  if (r.replay) lines.push(`Известных ${r.counts.known}, починено ${r.counts.fixed}, регрессий ${r.counts.regressed}`);
  if (doubtful > 0) lines.push(`Сомнительных (не повторились): ${doubtful}`);
  if (r.blindLaws.length > 0) lines.push(pc.yellow(`Слепых законов: ${r.blindLaws.map((b) => b.lawId).join(', ')} (находки по ним не показываются)`));
  if (r.model.called) {
    const m = r.model;
    lines.push(`Модель ${m.id}: ${m.costKnown ? `$${m.spentUsd.toFixed(4)} из $${m.budgetUsd}` : 'стоимость неизвестна'}; ${m.spentTokens} токенов из ${m.budgetTokens}`);
    for (const w of m.warnings) lines.push(pc.yellow(`Предупреждение модели: ${w}`));
  }
  if (r.degraded.includes('model-budget')) lines.push(pc.yellow('Бюджет модели исчерпан: отчёт частичный.'));
  if (r.degraded.includes('no-reset')) lines.push(pc.yellow('Нет explore.reset: истории могли влиять друг на друга.'));
  if (r.partial && !r.degraded.includes('model-budget')) lines.push(pc.yellow('Проверено частично: сработал один из бюджетов.'));
  lines.push(`Отчёт: ${htmlPath}`);
  return lines.join('\n');
}

/** `--fail-on new`: находки new и confirmed в основном списке; `any`: все, кроме false_alarm и fixed. */
function failOnHit(r: OracleReport, mode: 'new' | 'any'): boolean {
  return r.findings
    .filter((f) => f.repeat === 'confirmed')
    .some((f) => (mode === 'new' ? f.status === 'new' || f.status === 'confirmed' : f.status !== 'false_alarm' && f.status !== 'fixed'));
}

/** Ждёт Enter на TTY; Ctrl-C на паузе — как сигнал (код 130). */
async function waitEnter(file: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const ac = new AbortController();
  rl.on('SIGINT', () => ac.abort());
  try {
    await rl.question(`Проверьте файл: ${file}, поставьте status: accepted. Enter — продолжить, Ctrl-C — выйти\n`, { signal: ac.signal });
  } catch (e) {
    if (ac.signal.aborted) throw new ExploreInterrupted('SIGINT');
    throw e;
  } finally {
    rl.close();
  }
}

class ExploreInterrupted extends Error {
  constructor(readonly signal: NodeJS.Signals) {
    super('interrupted');
  }
}

/** Законы человека → читаемая ошибка конфигурации (код 2). */
async function readLaws(path: string, area: string): Promise<LawsFile | null> {
  try {
    return await loadLaws(path, area);
  } catch (e) {
    throw new UserError((e as Error).message);
  }
}

program
  .command('explore')
  .argument('<area>', 'область из explore.areas в greenproof.yml')
  .argument('[dir]', 'каталог набора с greenproof.yml', '.')
  .option('--out <dir>', 'куда писать отчёт', 'greenproof-report')
  .option('--base-url <url>', 'перекрывает app.base_url')
  .option('--laws-only', 'остановиться после законов и построить карту законов')
  .option('--replay', 'повторить сохранённые истории через сохранённый оракул без модели (для CI)')
  .option('--fail-on <mode>', 'код выхода 5, если есть баги: new (новые и подтверждённые) или any (все, кроме false_alarm и fixed)')
  .option('--insecure-tls', 'не проверять TLS-сертификат стенда (самоподписанный или внутренний CA)')
  .option('--json', 'печатать JSON отчёта вместо сводки')
  .action(async (area: string, dirArg: string, o: { out: string; baseUrl?: string; lawsOnly?: boolean; replay?: boolean; failOn?: string; insecureTls?: boolean; json?: boolean }) => {
    if (o.failOn !== undefined && o.failOn !== 'new' && o.failOn !== 'any') throw new UserError(`Неверное значение --fail-on "${o.failOn}": допустимо new или any`);
    if (o.replay && o.lawsOnly) throw new UserError('--replay и --laws-only несовместимы');
    if (o.failOn !== undefined && o.lawsOnly) throw new UserError('--fail-on не работает с --laws-only: проверки багов в этом режиме нет, CI прошёл бы молча');
    const failOn = o.failOn as 'new' | 'any' | undefined;
    const egressProxy = egressProxyEnv();
    const dir = resolve(dirArg);
    let config;
    try {
      config = await loadConfig(dir, o.baseUrl !== undefined ? { base_url: o.baseUrl } : {});
    } catch (e) {
      throw new UserError((e as Error).message);
    }
    if (o.insecureTls) config.app.insecure_tls = true;
    let cfg;
    try {
      cfg = loadExploreConfig(config.explore, { reset: config.run.reset });
    } catch (e) {
      throw new UserError((e as Error).message);
    }
    const areaCfg = cfg.areas[area];
    if (!areaCfg) throw new UserError(`Область "${area}" не найдена. Доступные области: ${Object.keys(cfg.areas).join(', ')}`);
    let file: string;
    try {
      file = lawsPath(dir, area);
    } catch (e) {
      throw new UserError((e as Error).message);
    }
    let laws = await readLaws(file, area);

    const url = config.app.base_url;
    try {
      parseStandTarget(url);
    } catch {
      throw new UserError('Некорректный base_url');
    }
    const probe = await probeStand(config, egressProxy);
    if (!probe.ok) {
      if (probe.code === 'stand_mismatch') throw new UserError(probe.message);
      if (probe.tls !== undefined) throw new UserError(`Сертификат стенда не принят: ${probe.tls}. Если это тестовый стенд, добавьте --insecure-tls`);
      throw new UserError(`Стенд недоступен: ${safeBaseUrl(url)}. Укажите доступный base_url или запустите агента в CI (модель B)`);
    }
    const proxyPort = parsePort(process.env.GREENPROOF_PROXY_PORT);
    const secrets = Object.entries(process.env)
      .filter(([k, v]) => k.startsWith('GREENPROOF_SECRET_') && v)
      .map(([, v]) => v as string);

    const startedAt = new Date();
    const ac = new AbortController();
    let killedBy: NodeJS.Signals | undefined;
    let mapping = false;
    let workDir: string | undefined;
    const cleanup = () => {
      if (workDir) rmSync(workDir, { recursive: true, force: true });
    };
    const onSignal = (sig: NodeJS.Signals) => {
      // вне прогона карты прерывать нечего: выходим сразу; во время прогона — один раз мягко, второй раз жёстко
      if (killedBy || !mapping) {
        killAllActive();
        cleanup();
        process.exit(sig === 'SIGINT' ? 130 : 143);
      }
      killedBy = sig;
      ac.abort();
    };
    const onInt = () => onSignal('SIGINT');
    const onTerm = () => onSignal('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);

    let modelCalled = false;
    let spentUsd = 0;
    let spentTokens = 0;
    let costKnown = false;
    let warnings: string[] = [];
    let dropped: ExploreReport['dropped'] = [];
    let droppedObserves: DroppedObserve[] = [];
    let truncated: string[] = [];
    const degraded: ExploreReport['degraded'] = [];
    let partialModel = false;
    let generated = false;
    // один клиент модели на весь прогон: бюджет общий для законов, оракула и историй
    let sharedModel: ReturnType<typeof createModelClient> | undefined;
    const modelClient = () => (sharedModel ??= createModelClient({ model: cfg.model, budgetUsd: cfg.budget.model_usd, budgetTokens: cfg.budget.model_tokens, budgetUsdExplicit: cfg.model_usd_explicit, secrets }));
    try {
      const walk: WalkResult | undefined = o.replay ? undefined : await walkArea({
        dir,
        baseUrl: url,
        entry: areaCfg.entry,
        ...(cfg.login ? { login: cfg.login } : {}),
        forbid: cfg.forbid,
        secrets,
        env: config.env,
        insecureTls: config.app.insecure_tls,
        timeoutMs: 60_000,
        ...(egressProxy ? { egressProxy } : {}),
      }).catch((e: unknown) => {
        if (e instanceof LoginError) throw e;
        throw new UserError(`Не удалось обойти область ${area}: ${String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300)}. Если не установлен браузер: npx playwright install chromium`);
      });

      const hasLaws = (f: LawsFile | null) => !!f && f.laws.some((l) => l.status === 'accepted' || l.status === 'draft');
      if (!o.replay && !hasLaws(laws)) {
        const known = {
          accepted: (laws?.laws ?? []).filter((l) => l.status === 'accepted').map((l) => l.text),
          rejected: (laws?.laws ?? []).filter((l) => l.status === 'rejected').map((l) => l.text),
        };
        try {
          const mode = process.env.GREENPROOF_MODEL_MODE || undefined;
          if (mode !== undefined && mode !== 'replay' && mode !== 'record') throw new UserError(`Неизвестный GREENPROOF_MODEL_MODE "${mode}": допустимо replay или record`);
          if (mode && !process.env.GREENPROOF_MODEL_CASSETTE) throw new UserError('GREENPROOF_MODEL_CASSETTE не задан для режима кассеты');
          const model = modelClient();
          const ctx = await collectContext({ dir, area, areaCfg, walk: walk!, ...(cfg.login ? { login: cfg.login } : {}) });
          truncated = ctx.truncated;
          modelCalled = true;
          const res = await draftLaws(ctx, model, area, known);
          dropped = res.dropped;
          droppedObserves = res.droppedObserves;
          const merged = mergeDraft(laws, area, res.drafts);
          await saveLaws(file, merged);
          laws = merged;
          const n = merged.laws.filter((l) => l.status === 'draft').length;
          generated = true;
          console.error(`Законы: предлагаю ${n} → ${file}`);
          console.error(`Отброшено: законов ${dropped.length}${dropped.length ? ` (${[...new Set(dropped.map((d) => d.reason))].join(', ')})` : ''}, наблюдений ${droppedObserves.length}${droppedObserves.length ? ` (${[...new Set(droppedObserves.map((d) => d.reason))].join(', ')})` : ''}`);
        } catch (e) {
          if (e instanceof ModelAuthError) throw new UserError(e.message);
          if (e instanceof ModelRefusalError || e instanceof ModelOutputError) throw new Error(`Модель: ${e.message}. Файл законов не менялся.`);
          if (!(e instanceof ModelBudgetError)) throw e;
          partialModel = true;
          degraded.push('model-budget');
          console.error(pc.yellow(e.message));
        } finally {
          spentUsd = sharedModel?.spentUsd ?? 0;
          spentTokens = sharedModel?.spentTokens ?? 0;
          costKnown = sharedModel?.costKnown ?? false;
          warnings = [...(sharedModel?.warnings ?? [])];
          for (const w of warnings) console.error(pc.yellow(`Предупреждение: ${w}`));
        }
      }

      const accepted = () => (laws?.laws ?? []).filter((l) => l.status === 'accepted').length;
      const drafts = () => (laws?.laws ?? []).filter((l) => l.status === 'draft').length;
      if (!partialModel) {
        if (!o.replay && (generated || accepted() === 0) && drafts() > 0 && process.stdin.isTTY && process.stderr.isTTY) {
          await waitEnter(file);
          laws = await readLaws(file, area);
        }
        if (accepted() === 0) {
          console.error(drafts() > 0 ? `Законы ждут проверки: ${file}` : `Нет законов для проверки: модель ничего не предложила (или все законы отклонены): ${file}`);
          if (failOn) console.error(pc.red('--fail-on задан, но проверки багов не было: нет принятых законов (код 4).'));
          process.exitCode = 4;
          return;
        }
        if (drafts() > 0) console.error(`Черновиков в файле: ${drafts()}; в работу идут только принятые законы.`);
      }

      if (!o.lawsOnly && !partialModel && accepted() > 0) {
        console.error(pc.yellow('Только тестовый стенд: проигрыватель нажимает кнопки и меняет данные. Не запускайте на проде.'));
        workDir = await mkdtemp(join(tmpdir(), 'greenproof-explore-'));
        mapping = true;
        const common = {
          dir,
          area,
          areaCfg,
          cfg,
          config,
          baseUrl: url,
          laws: laws!.laws,
          secrets,
          signal: ac.signal,
          workDir,
          ...(proxyPort !== undefined ? { proxyPort } : {}),
          ...(egressProxy ? { egressProxy } : {}),
          onProgress: (line: string) => console.error(line),
        };
        let oracleReport: OracleReport | undefined;
        try {
          if (o.replay) {
            oracleReport = await runReplay(common).catch((e: unknown) => {
              // как у обхода без --replay: сбой браузера или стенда — ошибка окружения (код 2) с подсказкой, а не падение
              if (killedBy || e instanceof LoginError || e instanceof ReplayError || e instanceof ResetError) throw e;
              throw new UserError(`Не удалось повторить истории области ${area}: ${String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300)}. Если не установлен браузер: npx playwright install chromium`);
            });
          } else {
            const mode = process.env.GREENPROOF_MODEL_MODE || undefined;
            if (mode !== undefined && mode !== 'replay' && mode !== 'record') throw new UserError(`Неизвестный GREENPROOF_MODEL_MODE "${mode}": допустимо replay или record`);
            if (mode && !process.env.GREENPROOF_MODEL_CASSETTE) throw new UserError('GREENPROOF_MODEL_CASSETTE не задан для режима кассеты');
            const model = modelClient();
            const ctx = await collectContext({ dir, area, areaCfg, walk: walk!, ...(cfg.login ? { login: cfg.login } : {}) });
            oracleReport = await runExplore({ ...common, model, walk: walk!, context: ctx });
          }
        } catch (e) {
          if (killedBy) {
            console.error('Прервано');
            process.exitCode = killedBy === 'SIGINT' ? 130 : 143;
            return;
          }
          if (e instanceof ModelAuthError) throw new UserError(e.message);
          if (e instanceof ReplayError || e instanceof ResetError) throw new UserError(e.message);
          if (e instanceof ModelRefusalError || e instanceof ModelOutputError) throw new Error(`Модель: ${e.message}`);
          throw e;
        } finally {
          mapping = false;
        }
        if (killedBy) {
          console.error('Прервано');
          process.exitCode = killedBy === 'SIGINT' ? 130 : 143;
          return;
        }
        const out = await writeOracleReport(resolve(o.out), oracleReport);
        console.log(o.json ? JSON.stringify(oracleReport, null, 2) : oracleSummary(oracleReport, out.html));
        if (failOn && failOnHit(oracleReport, failOn)) process.exitCode = 5;
        return;
      }

      let map: { report: Awaited<ReturnType<typeof runLawMap>>['report']; rows: LawMapRow[] } | null = null;
      if (!partialModel && accepted() > 0) {
        workDir = await mkdtemp(join(tmpdir(), 'greenproof-explore-'));
        mapping = true;
        try {
          map = await runLawMap({
            dir,
            config,
            laws: laws!.laws,
            area,
            walk: walk!,
            workDir,
            signal: ac.signal,
            ...(proxyPort !== undefined ? { proxyPort } : {}),
            ...(egressProxy ? { egressProxy } : {}),
          });
        } catch (e) {
          if (!killedBy) throw e;
        } finally {
          mapping = false;
        }
      }
      if (killedBy) {
        console.error('Прервано');
        process.exitCode = killedBy === 'SIGINT' ? 130 : 143;
        return;
      }

      if (truncated.length > 0) degraded.push('context-truncated');
      const finishedAt = new Date();
      const report: ExploreReport = {
        schemaVersion: 1,
        kind: 'laws',
        area,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        model: { id: cfg.model.id ?? '', spentUsd, budgetUsd: cfg.budget.model_usd, called: modelCalled, costKnown, spentTokens, budgetTokens: cfg.budget.model_tokens, warnings },
        partial: partialModel || (map?.report.partial ?? false),
        degraded,
        laws: laws?.laws ?? [],
        dropped,
        droppedObserves,
        map: map ? map.rows : null,
        sensitivity: map
          ? { status: map.report.sensitivity.status as 'available' | 'unavailable', ...(map.report.sensitivity.reason !== undefined ? { reason: map.report.sensitivity.reason } : {}) }
          : { status: 'unavailable', reason: 'карта не строилась' },
        context: { truncated },
      };
      const out = await writeExploreReport(resolve(o.out), report);
      console.log(o.json ? JSON.stringify(report, null, 2) : exploreSummary(report, out.html, false));
      if (failOn) {
        // отчёта по багам нет (бюджет модели кончился на законах): CI не должен пройти молча
        console.error(pc.red('--fail-on задан, но проверки багов не было: бюджет модели исчерпан до оракула.'));
        process.exitCode = 2;
      }
    } catch (e) {
      if (e instanceof LoginError) throw new UserError(e.message);
      if (e instanceof ExploreInterrupted) {
        process.exitCode = e.signal === 'SIGINT' ? 130 : 143;
        return;
      }
      throw e;
    } finally {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      if (workDir) await rm(workDir, { recursive: true, force: true });
    }
  });

program
  .command('report')
  .argument('<report.json>', 'JSON отчёта')
  .option('--out <dir>', 'куда писать HTML', 'greenproof-report')
  .action(async (file: string, o: { out: string }) => {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(file, 'utf8'));
    } catch (e) {
      throw new UserError(`Не удалось прочитать ${file}: ${(e as Error).message}`);
    }
    const res = ReportSchema.safeParse(raw);
    if (!res.success) throw new UserError(`${file}: не похож на отчёт greenproof (${res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')})`);
    const out = await writeReport(resolve(o.out), res.data);
    console.log(`Отчёт: ${out.html}`);
  });

program.parseAsync().catch((e: unknown) => {
  if (e instanceof UploadError) {
    console.error(e.message);
    process.exit(3);
  }
  if (e instanceof UserError || e instanceof ConfigError) {
    console.error(e.message);
    process.exit(2);
  }
  console.error(pc.red('Внутренняя ошибка:'), e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
