import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gp-cfg-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const MIN = 'app:\n  base_url: http://localhost:3000\nrun:\n  command: npx playwright test\n';

describe('loadConfig', () => {
  it('run.reset и run.reset_timeout_sec', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN);
    const d = await loadConfig(dir);
    expect(d.run.reset).toBeUndefined();
    expect(d.run.reset_timeout_sec).toBe(120);
    await writeFile(join(dir, 'greenproof.yml'), `${MIN}  reset: npm run db:reset\n  reset_timeout_sec: 30\n`);
    const c = await loadConfig(dir);
    expect(c.run.reset).toBe('npm run db:reset');
    expect(c.run.reset_timeout_sec).toBe(30);
  });

  it('run.inherit_env: loopback → true, иначе false, явное значение сильнее', async () => {
    const remote = MIN.replace('http://localhost:3000', 'https://staging.example.com');
    await writeFile(join(dir, 'greenproof.yml'), MIN);
    expect((await loadConfig(dir)).run.inherit_env).toBe(true);
    await writeFile(join(dir, 'greenproof.yml'), remote);
    expect((await loadConfig(dir)).run.inherit_env).toBe(false);
    await writeFile(join(dir, 'greenproof.yml'), `${remote}  inherit_env: true\n`);
    expect((await loadConfig(dir)).run.inherit_env).toBe(true);
    await writeFile(join(dir, 'greenproof.yml'), `${MIN}  inherit_env: false\n`);
    expect((await loadConfig(dir)).run.inherit_env).toBe(false);
  });

  it('proxy.mode по умолчанию: localhost + playwright → browser, иной раннер → both, явный сохраняется', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN);
    expect((await loadConfig(dir)).proxy.mode).toBe('browser');
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('npx playwright test', 'npx cypress run'));
    expect((await loadConfig(dir)).proxy.mode).toBe('both');
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('http://localhost:3000', 'https://staging.example.com'));
    expect((await loadConfig(dir)).proxy.mode).toBe('both');
    await writeFile(join(dir, 'greenproof.yml'), `${MIN}proxy:\n  mode: base_url\n`);
    expect((await loadConfig(dir)).proxy.mode).toBe('base_url');
  });

  it('loads greenproof.yml with defaults', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN);
    const c = await loadConfig(dir);
    expect(c.app.base_url).toBe('http://localhost:3000');
    expect(c.app.base_url_env).toBe('BASE_URL');
    expect(c.run.timeout_minutes).toBe(20);
    expect(c.budget).toEqual({ max_corruptions_per_area: 8, max_tests_per_corruption: 10, browser_minutes: 60, workers: 1 });
    expect(c.proxy.mode).toBe('browser'); // localhost + playwright
    expect(c.env).toEqual({});
  });

  it('app.insecure_tls: false по умолчанию, можно включить', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN);
    expect((await loadConfig(dir)).app.insecure_tls).toBe(false);
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('http://localhost:3000\n', 'http://localhost:3000\n  insecure_tls: true\n'));
    expect((await loadConfig(dir)).app.insecure_tls).toBe(true);
  });

  it('rejects duplicate corruption ids, naming the id', async () => {
    const rule = (p: string) => `  - id: dup-id\n    match: { method: GET, path: ${p} }\n    action: { fail: 500 }\n`;
    await writeFile(join(dir, 'greenproof.yml'), `${MIN}corruptions:\n${rule('/a')}${rule('/b')}`);
    await expect(loadConfig(dir)).rejects.toThrow(/dup-id/);
  });

  it('run.junit вне каталога набора — ошибка', async () => {
    await writeFile(join(dir, 'greenproof.yml'), `${MIN}  junit: ../out.xml\n`);
    await expect(loadConfig(dir)).rejects.toThrow('run.junit должен лежать внутри набора');
    await writeFile(join(dir, 'greenproof.yml'), `${MIN}  junit: ${join(dir, 'in', 'r.xml')}\n`);
    await expect(loadConfig(dir)).resolves.toBeDefined();
  });

  it('accepts legacy vgate.yml', async () => {
    await writeFile(join(dir, 'vgate.yml'), MIN);
    expect((await loadConfig(dir)).run.command).toBe('npx playwright test');
  });

  it('prefers greenproof.yml when both exist', async () => {
    await writeFile(join(dir, 'vgate.yml'), MIN.replace('npx playwright test', 'old'));
    await writeFile(join(dir, 'greenproof.yml'), MIN);
    expect((await loadConfig(dir)).run.command).toBe('npx playwright test');
  });

  it('rejects missing run.command with readable path in error', async () => {
    await writeFile(join(dir, 'greenproof.yml'), 'app:\n  base_url: http://x\nrun: {}\n');
    await expect(loadConfig(dir)).rejects.toThrow(/run\.command/);
  });

  it('substitutes ${ENV} in base_url', async () => {
    process.env.GP_TEST_HOST = 'http://example.test:1';
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('http://localhost:3000', '${GP_TEST_HOST}'));
    expect((await loadConfig(dir)).app.base_url).toBe('http://example.test:1');
    delete process.env.GP_TEST_HOST;
  });

  it('resolves secret:db-url from GREENPROOF_SECRET_DB_URL', async () => {
    process.env.GREENPROOF_SECRET_DB_URL = 's3cr3t';
    await writeFile(join(dir, 'greenproof.yml'), MIN + 'env:\n  DB: { secret: db-url }\n  PLAIN: x\n');
    const c = await loadConfig(dir);
    expect(c.env).toEqual({ DB: 's3cr3t', PLAIN: 'x' });
    delete process.env.GREENPROOF_SECRET_DB_URL;
  });

  it('missing secret error names the secret', async () => {
    delete process.env.GREENPROOF_SECRET_NOPE_X;
    await writeFile(join(dir, 'greenproof.yml'), MIN + 'env:\n  K: { secret: nope-x }\n');
    await expect(loadConfig(dir)).rejects.toThrow(/nope-x/);
  });
});

describe('loadConfig review fixes', () => {
  it('resolves string-form secret:db-url', async () => {
    process.env.GREENPROOF_SECRET_DB_URL = 's3';
    await writeFile(join(dir, 'greenproof.yml'), MIN + 'env:\n  DATABASE_URL: secret:db-url\n');
    expect((await loadConfig(dir)).env.DATABASE_URL).toBe('s3');
    delete process.env.GREENPROOF_SECRET_DB_URL;
  });
  it('string-form missing secret names the secret', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN + 'env:\n  K: secret:zzz-missing\n');
    await expect(loadConfig(dir)).rejects.toThrow(/zzz-missing/);
  });
  it('secretEnvName maps odd chars to underscore', async () => {
    const { secretEnvName } = await import('../src/config.js');
    expect(secretEnvName('a.b/c-d')).toBe('GREENPROOF_SECRET_A_B_C_D');
  });
  it('rejects unparseable base_url after substitution, naming variable', async () => {
    process.env.GP_BAD = 'not a url';
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('http://localhost:3000', '${GP_BAD}'));
    await expect(loadConfig(dir)).rejects.toThrow(/GP_BAD/);
    delete process.env.GP_BAD;
  });
  it('rejects empty base_url after substitution and bad webhook', async () => {
    process.env.GP_EMPTY = '';
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('http://localhost:3000', '${GP_EMPTY}'));
    await expect(loadConfig(dir)).rejects.toThrow(/base_url/);
    delete process.env.GP_EMPTY;
    await writeFile(join(dir, 'greenproof.yml'), MIN + 'webhook: nope\n');
    await expect(loadConfig(dir)).rejects.toThrow(/webhook/);
  });
  it('coerces numeric/boolean env and args to strings', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('command:', 'args: { a: 1, b: true }\n  command:') + 'env:\n  PORT: 8080\n  FLAG: true\n');
    const c = await loadConfig(dir);
    expect(c.env).toEqual({ PORT: '8080', FLAG: 'true' });
    expect(c.run.args).toEqual({ a: '1', b: 'true' });
  });
  it('rejects unknown keys with path', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN + 'bugdet: {}\n');
    await expect(loadConfig(dir)).rejects.toThrow(/bugdet/);
    await writeFile(join(dir, 'greenproof.yml'), MIN + 'budget:\n  workerz: 2\n');
    await expect(loadConfig(dir)).rejects.toThrow(/budget/);
  });
  it('json_path action requires value key', async () => {
    const y = MIN + 'corruptions:\n  - id: x\n    match: { method: GET, path: /a }\n    action: { json_path: $.a }\n';
    await writeFile(join(dir, 'greenproof.yml'), y);
    await expect(loadConfig(dir)).rejects.toThrow(/value/);
  });

  it('overrides.base_url wins over an unset ${VAR} in config', async () => {
    delete process.env.GP_UNSET_URL;
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('http://localhost:3000', '${GP_UNSET_URL}'));
    await expect(loadConfig(dir)).rejects.toThrow(/GP_UNSET_URL/);
    const c = await loadConfig(dir, { base_url: 'http://127.0.0.1:9' });
    expect(c.app.base_url).toBe('http://127.0.0.1:9');
  });

  it('overrides.base_url is still validated as URL', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN);
    await expect(loadConfig(dir, { base_url: 'nope' })).rejects.toThrow(/URL/);
  });
});

describe('app.expect', () => {
  const withExpect = (e: string) => MIN.replace('http://localhost:3000\n', `http://localhost:3000\n  expect: ${e}\n`);
  it('принимает path/status/contains', async () => {
    await writeFile(join(dir, 'greenproof.yml'), withExpect('{ path: /api/health, status: 200, contains: ok }'));
    expect((await loadConfig(dir)).app.expect).toEqual({ path: '/api/health', status: 200, contains: 'ok' });
  });
  it('только path — допустимо', async () => {
    await writeFile(join(dir, 'greenproof.yml'), withExpect('{ path: /health }'));
    expect((await loadConfig(dir)).app.expect).toEqual({ path: '/health' });
  });
  it.each(['health', 'http://evil.test/x', '//evil.test/x', '"/a b"', '"/a#frag"'])('отвергает path %s', async (p) => {
    await writeFile(join(dir, 'greenproof.yml'), withExpect(`{ path: ${p} }`));
    await expect(loadConfig(dir)).rejects.toThrow(/app\.expect\.path/);
  });
});

describe('app.origins', () => {
  it('loopback base_url без origins: auto', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN);
    expect((await loadConfig(dir)).app.origins).toBe('auto');
  });
  it('внешний base_url: пустой список', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('http://localhost:3000', 'https://stage.example.com'));
    expect((await loadConfig(dir)).app.origins).toEqual([]);
  });
  it('явный список принимается', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('run:', '  origins: [http://localhost:8080]\nrun:'));
    expect((await loadConfig(dir)).app.origins).toEqual(['http://localhost:8080']);
  });
  it('не http(s) URL: ошибка с индексом', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN.replace('run:', '  origins: [ftp://x]\nrun:'));
    await expect(loadConfig(dir)).rejects.toThrow('app.origins[0]: не похоже на URL');
  });
});
