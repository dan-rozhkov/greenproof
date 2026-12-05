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
