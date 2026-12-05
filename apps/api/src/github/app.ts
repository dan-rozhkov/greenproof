import { createSign } from 'node:crypto';

export interface GitHubClient {
  /** minValidityMs: минимальный остаток жизни токена; кэш с меньшим остатком обходится. */
  installationToken(installationId: number, opts?: { minValidityMs?: number }): Promise<{ token: string; expiresAt: string }>;
  /** Токен выпускается и кэшируется внутри. null = файла нет (или это каталог/подмодуль). */
  getFile(installationId: number, repo: string, path: string, ref: string): Promise<string | null>;
}

/** Неверная настройка приложения (JWT отклонён): не «доступ отозван». */
export class GitHubConfigError extends Error {
  code = 'github_app_misconfigured' as const;
  constructor() {
    super('GitHub отклонил JWT приложения: проверьте GITHUB_APP_ID, ключ и часы сервера');
    this.name = 'GitHubConfigError';
  }
}

/** Лимит GitHub: повторяемая ошибка. */
export class GitHubRateLimitError extends Error {
  code = 'github_rate_limited' as const;
  constructor(public retryAfterSec: number | null) {
    super(`Лимит запросов GitHub исчерпан${retryAfterSec != null ? `, повторите через ${retryAfterSec} с` : ''}`);
    this.name = 'GitHubRateLimitError';
  }
}

export type GitHubAccessErrorCode = 'github_access_revoked' | 'submodule_access_denied';

export class GitHubAccessError extends Error {
  constructor(public code: GitHubAccessErrorCode, message: string) {
    super(message);
    this.name = 'GitHubAccessError';
  }

  /** `target` — «owner/repo» или «установке <id>» (когда репозиторий неизвестен). */
  static revoked(target: string): GitHubAccessError {
    return new GitHubAccessError(
      'github_access_revoked',
      `Доступ к репозиторию отозван: приложение greenproof удалено или не имеет доступа к ${target}. Переустановите приложение.`,
    );
  }

  static submoduleDenied(path: string): GitHubAccessError {
    return new GitHubAccessError(
      'submodule_access_denied',
      `Нет доступа к подмодулю ${path}. Выдайте приложению greenproof доступ к его репозиторию.`,
    );
  }
}

export interface GitHubClientOptions {
  appId: string | number;
  /** PEM или PEM в base64 (как в env GITHUB_PRIVATE_KEY). */
  privateKeyPem: string;
  apiUrl: string;
  now?: () => number;
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');
const CACHE_MARGIN_MS = 5 * 60_000;

function normalizePem(key: string): string {
  const t = key.trim();
  if (t.includes('-----BEGIN')) return t.replace(/\\n/g, '\n');
  return Buffer.from(t, 'base64').toString('utf8');
}

async function drain(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

/** 429 или 403 с исчерпанным лимитом / retry-after. */
async function rateLimitOf(res: Response): Promise<GitHubRateLimitError | null> {
  const limited =
    res.status === 429 ||
    (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')));
  if (!limited) return null;
  await drain(res);
  const ra = Number(res.headers.get('retry-after'));
  return new GitHubRateLimitError(Number.isFinite(ra) && res.headers.has('retry-after') ? ra : null);
}

type Token = { token: string; expiresAt: string };

export function createGitHubClient(opts: GitHubClientOptions): GitHubClient & { appJwt(): string } {
  const now = opts.now ?? Date.now;
  const pem = normalizePem(opts.privateKeyPem);
  const api = opts.apiUrl.replace(/\/+$/, '');
  const cache = new Map<number, Token>();
  const pending = new Map<number, Promise<Token>>();

  function appJwt(): string {
    const s = Math.floor(now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify({ iat: s - 60, exp: s + 540, iss: String(opts.appId) }));
    const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(pem);
    return `${head}.${body}.${b64url(sig)}`;
  }

  async function mint(installationId: number): Promise<Token> {
    const res = await fetch(`${api}/app/installations/${installationId}/access_tokens`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${appJwt()}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'greenproof',
        'x-github-api-version': '2022-11-28',
      },
    });
    const limited = await rateLimitOf(res);
    if (limited) throw limited;
    if (res.status === 401) {
      await drain(res);
      throw new GitHubConfigError();
    }
    if (res.status === 403 || res.status === 404) {
      await drain(res);
      throw GitHubAccessError.revoked(`установке ${installationId}`);
    }
    if (!res.ok) {
      await drain(res);
      throw new Error(`GitHub: выпуск токена установки ${installationId} завершился со статусом ${res.status}`);
    }
    const json = (await res.json()) as { token?: unknown; expires_at?: unknown };
    if (typeof json.token !== 'string' || typeof json.expires_at !== 'string' || Number.isNaN(Date.parse(json.expires_at))) {
      throw new Error(`GitHub: некорректный ответ при выпуске токена установки ${installationId}`);
    }
    return { token: json.token, expiresAt: json.expires_at };
  }

  function installationToken(installationId: number, o: { minValidityMs?: number } = {}): Promise<Token> {
    const margin = Math.max(CACHE_MARGIN_MS, o.minValidityMs ?? 0);
    const hit = cache.get(installationId);
    if (hit && Date.parse(hit.expiresAt) - margin > now()) return Promise.resolve(hit);
    let p = pending.get(installationId);
    if (!p) {
      p = mint(installationId)
        .then((t) => {
          cache.set(installationId, t);
          return t;
        })
        .finally(() => pending.delete(installationId));
      pending.set(installationId, p);
    }
    return p;
  }

  async function request(installationId: number, url: string, accept: string, retry401: boolean): Promise<Response> {
    const { token } = await installationToken(installationId);
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept, 'user-agent': 'greenproof', 'x-github-api-version': '2022-11-28' },
    });
    const limited = await rateLimitOf(res);
    if (limited) throw limited;
    if (res.status === 401 || res.status === 403) {
      cache.delete(installationId);
      if (res.status === 401 && retry401) {
        await drain(res);
        return request(installationId, url, accept, false);
      }
    }
    return res;
  }

  return {
    appJwt,
    installationToken,
    async getFile(installationId, repo, path, ref) {
      const encPath = path.split('/').map(encodeURIComponent).join('/');
      const res = await request(
        installationId,
        `${api}/repos/${repo}/contents/${encPath}?ref=${encodeURIComponent(ref)}`,
        'application/vnd.github.raw',
        true,
      );
      if (res.status === 401 || res.status === 403) {
        await drain(res);
        throw GitHubAccessError.revoked(repo);
      }
      if (res.status === 404) {
        await drain(res);
        // 404 бывает и «нет файла», и «репозиторий не виден установке»
        const repoRes = await request(installationId, `${api}/repos/${repo}`, 'application/vnd.github+json', true);
        await drain(repoRes);
        if (repoRes.ok) return null;
        if (repoRes.status === 404 || repoRes.status === 401 || repoRes.status === 403) throw GitHubAccessError.revoked(repo);
        throw new Error(`GitHub: проверка репозитория ${repo} завершилась со статусом ${repoRes.status}`);
      }
      if (!res.ok) {
        await drain(res);
        throw new Error(`GitHub: чтение ${repo}/${path} завершилось со статусом ${res.status}`);
      }
      if ((res.headers.get('content-type') ?? '').includes('application/json')) {
        await drain(res);
        return null;
      }
      return await res.text();
    },
  };
}
