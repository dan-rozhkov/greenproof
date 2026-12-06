import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { rewritePlaywrightCommand, writePlaywrightWrapper } from '../src/runner/playwright-wrap.js';

const W = '.greenproof/playwright.config.ts';
const run = promisify(execFile);

describe('rewritePlaywrightCommand', () => {
  it('без --config: дописывает после playwright test', () => {
    expect(rewritePlaywrightCommand('npx playwright test', W)).toEqual({ command: `npx playwright test --config ${W}` });
    expect(rewritePlaywrightCommand('FOO=1 npx playwright test --reporter=junit', W).command).toBe(`FOO=1 npx playwright test --config ${W} --reporter=junit`);
  });
  it('-c X заменяет и возвращает конфиг клиента', () => {
    expect(rewritePlaywrightCommand('npx playwright test -c e2e/pw.config.ts', W)).toEqual({ command: `npx playwright test --config ${W}`, userConfig: 'e2e/pw.config.ts' });
  });
  it('--config=X заменяет и возвращает конфиг клиента', () => {
    expect(rewritePlaywrightCommand('npx playwright test --config=pw.ts --reporter=line', W)).toEqual({ command: `npx playwright test --config ${W} --reporter=line`, userConfig: 'pw.ts' });
  });
  it('шаблон single: {file} и -g сохраняются', () => {
    expect(rewritePlaywrightCommand('npx playwright test {file} -g {grep}', W).command).toBe(`npx playwright test --config ${W} {file} -g {grep}`);
  });
});

describe('writePlaywrightWrapper', () => {
  let dir: string;
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  it('пути клиента разрешаются от его каталога: testDir, globalSetup, webServer.cwd', { timeout: 120_000 }, async () => {
    dir = await mkdtemp(join(process.cwd(), 'packages', 'engine', 'test', '.gp-wrap-')) // внутри репозитория, чтобы резолвился @playwright/test;
    await mkdir(join(dir, 'e2e'));
    await mkdir(join(dir, 'app'));
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    await writeFile(join(dir, 'playwright.config.ts'), `export default {
  testDir: './e2e', globalSetup: './setup.ts',
  webServer: { command: 'node srv.mjs', url: 'http://localhost:4567', cwd: './app' },
};`);
    await writeFile(join(dir, 'setup.ts'), `import { writeFileSync } from 'node:fs';
export default async function () { writeFileSync(${JSON.stringify(join(dir, 'setup-ran'))}, '1'); }`);
    await writeFile(join(dir, 'app', 'srv.mjs'), `import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(dir, 'server-cwd'))}, process.cwd());
createServer((_q, r) => r.end('ok')).listen(4567);`);
    await writeFile(join(dir, 'e2e', 'a.spec.ts'), `import { test, expect } from '@playwright/test';
test('в e2e', async () => { expect(1).toBe(1); });`);
    const wrapper = await writePlaywrightWrapper(dir, 'playwright.config.ts');
    expect(wrapper).toBe(W);
    const env = { ...process.env, GREENPROOF_PROXY: 'http://127.0.0.1:1' };
    const bin = join(process.cwd(), 'node_modules/.bin/playwright');
    const list = await run(bin, ['test', '--list', '-c', W], { cwd: dir, env });
    expect(list.stdout).toContain('в e2e');
    const r = await run(bin, ['test', '-c', W, '--reporter=line'], { cwd: dir, env });
    expect(r.stdout).toContain('1 passed');
    expect(await readFile(join(dir, 'setup-ran'), 'utf8')).toBe('1');
    expect((await readFile(join(dir, 'server-cwd'), 'utf8')).endsWith('/app')).toBe(true);
  });
});

describe('browserCommand: явный --config на саму обёртку (его пишет greenproof init)', () => {
  it('не принимает обёртку за конфиг клиента и не оборачивает дважды', async () => {
    const { browserCommand } = await import('../src/pipeline/single-run.js');
    const d = await mkdtemp(join(tmpdir(), 'gp-wrap-self-'));
    try {
      await writeFile(join(d, 'playwright.config.ts'), 'export default {};');
      const ctx = { dir: d } as Parameters<typeof browserCommand>[0];
      const cmd = await browserCommand(ctx, `npx playwright test --config ${W} --reporter=junit`);
      expect(cmd).toBe(`npx playwright test --config ${W} --reporter=junit`);
      expect(await readFile(join(d, W), 'utf8')).toContain('playwright.config.ts');
      expect(await readFile(join(d, W), 'utf8')).not.toContain('.greenproof/playwright.config.ts"');
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });
});
