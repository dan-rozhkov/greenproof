import { join } from 'node:path';
import type { GreenproofConfig } from '../config.js';
import { deriveCatalog } from '../corruptions/derive.js';
import { normalizeUrlPath } from '../corruptions/match.js';
import { normalizePath, testId } from '../ids.js';
import { hostKey } from '../local.js';
import { startProxy, type GreenproofProxy, type RequestLogEntry } from '../proxy/proxy.js';
import { buildEnv } from '../runner/env.js';
import { execCommand, killAllActive } from '../runner/exec.js';
import { defaultSingleTemplate } from '../runner/single.js';
import { singleCommandFor } from './series.js';
import { ResetFailedError, browserCommand, runCommand, targetResult, type RunCtx } from './single-run.js';

export interface ProbeOptions {
  dir: string;
  config: GreenproofConfig;
  workDir: string;
  /** Файл теста: проверяем его первый тест (иначе — первый тест набора). */
  test?: string;
  signal?: AbortSignal;
  proxyPort?: number;
  egressProxy?: string;
  standAuth?: { header: string; value: string };
}

export interface ProbeResult {
  command: string;
  test?: { id: string; status: 'passed' | 'failed' | 'absent'; durationMs: number };
  hosts: Array<{ host: string; requests: number; json: number; app: boolean }>;
  rules: number;
  paths: number;
  testsTotal?: number;
  /** Итог основной команды: нужен, чтобы упавшую команду не выдать за «трафик мимо прокси». */
  run: { exitCode: number | null; timedOut: boolean; outputTail: string };
}

/** Ошибка использования (например, `--test` указывает на несуществующий файл): CLI превращает её в код 2. */
export class ProbeUsageError extends Error {}

interface ListedTest { id: string; file: string; name: string }

/** Тесты из `playwright test --list --reporter=json`: suites → specs; имя — describe-цепочка и заголовок через ' › '. */
export function parsePlaywrightList(json: string, root: string): ListedTest[] {
  const start = json.indexOf('{');
  const data = JSON.parse(start >= 0 ? json.slice(start) : json) as { suites?: unknown[] };
  const out: ListedTest[] = [];
  const walk = (suite: any, titles: string[], top: boolean) => {
    const chain = top ? titles : [...titles, suite.title];
    for (const spec of suite.specs ?? []) {
      const file = normalizePath(spec.file ?? suite.file ?? '', root);
      const name = [...chain, spec.title].join(' › ');
      out.push({ id: testId(file, name), file, name });
    }
    for (const s of suite.suites ?? []) walk(s, chain, false);
  };
  for (const s of data.suites ?? []) walk(s, [], true);
  const seen = new Set<string>();
  return out.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true))).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Команда списка тестов: без репортёров клиента, с JSON-репортёром. */
function listCommand(command: string): string {
  const bare = command.replace(/(?<=^|\s)--reporter(?:=|\s+)\S+/g, '').replace(/\s+/g, ' ').trim();
  return `${bare} --list --reporter=json`;
}

/**
 * Пробный прогон одного теста (или всей команды) без поломок: показывает, какие хосты прошли через прокси,
 * какие из них приложение, и сколько правил вывелось.
 */
export async function runProbe(opts: ProbeOptions): Promise<ProbeResult> {
  const cfg = opts.config;
  const secretValues = Object.entries(process.env)
    .filter(([k, v]) => k.startsWith('GREENPROOF_SECRET_') && v)
    .map(([, v]) => v!);
  if (opts.signal?.aborted) throw new Error('aborted');
  const onAbort = () => killAllActive();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  let proxy: GreenproofProxy | undefined;
  try {
    proxy = await startProxy({
      upstream: cfg.app.base_url,
      caDir: join(opts.workDir, 'ca'),
      ...(cfg.app.insecure_tls ? { insecureUpstream: true } : {}),
      ...(opts.proxyPort !== undefined ? { port: opts.proxyPort } : {}),
      ...(opts.egressProxy ? { egressProxy: opts.egressProxy } : {}),
      ...(opts.standAuth ? { standAuth: opts.standAuth } : {}),
      ...(Array.isArray(cfg.app.origins) && cfg.app.origins.length > 0 ? { appOrigins: cfg.app.origins } : {}),
      ...(cfg.app.origins === 'auto' ? { loopbackIsApp: true } : {}),
    });
    const ctx: RunCtx = { dir: opts.dir, cfg, secretValues, ...(opts.signal ? { signal: opts.signal } : {}) };

    let command = cfg.run.command;
    let target: ListedTest | undefined;
    let testsTotal: number | undefined;
    if (command.includes('playwright test')) {
      let list = listCommand(command);
      if (cfg.proxy.mode === 'browser') {
        try {
          list = await browserCommand(ctx, list);
        } catch (e) {
          throw new ProbeUsageError((e as Error).message);
        }
      }
      const r = await execCommand(list, {
        cwd: opts.dir,
        env: buildEnv(cfg, proxy, {}),
        timeoutMs: cfg.run.timeout_minutes * 60_000,
        secrets: secretValues,
        inheritEnv: cfg.run.inherit_env,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      let tests: ListedTest[];
      try {
        tests = parsePlaywrightList(r.output, opts.dir);
      } catch {
        throw new ProbeUsageError(`не удалось получить список тестов Playwright (код ${r.exitCode}): ${r.output.slice(-300)}`);
      }
      testsTotal = tests.length;
      if (opts.test !== undefined) {
        const want = normalizePath(opts.test, opts.dir);
        target = tests.find((t) => t.file === want || want.endsWith(`/${t.file}`) || t.file.endsWith(`/${want}`));
        if (!target) throw new ProbeUsageError(`--test: в файле ${opts.test} не найдено тестов`);
      } else {
        target = tests[0];
      }
      if (target) {
        const single = cfg.run.single ?? defaultSingleTemplate(cfg.run.command);
        command = singleCommandFor(ctx, single, target) ?? cfg.run.command;
        if (single === undefined) target = undefined;
      }
    }

    let o;
    try {
      o = await runCommand(ctx, proxy, command, null);
    } catch (e) {
      if (e instanceof ResetFailedError) throw new ProbeUsageError(`Команда run.reset упала или превысила reset_timeout_sec: ${e.message}`);
      if (e instanceof Error && e.message.startsWith('режим proxy.mode')) throw new ProbeUsageError(e.message);
      throw e;
    }
    const log: RequestLogEntry[] = o.log.filter((e) => !e.proxyGenerated);
    const byHost = new Map<string, { host: string; requests: number; json: number; app: boolean }>();
    for (const e of log) {
      const key = e.hostKey ?? e.host;
      const h = byHost.get(key) ?? { host: key, requests: 0, json: 0, app: !e.thirdParty };
      h.requests++;
      if ((e.contentType ?? '').toLowerCase().includes('json')) h.json++;
      byHost.set(key, h);
    }
    const app = log.filter((e) => !e.thirdParty);
    let primaryHost = '';
    try { primaryHost = hostKey(new URL(cfg.app.base_url)); } catch { /* base_url проверен загрузчиком конфига */ }
    const rules = cfg.corruptions ?? deriveCatalog(app, { maxPerArea: cfg.budget.max_corruptions_per_area, primaryHost });
    const paths = new Set(app.map((e) => `${e.method.toUpperCase()} ${e.hostKey ?? e.host} ${normalizeUrlPath(e.path)}`)).size;
    const result: ProbeResult = {
      command,
      hosts: [...byHost.values()].sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0)),
      rules: rules.length,
      paths,
      run: { exitCode: o.exitCode, timedOut: o.timedOut, outputTail: o.output.split('\n').filter((l) => l.trim() !== '').slice(-8).join('\n') },
    };
    if (target) {
      const tr = targetResult(o, target.id);
      result.test = { id: target.id, status: tr.state, durationMs: o.durationMs };
    }
    if (testsTotal !== undefined) result.testsTotal = testsTotal;
    return result;
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    await proxy?.stop();
  }
}
