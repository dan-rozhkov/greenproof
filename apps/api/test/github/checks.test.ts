import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { CHECK_RUN_NAME, GateTooLargeError, GitHubPermissionError, GitHubRejectedError, createGitHubClient } from '../../src/github/app.js';
import { startFakeGitHub, type FakeGitHub } from './fake-github.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const NOW = 1_800_000_000_000;

let fake: FakeGitHub;
beforeEach(async () => {
  fake = await startFakeGitHub();
  fake.installations.set(1, { status: 201, token: 'ghs_secret_token', expiresAt: new Date(NOW + 3_600_000).toISOString() });
});
afterEach(() => fake.close());
const mk = () => createGitHubClient({ appId: '1', privateKeyPem: pem, apiUrl: fake.url, now: () => NOW });
const files = (n: number) => Array.from({ length: n }, (_, i) => ({ filename: `f${i}.ts`, status: 'modified' }));

describe('listPullFiles', () => {
  it('склеивает две страницы (100 + 30)', async () => {
    fake.pullFiles.set('acme/web#5', files(130));
    const r = await mk().listPullFiles(1, 'acme/web', 5);
    expect(r).toHaveLength(130);
    expect(r[129]).toEqual({ path: 'f129.ts', status: 'modified' });
  });
  it('3000 файлов — GateTooLargeError', async () => {
    fake.pullFiles.set('acme/web#5', files(3000));
    await expect(mk().listPullFiles(1, 'acme/web', 5)).rejects.toBeInstanceOf(GateTooLargeError);
  });
  it('2999 файлов — читается целиком', async () => {
    fake.pullFiles.set('acme/web#5', files(2999));
    expect(await mk().listPullFiles(1, 'acme/web', 5)).toHaveLength(2999);
  });
});

describe('check runs', () => {
  it('createCheckRun шлёт имя проверки; тело не содержит токена', async () => {
    const id = await mk().createCheckRun(1, 'acme/web', { name: CHECK_RUN_NAME, headSha: 'abc', status: 'queued' });
    expect(id).toBe(fake.checkRuns[0]!.id);
    expect(fake.checkRuns[0]!.created).toMatchObject({ name: 'greenproof / test strength', head_sha: 'abc', status: 'queued' });
    expect(JSON.stringify(fake.checkRuns[0]!.created)).not.toContain('ghs_secret_token');
    expect(fake.checkRuns[0]!.authorization).toBe('Bearer ghs_secret_token');
  });

  it('403 «Resource not accessible» — GitHubPermissionError с кодом gate_permissions_missing', async () => {
    fake.checksStatus = 403;
    const p = mk().createCheckRun(1, 'acme/web', { name: CHECK_RUN_NAME, headSha: 'abc', status: 'queued' });
    await expect(p).rejects.toBeInstanceOf(GitHubPermissionError);
    await expect(p).rejects.toMatchObject({ code: 'gate_permissions_missing' });
  });

  it('404 на создании проверки — тоже «нет прав» (GitHub скрывает репозиторий без права checks)', async () => {
    fake.checksStatus = 404;
    await expect(mk().createCheckRun(1, 'acme/web', { name: CHECK_RUN_NAME, headSha: 'abc', status: 'queued' })).rejects.toBeInstanceOf(GitHubPermissionError);
  });

  it('422 на создании проверки (коммита нет) — GitHubRejectedError, не повторяемая ошибка', async () => {
    fake.checksStatus = 422;
    const p = mk().createCheckRun(1, 'acme/web', { name: CHECK_RUN_NAME, headSha: 'gone', status: 'queued' });
    await expect(p).rejects.toBeInstanceOf(GitHubRejectedError);
    await expect(p).rejects.toMatchObject({ code: 'gate_check_rejected' });
  });

  it('зависший ответ GitHub обрывается по таймауту запроса', async () => {
    const hang = createServer(() => undefined);
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    try {
      const port = (hang.address() as { port: number }).port;
      const c = createGitHubClient({ appId: '1', privateKeyPem: pem, apiUrl: `http://127.0.0.1:${port}`, now: () => NOW, timeoutMs: 100 });
      await expect(c.createCheckRun(1, 'acme/web', { name: CHECK_RUN_NAME, headSha: 'abc', status: 'queued' })).rejects.toThrow();
    } finally {
      hang.closeAllConnections();
      hang.close();
    }
  });

  it('updateCheckRun шлёт PATCH с conclusion, output и details_url', async () => {
    const c = mk();
    const id = await c.createCheckRun(1, 'acme/web', { name: CHECK_RUN_NAME, headSha: 'abc', status: 'queued' });
    await c.updateCheckRun(1, 'acme/web', id, {
      status: 'completed',
      conclusion: 'failure',
      output: { title: 'T', summary: 'S' },
      detailsUrl: 'https://x/r/1',
    });
    expect(fake.checkRuns[0]!.patches[0]).toEqual({
      status: 'completed',
      conclusion: 'failure',
      output: { title: 'T', summary: 'S' },
      details_url: 'https://x/r/1',
    });
  });
});

describe('listSuccessfulDeployments', () => {
  it('возвращает только деплои с последним статусом success и адресом', async () => {
    fake.deployments.set('acme/web@abc', [
      { id: 1, environment: 'Preview', state: 'success', url: 'https://p.example.com' },
      { id: 2, environment: 'Preview', state: 'failure' },
      { id: 3, environment: 'production', state: 'success' },
    ]);
    expect(await mk().listSuccessfulDeployments(1, 'acme/web', 'abc')).toEqual([{ environment: 'Preview', url: 'https://p.example.com' }]);
    expect(await mk().listSuccessfulDeployments(1, 'acme/web', 'zzz')).toEqual([]);
  });
});
