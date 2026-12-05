import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { createTestDb, type TestDb } from './helpers.js';

describe('migrate', () => {
  let t: TestDb;
  beforeAll(async () => { t = await createTestDb(); });
  afterAll(async () => { await t.drop(); });

  it('применяет миграции и идемпотентен', async () => {
    const first = await migrate(t.pool);
    expect(first).toContain('001_init.sql');
    const second = await migrate(t.pool);
    expect(second).toEqual([]);
    const rec = await t.pool.query('SELECT name FROM schema_migrations');
    expect(rec.rows.map((r) => r.name)).toEqual(['001_init.sql']);
  });

  it('создаёт все таблицы схемы', async () => {
    const r = await t.pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public'`);
    const names = r.rows.map((x) => x.table_name);
    for (const n of ['tenants', 'api_tokens', 'installations', 'repos', 'repo_secrets', 'runs', 'webhook_deliveries', 'schema_migrations']) {
      expect(names).toContain(n);
    }
  });

  it('параллельный запуск не падает', async () => {
    const t2 = await createTestDb();
    try {
      await Promise.all([migrate(t2.pool), migrate(t2.pool)]);
      const r = await t2.pool.query('SELECT count(*)::int AS n FROM schema_migrations');
      expect(r.rows[0].n).toBe(1);
    } finally { await t2.drop(); }
  });
});
