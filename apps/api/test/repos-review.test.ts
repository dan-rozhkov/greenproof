import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { issueToken } from '../src/auth.js';
import { buildServer } from '../src/server.js';
import { normalizeRepoName } from '../src/index.js';
import { createTestDb, type TestDb } from './helpers.js';

describe('правки по ревью Task 2', () => {
  let t: TestDb;
  let tok: string;
  const KEY = randomBytes(32).toString('base64');
  const h = () => ({ authorization: `Bearer ${tok}` });
  const server = () => buildServer({ db: t.pool, config: loadConfig({ DATABASE_URL: 'x', GREENPROOF_MASTER_KEY: KEY }) });
  const put = (payload: unknown, url = '/v1/repos/Acme/Rev') => server().inject({ method: 'PUT', url, headers: h(), payload: payload as object });

  beforeAll(async () => {
    t = await createTestDb();
    await migrate(t.pool);
    const id = (await t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'a') RETURNING id`)).rows[0].id;
    tok = await issueToken(t.pool, id);
  });
  afterAll(async () => { await t.drop(); });

  it('1: нулевой символ даёт 400, а не 500', async () => {
    for (const bad of [{ variables: { A: 'x\u0000y' } }, { base_url: 'https://a.com/\u0000' }, { egress_allow: ['a\u0000.com'] }]) {
      const r = await put(bad);
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
    }
    await put({});
    const r = await server().inject({ method: 'PUT', url: '/v1/repos/Acme/Rev/secrets/k', headers: h(), payload: { value: 'a\u0000b' } });
    expect(r.statusCode).toBe(400);
  });

  it('2: имя репозитория регистронезависимо', async () => {
    expect(normalizeRepoName('Acme/Web')).toBe('acme/web');
    await put({ variables: { A: '1' } }, '/v1/repos/Acme/CaseTest');
    const g = await server().inject({ url: '/v1/repos/ACME/casetest', headers: h() });
    expect(g.statusCode).toBe(200);
    expect(g.json().full_name).toBe('acme/casetest');
    await put({ variables: { B: '2' } }, '/v1/repos/acme/CASETEST');
    const n = await t.pool.query(`SELECT count(*)::int AS n FROM repos WHERE lower(full_name)='acme/casetest'`);
    expect(n.rows[0].n).toBe(1);
  });

  it('3: мастер-ключ проверяется в loadConfig', () => {
    for (const bad of ['!!!', randomBytes(16).toString('base64'), randomBytes(33).toString('base64'), 'abc', KEY.slice(0, -1)]) {
      expect(() => loadConfig({ DATABASE_URL: 'x', GREENPROOF_MASTER_KEY: bad }), bad).toThrow(/GREENPROOF_MASTER_KEY/);
    }
    expect(loadConfig({ DATABASE_URL: 'x', GREENPROOF_MASTER_KEY: KEY }).masterKey).toBe(KEY);
  });

  it('5: сообщение об имени переменной своё', async () => {
    const r = await put({ variables: { lower: 'x' } });
    expect(r.json().message).toContain('имя переменной');
  });

  it('6: лимиты', async () => {
    const vars = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`V${i}`, 'x']));
    expect((await put({ variables: vars(101) })).statusCode).toBe(400);
    expect((await put({ variables: vars(100) })).statusCode).toBe(200);
    expect((await put({ variables: { ['A'.repeat(65)]: 'x' } })).statusCode).toBe(400);
    expect((await put({ variables: { A: 'x'.repeat(4097) } })).statusCode).toBe(400);
    expect((await put({ egress_allow: Array.from({ length: 51 }, (_, i) => `h${i}.example.com`) })).statusCode).toBe(400);
    expect((await put({ egress_allow: Array.from({ length: 50 }, (_, i) => `h${i}.example.com`) })).statusCode).toBe(200);
    const s = server();
    const sec = (n: string, value: string) => s.inject({ method: 'PUT', url: '/v1/repos/acme/rev/secrets/' + n, headers: h(), payload: { value } });
    expect((await sec('big', 'x'.repeat(16 * 1024 + 1))).statusCode).toBe(400);
    expect((await sec('big', 'x'.repeat(16 * 1024))).statusCode).toBe(204);
    for (let i = 1; i < 100; i++) expect((await sec(`s${i}`, 'v')).statusCode).toBe(204);
    expect((await sec('s100', 'v')).statusCode).toBe(400);
    expect((await sec('s1', 'new')).statusCode).toBe(204);
  });

  it('7: логин и пароль в base_url запрещены', async () => {
    for (const u of ['https://user:pw@a.com', 'https://user@a.com']) {
      const r = await put({ base_url: u });
      expect(r.statusCode).toBe(400);
      expect(r.json().message).toContain('Логин и пароль в base_url не храним');
    }
  });

  it('8: DELETE секрета валидирует имя и отдаёт 404, если нечего удалять', async () => {
    const s = server();
    await put({}, '/v1/repos/acme/del');
    await s.inject({ method: 'PUT', url: '/v1/repos/acme/del/secrets/k', headers: h(), payload: { value: 'v' } });
    const del = (n: string) => s.inject({ method: 'DELETE', url: `/v1/repos/acme/del/secrets/${n}`, headers: h() });
    expect((await del('BAD')).statusCode).toBe(400);
    expect((await del('missing')).statusCode).toBe(404);
    expect((await del('k')).statusCode).toBe(204);
    expect((await del('k')).statusCode).toBe(404);
  });
});

describe('PUBLIC_URL в production', () => {
  it('обязателен при NODE_ENV=production, иначе допускается без него', () => {
    expect(() => loadConfig({ DATABASE_URL: 'x', NODE_ENV: 'production' })).toThrow(/PUBLIC_URL/);
    expect(loadConfig({ DATABASE_URL: 'x', NODE_ENV: 'production', PUBLIC_URL: 'https://gp.example.com' }).publicUrl).toBe('https://gp.example.com');
    expect(loadConfig({ DATABASE_URL: 'x' }).publicUrl).toBeUndefined();
  });
});
