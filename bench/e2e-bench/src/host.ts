// Хост одного случая e2e-bench: `host.mjs serve` из их клона, ожидание READY, оракул и остановка.
// Порты 18080/18081 и сокет /tmp/real-world-host.sock у `host.mjs` общие, поэтому попытки идут строго по одной.
import { spawn as nodeSpawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { join } from 'node:path';
import type { ManifestCase } from './source.ts';

export type Variant = 'buggy' | 'clean' | 'decoy';

/** Минимум от ChildProcess, нужный хосту; подменяется в тестах. */
export interface Proc {
  stdout: Readable | null;
  stderr: Readable | null;
  on(event: 'close', cb: (code: number | null) => void): unknown;
  on(event: 'error', cb: (e: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}
export type SpawnFn = (cmd: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }) => Proc;

const defaultSpawn: SpawnFn = (cmd, args, opts) => nodeSpawn(cmd, args, { cwd: opts.cwd, ...(opts.env ? { env: opts.env } : {}), stdio: ['ignore', 'pipe', 'pipe'] });

export const BOOT_TIMEOUT_MS = 900_000;
const TAIL_LINES = 30;

const realWorldDir = (root: string): string => join(root, 'apps/real-world');
const tailOf = (lines: string[]): string => lines.slice(-TAIL_LINES).join('\n');

/** Запускает команду до конца; возвращает код и весь вывод (stdout+stderr). Ошибка запуска — код -1. */
function run(spawn: SpawnFn, cmd: string, args: string[], cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    let out = '';
    let p: Proc;
    try {
      p = spawn(cmd, args, { cwd });
    } catch (e) {
      resolve({ code: -1, out: String((e as Error).message) });
      return;
    }
    p.stdout?.on('data', (d) => (out += d));
    p.stderr?.on('data', (d) => (out += d));
    p.on('error', (e) => resolve({ code: -1, out: out + e.message }));
    p.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

/** Остатки прошлой попытки: `host.mjs stop` (нет сокета — не ошибка) и контейнеры/сети с префиксом `e2e-`. */
async function cleanup(spawn: SpawnFn, cwd: string): Promise<void> {
  await run(spawn, 'node', ['host.mjs', 'stop'], cwd);
  const ps = await run(spawn, 'docker', ['ps', '-aq', '--filter', 'name=^e2e-'], cwd);
  const ids = ps.code === 0 ? ps.out.split(/\s+/).filter(Boolean) : [];
  if (ids.length > 0) await run(spawn, 'docker', ['rm', '-f', '-v', ...ids], cwd);
  const nets = await run(spawn, 'docker', ['network', 'ls', '-q', '--filter', 'name=^e2e-'], cwd);
  const netIds = nets.code === 0 ? nets.out.split(/\s+/).filter(Boolean) : [];
  if (netIds.length > 0) await run(spawn, 'docker', ['network', 'rm', ...netIds], cwd);
}

export async function startCase(
  root: string,
  c: ManifestCase,
  v: Variant,
  opts: { timeoutMs?: number; spawn?: SpawnFn } = {},
): Promise<{ url: string; stop(): Promise<void> }> {
  const spawn = opts.spawn ?? defaultSpawn;
  const timeoutMs = opts.timeoutMs ?? BOOT_TIMEOUT_MS;
  const cwd = realWorldDir(root);
  await cleanup(spawn, cwd);

  const serve = spawn('node', ['host.mjs', 'serve', c.app, c.id, v], { cwd });
  const lines: string[] = [];
  let exited = false;
  const closed = new Promise<void>((res) => {
    serve.on('close', () => {
      exited = true;
      res();
    });
  });

  const url = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      serve.kill('SIGTERM');
      finish(() => reject(new Error(`приложение не поднялось за ${timeoutMs / 1000} с\n${tailOf(lines)}`)));
    }, timeoutMs);

    const feed = (stream: Readable | null) => {
      let buf = '';
      stream?.on('data', (d) => {
        buf += d;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, '');
          buf = buf.slice(i + 1);
          lines.push(line);
          const m = /^READY (\{.*\})\s*$/.exec(line);
          if (m) {
            try {
              const { url: u } = JSON.parse(m[1]!) as { url?: string };
              if (typeof u === 'string') finish(() => resolve(u));
              else finish(() => reject(new Error(`READY без url: ${line}`)));
            } catch {
              finish(() => reject(new Error(`не разобрана строка READY: ${line}`)));
            }
          } else if (/^(Error|TypeError|SyntaxError|RangeError)\b/.test(line)) {
            serve.kill('SIGTERM');
            finish(() => reject(new Error(`${c.id}/${v}: ${line}\n${tailOf(lines)}`)));
          }
        }
      });
    };
    feed(serve.stdout);
    feed(serve.stderr);
    serve.on('error', (e) => finish(() => reject(new Error(`не запустился host.mjs: ${e.message}`))));
    serve.on('close', (code) => finish(() => reject(new Error(`host.mjs serve завершился с кодом ${code} до READY\n${tailOf(lines)}`))));
  }).catch(async (e: unknown) => {
    // Загрузка не удалась: добиваем остатки, чтобы следующая попытка начиналась с чистого порта.
    await cleanup(spawn, cwd);
    throw e;
  });

  return {
    url,
    async stop() {
      await run(spawn, 'node', ['host.mjs', 'stop'], cwd);
      if (!exited) serve.kill('SIGTERM');
      await Promise.race([closed, new Promise((r) => setTimeout(r, 30_000))]);
      await cleanup(spawn, cwd);
    },
  };
}

export type OracleResult = { reached: boolean; oracleHolds: boolean; reachedBugScreen?: boolean };

/** `node host.mjs oracle`: последняя строка вывода — `{"result":{…}}`. */
export async function readOracle(root: string, spawn: SpawnFn = defaultSpawn): Promise<OracleResult> {
  const { code, out } = await run(spawn, 'node', ['host.mjs', 'oracle'], realWorldDir(root));
  if (code !== 0) throw new Error(`оракул: host.mjs завершился с кодом ${code}\n${tailOf(out.split('\n'))}`);
  const last = out.split('\n').map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
  let parsed: { result?: OracleResult };
  try {
    parsed = JSON.parse(last) as { result?: OracleResult };
  } catch {
    throw new Error(`оракул: не разобрана последняя строка: ${last.slice(0, 200)}`);
  }
  if (!parsed.result) throw new Error(`оракул: в ответе нет result: ${last.slice(0, 200)}`);
  return parsed.result;
}
