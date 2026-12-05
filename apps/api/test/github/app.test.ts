import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitHubAccessError, GitHubConfigError, GitHubRateLimitError, createGitHubClient } from '../../src/github/app.js';
import { verifyWebhook } from '../../src/github/webhook.js';
import { startFakeGitHub, type FakeGitHub } from './fake-github.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

let fake: FakeGitHub;
let nowMs = 1_800_000_000_000;
beforeEach(async () => {
  fake = await startFakeGitHub();
  nowMs = 1_800_000_000_000;
});
afterEach(() => fake.close());

const mk = (key = pem) => createGitHubClient({ appId: '12345', privateKeyPem: key, apiUrl: fake.url, now: () => nowMs });
const future = (min: number) => new Date(nowMs + min * 60_000).toISOString();

describe('appJwt', () => {
  it('RS256, iat = now-60, exp = now+540, iss = appId, подпись проверяется публичным ключом', async () => {
    fake.installations.set(1, { status: 201, token: 't', expiresAt: future(60) });
    await mk().installationToken(1);
    const jwt = fake.tokenRequests[0]!.replace(/^Bearer /, '');
    const [h, p, s] = jwt.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    const nowS = nowMs / 1000;
    expect(claims).toEqual({ iat: nowS - 60, exp: nowS + 540, iss: '12345' });
    const v = createVerify('RSA-SHA256').update(`${h}.${p}`);
    expect(v.verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true);
  });

  it('принимает PEM в base64', async () => {
    fake.installations.set(1, { status: 201, token: 't', expiresAt: future(60) });
    await mk(Buffer.from(pem).toString('base64')).installationToken(1);
    expect(fake.tokenRequests[0]).toMatch(/^Bearer ey/);
  });
});

describe('installationToken', () => {
  it('кэширует до expiresAt − 5 минут', async () => {
    fake.installations.set(1, { status: 201, token: 'tok1', expiresAt: future(60) });
    const c = mk();
    expect(await c.installationToken(1)).toEqual({ token: 'tok1', expiresAt: future(60) });
    await c.installationToken(1);
    expect(fake.tokenRequests).toHaveLength(1);
    nowMs += 54 * 60_000;
    await c.installationToken(1);
    expect(fake.tokenRequests).toHaveLength(1);
    fake.installations.set(1, { status: 201, token: 'tok2', expiresAt: future(120) });
    nowMs += 90_000;
    expect((await c.installationToken(1)).token).toBe('tok2');
    expect(fake.tokenRequests).toHaveLength(2);
  });

  it('minValidityMs: кэш с меньшим остатком обходится, выпускается свежий токен', async () => {
    fake.installations.set(1, { status: 201, token: 'tok1', expiresAt: future(60) });
    const c = mk();
    await c.installationToken(1);
    nowMs += 35 * 60_000; // осталось 25 минут: для обычных нужд токен ещё годен
    expect((await c.installationToken(1)).token).toBe('tok1');
    fake.installations.set(1, { status: 201, token: 'tok2', expiresAt: future(60) });
    expect((await c.installationToken(1, { minValidityMs: 30 * 60_000 })).token).toBe('tok2');
    expect(fake.tokenRequests).toHaveLength(2);
    // свежий токен лежит в кэше и годен дальше
    expect((await c.installationToken(1, { minValidityMs: 30 * 60_000 })).token).toBe('tok2');
    expect(fake.tokenRequests).toHaveLength(2);
  });

  it.each([404, 403])('%i → github_access_revoked с русским текстом', async (status) => {
    fake.installations.set(7, { status });
    const err = await mk().installationToken(7).catch((e) => e);
    expect(err).toBeInstanceOf(GitHubAccessError);
    expect(err.code).toBe('github_access_revoked');
    expect(err.message).toBe(
      'Доступ к репозиторию отозван: приложение greenproof удалено или не имеет доступа к установке 7. Переустановите приложение.',
    );
  });

  it('несуществующая установка → github_access_revoked', async () => {
    await expect(mk().installationToken(99)).rejects.toMatchObject({ code: 'github_access_revoked' });
  });

  it('401 → GitHubConfigError (JWT отклонён), не revoked', async () => {
    fake.installations.set(7, { status: 401 });
    const err = await mk().installationToken(7).catch((e) => e);
    expect(err).toBeInstanceOf(GitHubConfigError);
    expect(err.code).toBe('github_app_misconfigured');
    expect(err.message).toBe('GitHub отклонил JWT приложения: проверьте GITHUB_APP_ID, ключ и часы сервера');
  });

  it('403/429 с лимитом → GitHubRateLimitError с retryAfterSec', async () => {
    fake.rateLimit = { status: 403, headers: { 'x-ratelimit-remaining': '0', 'retry-after': '42' } };
    const e1 = await mk().installationToken(1).catch((e) => e);
    expect(e1).toBeInstanceOf(GitHubRateLimitError);
    expect(e1.retryAfterSec).toBe(42);
    fake.rateLimit = { status: 429, headers: { 'retry-after': '5' } };
    expect(await mk().installationToken(1).catch((e) => e)).toBeInstanceOf(GitHubRateLimitError);
  });

  it('параллельные запросы делят один выпуск; сбой не кэшируется', async () => {
    fake.installations.set(1, { status: 201, token: 'tok', expiresAt: future(60) });
    const c = mk();
    await Promise.all([c.installationToken(1), c.installationToken(1), c.installationToken(1)]);
    expect(fake.tokenRequests).toHaveLength(1);
    fake.installations.set(2, { status: 403 });
    const c2 = mk();
    await expect(c2.installationToken(2)).rejects.toBeInstanceOf(GitHubAccessError);
    fake.installations.set(2, { status: 201, token: 'ok', expiresAt: future(60) });
    expect((await c2.installationToken(2)).token).toBe('ok');
  });

  it('ответ без token/expires_at → ошибка', async () => {
    fake.installations.set(1, { status: 201 });
    await expect(mk().installationToken(1)).rejects.toThrow(/некорректный ответ/);
  });
});

describe('приватный ключ', () => {
  it('PEM с литеральными \\n (из env)', async () => {
    fake.installations.set(1, { status: 201, token: 't', expiresAt: future(60) });
    await mk(pem.trim().replace(/\n/g, '\\n')).installationToken(1);
    expect(fake.tokenRequests[0]).toMatch(/^Bearer ey/);
  });
});

describe('getFile', () => {
  beforeEach(() => fake.installations.set(1, { status: 201, token: 'T', expiresAt: future(60) }));

  it('читает raw содержимое, шлёт Accept и ref', async () => {
    fake.files.set('o/r@main:dir/greenproof.yml', 'a: 1\n');
    expect(await mk().getFile(1, 'o/r', 'dir/greenproof.yml', 'main')).toBe('a: 1\n');
    expect(fake.lastFileRequest).toMatchObject({ accept: 'application/vnd.github.raw', authorization: 'Bearer T' });
    expect(fake.lastFileRequest!.url).toContain('ref=main');
  });

  it('404 файла при видимом репозитории → null', async () => {
    fake.repos.add('o/r');
    expect(await mk().getFile(1, 'o/r', 'greenproof.yml', 'main')).toBeNull();
  });

  it('404 файла и 404 репозитория → github_access_revoked с репозиторием', async () => {
    fake.repos.add('o/other');
    const err = await mk().getFile(1, 'o/r', 'greenproof.yml', 'main').catch((e) => e);
    expect(err).toBeInstanceOf(GitHubAccessError);
    expect(err.code).toBe('github_access_revoked');
    expect(err.message).toContain('o/r');
  });

  it('403 → GitHubAccessError и сброс кэша токена', async () => {
    fake.forbiddenRepos.add('o/r');
    const c = mk();
    const err = await c.getFile(1, 'o/r', 'greenproof.yml', 'main').catch((e) => e);
    expect(err).toBeInstanceOf(GitHubAccessError);
    expect(err.message).toContain('Переустановите приложение.');
    await c.installationToken(1);
    expect(fake.tokenRequests).toHaveLength(2);
  });

  it('401 по токену из кэша → токен перевыпускается, запрос повторяется', async () => {
    fake.files.set('o/r@main:f', 'x');
    const c = mk();
    await c.installationToken(1);
    fake.badTokens.add('T');
    fake.installations.set(1, { status: 201, token: 'T2', expiresAt: future(60) });
    expect(await c.getFile(1, 'o/r', 'f', 'main')).toBe('x');
    expect(fake.tokenRequests).toHaveLength(2);
  });

  it('лимит → GitHubRateLimitError', async () => {
    const c = mk();
    await c.installationToken(1);
    fake.rateLimit = { status: 403, headers: { 'x-ratelimit-remaining': '0' } };
    expect(await c.getFile(1, 'o/r', 'f', 'main').catch((e) => e)).toBeInstanceOf(GitHubRateLimitError);
  });

  it('429 на contents и на проверке репозитория → GitHubRateLimitError', async () => {
    const c = mk();
    await c.installationToken(1);
    fake.rateLimit = { status: 429, headers: { 'retry-after': '7' } };
    const e = await c.getFile(1, 'o/r', 'f', 'main').catch((x) => x);
    expect(e).toBeInstanceOf(GitHubRateLimitError);
    expect(e.retryAfterSec).toBe(7);
  });

  it('429 только на проверке репозитория (после 404 файла) → GitHubRateLimitError', async () => {
    const c = mk();
    await c.installationToken(1);
    fake.repoStatus = 429;
    const e = await c.getFile(1, 'o/r', 'missing', 'main').catch((x) => x);
    expect(e).toBeInstanceOf(GitHubRateLimitError);
  });

  it('JSON-ответ (каталог/подмодуль) → null', async () => {
    fake.jsonPaths.add('o/r@main:greenproof.yml');
    expect(await mk().getFile(1, 'o/r', 'greenproof.yml', 'main')).toBeNull();
  });
});

describe('verifyWebhook', () => {
  const secret = 's3cret';
  const body = Buffer.from('{"a":1}');
  const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  it('верная подпись', () => expect(verifyWebhook(secret, body, sig)).toBe(true));
  it('неверная подпись', () => {
    expect(verifyWebhook(secret, body, 'sha256=' + '0'.repeat(64))).toBe(false);
    expect(verifyWebhook('other', body, sig)).toBe(false);
    expect(verifyWebhook(secret, Buffer.from('{"a":2}'), sig)).toBe(false);
  });
  it('отсутствующая подпись', () => {
    expect(verifyWebhook(secret, body, undefined)).toBe(false);
    expect(verifyWebhook(secret, body, '')).toBe(false);
  });
  it('другая длина или формат', () => {
    expect(verifyWebhook(secret, body, 'sha256=abcd')).toBe(false);
    expect(verifyWebhook(secret, body, sig + '00')).toBe(false);
    expect(verifyWebhook(secret, body, sig.replace('sha256=', ''))).toBe(false);
  });
});
