import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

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
    `INSERT INTO runs (tenant_id, repo_id, source, commit_sha, ref, status, share_token, delivery_id)
     VALUES ($1, $2, 'hosted', $3, $4, 'queued', $5, $6)
     ON CONFLICT (delivery_id) DO NOTHING
     RETURNING ${COLUMNS}`,
    [input.tenantId, input.repoId, input.commitSha, input.ref, randomBytes(32).toString('base64url'), input.deliveryId ?? null],
  );
  return r.rows[0] ? toRunRow(r.rows[0]) : null;
}

export interface ClaimedRun {
  run: RunRow;
  repoFullName: string;
  installationId: number | null;
  baseUrl: string | null;
  variables: Record<string, string>;
  egressAllow: string[];
}

/**
 * Берёт самый старый queued-прогон (FOR UPDATE SKIP LOCKED: параллельные claim не пересекаются),
 * ставит running, аренду на leaseSec и attempts+1. null — очередь пуста.
 */
export async function claim(db: Pool | PoolClient, opts: { leaseSec: number; workerId?: string }): Promise<ClaimedRun | null> {
  const r = await db.query(
    `UPDATE runs SET status = 'running', lease_until = now() + make_interval(secs => $1), attempts = attempts + 1, worker_id = $2
     WHERE id = (SELECT id FROM runs WHERE status = 'queued' AND source = 'hosted' ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING ${COLUMNS}`,
    [opts.leaseSec, opts.workerId ?? null],
  );
  if (!r.rows[0]) return null;
  const run = toRunRow(r.rows[0]);
  const repo = run.repoId
    ? (await db.query('SELECT full_name, installation_id, base_url, variables, egress_allow FROM repos WHERE id = $1', [run.repoId])).rows[0]
    : undefined;
  return {
    run,
    repoFullName: (repo?.full_name as string | undefined) ?? '',
    installationId: repo?.installation_id === null || repo?.installation_id === undefined ? null : Number(repo.installation_id),
    baseUrl: (repo?.base_url as string | null | undefined) ?? null,
    variables: (repo?.variables as Record<string, string> | undefined) ?? {},
    egressAllow: (repo?.egress_allow as string[] | undefined) ?? [],
  };
}

/** Продлевает аренду running-прогона. false — прогон уже не running (воркер должен остановиться). */
export async function heartbeat(db: Pool | PoolClient, runId: string, leaseSec: number): Promise<boolean> {
  const r = await db.query(
    `UPDATE runs SET lease_until = now() + make_interval(secs => $2) WHERE id = $1 AND status = 'running'`,
    [runId, leaseSec],
  );
  return r.rowCount === 1;
}

export type FinishInput =
  | { report: unknown }
  | { error: { code: string; message: string }; log?: string };

/** Завершает running-прогон. false — прогон не в running (уже завершён, возвращён в очередь или не найден). */
export async function finish(db: Pool | PoolClient, runId: string, input: FinishInput): Promise<boolean> {
  const r = 'report' in input
    ? await db.query(
        `UPDATE runs SET status = 'done', report = $2::jsonb, lease_until = NULL, finished_at = now() WHERE id = $1 AND status = 'running'`,
        [runId, JSON.stringify(input.report)],
      )
    : await db.query(
        `UPDATE runs SET status = 'failed', error_code = $2, error_message = $3, log = $4, lease_until = NULL, finished_at = now()
         WHERE id = $1 AND status = 'running'`,
        [runId, input.error.code, input.error.message, input.log ?? null],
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
