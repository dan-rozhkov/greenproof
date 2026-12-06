import { execFile, execFileSync } from 'node:child_process';
import { cp, lstat, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM without types
import { startSplitDemo } from '../../../fixtures/demo-split/server.mjs';

const sh = promisify(execFile);
const AGENT_TGZ = 'sideform-browser-agent-0.4.12.tgz';
const root = fileURLToPath(new URL('../../../', import.meta.url));

interface PackInfo { files: { path: string }[]; filename: string }
async function pack(workspace: string, dest?: string): Promise<PackInfo> {
  const args = ['pack', '-w', workspace, '--json', ...(dest ? ['--pack-destination', dest] : ['--dry-run'])];
  const { stdout } = await sh('npm', args, { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  return (JSON.parse(stdout) as PackInfo[])[0]!;
}

describe('упаковка npm', () => {
  let tmp: string;
  beforeAll(async () => {
    execFileSync('npx', ['tsc', '-b'], { cwd: root, stdio: 'inherit' });
    tmp = await mkdtemp(join(tmpdir(), 'gp-pack-'));
  }, 180_000);
  afterAll(async () => { if (tmp) await rm(tmp, { recursive: true, force: true }); });

  it('cli: dist и bin внутри, тестов и исходников нет', { timeout: 60_000 }, async () => {
    const paths = (await pack('@greenproof/cli')).files.map((f) => f.path);
    expect(paths).toContain('dist/cli.js');
    expect(paths).toContain('bin/greenproof.js');
    expect(paths.filter((p) => /^(test|src)\//.test(p))).toEqual([]);
  });

  it('engine: dist внутри, тестов и исходников нет', { timeout: 60_000 }, async () => {
    const paths = (await pack('@greenproof/engine')).files.map((f) => f.path);
    expect(paths).toContain('dist/index.js');
    expect(paths.filter((p) => /^(test|src)\//.test(p))).toEqual([]);
  });

  it('explore: dist внутри, тестов и исходников нет', { timeout: 60_000 }, async () => {
    const paths = (await pack('@greenproof/explore')).files.map((f) => f.path);
    expect(paths).toContain('dist/index.js');
    expect(paths.filter((p) => /^(test|src)\//.test(p))).toEqual([]);
  });

  // Требует сети: npm тянет зависимости из реестра. Без сети падение установки пропускает тест.
  it('установка из tarball-ов: greenproof --help и check работают', { timeout: 300_000 }, async (ctx) => {
    const e = await pack('@greenproof/engine', tmp);
    const x = await pack('@greenproof/explore', tmp);
    const c = await pack('@greenproof/cli', tmp);
    expect((await readdir(tmp)).sort()).toEqual([c.filename, e.filename, x.filename].sort());
    const proj = join(tmp, 'proj');
    await sh('mkdir', [proj]);
    await writeFile(join(proj, 'package.json'), '{"name":"t","private":true}');
    try {
      // браузерный агент не в реестре: его собранный архив из vendor/ ставится рядом (как в pack:local)
      await sh('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', join(root, 'vendor', AGENT_TGZ), join(tmp, e.filename), join(tmp, x.filename), join(tmp, c.filename)], { cwd: proj, timeout: 240_000 });
    } catch (err) {
      const msg = String((err as { stderr?: string }).stderr ?? err);
      if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network/i.test(msg)) ctx.skip('нет доступа к реестру npm');
      throw err;
    }
    const { stdout } = await sh('npx', ['--no-install', 'greenproof', '--help'], { cwd: proj });
    expect(stdout).toContain('Отчёт о доверии');
    expect(stdout).toContain('init');
    expect(stdout).toContain('check');

    // агент из архива установлен с собранным dist
    const agent = join(proj, 'node_modules', '@sideform', 'browser-agent', 'dist');
    expect((await readdir(join(agent, 'agent'))).includes('index.js')).toBe(true);
    expect((await readdir(join(agent, 'adapters'))).includes('playwright.js')).toBe(true);

    // бинарь именно из установленных tarball-ов, а не из workspace
    const bin = join(proj, 'node_modules', '.bin', 'greenproof');
    const installed = join(proj, 'node_modules', '@greenproof', 'cli');
    expect(await realpath(installed)).toContain(join(await realpath(proj), 'node_modules'));
    expect((await lstat(installed)).isSymbolicLink()).toBe(false);

    const demo = await startSplitDemo();
    try {
      const copy = join(tmp, 'suite-split');
      const suite = join(root, 'fixtures/suite-split');
      await cp(suite, copy, { recursive: true, filter: (src) => !/node_modules|reports|test-results/.test(src.replace(suite, '')) });
      // @playwright/test набора берём из workspace; сам greenproof — только из tarball-ов
      await symlink(join(root, 'node_modules'), join(copy, 'node_modules'));
      const front = new URL(demo.front).port;
      const api = new URL(demo.api).port;
      const r = await sh(bin, ['check', copy], { cwd: proj, env: { ...process.env, FRONT_PORT: front, API_PORT: api }, timeout: 240_000 }).then(
        (o) => ({ code: 0, out: o.stdout + o.stderr }),
        (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: e.code ?? -1, out: `${e.stdout}${e.stderr}` }),
      );
      expect(r.code, r.out).toBe(0);
    } finally {
      await demo.stop();
    }
  });
});
