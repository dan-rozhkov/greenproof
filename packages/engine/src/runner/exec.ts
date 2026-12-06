import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

// Раннер рассчитан только на POSIX (shell, группы процессов): контейнеры и CI-образ — Linux.
export interface ExecResult { exitCode: number | null; timedOut: boolean; durationMs: number; output: string }

const OUTPUT_LIMIT = 200 * 1024;
const RAW_LIMIT = 4 * 1024 * 1024;
const DRAIN_MS = 2000;
const KILL_GRACE_MS = 5000;
const MAX_TIMEOUT = 2147483647;
// Не отдаём клиентскому набору наши собственные секреты из process.env.
const BASE_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'CI', 'USER', 'SHELL'];

function mask(text: string, secrets: string[]): string {
  let out = text;
  for (const s of [...secrets].filter((x) => x !== '').sort((a, b) => b.length - a.length)) out = out.split(s).join('***');
  return out;
}

const active = new Set<number>();

/** Убивает все ещё работающие группы процессов, запущенные через execCommand. */
export function killAllActive(): void {
  for (const pid of active) killGroup(pid, 'SIGKILL');
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    /* группа уже завершилась */
  }
}

/** Запускает команду в shell в отдельной группе процессов; по таймауту убивает всё дерево. */
export function execCommand(
  cmd: string,
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; secrets: string[]; signal?: AbortSignal; inheritEnv?: boolean },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const env: Record<string, string> = {};
    // inheritEnv: локальный режим — клиентским командам нужно окружение разработчика (DATABASE_URL и т.п.);
    // opts.env применяется поверх, поэтому служебные ключи прокси остаются сильнее process.env
    if (opts.inheritEnv) {
      // наши служебные ключи (GREENPROOF_TOKEN, ключ LLM и др.) клиентским командам не отдаём
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('GREENPROOF_')) env[k] = v;
    } else {
      for (const k of BASE_ENV_KEYS) {
        const v = process.env[k];
        if (v !== undefined) env[k] = v;
      }
    }
    Object.assign(env, opts.env);
    const child = spawn(cmd, { cwd: opts.cwd, env, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let raw = '';
    let timedOut = false;
    let done = false;
    let exited = false;
    if (child.pid !== undefined) active.add(child.pid);
    let exitCode: number | null = null;
    const timers: NodeJS.Timeout[] = [];
    const push = (d: StringDecoder) => (b: Buffer) => {
      raw += d.write(b);
      if (raw.length > RAW_LIMIT) raw = raw.slice(-RAW_LIMIT);
    };
    const onAbort = () => {
      if (child.pid !== undefined) killGroup(child.pid, 'SIGKILL');
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', push(new StringDecoder('utf8')));
    child.stderr.on('data', push(new StringDecoder('utf8')));

    const finish = (code: number | null, extra = '') => {
      if (done) return;
      done = true;
      opts.signal?.removeEventListener('abort', onAbort);
      if (child.pid !== undefined) active.delete(child.pid);
      timers.forEach(clearTimeout);
      if (child.pid !== undefined) killGroup(child.pid, 'SIGKILL'); // добить потомков, оставшихся после выхода
      // маскируем с запасом по длине секрета: обрезок на границе остаётся в запасе и отбрасывается
      const margin = Math.max(0, ...opts.secrets.map((s) => s.length));
      const tail = (raw + extra).slice(-(OUTPUT_LIMIT + margin));
      const output = mask(tail, opts.secrets).slice(-OUTPUT_LIMIT);
      resolve({ exitCode: code, timedOut, durationMs: Date.now() - started, output });
    };

    timers.push(
      setTimeout(() => {
        if (exited || done) return; // процесс уже вышел: таймаут не наш
        timedOut = true;
        if (child.pid === undefined) return;
        killGroup(child.pid, 'SIGTERM');
        timers.push(setTimeout(() => child.pid !== undefined && killGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS));
        timers.push(setTimeout(() => finish(exitCode), KILL_GRACE_MS + DRAIN_MS)); // жёсткий запасной выход
      }, Math.min(opts.timeoutMs, MAX_TIMEOUT)),
    );

    child.on('error', (e) => finish(null, `\n${e.message}`));
    child.on('exit', (code) => {
      exitCode = code;
      exited = true;
      timers.push(setTimeout(() => finish(code), DRAIN_MS)); // фоновые процессы могут держать пайпы
    });
    child.on('close', (code) => finish(code));
  });
}
