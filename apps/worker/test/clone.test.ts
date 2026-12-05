import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitHubAccessError } from '@greenproof/api';
import { AUTH_FAILURE, buildGitEnv, cloneRepo, lastEnteringPath } from '../src/clone.js';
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

function lfsInstalled(): boolean {
  try { execFileSync('git', ['lfs', 'version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

describe('buildGitEnv и классификация ошибок', () => {
  it('пробрасывает прокси и сертификаты, оставляет изоляцию конфига', () => {
    const env = buildGitEnv({
      base: 'https://github.com', host: 'github.com', header: 'AUTHORIZATION: basic xxx', home: '/h',
      parent: { PATH: '/bin', HTTPS_PROXY: 'http://p:1', no_proxy: 'x', SSL_CERT_FILE: '/c.pem', GIT_SSL_CAINFO: '/ca', SECRET_OTHER: 'no' },
    });
    expect(env.HTTPS_PROXY).toBe('http://p:1');
    expect(env.no_proxy).toBe('x');
    expect(env.SSL_CERT_FILE).toBe('/c.pem');
    expect(env.GIT_SSL_CAINFO).toBe('/ca');
    expect(env.SECRET_OTHER).toBeUndefined();
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader');
    expect(env.GIT_CONFIG_VALUE_1).toBe('git@github.com:');
  });

  it('git-lfs ошибки авторизации распознаются, ошибки файловой системы — нет', () => {
    expect(AUTH_FAILURE.test('batch response: Authorization error: x')).toBe(true);
    expect(AUTH_FAILURE.test('batch response: Repository or object not found')).toBe(true);
    expect(AUTH_FAILURE.test('Authentication required')).toBe(true);
    expect(AUTH_FAILURE.test("fatal: could not create work tree dir 'x': Permission denied")).toBe(false);
  });

  it('путь подмодуля берётся из последнего «Entering»', () => {
    expect(lastEnteringPath("Entering 'a'\nEntering 'b/c'\nbatch response: Authorization error")).toBe('b/c');
    expect(lastEnteringPath('nothing')).toBeUndefined();
  });
});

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
    if (lfsInstalled()) expect(log).toContain('lfs pull');
    else expect(log).toContain('git-lfs не установлен, LFS пропущен');
  });

  it('LFS запускается и без .gitattributes, если git-lfs установлен', async () => {
    const dest = tmp();
    const { log } = await cloneRepo({ repo: 'acme/lib', sha: libShaOf(), token: TOKEN, dest, gitBaseUrl: ok.url });
    if (lfsInstalled()) expect(log).toContain('$ git lfs pull');
    else expect(log).toContain('git-lfs не установлен, LFS пропущен');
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

  it('SSH-URL подмодуля (git@host:) идёт по HTTPS с заголовком', async () => {
    const srv = await startGitServer(fx.root, { '/acme/': TOKEN });
    try {
      const sha = addExternalSubmoduleRepo(fx, 'git@127.0.0.1:acme/lib.git', 'ssh');
      const dest = tmp();
      await cloneRepo({ repo: 'acme/ssh', sha, token: TOKEN, dest, gitBaseUrl: srv.url });
      expect(readFileSync(join(dest, 'lib', 'lib.txt'), 'utf8')).toBe('lib\n');
    } finally { await srv.close(); }
  });

  it('учётные данные в gitBaseUrl отклоняются', async () => {
    await expect(cloneRepo({ repo: 'acme/app', sha: fx.mainSha, token: TOKEN, dest: tmp(), gitBaseUrl: 'http://u:p@127.0.0.1:1' })).rejects.toThrow(/gitBaseUrl/);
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

  it.skipIf(process.getuid?.() === 0)('ошибка файловой системы — не github_access_revoked', async () => {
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
