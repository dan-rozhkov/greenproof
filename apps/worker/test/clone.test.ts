import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitHubAccessError } from '@greenproof/api';
import { cloneRepo } from '../src/clone.js';
import { buildFixture, startGitServer, type Fixture, type GitServer } from './gitServer.js';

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

  it('пропускает LFS, если git-lfs не установлен, и .gitattributes не ломает клон', async () => {
    const dest = tmp();
    await expect(cloneRepo({ repo: 'acme/app', sha: fx.mainSha, token: TOKEN, dest, gitBaseUrl: ok.url })).resolves.toBeDefined();
    expect(existsSync(join(dest, '.gitattributes'))).toBe(true);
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
