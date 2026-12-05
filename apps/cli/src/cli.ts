#!/usr/bin/env node
import http from 'node:http';
import https from 'node:https';
import { rmSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Command } from 'commander';
import pc from 'picocolors';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  ReportSchema,
  corruptionRuleSchema,
  loadConfig,
  uniqueCorruptionIds,
  killAllActive,
  runSensitivity,
  safeBaseUrl,
  writeReport,
  type Report,
} from '@greenproof/engine';

/** Ошибка конфигурации или стенда: код выхода 2. */
class UserError extends Error {}

const MODES = ['base_url', 'system', 'both'] as const;

type Probe = { ok: true } | { ok: false; tls?: string };

/** Разбирает base_url для зондирования; битое percent-кодирование в userinfo — ошибка конфигурации. */
function probeTarget(raw: string): { url: URL; authorization?: string } {
  let u: URL;
  try {
    u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
    if (u.username || u.password) {
      const authorization = `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`;
      u.username = '';
      u.password = '';
      return { url: u, authorization };
    }
  } catch {
    throw new UserError('Некорректный base_url');
  }
  return { url: u };
}

const TLS_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|ERR_SSL|HOSTNAME_MISMATCH/;

function standAvailable(target: { url: URL; authorization?: string }, insecureTls: boolean): Promise<Probe> {
  return new Promise((resolve) => {
    const { url, authorization } = target;
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method: 'GET',
        headers: authorization ? { authorization } : {},
        timeout: 10_000,
        ...(url.protocol === 'https:' ? { rejectUnauthorized: !insecureTls } : {}),
      },
      (res) => {
        res.resume();
        res.destroy();
        resolve({ ok: true });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e: NodeJS.ErrnoException) => {
      const code = e.code ?? '';
      resolve(TLS_ERROR.test(code) ? { ok: false, tls: code } : { ok: false });
    });
    req.end();
  });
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
  .option('--json', 'печатать JSON отчёта вместо сводки')
  .action(async (dirArg: string, o: { out: string; baseUrl?: string; mode?: string; catalog?: string; insecureTls?: boolean; keepWork?: boolean; json?: boolean }) => {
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
    const probe = await standAvailable(probeTarget(url), config.app.insecure_tls);
    if (!probe.ok) {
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
      const report = await runSensitivity({ dir, config, workDir, signal: ac.signal, ...(proxyPort !== undefined ? { proxyPort } : {}) });
      const out = await writeReport(resolve(o.out), report);
      console.log(o.json ? JSON.stringify(report, null, 2) : summary(report, out.html));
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
  if (e instanceof UserError) {
    console.error(e.message);
    process.exit(2);
  }
  console.error(pc.red('Внутренняя ошибка:'), e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
