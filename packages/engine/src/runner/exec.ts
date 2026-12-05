import { spawn } from 'node:child_process';

export interface ExecResult { exitCode: number | null; timedOut: boolean; durationMs: number; output: string }

const OUTPUT_LIMIT = 200 * 1024;
const RAW_LIMIT = 4 * 1024 * 1024;

function mask(text: string, secrets: string[]): string {
  let out = text;
  for (const s of [...secrets].filter((x) => x !== '').sort((a, b) => b.length - a.length)) out = out.split(s).join('***');
  return out;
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
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; secrets: string[] },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let raw = '';
    let timedOut = false;
    let done = false;
    const onData = (b: Buffer) => {
      raw += b.toString('utf8');
      if (raw.length > RAW_LIMIT) raw = raw.slice(-RAW_LIMIT);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    const finish = (exitCode: number | null, extra = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (child.pid !== undefined) killGroup(child.pid, 'SIGKILL'); // добить потомков, оставшихся после выхода
      // маскируем до обрезки, чтобы секрет не мог оказаться разрезанным
      const output = mask(raw + extra, opts.secrets).slice(-OUTPUT_LIMIT);
      resolve({ exitCode, timedOut, durationMs: Date.now() - started, output });
    };

    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid === undefined) return;
      killGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => child.pid !== undefined && killGroup(child.pid, 'SIGKILL'), 5000);
    }, opts.timeoutMs);

    child.on('error', (e) => finish(null, `\n${e.message}`));
    child.on('close', (code) => finish(code));
  });
}
