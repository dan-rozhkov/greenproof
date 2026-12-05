import { createSign } from 'node:crypto';

export interface GitHubClient {
  /** minValidityMs: минимальный остаток жизни токена; кэш с меньшим остатком обходится. */
  installationToken(installationId: number, opts?: { minValidityMs?: number }): Promise<{ token: string; expiresAt: string }>;
  /** Токен выпускается и кэшируется внутри. null = файла нет (или это каталог/подмодуль). */
  getFile(installationId: number, repo: string, path: string, ref: string): Promise<string | null>;
  /** Файлы PR (постранично). ≥ 3000 — `GateTooLargeError`; нет прав приложения — `GitHubPermissionError`. */
  listPullFiles(installationId: number, repo: string, prNumber: number): Promise<{ path: string; status: string }[]>;
  /** Успешные деплои коммита (окружение и адрес): preview мог задеплоиться до открытия PR. */
  listSuccessfulDeployments(installationId: number, repo: string, sha: string): Promise<{ environment: string; url: string }[]>;
  /** Создаёт check run, возвращает его id. */
  createCheckRun(installationId: number, repo: string, p: CheckRunParams & { name: string; headSha: string }): Promise<number>;
  updateCheckRun(installationId: number, repo: string, checkRunId: number, patch: CheckRunParams): Promise<void>;
}

export interface CheckRunParams {
  status: 'queued' | 'in_progress' | 'completed';
  conclusion?: 'success' | 'failure' | 'neutral';
  output?: { title: string; summary: string };
  detailsUrl?: string;
}

/** Приложению не хватает прав (checks / pull_requests): гейт молчит, push-прогоны работают. */
export class GitHubPermissionError extends Error {
  code = 'gate_permissions_missing' as const;
  constructor(what: string) {
    super(`У приложения greenproof нет прав для ${what}: обновите права приложения (checks: write, pull_requests: read, deployments: read).`);
    this.name = 'GitHubPermissionError';
  }
}

/** GitHub отклонил запрос (422): например, коммит check run уже не существует. Повтор не поможет. */
export class GitHubRejectedError extends Error {
  code = 'gate_check_rejected' as const;
  constructor(what: string) {
    super(`GitHub отклонил запрос (${what}): коммит или проверка больше не существуют`);
    this.name = 'GitHubRejectedError';
  }
}

/** GitHub отдаёт не больше 3000 файлов PR и не сообщает о превышении. */
export class GateTooLargeError extends Error {
  code = 'gate_too_large' as const;
  constructor() {
    super('PR слишком большой: GitHub отдаёт не больше 3000 файлов');
    this.name = 'GateTooLargeError';
  }
}

export const CHECK_RUN_NAME = 'greenproof / test strength';
const PULL_FILES_LIMIT = 3000;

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
  /** Таймаут одного запроса к GitHub, мс (по умолчанию 30 с): зависший сокет не должен держать webhook и sweeper. */
  timeoutMs?: number;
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
  const timeoutMs = opts.timeoutMs ?? 30_000;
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
      signal: AbortSignal.timeout(timeoutMs),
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

  async function request(installationId: number, url: string, accept: string, retry401: boolean, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    const { token } = await installationToken(installationId);
    const res = await fetch(url, {
      ...(init.method ? { method: init.method } : {}),
      headers: {
        authorization: `Bearer ${token}`,
        accept,
        'user-agent': 'greenproof',
        'x-github-api-version': '2022-11-28',
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const limited = await rateLimitOf(res);
    if (limited) throw limited;
    if (res.status === 401 || res.status === 403) {
      cache.delete(installationId);
      if (res.status === 401 && retry401) {
        await drain(res);
        return request(installationId, url, accept, false, init);
      }
    }
    return res;
  }

  const JSON_ACCEPT = 'application/vnd.github+json';

  /**
   * Для эндпоинтов гейта (файлы PR, деплои, check runs): 401/403/404 — «нет прав» → GitHubPermissionError
   * (GitHub отдаёт 404 вместо 403, если у приложения нет нужного права на репозиторий); 422 → GitHubRejectedError
   * (коммит исчез); прочие не-2xx — обычная (повторяемая) ошибка.
   */
  async function checked(res: Response, what: string): Promise<Response> {
    if (res.ok) return res;
    await drain(res);
    if (res.status === 403 || res.status === 401 || res.status === 404) throw new GitHubPermissionError(what);
    if (res.status === 422) throw new GitHubRejectedError(what);
    throw new Error(`GitHub: ${what} завершилось со статусом ${res.status}`);
  }

  const checkBody = (p: Partial<CheckRunParams>) => ({
    ...(p.status ? { status: p.status } : {}),
    ...(p.conclusion ? { conclusion: p.conclusion } : {}),
    ...(p.output ? { output: p.output } : {}),
    ...(p.detailsUrl ? { details_url: p.detailsUrl } : {}),
  });

  return {
    appJwt,
    installationToken,
    async listPullFiles(installationId, repo, prNumber) {
      const out: { path: string; status: string }[] = [];
      for (let page = 1; page <= PULL_FILES_LIMIT / 100 + 1; page++) {
        const res = await checked(
          await request(installationId, `${api}/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`, JSON_ACCEPT, true),
          'чтения файлов PR',
        );
        const rows = (await res.json()) as { filename?: unknown; status?: unknown }[];
        for (const r of rows) out.push({ path: String(r.filename), status: String(r.status) });
        if (out.length >= PULL_FILES_LIMIT) throw new GateTooLargeError();
        if (rows.length < 100) break;
      }
      return out;
    },
    async listSuccessfulDeployments(installationId, repo, sha) {
      const res = await checked(
        await request(installationId, `${api}/repos/${repo}/deployments?sha=${encodeURIComponent(sha)}&per_page=30`, JSON_ACCEPT, true),
        'чтения деплоев',
      );
      const deployments = (await res.json()) as { id?: unknown; environment?: unknown }[];
      const out: { environment: string; url: string }[] = [];
      for (const d of deployments) {
        if (typeof d.id !== 'number') continue;
        const sr = await checked(await request(installationId, `${api}/repos/${repo}/deployments/${d.id}/statuses?per_page=1`, JSON_ACCEPT, true), 'чтения статусов деплоя');
        const st = ((await sr.json()) as { state?: unknown; environment_url?: unknown }[])[0]; // последний статус первым
        if (st && st.state === 'success' && typeof st.environment_url === 'string' && st.environment_url !== '') {
          out.push({ environment: String(d.environment ?? ''), url: st.environment_url });
        }
      }
      return out;
    },
    async createCheckRun(installationId, repo, p) {
      const res = await checked(
        await request(installationId, `${api}/repos/${repo}/check-runs`, JSON_ACCEPT, true, {
          method: 'POST',
          body: { name: p.name, head_sha: p.headSha, ...checkBody(p) },
        }),
        'создания проверки',
      );
      const json = (await res.json()) as { id?: unknown };
      if (typeof json.id !== 'number') throw new Error('GitHub: ответ создания проверки без id');
      return json.id;
    },
    async updateCheckRun(installationId, repo, checkRunId, patch) {
      await drain(
        await checked(
          await request(installationId, `${api}/repos/${repo}/check-runs/${checkRunId}`, JSON_ACCEPT, true, { method: 'PATCH', body: checkBody(patch) }),
          'обновления проверки',
        ),
      );
    },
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
