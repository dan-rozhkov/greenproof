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
  it('loads greenproof.yml with defaults', async () => {
    await writeFile(join(dir, 'greenproof.yml'), MIN);
    const c = await loadConfig(dir);
    expect(c.app.base_url).toBe('http://localhost:3000');
    expect(c.app.base_url_env).toBe('BASE_URL');
    expect(c.run.timeout_minutes).toBe(20);
    expect(c.budget).toEqual({ max_corruptions_per_area: 8, max_tests_per_corruption: 10, browser_minutes: 60, workers: 1 });
    expect(c.proxy.mode).toBe('both');
    expect(c.env).toEqual({});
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
