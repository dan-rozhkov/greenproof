import { execFile, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerConfig } from './config.js';

export interface DockerResult { code: number; stdout: string; stderr: string }

export function docker(cfg: Pick<WorkerConfig, 'dockerBin'>, args: string[], opts: { env?: NodeJS.ProcessEnv } = {}): Promise<DockerResult> {
  return new Promise((resolve) => {
    execFile(cfg.dockerBin, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...(opts.env ? { env: opts.env } : {}) }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout, stderr: err && !stderr ? String(err.message) : stderr });
    });
  });
}

async function mustDocker(cfg: Pick<WorkerConfig, 'dockerBin'>, args: string[], what: string): Promise<string> {
  const r = await docker(cfg, args);
  if (r.code !== 0) throw new Error(`docker ${what}: ${r.stderr.trim().slice(-1000)}`);
  return r.stdout.trim();
}

const built = new Map<string, Promise<void>>();

/** Собирает образы раннера и egress, если их нет (один раз на процесс и тег). */
export function ensureImages(cfg: Pick<WorkerConfig, 'dockerBin' | 'runnerImage' | 'egressImage' | 'buildContext'>, opts: { force?: boolean } = {}): Promise<void> {
  const one = (tag: string, file: string): Promise<void> => {
    const key = `${cfg.dockerBin}|${tag}`;
    if (opts.force) built.delete(key);
    let p = built.get(key);
    if (!p) {
      p = (async () => {
        if (!opts.force && (await docker(cfg, ['image', 'inspect', tag])).code === 0) return;
        await mustDocker(cfg, ['build', '-f', join(cfg.buildContext, 'docker', file), '-t', tag, cfg.buildContext], `build ${tag}`);
      })();
      built.set(key, p);
      p.catch(() => built.delete(key));
    }
    return p;
  };
  return Promise.all([one(cfg.runnerImage, 'runner.Dockerfile'), one(cfg.egressImage, 'egress.Dockerfile')]).then(() => undefined);
}

export const names = (runId: string, attempt: number) => ({ network: `gp-${runId}-a${attempt}`, egress: `gp-egress-${runId}-a${attempt}`, runner: `gp-run-${runId}-a${attempt}` });

const SECURITY = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];

export async function createNetwork(cfg: WorkerConfig, runId: string, attempt: number): Promise<void> {
  await mustDocker(cfg, ['network', 'create', '--internal', '--label', `greenproof.worker=${cfg.workerId}`, names(runId, attempt).network], 'network create');
}

export interface EgressOptions { allow: string[]; trusted: string[] }

/** Egress: во внутренней сети и в bridge; единственный выход раннера. Возвращает адрес прокси для раннера. */
export async function startEgress(cfg: WorkerConfig, runId: string, attempt: number, o: EgressOptions): Promise<string> {
  const n = names(runId, attempt);
  const args = [
    'run', '-d', '--name', n.egress, '--network', n.network, '--label', `greenproof.worker=${cfg.workerId}`, ...SECURITY,
    '--memory', '512m', '--pids-limit', '256', '--read-only',
    '-e', `EGRESS_ALLOW=${o.allow.join(',')}`,
    '-e', `EGRESS_TRUSTED=${o.trusted.join(',')}`,
    '-e', `EGRESS_ALLOW_PRIVATE=${cfg.egressAllowPrivate.join(',')}`,
    '-e', 'PORT=3128',
    ...(cfg.hostGateway ? ['--add-host', 'host.docker.internal:host-gateway'] : []),
    cfg.egressImage,
  ];
  await mustDocker(cfg, args, 'run egress');
  await mustDocker(cfg, ['network', 'connect', 'bridge', n.egress], 'network connect bridge');
  return `http://${n.egress}:3128`;
}

/** Файл окружения 0600 в собственном каталоге; значения с переводом строки env-file не передаёт (идут через env процесса docker). */
export interface EnvFile { path: string; passThrough: Record<string, string>; dispose(): void }

export function writeEnvFile(vars: Record<string, string>, dir = tmpdir()): EnvFile {
  const root = mkdtempSync(join(dir, 'gp-env-'));
  chmodSync(root, 0o700);
  const path = join(root, 'env');
  const lines: string[] = [];
  const passThrough: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (/[\r\n\0]/.test(v)) passThrough[k] = v;
    else lines.push(`${k}=${v}`);
  }
  writeFileSync(path, lines.join('\n') + '\n', { mode: 0o600 });
  return { path, passThrough, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

export interface RunnerOptions {
  srcDir: string;
  envFile: EnvFile;
  baseUrl: string;
  network: string;
  timeoutSec: number;
  /** Вызывается при каждой порции stderr (маскирование — снаружи). */
  onStderr?: (chunk: string) => void;
}

export interface RunnerHandle {
  /** Завершается с кодом выхода контейнера. */
  done: Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean; killed: boolean; stdoutTruncated: boolean }>;
  kill(): Promise<void>;
}

export const STDOUT_LIMIT = 24 * 1024 * 1024;
const STDERR_KEEP = 1024 * 1024;

export function runRunner(cfg: WorkerConfig, runId: string, attempt: number, o: RunnerOptions): RunnerHandle {
  const n = names(runId, attempt);
  const args = [
    'run', '--rm', '--name', n.runner, '--network', o.network, '--label', `greenproof.worker=${cfg.workerId}`,
    ...SECURITY, '--cpus', '2', '--memory', '4g', '--pids-limit', '1024',
    '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=2g',
    '-v', `${o.srcDir}:/work/src:ro`,
    '--env-file', o.envFile.path,
    ...Object.keys(o.envFile.passThrough).flatMap((k) => ['-e', k]),
    // набор копируется из ro-тома в tmpfs: раннеру нужна запись (mkdir reports и т.п.)
    '--entrypoint', 'sh', cfg.runnerImage,
    '-c', 'mkdir /tmp/suite && cp -R /work/src/. /tmp/suite/ && exec greenproof run /tmp/suite --out /tmp/out --json --base-url "$1"',
    'sh', o.baseUrl,
  ];
  const child = spawn(cfg.dockerBin, args, { env: { ...process.env, ...o.envFile.passThrough }, stdio: ['ignore', 'pipe', 'pipe'] });
  let timedOut = false;
  let killed = false;
  let stdout = '';
  let stdoutTruncated = false;
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    if (stdout.length + d.length > STDOUT_LIMIT) { stdoutTruncated = true; return; }
    stdout += d;
  });
  child.stderr.setEncoding('utf8').on('data', (d: string) => {
    o.onStderr?.(d);
    stderr = (stderr + d).slice(-STDERR_KEEP);
  });
  let closed = false;
  let killing: Promise<void> | undefined;
  // docker kill с повтором до закрытия клиента (контейнер мог ещё не успеть создаться), затем убиваем и сам клиент
  const killContainer = (): Promise<void> => (killing ??= (async () => {
    const deadline = Date.now() + 30_000;
    while (!closed && Date.now() < deadline) {
      await docker(cfg, ['kill', n.runner]);
      for (let i = 0; i < 20 && !closed; i++) await new Promise((r) => setTimeout(r, 100));
    }
    if (!closed) child.kill('SIGKILL');
  })());
  // killed — только внешняя остановка (потеря аренды, SIGTERM); таймаут помечается timedOut
  const kill = (): Promise<void> => { killed = true; return killContainer(); };
  const timer = setTimeout(() => { timedOut = true; void killContainer(); }, o.timeoutSec * 1000);
  const done = new Promise<Awaited<RunnerHandle['done']>>((resolve) => {
    const fin = (code: number) => { closed = true; clearTimeout(timer); resolve({ code, stdout, stderr, timedOut, killed, stdoutTruncated }); };
    child.on('error', (e) => { stderr += `\n${e.message}`; fin(1); });
    child.on('close', (code) => fin(code ?? 1));
  });
  return { done, kill };
}

/** Снимает контейнеры и сеть прогона; ошибки игнорируются (повторный вызов безопасен). */
export async function cleanupRun(cfg: Pick<WorkerConfig, 'dockerBin'>, runId: string, attempt: number): Promise<void> {
  const n = names(runId, attempt);
  await docker(cfg, ['rm', '-f', n.runner, n.egress]);
  await docker(cfg, ['network', 'rm', n.network]);
}

/** При старте: убирает остатки упавшего процесса этого воркера (по метке). */
export async function cleanupOrphans(cfg: WorkerConfig): Promise<void> {
  const f = `label=greenproof.worker=${cfg.workerId}`;
  const ids = (await docker(cfg, ['ps', '-aq', '--filter', f])).stdout.split('\n').filter(Boolean);
  if (ids.length) await docker(cfg, ['rm', '-f', ...ids]);
  const nets = (await docker(cfg, ['network', 'ls', '-q', '--filter', f])).stdout.split('\n').filter(Boolean);
  for (const id of nets) await docker(cfg, ['network', 'rm', id]);
}
