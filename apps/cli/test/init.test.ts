import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@greenproof/engine';

vi.mock('../src/check.js', () => ({ runCheck: vi.fn(async () => 0) }));
import { detectProject, renderConfig, runInit } from '../src/init.js';
import { runCheck } from '../src/check.js';

let tmp: string;
let n = 0;
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'gp-init-'));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function sample(files: Record<string, string>): Promise<string> {
  const d = join(tmp, `s${n++}`);
  await mkdir(d, { recursive: true });
  for (const [f, c] of Object.entries(files)) await writeFile(join(d, f), c);
  return d;
}
const pw = JSON.stringify({ devDependencies: { '@playwright/test': '^1.50.0' } });

describe('detectProject', () => {
  it('Playwright: baseURL литералом', async () => {
    const d = await sample({ 'package.json': pw, 'playwright.config.ts': "export default { use: { baseURL: 'http://localhost:5173' } };" });
    expect(await detectProject(d, { probePorts: [] })).toMatchObject({ framework: 'playwright', baseUrl: 'http://localhost:5173', baseUrlSource: 'playwright-config', userConfig: 'playwright.config.ts' });
  });

  it('Playwright: process.env.BASE_URL ?? литерал', async () => {
    const d = await sample({ 'package.json': pw, 'playwright.config.ts': "export default { use: { baseURL: process.env.BASE_URL ?? 'http://localhost:4000', trace: 'on' } };" });
    expect(await detectProject(d, { probePorts: [] })).toMatchObject({ baseUrl: 'http://localhost:4000', baseUrlSource: 'playwright-config' });
  });

  it('конкатенация вместо литерала не принимается за адрес', async () => {
    const d = await sample({ 'package.json': pw, 'playwright.config.ts': "export default { use: { baseURL: 'http://localhost:' + process.env.PORT } };" });
    expect(await detectProject(d, { probePorts: [] })).toMatchObject({ baseUrlSource: 'none' });
  });

  it('закомментированный baseURL пропускается', async () => {
    const d = await sample({ 'package.json': pw, 'playwright.config.ts': "export default { use: {\n  // baseURL: 'http://localhost:3000',\n  /* baseURL: 'http://localhost:3001', */\n  baseURL: 'http://localhost:5173',\n} };" });
    expect(await detectProject(d, { probePorts: [] })).toMatchObject({ baseUrl: 'http://localhost:5173' });
  });

  it('process.env.X || литерал', async () => {
    const d = await sample({ 'package.json': pw, 'playwright.config.ts': "export default { use: { baseURL: process.env.APP_URL || 'http://localhost:4100' } };" });
    expect(await detectProject(d, { probePorts: [] })).toMatchObject({ baseUrl: 'http://localhost:4100' });
  });

  it('шаблонный литерал с подстановкой не принимается', async () => {
    const d = await sample({ 'package.json': pw, 'playwright.config.ts': 'export default { use: { baseURL: `http://localhost:${process.env.PORT ?? 3000}` } };', '.env': 'BASE_URL=http://localhost:7001\n' });
    expect(await detectProject(d, { probePorts: [] })).toMatchObject({ baseUrl: 'http://localhost:7001', baseUrlSource: 'env-file' });
  });

  it('несколько projects: первый адрес и число кандидатов', async () => {
    const d = await sample({ 'package.json': pw, 'playwright.config.ts': "export default { projects: [{ name: 'a', use: { baseURL: 'http://localhost:5001' } }, { name: 'b', use: { baseURL: 'http://localhost:5002' } }] };" });
    expect(await detectProject(d, { probePorts: [] })).toMatchObject({ baseUrl: 'http://localhost:5001', baseUrlCandidates: 2 });
  });

  it('адрес из .env', async () => {
    const d = await sample({ 'package.json': pw, 'playwright.config.ts': 'export default {};', '.env': '# c\nFOO=1\nBASE_URL="http://localhost:7000"\n' });
    expect(await detectProject(d, { probePorts: [] })).toMatchObject({ baseUrl: 'http://localhost:7000', baseUrlSource: 'env-file' });
  });

  describe('зонд портов', () => {
    let srv: Server;
    let port: number;
    beforeAll(async () => {
      srv = createServer((_q, r) => r.end('ok'));
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      port = (srv.address() as AddressInfo).port;
    });
    afterAll(() => new Promise<void>((r) => srv.close(() => r())));

    it('отвечающий порт находится', async () => {
      const d = await sample({ 'package.json': pw });
      expect(await detectProject(d, { probePorts: [port] })).toMatchObject({ baseUrl: `http://localhost:${port}`, baseUrlSource: 'probe' });
    });
  });

  it('Cypress с baseUrl', async () => {
    const d = await sample({ 'package.json': JSON.stringify({ devDependencies: { cypress: '^13' } }), 'cypress.config.js': 'module.exports = { e2e: { baseUrl: "http://localhost:8081" } };' });
    expect(await detectProject(d, { probePorts: [] })).toMatchObject({ framework: 'cypress', baseUrl: 'http://localhost:8081', baseUrlSource: 'cypress-config' });
  });

  it('пустой package.json: unknown', async () => {
    const d = await sample({ 'package.json': '{}' });
    expect(await detectProject(d, { probePorts: [] })).toMatchObject({ framework: 'unknown', baseUrlSource: 'none' });
  });
});

describe('renderConfig', () => {
  it('каждый шаблон разбирается loadConfig', async () => {
    const cases = [
      { framework: 'playwright', baseUrl: 'http://localhost:5173', baseUrlSource: 'playwright-config' },
      { framework: 'cypress', baseUrl: 'http://localhost:8081', baseUrlSource: 'cypress-config' },
      { framework: 'unknown', baseUrl: 'http://localhost:3000', baseUrlSource: 'none' },
    ] as const;
    for (const c of cases) {
      const d = await sample({ 'greenproof.yml': renderConfig(c) });
      const cfg = await loadConfig(d);
      expect(cfg.app.base_url).toBe(c.baseUrl);
    }
    const p = await loadConfig(await sample({ 'greenproof.yml': renderConfig(cases[0]) }));
    expect(p.proxy.mode).toBe('browser');
    expect(p.run.junit).toBe('.greenproof/junit.xml');
    expect(p.run.single).toContain('{file} -g {grep}');
    const c = await loadConfig(await sample({ 'greenproof.yml': renderConfig(cases[1]) }));
    expect(c.proxy.mode).toBe('base_url');
    expect(c.app.base_url_env).toBe('CYPRESS_BASE_URL');
    expect(c.run.junit).toBe('.greenproof/junit-*.xml');
    expect(c.run.command).toContain('mochaFile=.greenproof/junit-[hash].xml');
  });

  it('адрес с # и кавычками проходит через YAML без искажений', async () => {
    const u = 'http://localhost:3000/#/app?x="1"';
    for (const framework of ['playwright', 'cypress', 'unknown'] as const) {
      const d = await sample({ 'greenproof.yml': renderConfig({ framework, baseUrl: u, baseUrlSource: 'none' }) });
      expect((await loadConfig(d)).app.base_url).toBe(u);
    }
  });
});

describe('runInit', () => {
  const quiet = () => {
    const l = vi.spyOn(console, 'log').mockImplementation(() => {});
    const e = vi.spyOn(console, 'error').mockImplementation(() => {});
    return () => { l.mockRestore(); e.mockRestore(); };
  };

  it('существующий greenproof.yml без --force: код 2, файл цел', async () => {
    const d = await sample({ 'greenproof.yml': 'мой конфиг\n' });
    const off = quiet();
    expect(await runInit(d, {})).toBe(2);
    off();
    expect(await readFile(join(d, 'greenproof.yml'), 'utf8')).toBe('мой конфиг\n');
  });

  it('создаёт файлы и зовёт check; .gitignore дополняется ровно один раз; конфиг клиента цел', async () => {
    const cfgSrc = "export default { use: { baseURL: 'http://localhost:5173' } };";
    const d = await sample({ 'package.json': pw, 'playwright.config.ts': cfgSrc, '.gitignore': 'node_modules' });
    const off = quiet();
    vi.mocked(runCheck).mockClear();
    expect(await runInit(d, { yes: true })).toBe(0);
    expect(await runInit(d, { yes: true, force: true })).toBe(0);
    off();
    expect(runCheck).toHaveBeenCalledTimes(2);
    expect((await readFile(join(d, '.gitignore'), 'utf8')).split('\n').filter((l) => l === '.greenproof/')).toHaveLength(1);
    expect(await readFile(join(d, '.gitignore'), 'utf8')).toBe('node_modules\n.greenproof/\n');
    expect(await readFile(join(d, 'playwright.config.ts'), 'utf8')).toBe(cfgSrc);
    expect((await loadConfig(d)).app.base_url).toBe('http://localhost:5173');
  });

  it('несколько baseURL: сообщение о выборе первого', async () => {
    const d = await sample({ 'package.json': pw, 'playwright.config.ts': "export default { projects: [{ use: { baseURL: 'http://localhost:5001' } }, { use: { baseURL: 'http://localhost:5002' } }] };" });
    const lines: string[] = [];
    const l = vi.spyOn(console, 'log').mockImplementation((...a) => { lines.push(a.join(' ')); });
    await runInit(d, { yes: true });
    l.mockRestore();
    expect(lines.join('\n')).toContain('первый из 2');
  });

  it('без адреса и без TTY: http://localhost:3000 и сообщение; .gitignore не создаётся', async () => {
    const d = await sample({ 'package.json': pw });
    const lines: string[] = [];
    const l = vi.spyOn(console, 'log').mockImplementation((...a) => { lines.push(a.join(' ')); });
    const e = vi.spyOn(console, 'error').mockImplementation((...a) => { lines.push(a.join(' ')); });
    await runInit(d, { yes: true, probePorts: [] });
    l.mockRestore(); e.mockRestore();
    expect((await loadConfig(d)).app.base_url).toBe('http://localhost:3000');
    expect(lines.join('\n')).toContain('http://localhost:3000');
    await expect(readFile(join(d, '.gitignore'), 'utf8')).rejects.toThrow();
  });
});
