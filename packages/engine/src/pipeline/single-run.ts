import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { ConfigError, type GreenproofConfig } from '../config.js';
import type { RequestLogEntry, GreenproofProxy } from '../proxy/proxy.js';
import type { CorruptionRule } from '../corruptions/schema.js';
import { parseJunit } from '../junit.js';
import type { TestCase, TestId } from '../ids.js';
import { execCommand } from '../runner/exec.js';
import { buildEnv } from '../runner/env.js';
import { WRAPPER_DIR, WRAPPER_FILE, findUserConfig, rewritePlaywrightCommand, writePlaywrightWrapper } from '../runner/playwright-wrap.js';

/** run.reset упал или не уложился в reset_timeout_sec: прогон после него не имеет смысла. */
export class ResetFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResetFailedError';
  }
}

export const WHOLE_SUITE_ID = 'suite::(whole suite)';

export interface RunCtx {
  dir: string;
  cfg: GreenproofConfig;
  secretValues: string[];
  signal?: AbortSignal;
  /** Путь к обёртке конфига Playwright (режим browser), создаётся один раз на прогон. */
  wrapper?: string;
}

export interface RunOutcome {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  output: string;
  log: RequestLogEntry[];
  /** undefined — junit не найден или не разобрался. */
  tests?: TestCase[];
}

/**
 * Файлы по шаблону run.junit: `*` только в имени файла (один каталог, без рекурсии). Без `*` — сам путь.
 * Только обычные файлы, и никогда обёртка `.greenproof/playwright.config.ts` (шаблон мог совпасть с ней).
 */
export async function junitFiles(path: string, dir: string): Promise<string[]> {
  const wrapper = resolve(dir, WRAPPER_DIR, WRAPPER_FILE);
  const name = basename(path);
  let candidates: string[];
  if (!name.includes('*')) candidates = [path];
  else {
    const re = new RegExp(`^${name.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    try {
      candidates = (await readdir(dirname(path))).filter((f) => re.test(f)).sort().map((f) => join(dirname(path), f));
    } catch {
      return [];
    }
  }
  const out: string[] = [];
  for (const f of candidates) {
    if (resolve(f) === wrapper) continue;
    try {
      if ((await stat(f)).isFile()) out.push(f);
    } catch {
      /* файла нет */
    }
  }
  return out;
}

function isWrapperPath(p: string): boolean {
  return p.replace(/^\.\//, '').replace(/\\/g, '/') === `${WRAPPER_DIR}/${WRAPPER_FILE}`;
}

/** Режим browser: подменяет конфиг Playwright обёрткой с прокси (обёртка пишется один раз на прогон). */
export async function browserCommand(ctx: RunCtx, command: string): Promise<string> {
  const probe = rewritePlaywrightCommand(command, '');
  // `--config .greenproof/playwright.config.ts` (его пишет greenproof init) — это сама обёртка, а не конфиг клиента
  const explicit = probe.userConfig && !isWrapperPath(probe.userConfig) ? probe.userConfig : undefined;
  const userConfig = explicit ?? findUserConfig(ctx.dir);
  if (!userConfig) throw new ConfigError('режим proxy.mode: browser: не найден playwright.config.* (укажите --config в run.command)');
  // один конфиг клиента на прогон: обёртка кэшируется в RunCtx
  ctx.wrapper ??= await writePlaywrightWrapper(ctx.dir, userConfig);
  return rewritePlaywrightCommand(command, ctx.wrapper).command;
}

export async function runCommand(
  ctx: RunCtx,
  proxy: GreenproofProxy,
  command: string,
  rule: CorruptionRule | null,
): Promise<RunOutcome> {
  if (ctx.signal?.aborted) throw new Error('aborted');
  const junit = ctx.cfg.run.junit ? resolve(ctx.dir, ctx.cfg.run.junit) : undefined;
  if (junit) for (const f of await junitFiles(junit, ctx.dir)) await rm(f, { force: true });
  // reset идёт как есть (без подмены команды), до основной команды; его время входит в durationMs и бюджет
  let resetMs = 0;
  if (ctx.cfg.run.reset) {
    const r = await execCommand(ctx.cfg.run.reset, {
      cwd: ctx.dir,
      env: buildEnv(ctx.cfg, proxy, {}),
      timeoutMs: ctx.cfg.run.reset_timeout_sec * 1000,
      secrets: ctx.secretValues,
      inheritEnv: ctx.cfg.run.inherit_env,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    resetMs = r.durationMs;
    if (ctx.signal?.aborted) throw new Error('aborted');
    if (r.timedOut || r.exitCode !== 0) {
      throw new ResetFailedError(r.timedOut ? 'run.reset: таймаут' : `run.reset: код выхода ${r.exitCode}`);
    }
  }
  if (ctx.cfg.proxy.mode === 'browser' && command.includes('playwright test')) command = await browserCommand(ctx, command);
  proxy.takeLog();
  proxy.setActive(rule);
  let res;
  try {
    if (ctx.signal?.aborted) throw new Error('aborted');
    res = await execCommand(command, {
      cwd: ctx.dir,
      env: buildEnv(ctx.cfg, proxy, {}),
      timeoutMs: ctx.cfg.run.timeout_minutes * 60_000,
      secrets: ctx.secretValues,
      inheritEnv: ctx.cfg.run.inherit_env,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
  } finally {
    // дожидаемся запросов, ещё идущих после завершения процесса, чтобы они не попали в следующий прогон
    await proxy.idle(2000);
    proxy.setActive(null);
  }
  const log = proxy.takeLog();
  let tests: TestCase[] | undefined;
  if (junit) {
    try {
      const files = await junitFiles(junit, ctx.dir);
      const all: TestCase[] = [];
      for (const f of files) all.push(...parseJunit(await readFile(f, 'utf8'), { root: ctx.dir }));
      tests = files.length > 0 ? all : undefined;
    } catch {
      tests = undefined;
    }
  }
  const out: RunOutcome = { ...res, durationMs: res.durationMs + resetMs, log };
  if (tests) out.tests = tests;
  return out;
}

export type TargetState = { state: 'passed' | 'failed' | 'absent'; failureMessage?: string };

/** Результат только целевого теста (grep мог выбрать лишние тесты-суффиксы). */
export function targetResult(o: RunOutcome, id: TestId): TargetState {
  if (id === WHOLE_SUITE_ID || !o.tests) return { state: o.timedOut || o.exitCode !== 0 ? 'failed' : 'passed' };
  const t = o.tests.find((x) => x.id === id);
  if (!t || t.status === 'skipped') return { state: 'absent' };
  if (t.status === 'failed') return { state: 'failed', ...(t.failureMessage ? { failureMessage: t.failureMessage } : {}) };
  return { state: 'passed' };
}
