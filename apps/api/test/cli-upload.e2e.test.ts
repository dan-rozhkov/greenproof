import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttp } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { issueToken } from '../src/auth.js';
import { buildServer } from '../src/server.js';
import { createTestDb, type TestDb } from './helpers.js';

// Лежит в проекте service (нужна БД), поэтому не в apps/cli/test (проект unit без globalSetup).
const root = fileURLToPath(new URL('../../../', import.meta.url));
const cli = join(root, 'apps/cli/dist/cli.js');
const suite = join(root, 'fixtures/suite-node');

interface Res { code: number; stdout: string; stderr: string }
const run = (args: string[], env: Record<string, string>): Promise<Res> =>
  new Promise((resolve) => {
    execFile('node', [cli, ...args], { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? ((err as { code?: number }).code ?? 1) : 0;
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr });
    });
  });

describe('greenproof run --upload', () => {
  let t: TestDb;
  let app: { url: string; stop(): Promise<void> };
  let api: FastifyInstance;
  let apiUrl: string;
  let token: string;
  let tmp: string;
  let catalog: string;

  beforeAll(async () => {
    execFileSync('npx', ['tsc', '-b'], { cwd: root, stdio: 'inherit' });
    t = await createTestDb();
    await migrate(t.pool);
    const tenant = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'a') RETURNING id`)).rows[0].id;
    token = await issueToken(t.pool, tenant);
    api = buildServer({ db: t.pool, config: loadConfig({ DATABASE_URL: 'x' }) });
    apiUrl = await api.listen({ port: 0, host: '127.0.0.1' });
    app = await startDemoApp(0);
    tmp = await mkdtemp(join(tmpdir(), 'gp-upload-'));
    catalog = join(tmp, 'catalog.yml');
    await writeFile(catalog, '- id: api-500-plan\n  match: { method: GET, path: /api/plan }\n  action: { fail: 500 }\n');
  }, 180_000);
  afterAll(async () => {
    await app?.stop();
    await api?.close();
    await t?.drop();
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  it('загружает отчёт, печатает ссылку, страница открывается', { timeout: 300_000 }, async () => {
    const out = join(tmp, 'out');
    const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', out, '--upload'], {
      GREENPROOF_API_URL: apiUrl, GREENPROOF_TOKEN: token, GITHUB_REPOSITORY: 'Acme/Web', GITHUB_SHA: 'deadbeef', GITHUB_REF: 'refs/heads/main',
    });
    expect(r.code, r.stderr).toBe(0);
    const m = /Ссылка на отчёт: (http:\/\/\S+\/r\/\S+)/.exec(r.stdout);
    expect(m, r.stdout).not.toBeNull();
    const page = await fetch(m![1]!);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(await page.text()).toContain('<html');
    const row = (await t.pool.query('SELECT source, status, repo_name, commit_sha, ref FROM runs')).rows[0];
    expect(row).toEqual({ source: 'agent', status: 'done', repo_name: 'acme/web', commit_sha: 'deadbeef', ref: 'refs/heads/main' });
    expect(await readFile(join(out, 'report.json'), 'utf8')).toContain('api-500-plan');
  });

  it('ошибка загрузки: отчёт остаётся локально, код 3, причина в тексте', { timeout: 300_000 }, async () => {
    const out = join(tmp, 'out-fail');
    const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', out, '--upload'], {
      GREENPROOF_API_URL: apiUrl, GREENPROOF_TOKEN: 'gp_' + '0'.repeat(32),
    });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('Не удалось загрузить отчёт');
    expect(r.stderr).toContain('401');
    expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('<html');
  });

  it('--upload без GREENPROOF_API_URL/TOKEN: код 2 до запуска набора', async () => {
    const r = await run(['run', suite, '--base-url', app.url, '--out', join(tmp, 'out-noenv'), '--upload'], { GREENPROOF_API_URL: '', GREENPROOF_TOKEN: '' });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('GREENPROOF_API_URL');
  });

  it('обрыв ответа после заголовков: код 3, а не внутренняя ошибка', { timeout: 300_000 }, async () => {
    const srv = createHttp((_q, res) => {
      res.writeHead(201, { 'content-type': 'application/json', 'content-length': '500' });
      res.flushHeaders();
      res.write('{"ur');
      setTimeout(() => res.destroy(), 50);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', join(tmp, 'out-cut'), '--upload'], {
        GREENPROOF_API_URL: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, GREENPROOF_TOKEN: token,
      });
      expect(r.code, r.stderr).toBe(3);
      expect(r.stderr).toContain('Не удалось загрузить отчёт');
      expect(r.stderr).not.toContain('Внутренняя ошибка');
    } finally {
      srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
    }
  });

  it('SIGINT во время загрузки: код 130, ссылка не печатается', { timeout: 300_000 }, async () => {
    let gotRequest!: () => void;
    const seen = new Promise<void>((r) => { gotRequest = r; });
    const srv = createHttp(() => gotRequest()); // не отвечает
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const child = spawn('node', [cli, 'run', suite, '--base-url', app.url, '--catalog', catalog, '--out', join(tmp, 'out-int'), '--upload'], {
        env: { ...process.env, GREENPROOF_API_URL: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, GREENPROOF_TOKEN: token },
      });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d; });
      const exit = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
      await seen;
      child.kill('SIGINT');
      expect(await exit).toBe(130);
      expect(stdout).not.toContain('Ссылка на отчёт');
    } finally {
      srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
    }
  });
});
