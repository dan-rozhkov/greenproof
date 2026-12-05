import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitHubAccessError } from '@greenproof/api';
import { cloneRepo } from '../src/clone.js';
import { addExternalSubmoduleRepo, buildFixture, startGitServer, type Fixture, type GitServer } from './gitServer.js';

const TOKEN = 'ghs_SeCrEtInstallationToken123';
const HEADER_B64 = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');

const temps: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'gp-clone-')); temps.push(d); return join(d, 'repo'); };
afterAll(() => { for (const d of temps) rmSync(d.replace(/\/repo$/, ''), { recursive: true, force: true }); });

function grepDir(dir: string, needles: string[]): string {
  const out: string[] = [];
  for (const n of needles) {
    try { out.push(execFileSync('grep', ['-rF', '-a', n, dir], { encoding: 'utf8' })); } catch { /* пусто */ }
  }
  return out.join('');
}

describe('cloneRepo', () => {
  let fx: Fixture;
  let ok: GitServer;
  let denied: GitServer;
  const libShaOf = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(fx.root, 'srv', 'acme', 'lib.git'), encoding: 'utf8' }).trim();
  beforeAll(async () => {
    fx = buildFixture({ lfsAttributes: true });
    ok = await startGitServer(fx.root, { '/acme/': TOKEN });
    denied = await startGitServer(fx.root, { '/acme/app': TOKEN, '/acme/lib': 'другой-токен' });
  });
  afterAll(async () => { await ok.close(); await denied.close(); fx.cleanup(); });

  it('клонирует, берёт подмодуль и не оставляет токен нигде в dest', async () => {
    const dest = tmp();
    const { log } = await cloneRepo({ repo: 'acme/app', sha: fx.mainSha, token: TOKEN, dest, gitBaseUrl: ok.url });
    expect(readFileSync(join(dest, 'README.md'), 'utf8')).toBe('app\n');
    expect(readFileSync(join(dest, 'lib', 'lib.txt'), 'utf8')).toBe('lib\n');
    expect(grepDir(dest, [TOKEN, HEADER_B64])).toBe('');
    expect(readFileSync(join(dest, '.git', 'config'), 'utf8')).not.toMatch(/extraheader/i);
    expect(grepDir(join(dest, '.git', 'modules'), ['extraheader'])).toBe('');
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain(HEADER_B64);
  });

  it('LFS: без git-lfs пропускает с записью в логе, .gitattributes не ломает клон', async () => {
    const dest = tmp();
    const { log } = await cloneRepo({ repo: 'acme/app', sha: fx.mainSha, token: TOKEN, dest, gitBaseUrl: ok.url });
    expect(existsSync(join(dest, '.gitattributes'))).toBe(true);
    let lfs = true;
    try { execFileSync('git', ['lfs', 'version'], { stdio: 'ignore' }); } catch { lfs = false; }
    if (lfs) expect(log).toContain('lfs pull');
    else expect(log).toContain('git-lfs не установлен, LFS пропущен');
  });

  it('LFS запускается и без .gitattributes, если git-lfs установлен', async () => {
    const dest = tmp();
    const { log } = await cloneRepo({ repo: 'acme/lib', sha: libShaOf(), token: TOKEN, dest, gitBaseUrl: ok.url });
    expect(log).toMatch(/git-lfs не установлен, LFS пропущен|lfs pull/);
  });

  it('заголовок авторизации не уходит на другой хост (подмодуль с абсолютным URL)', async () => {
    const other = await startGitServer(fx.root, { '/acme/': null });
    try {
      const sha = addExternalSubmoduleRepo(fx, `${other.url}/acme/lib.git`);
      const dest = tmp();
      await cloneRepo({ repo: 'acme/ext', sha, token: TOKEN, dest, gitBaseUrl: ok.url });
      expect(readFileSync(join(dest, 'lib', 'lib.txt'), 'utf8')).toBe('lib\n');
      expect(other.requests.length).toBeGreaterThan(0);
      expect(other.auths.filter((a) => a !== undefined)).toEqual([]);
    } finally { await other.close(); }
  });

  it('коммит только под не-веточным ref (PR из форка) клонируется', async () => {
    const dest = tmp();
    await cloneRepo({ repo: 'acme/app', sha: fx.prSha, token: TOKEN, dest, gitBaseUrl: ok.url });
    expect(readFileSync(join(dest, 'pr.txt'), 'utf8')).toBe('pr\n');
  });

  it('не трогает существующий dest', async () => {
    const dest = tmp();
    mkdirSync(dest);
    writeFileSync(join(dest, 'keep.txt'), 'x');
    await expect(cloneRepo({ repo: 'acme/app', sha: fx.mainSha, token: TOKEN, dest, gitBaseUrl: ok.url })).rejects.toThrow(/уже существует/);
    expect(readFileSync(join(dest, 'keep.txt'), 'utf8')).toBe('x');
  });

  it('ошибка файловой системы — не github_access_revoked', async () => {
    const dest = tmp();
    const parent = join(dest, '..');
    chmodSync(parent, 0o500);
    try {
      const err = await cloneRepo({ repo: 'acme/app', sha: fx.mainSha, token: TOKEN, dest, gitBaseUrl: ok.url }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(GitHubAccessError);
    } finally { chmodSync(parent, 0o700); }
  });

  it('валидирует входные данные', async () => {
    const base = { token: TOKEN, dest: tmp(), gitBaseUrl: ok.url };
    await expect(cloneRepo({ ...base, repo: 'acme/app', sha: 'main' })).rejects.toThrow(/sha/);
    await expect(cloneRepo({ ...base, repo: 'acme/app', sha: '--upload-pack=x' })).rejects.toThrow(/sha/);
    await expect(cloneRepo({ ...base, repo: '../etc/passwd', sha: fx.mainSha })).rejects.toThrow(/repo/);
    await expect(cloneRepo({ ...base, repo: 'acme/..', sha: fx.mainSha })).rejects.toThrow(/repo/);
    await expect(cloneRepo({ ...base, repo: 'acme/app', sha: fx.mainSha, gitBaseUrl: 'ext::sh -c x' })).rejects.toThrow(/gitBaseUrl/);
    await expect(cloneRepo({ ...base, repo: 'acme/app', sha: fx.mainSha, gitBaseUrl: 'file:///tmp' })).rejects.toThrow(/gitBaseUrl/);
  });

  it('неверный токен → github_access_revoked без токена в тексте', async () => {
    const dest = tmp();
    const bad = 'ghs_BrokenTokenValue999';
    const err = await cloneRepo({ repo: 'acme/app', sha: fx.mainSha, token: bad, dest, gitBaseUrl: ok.url }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubAccessError);
    const e = err as GitHubAccessError;
    expect(e.code).toBe('github_access_revoked');
    expect(e.message).toContain('acme/app');
    expect(e.message).not.toContain(bad);
    expect(e.message).not.toContain(Buffer.from(`x-access-token:${bad}`).toString('base64'));
  });

  it('подмодуль без доступа → submodule_access_denied с путём', async () => {
    const dest = tmp();
    const err = await cloneRepo({ repo: 'acme/app', sha: fx.mainSha, token: TOKEN, dest, gitBaseUrl: denied.url }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubAccessError);
    const e = err as GitHubAccessError;
    expect(e.code).toBe('submodule_access_denied');
    expect(e.message).toContain('подмодулю lib.');
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).not.toContain(HEADER_B64);
  });

  it('несуществующий sha → обычная ошибка с маскировкой', async () => {
    const dest = tmp();
    const err = await cloneRepo({ repo: 'acme/app', sha: 'a'.repeat(40), token: TOKEN, dest, gitBaseUrl: ok.url }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(GitHubAccessError);
    expect((err as Error).message).not.toContain(TOKEN);
  });
});
