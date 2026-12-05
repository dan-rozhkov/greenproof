import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { createTestDb, type TestDb } from './helpers.js';

describe('схема', () => {
  let t: TestDb;
  beforeAll(async () => { t = await createTestDb(); await migrate(t.pool); });
  afterAll(async () => { await t.drop(); });

  it('установка и репозиторий без tenant допустимы', async () => {
    await t.pool.query(`INSERT INTO installations (id, tenant_id, account_login) VALUES (1, NULL, 'acme')`);
    await t.pool.query(`INSERT INTO repos (tenant_id, installation_id, full_name) VALUES (NULL, 1, 'acme/web')`);
  });

  it('full_name уникален в пределах tenant, а не глобально', async () => {
    const a = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'a') RETURNING id`)).rows[0].id;
    const b = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'b') RETURNING id`)).rows[0].id;
    await t.pool.query(`INSERT INTO repos (tenant_id, full_name) VALUES ($1, 'x/y')`, [a]);
    await t.pool.query(`INSERT INTO repos (tenant_id, full_name) VALUES ($1, 'x/y')`, [b]);
    await expect(t.pool.query(`INSERT INTO repos (tenant_id, full_name) VALUES ($1, 'x/y')`, [a])).rejects.toThrow();
    // NULL tenant тоже уникален (NULLS NOT DISTINCT): acme/web уже есть без tenant
    await expect(t.pool.query(`INSERT INTO repos (tenant_id, full_name) VALUES (NULL, 'acme/web')`)).rejects.toThrow();
  });
});
