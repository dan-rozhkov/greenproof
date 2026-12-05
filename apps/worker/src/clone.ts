import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { GitHubAccessError } from '@greenproof/api';

export interface CloneOptions {
  /** «owner/repo». */
  repo: string;
  sha: string;
  /** Токен установки GitHub App: живёт только в env дочерних процессов git. */
  token: string;
  dest: string;
  /** По умолчанию https://github.com; в тестах — локальный сервер. */
  gitBaseUrl?: string;
}

interface GitResult { code: number; output: string }

/** Заменяет секреты на ***; длинные значения первыми. */
function maskSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets.filter((x) => x !== '').sort((a, b) => b.length - a.length)) out = out.split(s).join('***');
  return out;
}

const AUTH_FAILURE = /Authentication failed|returned error: (?:401|403|404)|terminal prompts disabled|could not read Username|Repository not found|Permission denied|access denied/i;

function runGit(args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`;
      if (!err) return resolve({ code: 0, output });
      const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
      resolve({ code, output: output || String(err.message) });
    });
  });
}

function hasLfs(dest: string): boolean {
  const file = join(dest, '.gitattributes');
  return existsSync(file) && /filter=lfs/.test(readFileSync(file, 'utf8'));
}

/**
 * Клонирует репозиторий токеном установки. Токен передаётся только через env процессов git
 * (GIT_CONFIG_COUNT/KEY/VALUE → http.extraheader), поэтому не попадает ни в argv, ни в .git/config.
 */
export async function cloneRepo(opts: CloneOptions): Promise<{ log: string }> {
  const base = (opts.gitBaseUrl ?? 'https://github.com').replace(/\/+$/, '');
  const url = `${base}/${opts.repo}.git`;
  const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${opts.token}`).toString('base64')}`;
  const secrets = [opts.token, Buffer.from(`x-access-token:${opts.token}`).toString('base64'), header];
  const mask = (t: string) => maskSecrets(t, secrets);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraheader',
    GIT_CONFIG_VALUE_0: header,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GCM_INTERACTIVE: 'never',
  };
  let log = '';
  const step = async (title: string, args: string[], cwd?: string): Promise<GitResult> => {
    const r = await runGit(args, cwd, env);
    const out = mask(r.output);
    log += `$ git ${title}\n${out}${out.endsWith('\n') || out === '' ? '' : '\n'}`;
    return { code: r.code, output: out };
  };
  const fail = (e: Error): never => {
    rmSync(opts.dest, { recursive: true, force: true });
    throw e;
  };
  const plain = (what: string, r: GitResult) => new Error(`git ${what} завершился с кодом ${r.code}: ${r.output.trim().slice(-2000)}`);

  const clone = await step('clone', ['clone', '--no-tags', '--filter=blob:none', '--no-checkout', url, opts.dest]);
  if (clone.code !== 0) return fail(AUTH_FAILURE.test(clone.output) ? GitHubAccessError.revoked(opts.repo) : plain('clone', clone));

  const checkout = await step('checkout', ['checkout', '--detach', opts.sha], opts.dest);
  if (checkout.code !== 0) {
    return fail(AUTH_FAILURE.test(checkout.output) ? GitHubAccessError.revoked(opts.repo) : plain(`checkout ${opts.sha}`, checkout));
  }

  const sub = await step('submodule update --init --recursive', ['submodule', 'update', '--init', '--recursive'], opts.dest);
  if (sub.code !== 0) {
    const m = /Failed to clone '([^']+)'/.exec(sub.output) ?? /into submodule path '([^']+)'/.exec(sub.output);
    if (m?.[1] && AUTH_FAILURE.test(sub.output)) {
      const path = m[1].startsWith('/') ? relative(opts.dest, m[1]) : m[1];
      return fail(GitHubAccessError.submoduleDenied(path));
    }
    if (AUTH_FAILURE.test(sub.output)) return fail(GitHubAccessError.submoduleDenied('(путь не определён)'));
    return fail(plain('submodule update', sub));
  }

  if (hasLfs(opts.dest)) {
    const v = await runGit(['lfs', 'version'], opts.dest, env);
    if (v.code === 0) {
      const lfs = await step('lfs pull', ['lfs', 'pull'], opts.dest);
      if (lfs.code !== 0) return fail(AUTH_FAILURE.test(lfs.output) ? GitHubAccessError.revoked(opts.repo) : plain('lfs pull', lfs));
    } else {
      log += 'git-lfs не установлен: LFS-файлы пропущены\n';
    }
  }
  return { log: mask(log) };
}
