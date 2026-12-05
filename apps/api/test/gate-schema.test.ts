import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { createTestDb, type TestDb } from './helpers.js';

describe('схема gate_checks', () => {
  let t: TestDb;
  let tenant: string;
  let repo: string;
  beforeAll(async () => {
    t = await createTestDb();
    await migrate(t.pool);
    tenant = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'a') RETURNING id`)).rows[0].id;
    repo = (await t.pool.query(`INSERT INTO repos (tenant_id, full_name) VALUES ($1, 'acme/web') RETURNING id`, [tenant])).rows[0].id;
  });
  afterAll(async () => { await t.drop(); });

  const insert = (over: { sha?: string; state?: string } = {}) =>
    t.pool.query(
      `INSERT INTO gate_checks (tenant_id, repo_id, pr_number, head_sha, base_sha, state, changed_files, private, policy)
       VALUES ($1, $2, 7, $3, 'b', $4, ARRAY['a.spec.ts'], true, '{}')`,
      [tenant, repo, over.sha ?? 'h1', over.state ?? 'waiting_deploy'],
    );

  it('дубль (repo_id, pr_number, head_sha) отвергается', async () => {
    await insert();
    await expect(insert()).rejects.toThrow(/unique|duplicate/i);
    await insert({ sha: 'h2' });
  });

  it('неизвестный state отвергается', async () => {
    await expect(insert({ sha: 'h3', state: 'bogus' })).rejects.toThrow(/check/i);
  });

  it('runs получили pr_number, target_files, base_url_override', async () => {
    const r = await t.pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name='runs'`);
    const names = r.rows.map((x) => x.column_name);
    for (const c of ['pr_number', 'target_files', 'base_url_override']) expect(names).toContain(c);
  });
});
