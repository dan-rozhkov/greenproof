import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { renderHtml, UploadReportSchema } from '@greenproof/engine';
import type { ServerDeps } from '../server.js';
import { normalizeRepoName } from './repos.js';

export const REPORT_BODY_LIMIT = 20 * 1024 * 1024;
/** finish воркера: stdout раннера (до 24 МБ) + лог (до 2 МБ) + обёртка. */
export const FINISH_BODY_LIMIT = 32 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const noNul = (v: string) => !v.includes('\u0000');

const Meta = z.object({
  repo: z.string().regex(REPO, 'ожидается owner/name').optional(),
  commitSha: z.string().max(64).refine(noNul, 'нулевой символ недопустим').optional(),
  ref: z.string().max(512).refine(noNul, 'нулевой символ недопустим').optional(),
});

/** jsonb не принимает U+0000 и одиночные суррогаты (22P05): заменяем на U+FFFD во всех строках и ключах. */
export function sanitizeForJsonb<T>(value: T): T {
  const str = (x: string) => x.replace(/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return str(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [str(k), walk(x)]));
    return v;
  };
  return walk(value) as T;
}

const notFound = { error: 'not_found', message: 'Не найдено' };
const issues = (e: z.ZodError, prefix = '') => e.issues.map((i) => `${prefix}${i.path.join('.') || '(root)'}: ${i.message}`);

function baseUrl(request: FastifyRequest, publicUrl: string | undefined): string {
  if (publicUrl !== undefined) return publicUrl.replace(/\/+$/, '');
  return `${request.protocol}://${request.headers.host ?? 'localhost'}`;
}

function shareUrl(base: string, runId: string, token: string): string {
  return `${base}/r/${runId}/${token}`;
}

function tokenEquals(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function registerReportRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const { db, config } = deps;

  app.post('/v1/reports', { bodyLimit: REPORT_BODY_LIMIT, onRequest: app.requireToken }, async (request, reply) => {
    const body = request.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return reply.code(400).send({ error: 'invalid_report', message: 'Ожидается JSON-объект { report, repo?, commitSha?, ref? }', issues: [] });
    }
    const { report, ...rest } = body as Record<string, unknown>;
    const meta = Meta.safeParse(rest);
    const parsed = UploadReportSchema.safeParse(report);
    if (!meta.success || !parsed.success) {
      const list = [...(meta.success ? [] : issues(meta.error)), ...(parsed.success ? [] : issues(parsed.error, 'report.'))];
      return reply.code(400).send({ error: 'invalid_report', message: `Отчёт не прошёл проверку: ${list.join('; ')}`, issues: list });
    }
    const repoName = meta.data.repo !== undefined ? normalizeRepoName(meta.data.repo) : null;
    let repoId: string | null = null;
    if (repoName !== null) {
      const r = await db.query<{ id: string }>('SELECT id FROM repos WHERE tenant_id = $1 AND full_name = $2', [request.tenantId, repoName]);
      repoId = r.rows[0]?.id ?? null;
    }
    const shareToken = randomBytes(32).toString('base64url');
    const ins = await db.query<{ id: string }>(
      `INSERT INTO runs (tenant_id, repo_id, repo_name, source, commit_sha, ref, status, share_token, report, finished_at)
       VALUES ($1, $2, $3, 'agent', $4, $5, 'done', $6, $7, now()) RETURNING id`,
      [request.tenantId, repoId, repoName, meta.data.commitSha ?? null, meta.data.ref ?? null, shareToken, JSON.stringify(sanitizeForJsonb(parsed.data))],
    );
    const runId = ins.rows[0]!.id;
    return reply.code(201).send({ runId, url: shareUrl(baseUrl(request, config.publicUrl), runId, shareToken) });
  });

  interface RunInfo {
    id: string; status: string; source: string; repo_name: string | null; commit_sha: string | null; ref: string | null;
    error_code: string | null; error_message: string | null; share_token: string; created_at: Date; finished_at: Date | null; has_report: boolean;
  }

  app.get<{ Params: { id: string } }>('/v1/runs/:id', { onRequest: app.requireToken }, async (request, reply) => {
    const { id } = request.params;
    if (!UUID.test(id)) return reply.code(404).send(notFound);
    const r = await db.query<RunInfo>(
      `SELECT id, status, source, repo_name, commit_sha, ref, error_code, error_message, share_token, created_at, finished_at, report IS NOT NULL AS has_report
       FROM runs WHERE id = $1 AND tenant_id = $2`,
      [id, request.tenantId],
    );
    const row = r.rows[0];
    if (!row) return reply.code(404).send(notFound);
    return {
      runId: row.id,
      status: row.status,
      source: row.source,
      repo: row.repo_name,
      commitSha: row.commit_sha,
      ref: row.ref,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
      url: row.status === 'done' && row.has_report ? shareUrl(baseUrl(request, config.publicUrl), row.id, row.share_token) : null,
    };
  });

  app.get<{ Params: { id: string } }>('/v1/runs/:id/report.json', { onRequest: app.requireToken }, async (request, reply) => {
    const { id } = request.params;
    if (!UUID.test(id)) return reply.code(404).send(notFound);
    const r = await db.query<{ report: unknown }>('SELECT report FROM runs WHERE id = $1 AND tenant_id = $2', [id, request.tenantId]);
    const row = r.rows[0];
    if (!row || row.report === null) return reply.code(404).send({ error: 'not_found', message: 'Отчёт не найден' });
    return row.report;
  });

  app.get<{ Params: { id: string; token: string } }>('/r/:id/:token', async (request, reply) => {
    const { id, token } = request.params;
    reply.header('x-robots-tag', 'noindex').header('referrer-policy', 'no-referrer');
    if (!UUID.test(id)) return reply.code(404).send(notFound);
    const r = await db.query<{ share_token: string; report: unknown }>('SELECT share_token, report FROM runs WHERE id = $1', [id]);
    const row = r.rows[0];
    if (!row || row.report === null || !tokenEquals(row.share_token, token)) return reply.code(404).send(notFound);
    const parsed = UploadReportSchema.safeParse(row.report);
    if (!parsed.success) return reply.code(404).send(notFound);
    return reply
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
      .type('text/html; charset=utf-8')
      .send(renderHtml(parsed.data as Parameters<typeof renderHtml>[0]));
  });
}
