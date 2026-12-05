import type { Pool, PoolClient } from 'pg';
import { normalizeRepoName } from './routes/repos.js';

type Db = Pool | PoolClient;

/** Пишет репозиторий установки. Конфликт по (tenant_id, full_name) — слияние: строка остаётся, ей назначается установка. */
export async function upsertInstallationRepo(db: Db, installationId: number, tenantId: string | null, fullName: string): Promise<void> {
  await db.query(
    `INSERT INTO repos (tenant_id, installation_id, full_name) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, full_name) DO UPDATE SET installation_id = EXCLUDED.installation_id`,
    [tenantId, installationId, normalizeRepoName(fullName)],
  );
}

/**
 * Привязывает установку к арендатору (команда admin link-installation).
 *
 * Репозитории установки без арендатора получают tenant_id. Если у арендатора уже есть ручная строка
 * repos с тем же нормализованным full_name, остаётся она (с base_url, переменными, egress и секретами):
 * ей назначается installation_id, а безарендная строка установки удаляется. Так настройки не теряются
 * и нет дубля (tenant_id, full_name).
 */
export async function linkInstallation(pool: Pool, installationId: number, tenantId: string): Promise<{ repos: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inst = await client.query<{ tenant_id: string | null }>('SELECT tenant_id FROM installations WHERE id = $1 FOR UPDATE', [installationId]);
    if (inst.rowCount === 0) throw new Error(`Установка ${installationId} не найдена: дождитесь события installation от GitHub`);
    const tenant = await client.query('SELECT 1 FROM tenants WHERE id = $1', [tenantId]);
    if (tenant.rowCount === 0) throw new Error(`Арендатор ${tenantId} не найден`);
    const current = inst.rows[0]!.tenant_id;
    if (current !== null && current !== tenantId) throw new Error(`Установка ${installationId} уже привязана к арендатору ${current}`);
    await client.query('UPDATE installations SET tenant_id = $2 WHERE id = $1', [installationId, tenantId]);
    const orphans = await client.query<{ id: string; full_name: string }>(
      'SELECT id, full_name FROM repos WHERE installation_id = $1 AND tenant_id IS NULL FOR UPDATE',
      [installationId],
    );
    for (const o of orphans.rows) {
      const manual = await client.query<{ id: string }>('SELECT id FROM repos WHERE tenant_id = $1 AND full_name = $2 FOR UPDATE', [tenantId, o.full_name]);
      if (manual.rows[0]) {
        await client.query('DELETE FROM repos WHERE id = $1', [o.id]);
        await client.query('UPDATE repos SET installation_id = $2 WHERE id = $1', [manual.rows[0].id, installationId]);
      } else {
        await client.query('UPDATE repos SET tenant_id = $2 WHERE id = $1', [o.id, tenantId]);
      }
    }
    await client.query('COMMIT');
    return { repos: orphans.rowCount ?? 0 };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
