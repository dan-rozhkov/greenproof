import type { FinishInput } from '@greenproof/api';

/** Ответ POST /v1/worker/claim (200). */
export interface ClaimResponse {
  run: { id: string; attempt: number; lease_until: string | null };
  repo: { full_name: string; installation_id: number };
  commit_sha: string | null;
  ref: string | null;
  base_url: string | null;
  /** Гейт: файлы тестов PR; null — весь набор. */
  target_files?: string[] | null;
  variables: Record<string, string>;
  secrets: Record<string, string>;
  egress_allow: string[];
}

/** Ошибка API воркера: code из тела ответа (например, github_access_revoked). */
export class WorkerApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
    this.name = 'WorkerApiError';
  }
}

/** Всё, что воркеру нужно от API; в тестах подменяется. Только HTTP, к Postgres воркер не ходит. */
export interface WorkerApi {
  claim(opts: { leaseSec: number; workerId: string }): Promise<ClaimResponse | null>;
  /** false = 409: аренда потеряна, воркер обязан остановиться. */
  heartbeat(runId: string, attempt: number, leaseSec: number): Promise<boolean>;
  /** false = 409: результат не принят (устаревшая попытка). */
  finish(runId: string, attempt: number, input: FinishInput): Promise<boolean>;
  /** Токен установки на время прогона; WorkerApiError(github_access_revoked) при снятой установке, 409 → code run_not_running. */
  installationToken(runId: string, attempt: number): Promise<{ token: string; expiresAt: string }>;
}

export function createWorkerApi(opts: { apiUrl: string; token: string; fetch?: typeof fetch }): WorkerApi {
  const base = opts.apiUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  async function post(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await doFetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = text ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch { /* не JSON */ }
    return { status: res.status, json };
  }
  const fail = (r: { status: number; json: Record<string, unknown> }, what: string): never => {
    throw new WorkerApiError(r.status, typeof r.json.error === 'string' ? r.json.error : 'api_error', typeof r.json.message === 'string' ? r.json.message : `${what}: ответ API ${r.status}`);
  };
  return {
    async claim(o) {
      const r = await post('/v1/worker/claim', o);
      if (r.status === 204) return null;
      if (r.status !== 200) return fail(r, 'claim');
      return r.json as unknown as ClaimResponse;
    },
    async heartbeat(runId, attempt, leaseSec) {
      const r = await post(`/v1/worker/runs/${runId}/heartbeat`, { attempt, leaseSec });
      if (r.status === 409) return false;
      if (r.status !== 200) return fail(r, 'heartbeat');
      return true;
    },
    async finish(runId, attempt, input) {
      const r = await post(`/v1/worker/runs/${runId}/finish`, { attempt, ...input });
      if (r.status === 409) return false;
      if (r.status !== 200) return fail(r, 'finish');
      return true;
    },
    async installationToken(runId, attempt) {
      const r = await post(`/v1/worker/runs/${runId}/token`, { attempt });
      if (r.status !== 200) return fail(r, 'token');
      return { token: String(r.json.token), expiresAt: String(r.json.expiresAt) };
    },
  };
}
