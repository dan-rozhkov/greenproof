#!/usr/bin/env node
import { rmSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
  loadConfig,
  parseStandTarget,
  uniqueCorruptionIds,
  killAllActive,
  runSensitivity,
  safeBaseUrl,
  writeReport,
  type Report,
  type StandCheck,
} from '@greenproof/engine';

/** Ошибка конфигурации или стенда: код выхода 2. */
class UserError extends Error {}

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

const MODES = ['base_url', 'system', 'both'] as const;

/** Достижимость и (если задан app.expect) подлинность стенда; egress-прокси подставляется диспетчером. */
async function probeStand(config: Awaited<ReturnType<typeof loadConfig>>, proxy?: string): Promise<StandCheck> {
  const agent = proxy ? new ProxyAgent({ uri: proxy, requestTls: { rejectUnauthorized: !config.app.insecure_tls }, proxyTls: {} }) : undefined;
  try {
    return await checkStand(config, agent ? { dispatcher: agent } : {});
  } finally {
    void agent?.close();
  }
}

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
  lines.push(`Отчёт: ${htmlPath}`);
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
  .option('--upload', 'загрузить отчёт в API (GREENPROOF_API_URL, GREENPROOF_TOKEN) и напечатать ссылку')
  .option('--json', 'печатать JSON отчёта вместо сводки')
  .action(async (dirArg: string, o: { out: string; baseUrl?: string; mode?: string; catalog?: string; insecureTls?: boolean; keepWork?: boolean; upload?: boolean; json?: boolean }) => {
    const egressProxy = egressProxyEnv();
    const upload = o.upload ? uploadEnv() : undefined;
    const dir = resolve(dirArg);
    if (o.mode !== undefined && !(MODES as readonly string[]).includes(o.mode)) {
      throw new UserError(`--mode: ожидается ${MODES.join('|')}, получено "${o.mode}"`);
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
    const probe = await probeStand(config, egressProxy);
    if (!probe.ok) {
      if (probe.code === 'stand_mismatch') throw new UserError(probe.message);
      if (probe.tls !== undefined) {
        throw new UserError(`Сертификат стенда не принят: ${probe.tls}. Если это тестовый стенд, добавьте --insecure-tls`);
      }
      throw new UserError(`Стенд недоступен: ${safeBaseUrl(url)}. Укажите доступный base_url или запустите агента в CI (модель B)`);
    }
    const proxyPort = parsePort(process.env.GREENPROOF_PROXY_PORT);
    const workDir = await mkdtemp(join(tmpdir(), 'greenproof-run-'));
    const ac = new AbortController();
    let killedBy: NodeJS.Signals | undefined;
    const onSignal = (sig: NodeJS.Signals) => {
      if (killedBy) {
        killAllActive();
        if (!o.keepWork) rmSync(workDir, { recursive: true, force: true });
        process.exit(sig === 'SIGINT' ? 130 : 143);
      }
      killedBy = sig;
      ac.abort();
    };
    const onInt = () => onSignal('SIGINT');
    const onTerm = () => onSignal('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    try {
      const report = await runSensitivity({ dir, config, workDir, signal: ac.signal, ...(proxyPort !== undefined ? { proxyPort } : {}), ...(egressProxy ? { egressProxy } : {}) });
      const out = await writeReport(resolve(o.out), report);
      console.log(o.json ? JSON.stringify(report, null, 2) : summary(report, out.html));
      if (upload && !killedBy) {
        const url = await uploadReport(upload, report, ac.signal, egressProxy);
        // с --json stdout остаётся чистым JSON
        (o.json ? console.error : console.log)(`Ссылка на отчёт: ${url}`);
      }
    } catch (e) {
      if (!killedBy) throw e;
    } finally {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      if (o.keepWork) console.error(`Рабочий каталог: ${workDir}`);
      else await rm(workDir, { recursive: true, force: true });
    }
    if (killedBy) {
      console.error('Прервано');
      process.exit(killedBy === 'SIGINT' ? 130 : 143);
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
  if (e instanceof UserError) {
    console.error(e.message);
    process.exit(2);
  }
  console.error(pc.red('Внутренняя ошибка:'), e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
