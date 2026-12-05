import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { createGitHubClient } from './github/app.js';
import { buildServer } from './server.js';

const config = loadConfig();
const db = createPool(config.databaseUrl);
await migrate(db);
const github =
  config.githubAppId && config.githubPrivateKey
    ? createGitHubClient({ appId: config.githubAppId, privateKeyPem: config.githubPrivateKey, apiUrl: config.githubApiUrl })
    : undefined;
const app = buildServer({ db, config, ...(github ? { github } : {}) });
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`greenproof api слушает порт ${config.port}`);
