import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { buildServer } from './server.js';

const config = loadConfig();
const db = createPool(config.databaseUrl);
await migrate(db);
const app = buildServer({ db, config });
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`greenproof api слушает порт ${config.port}`);
