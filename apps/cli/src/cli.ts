#!/usr/bin/env node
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
  runSensitivity,
  writeReport,
  type Report,
} from '@greenproof/engine';

/** Ошибка конфигурации или стенда: код выхода 2. */
class UserError extends Error {}

const MODES = ['base_url', 'system', 'both'] as const;

async function standAvailable(raw: string): Promise<boolean> {
  try {
    const u = new URL(raw);
    const headers: Record<string, string> = {};
    if (u.username || u.password) {
      headers.authorization = `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`;
      u.username = '';
      u.password = '';
    }
    await fetch(u, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    return true;
  } catch {
    return false;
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
  const res = z.array(corruptionRuleSchema).safeParse(list);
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
  const lines = [pc.bold(`greenproof: тестов — ${s.tests}`)];
  if (r.sensitivity.status === 'unavailable') {
    lines.push(pc.yellow(`Чувствительность недоступна: ${r.sensitivity.reason ?? 'причина не указана'}`));
  } else {
    lines.push(`${s.catchesNothing} тестов из ${s.tests} ничего не ловят`);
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
  .option('--keep-work', 'не удалять рабочий каталог')
  .option('--json', 'печатать JSON отчёта вместо сводки')
  .action(async (dirArg: string, o: { out: string; baseUrl?: string; mode?: string; catalog?: string; keepWork?: boolean; json?: boolean }) => {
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
    if (o.mode !== undefined) config.proxy.mode = o.mode as (typeof MODES)[number];
    if (o.catalog !== undefined) config.corruptions = await readCatalog(o.catalog);
    const url = config.app.base_url;
    if (!(await standAvailable(url))) {
      throw new UserError(`Стенд недоступен: ${url}. Укажите доступный base_url или запустите агента в CI (модель B)`);
    }
    const proxyPort = parsePort(process.env.GREENPROOF_PROXY_PORT);
    const workDir = await mkdtemp(join(tmpdir(), 'greenproof-run-'));
    try {
      const report = await runSensitivity({ dir, config, workDir, ...(proxyPort !== undefined ? { proxyPort } : {}) });
      const out = await writeReport(resolve(o.out), report);
      console.log(o.json ? JSON.stringify(report, null, 2) : summary(report, out.html));
    } finally {
      if (o.keepWork) console.error(`Рабочий каталог: ${workDir}`);
      else await rm(workDir, { recursive: true, force: true });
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
