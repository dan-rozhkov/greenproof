import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { createGitHubClient } from './github/app.js';
import { startSweeper } from './sweeper.js';
import { buildServer } from './server.js';

const config = loadConfig();
const db = createPool(config.databaseUrl);
await migrate(db);
const github =
  config.githubAppId && config.githubPrivateKey
    ? createGitHubClient({ appId: config.githubAppId, privateKeyPem: config.githubPrivateKey, apiUrl: config.githubApiUrl })
    : undefined;
const deps = { db, config, ...(github ? { github } : {}) };
const app = buildServer(deps);
const sweeper = startSweeper(deps);
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    sweeper.stop().then(() => app.close()).then(() => db.end()).then(() => process.exit(0), (err: unknown) => { console.error('ошибка остановки', err); process.exit(1); });
  });
}
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`greenproof api слушает порт ${config.port}`);
