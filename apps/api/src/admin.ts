import { randomUUID } from 'node:crypto';
import { issueToken } from './auth.js';
import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';

const [cmd, name] = process.argv.slice(2);
if (cmd !== 'create-tenant' || !name) {
  console.error('Использование: admin create-tenant <name>');
  process.exit(2);
}
const db = createPool(loadConfig().databaseUrl);
try {
  await migrate(db);
  const tenantId = randomUUID();
  const client = await db.connect();
  let token: string;
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, name]);
    token = await issueToken(client, tenantId);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  console.log(`tenantId: ${tenantId}`);
  console.log(`token: ${token}`);
  console.log('Токен показан один раз, сохраните его.');
} finally {
  await db.end();
}
