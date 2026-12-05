import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { issueToken } from '../src/auth.js';
import { buildServer } from '../src/server.js';
import { createSecretStore, SecretDecryptError } from '../src/secrets.js';
import { createTestDb, type TestDb } from './helpers.js';

const KEY = randomBytes(32);
const PLAIN = 'sup3r-s3cret-value-ZZZ';

describe('секреты и настройки репозитория', () => {
  let t: TestDb;
  let tokA: string;
  let tokB: string;
  const auth = (tok: string) => ({ authorization: `Bearer ${tok}` });
  const server = () => buildServer({ db: t.pool, config: loadConfig({ DATABASE_URL: 'x', GREENPROOF_MASTER_KEY: KEY.toString('base64') }) });

  beforeAll(async () => {
    t = await createTestDb();
    await migrate(t.pool);
    const a = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'a') RETURNING id`)).rows[0].id;
    const b = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'b') RETURNING id`)).rows[0].id;
    tokA = await issueToken(t.pool, a);
    tokB = await issueToken(t.pool, b);
  });
  afterAll(async () => { await t.drop(); });

  async function repoId(full: string, tok = tokA) {
    const s = server();
    await s.inject({ method: 'PUT', url: `/v1/repos/${full}`, headers: auth(tok), payload: {} });
    return (await t.pool.query('SELECT id FROM repos WHERE full_name=$1', [full])).rows[0].id as string;
  }

  it('шифротекст не равен открытому тексту, roundtrip работает', async () => {
    const id = await repoId('acme/one');
    const store = createSecretStore(t.pool, KEY);
    await store.put(id, 'api-key', PLAIN);
    const row = (await t.pool.query('SELECT * FROM repo_secrets WHERE repo_id=$1', [id])).rows[0];
    expect(Buffer.from(row.ciphertext).toString('utf8')).not.toBe(PLAIN);
    expect(JSON.stringify(row)).not.toContain(PLAIN);
    expect(await store.getAll(id)).toEqual({ 'api-key': PLAIN });
    await store.put(id, 'api-key', 'new');
    expect(await store.getAll(id)).toEqual({ 'api-key': 'new' });
    await store.delete(id, 'api-key');
    expect(await store.getAll(id)).toEqual({});
  });

  it('другой мастер-ключ даёт SecretDecryptError, а не мусор', async () => {
    const id = await repoId('acme/two');
    await createSecretStore(t.pool, KEY).put(id, 'k', PLAIN);
    await expect(createSecretStore(t.pool, randomBytes(32)).getAll(id)).rejects.toBeInstanceOf(SecretDecryptError);
  });

  it('шифротекст, скопированный в другую строку, не расшифровывается (AAD)', async () => {
    const id1 = await repoId('acme/three');
    const id2 = await repoId('acme/four');
    const store = createSecretStore(t.pool, KEY);
    await store.put(id1, 'k', PLAIN);
    await t.pool.query(`INSERT INTO repo_secrets (repo_id, name, ciphertext, iv, tag) SELECT $2, name, ciphertext, iv, tag FROM repo_secrets WHERE repo_id=$1`, [id1, id2]);
    await expect(store.getAll(id2)).rejects.toBeInstanceOf(SecretDecryptError);
    await t.pool.query(`INSERT INTO repo_secrets (repo_id, name, ciphertext, iv, tag) SELECT repo_id, 'other', ciphertext, iv, tag FROM repo_secrets WHERE repo_id=$1 AND name='k'`, [id1]);
    await expect(store.getAll(id1)).rejects.toBeInstanceOf(SecretDecryptError);
  });

  it('ключ не 32 байта отвергается', () => {
    expect(() => createSecretStore(t.pool, randomBytes(16))).toThrow();
  });

  it('PUT создаёт репозиторий, GET отдаёт настройки и имена секретов без значений', async () => {
    const s = server();
    const put = await s.inject({ method: 'PUT', url: '/v1/repos/acme/web', headers: auth(tokA), payload: { base_url: 'https://stand.example.com', variables: { API_URL: 'x' }, egress_allow: ['api.example.com', '*.cdn.example.com'] } });
    expect(put.statusCode).toBe(200);
    const sec = await s.inject({ method: 'PUT', url: '/v1/repos/acme/web/secrets/db-password', headers: auth(tokA), payload: { value: PLAIN } });
    expect(sec.statusCode).toBe(204);
    expect(sec.body).toBe('');
    const get = await s.inject({ url: '/v1/repos/acme/web', headers: auth(tokA) });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual({ full_name: 'acme/web', base_url: 'https://stand.example.com', variables: { API_URL: 'x' }, egress_allow: ['api.example.com', '*.cdn.example.com'], secrets: ['db-password'] });
    for (const r of [put, sec, get]) expect(r.body).not.toContain(PLAIN);
    // повторный PUT без полей ничего не затирает
    const again = await s.inject({ method: 'PUT', url: '/v1/repos/acme/web', headers: auth(tokA), payload: {} });
    expect(again.json().base_url).toBe('https://stand.example.com');
    expect(again.json().variables).toEqual({ API_URL: 'x' });
    // base_url: null очищает
    const clr = await s.inject({ method: 'PUT', url: '/v1/repos/acme/web', headers: auth(tokA), payload: { base_url: null } });
    expect(clr.json().base_url).toBeNull();
  });

  it('чужой арендатор получает 404 на всё и не создаёт пересечений', async () => {
    const s = server();
    await s.inject({ method: 'PUT', url: '/v1/repos/acme/priv', headers: auth(tokA), payload: {} });
    await s.inject({ method: 'PUT', url: '/v1/repos/acme/priv/secrets/k', headers: auth(tokA), payload: { value: PLAIN } });
    const reqs = [
      { method: 'GET', url: '/v1/repos/acme/priv' },
      { method: 'PUT', url: '/v1/repos/acme/priv/secrets/k', payload: { value: 'x' } },
      { method: 'DELETE', url: '/v1/repos/acme/priv/secrets/k' },
    ] as const;
    for (const r of reqs) {
      const res = await s.inject({ ...r, headers: auth(tokB) });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain(PLAIN);
    }
    const get = await s.inject({ url: '/v1/repos/acme/priv', headers: auth(tokA) });
    expect(get.json().secrets).toEqual(['k']);
    // PUT у чужого арендатора создаёт его собственную запись, не трогая чужую
    const mine = await s.inject({ method: 'PUT', url: '/v1/repos/acme/priv', headers: auth(tokB), payload: { variables: { X: '1' } } });
    expect(mine.statusCode).toBe(200);
    expect(mine.json().secrets).toEqual([]);
    expect((await s.inject({ url: '/v1/repos/acme/priv', headers: auth(tokA) })).json().variables).toEqual({});
  });

  it('без токена 401, неизвестный репозиторий 404', async () => {
    const s = server();
    expect((await s.inject({ url: '/v1/repos/acme/web' })).statusCode).toBe(401);
    expect((await s.inject({ url: '/v1/repos/acme/nope', headers: auth(tokA) })).statusCode).toBe(404);
    expect((await s.inject({ method: 'PUT', url: '/v1/repos/acme/nope/secrets/k', headers: auth(tokA), payload: { value: 'x' } })).statusCode).toBe(404);
  });

  it('валидация имени секрета', async () => {
    const s = server();
    await repoId('acme/names');
    const put = (name: string) => s.inject({ method: 'PUT', url: `/v1/repos/acme/names/secrets/${encodeURIComponent(name)}`, headers: auth(tokA), payload: { value: 'v' } });
    for (const ok of ['a', 'a-b_c.d', '0abc', 'a'.repeat(64)]) expect((await put(ok)).statusCode).toBe(204);
    for (const bad of ['A', '-a', '_a', '.a', 'a b', 'a'.repeat(65), 'a/b']) expect([400, 404]).toContain((await put(bad)).statusCode);
    for (const bad of ['A', '-a', 'a'.repeat(65)]) expect((await put(bad)).statusCode).toBe(400);
  });

  it('валидация переменных, egress_allow, base_url, значения секрета', async () => {
    const s = server();
    const put = (payload: unknown) => s.inject({ method: 'PUT', url: '/v1/repos/acme/val', headers: auth(tokA), payload: payload as object });
    for (const bad of [
      { variables: { lower: 'x' } }, { variables: { '1A': 'x' } }, { variables: { A: 1 } },
      { egress_allow: ['http://x.com'] }, { egress_allow: ['a.com/path'] }, { egress_allow: ['*'] }, { egress_allow: ['*.com.'] }, { egress_allow: 'a.com' },
      { base_url: 'ftp://x.com' }, { base_url: 'not a url' }, { unknown: 1 },
    ]) expect((await put(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    expect((await put({ egress_allow: ['a.example.com', '*.example.com'], variables: { _A1: '' } })).statusCode).toBe(200);
    for (const body of [{}, { value: '' }, { value: 5 }]) {
      const r = await s.inject({ method: 'PUT', url: '/v1/repos/acme/val/secrets/k', headers: auth(tokA), payload: body });
      expect(r.statusCode).toBe(400);
    }
  });

  it('без мастер-ключа секреты отвечают 503, настройки работают', async () => {
    const s = buildServer({ db: t.pool, config: loadConfig({ DATABASE_URL: 'x' }) });
    expect((await s.inject({ method: 'PUT', url: '/v1/repos/acme/nokey', headers: auth(tokA), payload: {} })).statusCode).toBe(200);
    const r = await s.inject({ method: 'PUT', url: '/v1/repos/acme/nokey/secrets/k', headers: auth(tokA), payload: { value: 'x' } });
    expect(r.statusCode).toBe(503);
    expect(r.json().message).toBe('Хранилище секретов не настроено');
    expect((await s.inject({ method: 'DELETE', url: '/v1/repos/acme/nokey/secrets/k', headers: auth(tokA) })).statusCode).toBe(503);
  });
});
