import type { Pool, PoolClient } from 'pg';
import { normalizeRepoName } from './routes/repos.js';

type Db = Pool | PoolClient;

export class RepoConflictError extends Error {
  constructor(fullName: string, otherInstallation: string) {
    super(`Репозиторий ${fullName} арендатора уже закреплён за установкой ${otherInstallation}: снимите привязку или удалите дубль вручную`);
    this.name = 'RepoConflictError';
  }
}

/**
 * Пишет репозиторий установки. Конфликт по (tenant_id, full_name) — слияние со строкой: ей назначается установка,
 * но только если она ничья или уже эта же. Чужую закреплённую строку не перехватываем.
 * Возвращает false, если строку пропустили (закреплена за другой установкой).
 */
export async function upsertInstallationRepo(db: Db, installationId: number, tenantId: string | null, fullName: string): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO repos (tenant_id, installation_id, full_name) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, full_name) DO UPDATE SET installation_id = EXCLUDED.installation_id
     WHERE repos.installation_id IS NULL OR repos.installation_id = EXCLUDED.installation_id
        OR EXISTS (SELECT 1 FROM installations i WHERE i.id = repos.installation_id AND i.deleted_at IS NOT NULL)`,
    [tenantId, installationId, normalizeRepoName(fullName)],
  );
  return r.rowCount === 1;
}

/**
 * Привязывает безарендную строку репозитория установки к арендатору. Если у арендатора есть ручная строка с тем же
 * именем, остаётся она (настройки, секреты) и получает installation_id; безарендная удаляется. Возвращает id итоговой строки
 * и признак слияния. Ручная строка, закреплённая за другой установкой, — RepoConflictError.
 * Вызывать внутри транзакции.
 */
export async function attachRepoToTenant(
  db: Db,
  orphan: { id: string; full_name: string },
  installationId: number,
  tenantId: string,
): Promise<{ id: string; merged: boolean }> {
  const manual = await db.query<{ id: string; installation_id: string | null }>(
    `SELECT r.id, CASE WHEN i.deleted_at IS NULL THEN r.installation_id END AS installation_id
     FROM repos r LEFT JOIN installations i ON i.id = r.installation_id
     WHERE r.tenant_id = $1 AND r.full_name = $2 FOR UPDATE OF r`,
    [tenantId, orphan.full_name],
  );
  const m = manual.rows[0];
  if (!m) {
    await db.query('UPDATE repos SET tenant_id = $2 WHERE id = $1', [orphan.id, tenantId]);
    return { id: orphan.id, merged: false };
  }
  if (m.installation_id !== null && m.installation_id !== String(installationId)) throw new RepoConflictError(orphan.full_name, m.installation_id);
  await db.query('DELETE FROM repos WHERE id = $1', [orphan.id]);
  await db.query('UPDATE repos SET installation_id = $2 WHERE id = $1', [m.id, installationId]);
  return { id: m.id, merged: true };
}

/**
 * Привязывает установку к арендатору (команда admin link-installation).
 *
 * Репозитории установки без арендатора получают tenant_id. Если у арендатора уже есть ручная строка
 * repos с тем же нормализованным full_name, остаётся она (с base_url, переменными, egress и секретами):
 * ей назначается installation_id, а безарендная строка установки удаляется. Так настройки не теряются
 * и нет дубля (tenant_id, full_name).
 */
export async function linkInstallation(pool: Pool, installationId: number, tenantId: string): Promise<{ linked: number; merged: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inst = await client.query<{ tenant_id: string | null; suspended_at: Date | null; deleted_at: Date | null }>(
      'SELECT tenant_id, suspended_at, deleted_at FROM installations WHERE id = $1 FOR UPDATE',
      [installationId],
    );
    if (inst.rowCount === 0) throw new Error(`Установка ${installationId} не найдена: дождитесь события installation от GitHub`);
    const tenant = await client.query('SELECT 1 FROM tenants WHERE id = $1', [tenantId]);
    if (tenant.rowCount === 0) throw new Error(`Арендатор ${tenantId} не найден`);
    if (inst.rows[0]!.deleted_at) throw new Error(`Установка ${installationId} удалена: привязывать нечего, дождитесь новой установки`);
    if (inst.rows[0]!.suspended_at) throw new Error(`Установка ${installationId} приостановлена: снимите приостановку в GitHub и повторите`);
    const current = inst.rows[0]!.tenant_id;
    if (current !== null && current !== tenantId) throw new Error(`Установка ${installationId} уже привязана к арендатору ${current}`);
    await client.query('UPDATE installations SET tenant_id = $2 WHERE id = $1', [installationId, tenantId]);
    const orphans = await client.query<{ id: string; full_name: string }>(
      'SELECT id, full_name FROM repos WHERE installation_id = $1 AND tenant_id IS NULL FOR UPDATE',
      [installationId],
    );
    let merged = 0;
    for (const o of orphans.rows) if ((await attachRepoToTenant(client, o, installationId, tenantId)).merged) merged++;
    await client.query('COMMIT');
    return { linked: orphans.rows.length - merged, merged };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export type EventRepo = { ok: true; tenantId: string; repoId: string; fullName: string } | { ok: false; outcome: string };

/**
 * Находит репозиторий события (push, pull_request) по установке: проверяет, что установка известна, привязана и
 * активна, и подхватывает безарендную строку репозитория. Исход — код для webhook_deliveries.
 */
export async function resolveEventRepo(db: Pool, installationId: number, fullName: string): Promise<EventRepo> {
  const inst = (
    await db.query<{ tenant_id: string | null; suspended_at: Date | null; deleted_at: Date | null }>(
      'SELECT tenant_id, suspended_at, deleted_at FROM installations WHERE id = $1',
      [installationId],
    )
  ).rows[0];
  if (!inst) return { ok: false, outcome: 'unknown_installation' };
  if (inst.deleted_at || inst.suspended_at) return { ok: false, outcome: 'installation_inactive' };
  if (inst.tenant_id === null) return { ok: false, outcome: 'unlinked' };
  // Только (installation_id, full_name): чужие ручные строки с тем же именем не затрагиваются.
  const repo = (
    await db.query<{ id: string; tenant_id: string | null; full_name: string }>('SELECT id, tenant_id, full_name FROM repos WHERE installation_id = $1 AND full_name = $2', [
      installationId,
      normalizeRepoName(fullName),
    ])
  ).rows[0];
  if (!repo) return { ok: false, outcome: 'unknown_repo' };
  if (repo.tenant_id === null) {
    // Гонка link-installation и webhook: строка репозитория ещё без арендатора, а установка уже привязана.
    try {
      const attached = await attachInTx(db, repo, installationId, inst.tenant_id);
      return { ok: true, tenantId: inst.tenant_id, repoId: attached.id, fullName: repo.full_name };
    } catch (e) {
      if (e instanceof RepoConflictError) return { ok: false, outcome: 'repo_conflict' };
      throw e;
    }
  }
  if (repo.tenant_id !== inst.tenant_id) return { ok: false, outcome: 'unknown_repo' };
  return { ok: true, tenantId: inst.tenant_id, repoId: repo.id, fullName: repo.full_name };
}

async function attachInTx(db: Pool, repo: { id: string; full_name: string }, installationId: number, tenantId: string): Promise<{ id: string }> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const r = await attachRepoToTenant(client, repo, installationId, tenantId);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
