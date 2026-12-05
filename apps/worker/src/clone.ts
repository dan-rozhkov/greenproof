import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { GitHubAccessError } from '@greenproof/api';

export interface CloneOptions {
  /** «owner/repo». */
  repo: string;
  /** Полный sha коммита (40 hex). */
  sha: string;
  /** Токен установки GitHub App: живёт только в env дочерних процессов git. */
  token: string;
  /** Каталог назначения: не должен существовать, создаётся и (при ошибке) удаляется этой функцией. */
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

// Только признаки HTTP/авторизации; «Permission denied» (файловая система, ssh) сюда не входит.
export const AUTH_FAILURE = /returned error: 40[134]|Authentication failed|Repository not found|could not read Username|terminal prompts disabled|batch response: (?:Authorization error|Repository or object not found)|Authentication required/i;

/** Последний «Entering '<путь>'» из вывода `git submodule foreach`. */
export function lastEnteringPath(output: string): string | undefined {
  let last: string | undefined;
  for (const m of output.matchAll(/Entering '([^']+)'/g)) last = m[1];
  return last;
}

const PASS_ENV = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GIT_SSL_CAINFO', 'SYSTEMROOT', 'TEMP', 'TMP'];

/** Окружение git: белый список + конфиг через GIT_CONFIG_*; токен только в значении заголовка. */
export function buildGitEnv(o: { base: string; host: string; header: string; home: string; parent?: NodeJS.ProcessEnv }): NodeJS.ProcessEnv {
  const parent = o.parent ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASS_ENV) {
    for (const key of [k, k.toLowerCase()]) if (parent[key] !== undefined) env[key] = parent[key];
  }
  const pairs: [string, string][] = [
    [`http.${o.base}/.extraheader`, o.header],
    [`url.${o.base}/.insteadOf`, `git@${o.host}:`],
    [`url.${o.base}/.insteadOf`, `ssh://git@${o.host}/`],
  ];
  Object.assign(env, {
    PATH: parent.PATH ?? '',
    HOME: o.home,
    LANG: 'C',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: String(pairs.length),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GCM_INTERACTIVE: 'never',
  });
  pairs.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
}
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;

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

let gitVersionCheck: Promise<void> | undefined;
/** GIT_CONFIG_COUNT появился в git 2.31. Проверяем один раз. */
function ensureGitVersion(): Promise<void> {
  gitVersionCheck ??= (async () => {
    const r = await runGit(['--version'], undefined, { PATH: process.env.PATH ?? '' });
    const m = /git version (\d+)\.(\d+)/.exec(r.output);
    if (r.code !== 0 || !m) throw new Error('git не найден или не запускается');
    const [major, minor] = [Number(m[1]), Number(m[2])];
    if (major < 2 || (major === 2 && minor < 31)) {
      throw new Error(`Нужен git не ниже 2.31, установлен ${major}.${minor}`);
    }
  })();
  gitVersionCheck.catch(() => { gitVersionCheck = undefined; });
  return gitVersionCheck;
}

/**
 * Клонирует репозиторий токеном установки. Токен передаётся только через env процессов git
 * (GIT_CONFIG_COUNT/KEY/VALUE → http.<база>/.extraheader), поэтому не попадает ни в argv, ни в
 * .git/config, а заголовок уходит только на хост gitBaseUrl (не на сторонние подмодули).
 */
export async function cloneRepo(opts: CloneOptions): Promise<{ log: string }> {
  if (!SHA_RE.test(opts.sha)) throw new Error('Некорректный sha: ожидается 40 шестнадцатеричных символов');
  if (!REPO_RE.test(opts.repo) || opts.repo.split('/').some((p) => p === '.' || p === '..')) {
    throw new Error('Некорректный repo: ожидается owner/repo');
  }
  const rawBase = opts.gitBaseUrl ?? 'https://github.com';
  let baseUrl: URL;
  try {
    baseUrl = new URL(rawBase);
  } catch {
    throw new Error('Некорректный gitBaseUrl: ожидается http(s) URL');
  }
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') throw new Error('Некорректный gitBaseUrl: ожидается http(s) URL');
  if (baseUrl.username || baseUrl.password) throw new Error('Некорректный gitBaseUrl: учётные данные в URL запрещены');
  await ensureGitVersion();

  const base = `${baseUrl.origin}${baseUrl.pathname}`.replace(/\/+$/, '');
  const url = `${base}/${opts.repo}.git`;
  const basic = Buffer.from(`x-access-token:${opts.token}`).toString('base64');
  const header = `AUTHORIZATION: basic ${basic}`;
  const secrets = [opts.token, basic, header];
  const mask = (t: string) => maskSecrets(t, secrets);

  if (existsSync(opts.dest)) throw new Error(`Каталог ${opts.dest} уже существует`);
  const home = mkdtempSync(join(tmpdir(), 'gp-githome-'));
  try {
    mkdirSync(opts.dest, { recursive: true });
  } catch (e) {
    rmSync(home, { recursive: true, force: true });
    throw new Error(`Не удалось создать каталог ${opts.dest}: ${(e as Error).message}`);
  }
  const env = buildGitEnv({ base, host: baseUrl.hostname, header, home });
  let log = '';
  const step = async (title: string, args: string[], cwd?: string): Promise<GitResult> => {
    const r = await runGit(args, cwd, env);
    const out = mask(r.output);
    log += `$ git ${title}\n${out}${out.endsWith('\n') || out === '' ? '' : '\n'}`;
    return { code: r.code, output: out };
  };
  const plain = (what: string, r: GitResult) => new Error(`git ${what} завершился с кодом ${r.code}: ${r.output.trim().slice(-2000)}`);
  const revokedOrPlain = (what: string, r: GitResult) => (AUTH_FAILURE.test(r.output) ? GitHubAccessError.revoked(opts.repo) : plain(what, r));

  try {
    const clone = await step('clone', ['clone', '--no-tags', '--filter=blob:none', '--no-checkout', '--', url, opts.dest]);
    if (clone.code !== 0) throw revokedOrPlain('clone', clone);

    const has = await runGit(['cat-file', '-e', `${opts.sha}^{commit}`], opts.dest, env);
    if (has.code !== 0) {
      // Коммит не на ветке (например, PR из форка): запрашиваем его напрямую.
      const fetch = await step('fetch', ['fetch', '--no-tags', '--filter=blob:none', '--', 'origin', opts.sha], opts.dest);
      if (fetch.code !== 0) throw revokedOrPlain('fetch', fetch);
    }

    const checkout = await step('checkout', ['checkout', '--detach', opts.sha, '--'], opts.dest);
    if (checkout.code !== 0) throw revokedOrPlain(`checkout ${opts.sha}`, checkout);

    const sub = await step('submodule update --init --recursive', ['submodule', 'update', '--init', '--recursive'], opts.dest);
    if (sub.code !== 0) {
      const m = /Failed to clone '([^']+)'/.exec(sub.output) ?? /into submodule path '([^']+)'/.exec(sub.output);
      if (AUTH_FAILURE.test(sub.output)) {
        const raw = m?.[1];
        const roots = [realpathSync(opts.dest), opts.dest];
        const root = raw?.startsWith('/') ? roots.find((r) => raw.startsWith(`${r}/`)) : undefined;
        const path = raw ? (root ? relative(root, raw) : raw) : '(путь не определён)';
        throw GitHubAccessError.submoduleDenied(path);
      }
      throw plain('submodule update', sub);
    }

    const v = await runGit(['lfs', 'version'], opts.dest, env);
    if (v.code === 0) {
      for (const [title, args] of [
        ['lfs pull', ['lfs', 'pull']],
        ['submodule foreach --recursive git lfs pull', ['submodule', 'foreach', '--recursive', 'git lfs pull']],
      ] as const) {
        const r = await step(title, [...args], opts.dest);
        if (r.code !== 0) {
          const subPath = lastEnteringPath(r.output);
          if (title.startsWith('submodule') && subPath && AUTH_FAILURE.test(r.output)) throw GitHubAccessError.submoduleDenied(subPath);
          throw revokedOrPlain(title, r);
        }
      }
    } else {
      log += 'git-lfs не установлен, LFS пропущен\n';
    }
    return { log: mask(log) };
  } catch (e) {
    rmSync(opts.dest, { recursive: true, force: true });
    throw e;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
