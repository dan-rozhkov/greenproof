import { createSign } from 'node:crypto';

export interface GitHubClient {
  installationToken(installationId: number): Promise<{ token: string; expiresAt: string }>;
  /** null = 404 */
  getFile(token: string, repo: string, path: string, ref: string): Promise<string | null>;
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
  return t.includes('-----BEGIN') ? t : Buffer.from(t, 'base64').toString('utf8');
}

export function createGitHubClient(opts: GitHubClientOptions): GitHubClient & { appJwt(): string } {
  const now = opts.now ?? Date.now;
  const pem = normalizePem(opts.privateKeyPem);
  const api = opts.apiUrl.replace(/\/+$/, '');
  const cache = new Map<number, { token: string; expiresAt: string }>();

  function appJwt(): string {
    const s = Math.floor(now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify({ iat: s - 60, exp: s + 540, iss: String(opts.appId) }));
    const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(pem);
    return `${head}.${body}.${b64url(sig)}`;
  }

  return {
    appJwt,
    async installationToken(installationId) {
      const hit = cache.get(installationId);
      if (hit && Date.parse(hit.expiresAt) - CACHE_MARGIN_MS > now()) return hit;
      const res = await fetch(`${api}/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${appJwt()}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'greenproof',
          'x-github-api-version': '2022-11-28',
        },
      });
      if ([401, 403, 404].includes(res.status)) throw GitHubAccessError.revoked(`установке ${installationId}`);
      if (!res.ok) throw new Error(`GitHub: выпуск токена установки ${installationId} завершился со статусом ${res.status}`);
      const json = (await res.json()) as { token: string; expires_at: string };
      const value = { token: json.token, expiresAt: json.expires_at };
      cache.set(installationId, value);
      return value;
    },
    async getFile(token, repo, path, ref) {
      const encPath = path.split('/').map(encodeURIComponent).join('/');
      const res = await fetch(`${api}/repos/${repo}/contents/${encPath}?ref=${encodeURIComponent(ref)}`, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github.raw',
          'user-agent': 'greenproof',
          'x-github-api-version': '2022-11-28',
        },
      });
      if (res.status === 404) return null;
      if (res.status === 401 || res.status === 403) throw GitHubAccessError.revoked(repo);
      if (!res.ok) throw new Error(`GitHub: чтение ${repo}/${path} завершилось со статусом ${res.status}`);
      return await res.text();
    },
  };
}
