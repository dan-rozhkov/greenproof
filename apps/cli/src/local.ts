import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { ProxyAgent } from 'undici';
import type { WalkOptions } from '@greenproof/explore';
import { checkStand, isLoopbackUrl, killAllActive, proxyAppOptions, type GreenproofConfig, type Report, type StandCheck, type loadConfig } from '@greenproof/engine';

/** Ошибка конфигурации или использования: код выхода 2. */
export class UserError extends Error {}

/** git без shell; ошибка — код возврата и stderr. */
export function git(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res) => {
    execFile('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      res({ code, stdout, stderr });
    });
  });
}

/** Файлы PR и доступ к текстам базового коммита (`git show <ref>:<path>`). */
export async function gitBase(dir: string, ref: string): Promise<{ changed: string[]; show(path: string, rel?: boolean): Promise<string | null> }> {
  if (ref.startsWith('-')) throw new UserError(`--base-ref: недопустимое значение "${ref}"`);
  const v = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir);
  if (v.code !== 0) throw new UserError(`--base-ref: не найден коммит "${ref}". В CI нужен полный клон (fetch-depth: 0).`);
  const d = await git(['diff', '--name-only', '-z', '--diff-filter=d', `${ref}...HEAD`], dir);
  if (d.code !== 0) throw new UserError(`git diff ${ref}...HEAD не удался: ${d.stderr.trim().slice(0, 300)}. В CI нужен полный клон (fetch-depth: 0).`);
  return {
    changed: d.stdout.split('\0').filter((x) => x !== ''),
    async show(path, rel = false) {
      const r = await git(['show', `${ref}:${rel ? './' : ''}${path}`], dir);
      return r.code === 0 ? r.stdout : null;
    },
  };
}

const NO_BASE = '--changed: не найдена основная ветка (origin/HEAD, main, master). Укажите --base-ref';

/** Основная ветка для --changed: origin/HEAD, затем main, затем master (первая, где есть коммит). */
export async function defaultBaseRef(dir: string): Promise<string> {
  for (const ref of ['origin/HEAD', 'main', 'master']) {
    if ((await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir)).code === 0) return ref;
  }
  throw new UserError(NO_BASE);
}

/**
 * Файлы, изменённые относительно базы: закоммиченные в ветке, незакоммиченные и новые неотслеживаемые.
 * Пути `diff` — от корня репозитория, `ls-files --others` — от dir: смешение возможно, только если набор лежит не в корне репо.
 */
export async function changedTestFiles(dir: string, base: string): Promise<string[]> {
  const runs = await Promise.all([
    git(['diff', '--name-only', '-z', '--diff-filter=d', `${base}...HEAD`], dir),
    git(['diff', '--name-only', '-z', '--diff-filter=d', 'HEAD'], dir),
    git(['ls-files', '-z', '--others', '--exclude-standard'], dir),
  ]);
  const bad = runs.find((r) => r.code !== 0);
  if (bad) throw new UserError(`--changed: git не отработал: ${bad.stderr.trim().slice(0, 300)}`);
  return [...new Set(runs.flatMap((r) => r.stdout.split('\0')).filter((x) => x !== ''))];
}

/** Открывать ли отчёт: только человеку в терминале, не в CI и не при --json. */
export function shouldOpenReport(o: { isTTY: boolean; noOpen: boolean; json: boolean; ci: string | undefined }): boolean {
  return o.isTTY && !o.noOpen && !o.json && !o.ci;
}

/** Открывает файл в браузере по умолчанию; сбой открытия не ломает прогон. */
export function openReport(path: string): void {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [path]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', path]] : ['xdg-open', [path]];
  try {
    const child = spawn(cmd!, args as string[], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // нет xdg-open и т. п.: отчёт лежит на диске, путь уже напечатан
  }
}

/** Строки локальной сводки: шапка, подсказки по типичным проблемам локального прогона и следующий шаг. */
export function localSummaryLines(r: Report): string[] {
  if (!r.local) return [];
  const lines: string[] = [];
  const green = r.tests.filter((t) => t.baseline === 'passed');
  if (green.length > 0 && green.filter((t) => t.reason === 'no-traffic-through-proxy').length / green.length > 0.5) {
    lines.push('Большая часть трафика прошла мимо прокси — запустите greenproof check');
  }
  const seen = r.app_origins_seen?.length ? r.app_origins_seen.join(', ') : 'не определены';
  lines.push(`Локальный прогон, dev-сервер ${r.config.base_url}; адреса приложения: ${seen}`);
  const retried = r.tests.filter((t) => t.reason === 'passed-on-retry').length;
  if (retried > 0) lines.push(`${retried} тестов упали в baseline и прошли при повторе — вероятно, холодный dev-сервер`);
  if (r.degraded.includes('loopback-third-party')) {
    const hosts = r.loopback_third_party_hosts ?? [];
    lines.push(`тесты ходят на ${hosts.join(', ') || 'другие локальные адреса'}, но они не в app.origins — поломки туда не идут`);
  }
  const nothing = r.tests.filter((t) => t.verdict === 'catches_nothing').length;
  lines.push(nothing > 0 ? `Дальше: откройте отчёт: ${nothing} тестов ничего не ловят` : 'Дальше: greenproof explore');
  return lines;
}

export interface StopHandlers {
  /** Первый SIGINT/SIGTERM: остановиться после текущей проверки. */
  stop: AbortSignal;
  /** Второй сигнал: прервать сразу (как раньше), отчёта не будет. */
  hard: AbortSignal;
  /** Какой сигнал пришёл первым. */
  signalled(): NodeJS.Signals | undefined;
  /** Отчёт готов: мягкой остановки больше нет, первый сигнал сразу жёсткий (прерывает загрузку и т. п.). */
  escalate(): void;
  dispose(): void;
}

/** Мягкая остановка (SIGINT → частичный отчёт) — только интерактивному прогону: терминал или локальный dev-сервер; иначе первый сигнал жёсткий, как до режима local. */
export function softStopAllowed(o: { isTTY: boolean; baseUrl: string }): boolean {
  return o.isTTY || isLoopbackUrl(o.baseUrl);
}

/**
 * Первый сигнал — мягкая остановка, второй — жёсткая, третий — немедленный выход (код 130/143).
 * SIGTERM и не-интерактивный прогон (`soft: false`) — сразу жёсткая остановка. До конца baseline движок трактует `stop` как `hard`.
 */
export function installStopHandlers(opts: { onForceExit?: () => void; soft?: boolean } = {}): StopHandlers {
  const soft = opts.soft ?? true;
  const stop = new AbortController();
  const hard = new AbortController();
  let first: NodeJS.Signals | undefined;
  let count = 0;
  let escalated = false;
  const onSignal = (sig: NodeJS.Signals) => {
    count++;
    // SIGTERM всегда жёсткий (так его ждут оркестраторы и CI); SIGINT — только при soft
    if ((escalated || !soft || sig === 'SIGTERM') && count === 1) {
      first = sig;
      hard.abort();
    } else if (count === 1) {
      first = sig;
      console.error('Останавливаюсь после текущей проверки, пишу частичный отчёт. Ещё раз Ctrl-C — выйти сразу');
      stop.abort();
    } else if (count === 2) {
      hard.abort();
    } else {
      killAllActive();
      opts.onForceExit?.();
      process.exit(first === 'SIGTERM' ? 143 : 130);
    }
  };
  const onInt = () => onSignal('SIGINT');
  const onTerm = () => onSignal('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  return {
    stop: stop.signal,
    hard: hard.signal,
    signalled: () => first,
    escalate() { escalated = true; },
    dispose() {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
    },
  };
}

const LONG_MS = 10 * 60_000;

/** Печатает оценку; на TTY при долгой серии без --yes ждёт Enter (Ctrl-C на паузе — мягкая остановка). */
export async function confirmEstimate(
  e: { pairs: number; perPairMs: number; totalMs: number },
  opts: { yes: boolean },
): Promise<void> {
  const minutes = Math.max(e.pairs > 0 ? 1 : 0, Math.round(e.totalMs / 60_000));
  console.error(`Оценка: ${e.pairs} проверок, ~${minutes} мин`);
  if (opts.yes || e.totalMs <= LONG_MS || !process.stdin.isTTY) return;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const ac = new AbortController();
  let interrupted = false;
  rl.on('SIGINT', () => { interrupted = true; ac.abort(); });
  try {
    await rl.question('Это надолго. Enter — продолжить, Ctrl-C — остановиться и записать отчёт\n', { signal: ac.signal });
  } catch (err) {
    if (!interrupted) throw err;
  } finally {
    rl.close();
  }
  // на паузе Ctrl-C приходит в readline, а не процессу: передаём его обработчикам как обычный сигнал
  if (interrupted) process.kill(process.pid, 'SIGINT');
}

/**
 * Код выхода после сигнала. 130/143 — если прогон оборван без отчёта (`report` не задан), жёсткий сигнал (`hardAborted`: всегда) или отчёт частичный
 * по остановке пользователя; иначе (сигнал пришёл, но отчёт полный) — undefined: завершаем как обычно.
 */
export function stopExitCode(sig: NodeJS.Signals | undefined, report?: { partial_reason?: string }, hardAborted = false): number | undefined {
  if (sig === undefined) return undefined;
  if (!hardAborted && report !== undefined && report.partial_reason !== 'stopped_by_user') return undefined;
  return sig === 'SIGTERM' ? 143 : 130;
}

/** Достижимость и (если задан app.expect) подлинность стенда; egress-прокси подставляется диспетчером. */
export async function probeStand(config: Awaited<ReturnType<typeof loadConfig>>, proxy?: string, standAuth?: { header: string; value: string }): Promise<StandCheck> {
  const agent = proxy ? new ProxyAgent({ uri: proxy, requestTls: { rejectUnauthorized: !config.app.insecure_tls }, proxyTls: {} }) : undefined;
  try {
    return await checkStand(config, { ...(agent ? { dispatcher: agent } : {}), ...(standAuth ? { standAuth } : {}) });
  } finally {
    void agent?.close();
  }
}

/** Бросает UserError (код 2), если стенд недоступен, не тот или отвергает сертификат; тексты те же, что у `run`. */
export async function assertStandReachable(
  config: Awaited<ReturnType<typeof loadConfig>>,
  safeUrl: string,
  proxy?: string,
  standAuth?: { header: string; value: string },
): Promise<void> {
  const probe = await probeStand(config, proxy, standAuth);
  if (probe.ok) return;
  if (probe.code === 'stand_mismatch') throw new UserError(probe.message);
  if (probe.tls !== undefined) throw new UserError(`Сертификат стенда не принят: ${probe.tls}. Если это тестовый стенд, добавьте --insecure-tls`);
  throw new UserError(`Стенд недоступен: ${safeUrl}. Укажите доступный base_url или запустите агента в CI (модель B)`);
}

/** Опции обхода области для `explore`: вызов `walkArea` из CLI собирает их здесь, чтобы адреса API приложения не терялись. */
export function exploreWalkOptions(
  config: Pick<GreenproofConfig, 'app' | 'env' | 'run'>,
  a: Pick<WalkOptions, 'dir' | 'entry' | 'forbid' | 'secrets'> & { baseUrl: string; login?: WalkOptions['login']; egressProxy?: string },
): WalkOptions {
  return {
    dir: a.dir,
    baseUrl: a.baseUrl,
    entry: a.entry,
    ...(a.login ? { login: a.login } : {}),
    forbid: a.forbid,
    secrets: a.secrets,
    env: config.env,
    insecureTls: config.app.insecure_tls,
    ...(config.run.inherit_env ? { inheritEnv: true } : {}),
    // ответы API на втором loopback-порту (или из app.origins) тоже попадают в наблюдения; хостед — пусто
    app: proxyAppOptions(config.app.origins),
    timeoutMs: 60_000,
    ...(a.egressProxy ? { egressProxy: a.egressProxy } : {}),
  };
}
