import { randomUUID } from 'node:crypto';
import { issueToken } from './auth.js';
import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { linkInstallation } from './installations.js';

const [cmd, a, b] = process.argv.slice(2);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USAGE = 'Использование: admin create-tenant <name> | admin link-installation <installationId> <tenantId>';
const valid = (cmd === 'create-tenant' && a) || (cmd === 'link-installation' && a && b && /^\d+$/.test(a) && UUID.test(b));
if (!valid) {
  console.error(USAGE);
  process.exit(2);
}
const db = createPool(loadConfig().databaseUrl);
try {
  await migrate(db);
  if (cmd === 'link-installation') {
    try {
      const r = await linkInstallation(db, Number(a), b!);
      console.log(`Установка ${a} привязана к арендатору ${b}, репозиториев привязано: ${r.linked}, слито с ручными строками: ${r.merged}`);
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  } else {
    const name = a!;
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
  }
} finally {
  await db.end();
}
