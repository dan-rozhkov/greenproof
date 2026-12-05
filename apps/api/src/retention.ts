import type { Pool } from 'pg';

/** Отчёт и лог старше days дней удаляются, строка остаётся со статусом expired; payload старых webhook-доставок обнуляется. */
export async function runRetention(db: Pool, days = 30): Promise<{ runs: number; deliveries: number }> {
  const runs = await db.query(
    `UPDATE runs SET report = NULL, log = NULL, status = 'expired'
     WHERE COALESCE(finished_at, created_at) < now() - make_interval(days => $1) AND status IN ('done', 'failed')`,
    [days],
  );
  const deliveries = await db.query(
    `UPDATE webhook_deliveries SET payload = NULL WHERE received_at < now() - make_interval(days => $1) AND payload IS NOT NULL AND outcome IS NOT NULL AND outcome <> 'retry'`,
    [days],
  );
  return { runs: runs.rowCount ?? 0, deliveries: deliveries.rowCount ?? 0 };
}
