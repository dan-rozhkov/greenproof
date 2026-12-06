import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReportSchema } from '@greenproof/engine';
import { buildServer, createGitHubClient, createSecretStore, enqueue, loadConfig, migrate } from '@greenproof/api';
import type { FinishInput } from '@greenproof/api';
// @ts-expect-error plain ESM without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';
import { startFakeGitHub, type FakeGitHub } from '../../api/test/github/fake-github.js';
import { createTestDb, type TestDb } from '../../api/test/helpers.js';
import { createWorkerApi, type ClaimResponse, type WorkerApi } from '../src/api-client.js';
import { loadWorkerConfig, type WorkerConfig } from '../src/config.js';
import { ensureImages } from '../src/docker.js';
import { executeRun } from '../src/execute.js';
import { git, startGitServer, type GitServer } from './gitServer.js';

const dockerAvailable = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const root = fileURLToPath(new URL('../../..', import.meta.url));
const WORKER_TOKEN = 'worker-token-0123456789';
const INSTALL_TOKEN = `ghs_${randomBytes(12).toString('hex')}`;
const SECRET_VALUE = `s3cr3t-${randomBytes(8).toString('hex')}`;
const MASTER = randomBytes(32).toString('base64');
const images = { runner: `greenproof-runner:test-task9-${process.pid}`, egress: `greenproof-egress:test-task9-${process.pid}` };

const suiteYaml = (command: string) => `app:\n  base_url: \${APP_ORIGIN}\n  base_url_env: APP_ORIGIN\nproxy:\n  mode: system\nrun:\n  command: ${command}\n`;

describe.skipIf(!dockerAvailable)('hosted worker: прогон в контейнере (docker)', () => {
  let db: TestDb;
  let gh: FakeGitHub;
  let gitSrv: GitServer;
  let gitRoot: string;
  let api: ReturnType<typeof buildServer>;
  let apiUrl: string;
  let stand: { url: string; stop(): Promise<void> };
  let cfg: WorkerConfig;
  let tenant: string;
  const sha: Record<string, string> = {};
  const repoIds: Record<string, string> = {};
  const q = async (sql: string, p: unknown[] = []) => (await db.pool.query(sql, p)).rows;

  function makeRepo(name: string, populate: (dir: string) => void): void {
    const work = join(gitRoot, 'work', name);
    mkdirSync(work, { recursive: true });
    populate(work);
    git(work, 'init');
    git(work, 'add', '.');
    git(work, 'commit', '-m', name);
    sha[name] = git(work, 'rev-parse', 'HEAD');
    const bare = join(gitRoot, 'srv', 'acme', `${name}.git`);
    mkdirSync(join(gitRoot, 'srv', 'acme'), { recursive: true });
    git(gitRoot, 'clone', '--bare', work, bare);
    git(bare, 'config', 'uploadpack.allowFilter', 'true');
    git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  }

  async function addRepo(name: string, installation: number, baseUrl: string | null): Promise<void> {
    repoIds[name] = (await q(
      `INSERT INTO repos (tenant_id, installation_id, full_name, base_url, variables) VALUES ($1, $2, $3, $4, '{"STAND_NOTE":"x"}') RETURNING id`,
      [tenant, installation, `acme/${name}`, baseUrl],
    ))[0].id;
  }

  async function claimRun(name: string, api2: WorkerApi): Promise<ClaimResponse> {
    await enqueue(db.pool, { tenantId: tenant, repoId: repoIds[name]!, commitSha: sha[name] ?? 'a'.repeat(40), ref: 'refs/heads/main' });
    const c = await api2.claim({ leaseSec: 120, workerId: 'e2e' });
    expect(c).not.toBeNull();
    return c!;
  }

  const leftovers = (runId: string) => {
    const ps = execFileSync('docker', ['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${runId}`], { encoding: 'utf8' }).trim();
    const nets = execFileSync('docker', ['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${runId}`], { encoding: 'utf8' }).trim();
    return `${ps}${nets}`;
  };

  beforeAll(async () => {
    db = await createTestDb();
    await migrate(db.pool);
    gh = await startFakeGitHub();
    gh.installations.set(7, { status: 201, token: INSTALL_TOKEN, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    gh.installations.set(8, { status: 404 });
    gitRoot = mkdtempSync(join(tmpdir(), 'gp-e2e9-'));
    makeRepo('app', (d) => { cpSync(join(root, 'fixtures/suite-node'), d, { recursive: true, filter: (s) => !s.includes('/reports') }); });
    makeRepo('slow', (d) => writeFileSync(join(d, 'greenproof.yml'), suiteYaml('sleep 600')));
    gitSrv = await startGitServer(gitRoot, { '/acme/': INSTALL_TOKEN });
    stand = await startDemoApp(0, { host: '0.0.0.0' }); // контейнер на Linux ходит через мост Docker

    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const github = createGitHubClient({ appId: '1', privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), apiUrl: gh.url });
    const secrets = createSecretStore(db.pool, Buffer.from(MASTER, 'base64'));
    api = buildServer({ db: db.pool, config: loadConfig({ DATABASE_URL: 'x', GREENPROOF_WORKER_TOKEN: WORKER_TOKEN, GREENPROOF_MASTER_KEY: MASTER }), github, secrets });
    apiUrl = await api.listen({ port: 0, host: '127.0.0.1' });

    tenant = (await q(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 't') RETURNING id`))[0].id;
    await q(`INSERT INTO installations (id, tenant_id, account_login) VALUES (7, $1, 'acme'), (8, $1, 'gone')`, [tenant]);
    const standOnHost = `http://host.docker.internal:${new URL(stand.url).port}`;
    await addRepo('app', 7, standOnHost);
    await addRepo('slow', 7, standOnHost);
    await addRepo('revoked', 8, standOnHost);
    await addRepo('nostand', 7, null);
    await secrets.put(repoIds.app!, 'DB_PASS', SECRET_VALUE);

    cfg = loadWorkerConfig({
      GREENPROOF_API_URL: apiUrl,
      GREENPROOF_WORKER_TOKEN: WORKER_TOKEN,
      GREENPROOF_RUNNER_IMAGE: images.runner,
      GREENPROOF_EGRESS_IMAGE: images.egress,
      GREENPROOF_GIT_BASE_URL: gitSrv.url,
      GREENPROOF_HOST_GATEWAY: '1',
    });
    cfg.heartbeatMs = 1000;
    await ensureImages(cfg);
    // адрес host.docker.internal, как его видит egress: оператор разрешает ровно его
    const ip = execFileSync('docker', ['run', '--rm', '--add-host', 'host.docker.internal:host-gateway', '--entrypoint', 'node', images.egress, '-e', "require('dns').lookup('host.docker.internal',(e,a)=>console.log(a))"], { encoding: 'utf8' }).trim();
    cfg.egressAllowPrivate = [`${ip}/${ip.includes(':') ? 128 : 32}`];
  }, 1_500_000);

  afterAll(async () => {
    await stand?.stop();
    await api?.close();
    await gitSrv?.close();
    await gh?.close();
    await db?.drop();
    if (gitRoot) rmSync(gitRoot, { recursive: true, force: true });
    for (const t of Object.values(images)) spawnSync('docker', ['rmi', '-f', t], { stdio: 'ignore' });
  });

  it('прогон done: отчёт проходит ReportSchema, токена и секрета нет в логах и отчёте, после прогона нет gp-* ', { timeout: 600_000 }, async () => {
    const workerLog: string[] = [];
    const real = createWorkerApi({ apiUrl, token: WORKER_TOKEN });
    const c = await claimRun('app', real);
    await executeRun(c, { api: real, config: cfg, log: (l) => workerLog.push(l) });
    const row = (await q('SELECT status, error_code, error_message, report, log FROM runs WHERE id = $1', [c.run.id]))[0];
    expect(row.status, `${row.error_code}: ${row.error_message}\n${row.log}`).toBe('done');
    const report = ReportSchema.parse(row.report);
    // набор реально запустился: junit разобран, оба теста прошли базовый прогон (регресс L1: ro-том ломал `mkdir -p reports`)
    expect(report.degraded).not.toContain('no-junit');
    expect(report.tests.map((t) => t.baseline)).toEqual(['passed', 'passed']);
    expect(String(row.log)).toContain('git clone');
    for (const hay of [String(row.log ?? ''), JSON.stringify(row.report), workerLog.join('\n')]) {
      expect(hay).not.toContain(INSTALL_TOKEN);
      expect(hay).not.toContain(SECRET_VALUE);
    }
    expect(gitSrv.auths.some((a) => a !== undefined)).toBe(true);
    expect(leftovers(c.run.id)).toBe('');
  });

  it('снятая установка: failed, github_access_revoked и текст из ограничений', { timeout: 120_000 }, async () => {
    const real = createWorkerApi({ apiUrl, token: WORKER_TOKEN });
    const c = await claimRun('revoked', real);
    await executeRun(c, { api: real, config: cfg });
    const row = (await q('SELECT status, error_code, error_message FROM runs WHERE id = $1', [c.run.id]))[0];
    expect(row.status).toBe('failed');
    expect(row.error_code).toBe('github_access_revoked');
    expect(row.error_message).toContain('Доступ к репозиторию отозван');
    expect(row.error_message).toContain('Переустановите приложение.');
    expect(leftovers(c.run.id)).toBe('');
  });

  it('base_url не задан: stand_unavailable до клона и без docker', { timeout: 60_000 }, async () => {
    const real = createWorkerApi({ apiUrl, token: WORKER_TOKEN });
    const before = gitSrv.requests.length;
    const tokenCalls = gh.tokenRequests.length;
    const c = await claimRun('nostand', real);
    await executeRun(c, { api: real, config: cfg });
    const row = (await q('SELECT status, error_code, error_message FROM runs WHERE id = $1', [c.run.id]))[0];
    expect(row).toMatchObject({ status: 'failed', error_code: 'stand_unavailable' });
    expect(row.error_message).toContain('модель B');
    expect(gitSrv.requests.length).toBe(before);
    expect(gh.tokenRequests.length).toBe(tokenCalls);
  });

  it('жёсткий таймаут: контейнер убит, failed/timeout, уборка', { timeout: 300_000 }, async () => {
    const real = createWorkerApi({ apiUrl, token: WORKER_TOKEN });
    const c = await claimRun('slow', real);
    await executeRun(c, { api: real, config: { ...cfg, runTimeoutSec: 20, heartbeatMs: 5000 } });
    const row = (await q('SELECT status, error_code FROM runs WHERE id = $1', [c.run.id]))[0];
    expect(row).toMatchObject({ status: 'failed', error_code: 'timeout' });
    expect(leftovers(c.run.id)).toBe('');
  });

  it('потеря аренды (409 на heartbeat): контейнер убит, finish не вызывается, уборка', { timeout: 300_000 }, async () => {
    const real = createWorkerApi({ apiUrl, token: WORKER_TOKEN });
    const finishes: FinishInput[] = [];
    const wrapped: WorkerApi = {
      ...real,
      heartbeat: async () => false,
      finish: async (id, a, input) => { finishes.push(input); return real.finish(id, a, input); },
    };
    const c = await claimRun('slow', real);
    const t0 = Date.now();
    await executeRun(c, { api: wrapped, config: { ...cfg, runTimeoutSec: 250, heartbeatMs: 3000 } });
    expect(Date.now() - t0).toBeLessThan(200_000);
    expect(finishes).toEqual([]);
    expect((await q('SELECT status FROM runs WHERE id = $1', [c.run.id]))[0].status).toBe('running');
    expect(leftovers(c.run.id)).toBe('');
  });
});
