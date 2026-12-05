import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { SecretDecryptError } from './secrets.js';

export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'expired';
export type RunSource = 'hosted' | 'agent';

export interface RunRow {
  id: string;
  tenantId: string;
  repoId: string | null;
  source: RunSource;
  commitSha: string | null;
  ref: string | null;
  status: RunStatus;
  errorCode: string | null;
  errorMessage: string | null;
  shareToken: string;
  attempts: number;
  leaseUntil: Date | null;
  createdAt: Date;
  finishedAt: Date | null;
}

export interface EnqueueInput {
  tenantId: string;
  repoId: string;
  commitSha: string;
  ref: string;
  deliveryId?: string;
  /** Гейт: номер PR, файлы тестов PR и стенд (preview-деплой) вместо repos.base_url. */
  prNumber?: number;
  targetFiles?: string[];
  baseUrlOverride?: string;
}

const COLUMNS = 'id, tenant_id, repo_id, source, commit_sha, ref, status, error_code, error_message, share_token, attempts, lease_until, created_at, finished_at';

export function toRunRow(r: Record<string, unknown>): RunRow {
  return {
    id: r.id as string,
    tenantId: r.tenant_id as string,
    repoId: (r.repo_id as string | null) ?? null,
    source: r.source as RunSource,
    commitSha: (r.commit_sha as string | null) ?? null,
    ref: (r.ref as string | null) ?? null,
    status: r.status as RunStatus,
    errorCode: (r.error_code as string | null) ?? null,
    errorMessage: (r.error_message as string | null) ?? null,
    shareToken: r.share_token as string,
    attempts: r.attempts as number,
    leaseUntil: (r.lease_until as Date | null) ?? null,
    createdAt: r.created_at as Date,
    finishedAt: (r.finished_at as Date | null) ?? null,
  };
}

/**
 * Ставит прогон в очередь (source = hosted, status = queued). null — дубль доставки:
 * прогон с таким delivery_id уже есть, второй не создаётся.
 */
export async function enqueue(db: Pool | PoolClient, input: EnqueueInput): Promise<RunRow | null> {
  const r = await db.query(
    `INSERT INTO runs (tenant_id, repo_id, source, commit_sha, ref, status, share_token, delivery_id, pr_number, target_files, base_url_override)
     VALUES ($1, $2, 'hosted', $3, $4, 'queued', $5, $6, $7, $8, $9)
     ON CONFLICT (delivery_id) DO NOTHING
     RETURNING ${COLUMNS}`,
    [input.tenantId, input.repoId, input.commitSha, input.ref, randomBytes(32).toString('base64url'), input.deliveryId ?? null, input.prNumber ?? null, input.targetFiles ?? null, input.baseUrlOverride ?? null],
  );
  return r.rows[0] ? toRunRow(r.rows[0]) : null;
}

export interface ClaimedRun {
  run: RunRow;
  /** attempts после инкремента: воркер возвращает его в heartbeat/finish (fencing). */
  attempt: number;
  repoFullName: string;
  installationId: number;
  baseUrl: string | null;
  /** Гейт: файлы тестов PR (null — прогон всего набора). */
  targetFiles: string[] | null;
  variables: Record<string, string>;
  egressAllow: string[];
  secrets: Record<string, string>;
}

/** Предел неподходящих прогонов, помечаемых failed за один claim (защита от бесконечного цикла). */
const MAX_CLAIM_SKIPS = 100;

/**
 * Берёт самый старый queued-прогон (FOR UPDATE SKIP LOCKED: параллельные claim не пересекаются),
 * ставит running, аренду на leaseSec и attempts+1. null — очередь пуста.
 * Всё в одной транзакции: при непредвиденной ошибке откат, прогон остаётся queued с прежним attempts.
 * Прогоны без репозитория/установки (repo_missing) и с нерасшифровываемыми секретами (secrets_unavailable)
 * помечаются failed, и claim берёт следующий (не больше MAX_CLAIM_SKIPS = 100 за вызов; дойдя до предела, claim возвращает null, остаток разберёт следующий опрос).
 * loadSecrets вызывается внутри транзакции.
 */
export async function claim(
  db: Pool | PoolClient,
  opts: { leaseSec: number; workerId?: string; loadSecrets?: (repoId: string) => Promise<Record<string, string>> },
): Promise<ClaimedRun | null> {
  const client = 'release' in db ? db : await db.connect();
  const own = !('release' in db);
  const fail = (id: string, code: string, message: string) =>
    client.query(`UPDATE runs SET status = 'failed', error_code = $2, error_message = $3, lease_until = NULL, finished_at = now() WHERE id = $1`, [id, code, message]);
  try {
    for (let i = 0; i < MAX_CLAIM_SKIPS; i++) {
      await client.query('BEGIN');
      try {
        const r = await client.query(
          `UPDATE runs SET status = 'running', lease_until = now() + make_interval(secs => $1), attempts = attempts + 1, worker_id = $2
           WHERE id = (SELECT id FROM runs WHERE status = 'queued' AND source = 'hosted' ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1)
           RETURNING ${COLUMNS}, base_url_override, target_files`,
          [opts.leaseSec, opts.workerId ?? null],
        );
        if (!r.rows[0]) { await client.query('COMMIT'); return null; }
        const run = toRunRow(r.rows[0]);
        const baseUrlOverride = (r.rows[0].base_url_override as string | null) ?? null;
        const targetFiles = (r.rows[0].target_files as string[] | null) ?? null;
        await client.query(`UPDATE gate_checks SET state = 'running', updated_at = now() WHERE run_id = $1 AND state = 'queued'`, [run.id]);
        const repo = run.repoId
          ? (await client.query('SELECT full_name, installation_id, base_url, variables, egress_allow FROM repos WHERE id = $1', [run.repoId])).rows[0]
          : undefined;
        if (!repo || repo.installation_id === null) {
          await fail(run.id, 'repo_missing', 'Репозиторий прогона удалён или не привязан к установке приложения greenproof. Подключите репозиторий заново.');
          await client.query('COMMIT');
          continue;
        }
        let secrets: Record<string, string> = {};
        try {
          if (opts.loadSecrets) secrets = await opts.loadSecrets(run.repoId!);
        } catch (err) {
          if (!(err instanceof SecretDecryptError)) throw err;
          await fail(run.id, 'secrets_unavailable', `Не удалось расшифровать секреты репозитория (${err.secretName}). Задайте секрет заново.`);
          await client.query('COMMIT');
          continue;
        }
        await client.query('COMMIT');
        return {
          run,
          attempt: run.attempts,
          repoFullName: repo.full_name as string,
          installationId: Number(repo.installation_id),
          baseUrl: baseUrlOverride ?? (repo.base_url as string | null) ?? null,
          targetFiles,
          variables: (repo.variables as Record<string, string>) ?? {},
          egressAllow: (repo.egress_allow as string[]) ?? [],
          secrets,
        };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    }
    return null;
  } finally {
    if (own) (client as PoolClient).release();
  }
}

/** Продлевает аренду running-прогона. false — прогон не running или попытка устарела (воркер должен остановиться). */
export async function heartbeat(db: Pool | PoolClient, runId: string, leaseSec: number, attempt: number): Promise<boolean> {
  const r = await db.query(
    `UPDATE runs SET lease_until = now() + make_interval(secs => $2) WHERE id = $1 AND status = 'running' AND attempts = $3`,
    [runId, leaseSec, attempt],
  );
  return r.rowCount === 1;
}

export type FinishInput =
  | { report: unknown; log?: string }
  | { error: { code: string; message: string }; log?: string };

/** Завершает running-прогон своей попытки. false — не running, чужая (устаревшая) попытка или не найден. */
export async function finish(db: Pool | PoolClient, runId: string, attempt: number, input: FinishInput): Promise<boolean> {
  const r = 'report' in input
    ? await db.query(
        `UPDATE runs SET status = 'done', report = $2::jsonb, log = $4, lease_until = NULL, finished_at = now() WHERE id = $1 AND status = 'running' AND attempts = $3`,
        [runId, JSON.stringify(input.report), attempt, input.log ?? null],
      )
    : await db.query(
        `UPDATE runs SET status = 'failed', error_code = $2, error_message = $3, log = $4, lease_until = NULL, finished_at = now()
         WHERE id = $1 AND status = 'running' AND attempts = $5`,
        [runId, input.error.code, input.error.message, input.log ?? null, attempt],
      );
  return r.rowCount === 1;
}

/** running с истёкшей арендой: attempts < maxAttempts → queued, иначе failed/worker_lost. Возвращает число затронутых. */
export async function requeueExpired(db: Pool | PoolClient, maxAttempts = 2): Promise<number> {
  const r = await db.query(
    `UPDATE runs SET
       status = CASE WHEN attempts < $1 THEN 'queued' ELSE 'failed' END,
       error_code = CASE WHEN attempts < $1 THEN error_code ELSE 'worker_lost' END,
       error_message = CASE WHEN attempts < $1 THEN error_message ELSE 'Воркер перестал отвечать во время прогона. Попробуйте запустить прогон ещё раз.' END,
       finished_at = CASE WHEN attempts < $1 THEN NULL ELSE now() END,
       lease_until = NULL, worker_id = NULL
     WHERE id IN (SELECT id FROM runs WHERE status = 'running' AND lease_until < now() FOR UPDATE SKIP LOCKED)`,
    [maxAttempts],
  );
  return r.rowCount ?? 0;
}
