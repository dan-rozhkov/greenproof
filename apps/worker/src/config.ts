import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseAllowPrivate } from './egress/config.js';

/** GREENPROOF_WORKER_ID должен быть уникален на процесс: по нему cleanupOrphans убирает остатки. */
export interface WorkerConfig {
  /** Адрес API (GREENPROOF_API_URL). */
  apiUrl: string;
  workerToken: string;
  workerId: string;
  runnerImage: string;
  egressImage: string;
  /** Корень репозитория: контекст сборки образов. */
  buildContext: string;
  /** База git-клона; по умолчанию https://github.com. */
  gitBaseUrl?: string;
  /** Жёсткий таймаут контейнера раннера. */
  runTimeoutSec: number;
  heartbeatMs: number;
  leaseSec: number;
  idleBackoffMs: number;
  /** CIDR внутренних адресов, куда egress ходить разрешено (например, шлюз хоста для стенда на этой машине). */
  egressAllowPrivate: string[];
  /** Добавить egress-контейнеру host.docker.internal → host-gateway (Linux). */
  hostGateway: boolean;
  dockerBin: string;
  /** Каталог для клонов и временных файлов; по умолчанию os.tmpdir(). */
  tmpDir?: string;
}

const intOr = (name: string, raw: string | undefined, def: number, min: number): number => {
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name}: ожидается целое не меньше ${min}, получено "${raw}"`);
  return n;
};

export function loadWorkerConfig(env: Record<string, string | undefined> = process.env): WorkerConfig {
  const apiUrl = env.GREENPROOF_API_URL?.trim();
  const workerToken = env.GREENPROOF_WORKER_TOKEN?.trim();
  if (!apiUrl) throw new Error('GREENPROOF_API_URL не задан');
  try {
    const u = new URL(apiUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
  } catch {
    throw new Error('GREENPROOF_API_URL: ожидается адрес http(s)');
  }
  if (!workerToken) throw new Error('GREENPROOF_WORKER_TOKEN не задан');
  const cfg: WorkerConfig = {
    apiUrl: apiUrl.replace(/\/+$/, ''),
    workerToken,
    workerId: env.GREENPROOF_WORKER_ID?.trim() || `${hostname()}-${process.pid}-${randomBytes(2).toString('hex')}`,
    runnerImage: env.GREENPROOF_RUNNER_IMAGE?.trim() || 'greenproof-runner:dev',
    egressImage: env.GREENPROOF_EGRESS_IMAGE?.trim() || 'greenproof-egress:dev',
    buildContext: env.GREENPROOF_BUILD_CONTEXT?.trim() || fileURLToPath(new URL('../../..', import.meta.url)),
    runTimeoutSec: intOr('GREENPROOF_RUN_TIMEOUT_SEC', env.GREENPROOF_RUN_TIMEOUT_SEC, 1800, 1),
    heartbeatMs: 30_000,
    leaseSec: 120,
    idleBackoffMs: 5_000,
    egressAllowPrivate: parseAllowPrivate(env.GREENPROOF_EGRESS_ALLOW_PRIVATE),
    hostGateway: env.GREENPROOF_HOST_GATEWAY === '1',
    dockerBin: env.GREENPROOF_DOCKER_BIN?.trim() || 'docker',
  };
  if (env.GREENPROOF_GIT_BASE_URL?.trim()) cfg.gitBaseUrl = env.GREENPROOF_GIT_BASE_URL.trim();
  if (env.GREENPROOF_WORKER_TMPDIR?.trim()) cfg.tmpDir = env.GREENPROOF_WORKER_TMPDIR.trim();
  return cfg;
}
