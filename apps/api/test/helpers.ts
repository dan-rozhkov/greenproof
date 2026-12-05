import { randomBytes } from 'node:crypto';
import pg from 'pg';

export interface TestDb {
  pool: pg.Pool;
  url: string;
  drop(): Promise<void>;
}

/** Создаёт свою БД gp_test_<random> на тестовом сервере; миграции вызывает сам тест. */
export async function createTestDb(): Promise<TestDb> {
  const adminUrl = process.env.GREENPROOF_TEST_DATABASE_URL;
  if (!adminUrl) throw new Error('GREENPROOF_TEST_DATABASE_URL не задан: globalSetup не отработал');
  const name = `gp_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  const url = u.toString();
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  return {
    pool,
    url,
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: adminUrl });
      await a.connect();
      try {
        await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await a.end();
      }
    },
  };
}
