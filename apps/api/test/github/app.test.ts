import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitHubAccessError, createGitHubClient } from '../../src/github/app.js';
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
    nowMs += 90_000; // осталось < 5 минут
    expect((await c.installationToken(1)).token).toBe('tok2');
    expect(fake.tokenRequests).toHaveLength(2);
  });

  it.each([404, 401, 403])('%i → github_access_revoked с русским текстом', async (status) => {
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
});

describe('getFile', () => {
  it('читает raw содержимое, шлёт Accept и ref', async () => {
    fake.files.set('o/r@main:dir/greenproof.yml', 'a: 1\n');
    expect(await mk().getFile('T', 'o/r', 'dir/greenproof.yml', 'main')).toBe('a: 1\n');
    expect(fake.lastFileRequest).toMatchObject({
      accept: 'application/vnd.github.raw',
      authorization: 'Bearer T',
    });
    expect(fake.lastFileRequest!.url).toContain('ref=main');
  });
  it('404 → null', async () => {
    expect(await mk().getFile('T', 'o/r', 'greenproof.yml', 'main')).toBeNull();
  });
  it('403 → GitHubAccessError с репозиторием в тексте', async () => {
    fake.forbiddenRepos.add('o/r');
    const err = await mk().getFile('T', 'o/r', 'greenproof.yml', 'main').catch((e) => e);
    expect(err).toBeInstanceOf(GitHubAccessError);
    expect(err.code).toBe('github_access_revoked');
    expect(err.message).toContain('o/r');
    expect(err.message).toContain('Переустановите приложение.');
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
