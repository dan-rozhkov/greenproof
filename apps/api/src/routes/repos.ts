import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { ServiceConfig } from '../config.js';
import { createSecretStore, type SecretStore } from '../secrets.js';

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SECRET_NAME = /^[a-z0-9][a-z0-9-_.]{0,63}$/;
const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

const Settings = z.object({
  base_url: z.string().max(2048).refine((u) => { try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; } }, 'base_url должен быть адресом http(s)').nullable().optional(),
  variables: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'имя переменной: ^[A-Z_][A-Z0-9_]*$'), z.string().max(8192)).optional(),
  egress_allow: z.array(z.string().max(253).regex(HOST, 'ожидается хост или шаблон *.домен')).max(100).optional(),
}).strict();

const SecretBody = z.object({ value: z.string().min(1).max(65536) }).strict();

const notFound = { error: 'not_found', message: 'Репозиторий не найден' };

interface RepoRow { id: string; full_name: string; base_url: string | null; variables: Record<string, string>; egress_allow: string[] }

export function registerRepoRoutes(app: FastifyInstance, deps: { db: Pool; config: ServiceConfig; secrets?: SecretStore }): void {
  const { db } = deps;
  let store = deps.secrets;
  if (!store && deps.config.masterKey) store = createSecretStore(db, Buffer.from(deps.config.masterKey, 'base64'));
  const noStore = { error: 'secrets_unavailable', message: 'Хранилище секретов не настроено' };

  const fullName = (p: { owner: string; name: string }) => (SEGMENT.test(p.owner) && SEGMENT.test(p.name) ? `${p.owner}/${p.name}` : null);
  const findRepo = async (tenantId: string, full: string) =>
    (await db.query<RepoRow>('SELECT id, full_name, base_url, variables, egress_allow FROM repos WHERE tenant_id = $1 AND full_name = $2', [tenantId, full])).rows[0];
  const view = (r: RepoRow, secrets: string[]) => ({ full_name: r.full_name, base_url: r.base_url, variables: r.variables, egress_allow: r.egress_allow, secrets });

  app.put<{ Params: { owner: string; name: string } }>('/v1/repos/:owner/:name', { preHandler: app.requireToken }, async (req, reply) => {
    const full = fullName(req.params);
    if (!full) return reply.code(404).send(notFound);
    const body = Settings.safeParse(req.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid_settings', message: body.error.issues.map((i) => `${i.path.join('.') || 'тело'}: ${i.message}`).join('; ') });
    }
    const b = body.data;
    // Параметры $3..$5: NULL у необязательных = «не менять» (кроме base_url: флаг $6 различает null и отсутствие).
    const r = await db.query<RepoRow>(
      `INSERT INTO repos (tenant_id, full_name, base_url, variables, egress_allow)
       VALUES ($1, $2, $3, COALESCE($4::jsonb, '{}'::jsonb), COALESCE($5::text[], '{}'::text[]))
       ON CONFLICT (tenant_id, full_name) DO UPDATE SET
         base_url = CASE WHEN $6 THEN EXCLUDED.base_url ELSE repos.base_url END,
         variables = COALESCE($4::jsonb, repos.variables),
         egress_allow = COALESCE($5::text[], repos.egress_allow)
       RETURNING id, full_name, base_url, variables, egress_allow`,
      [req.tenantId, full, b.base_url ?? null, b.variables ? JSON.stringify(b.variables) : null, b.egress_allow ?? null, b.base_url !== undefined],
    );
    const names = await db.query<{ name: string }>('SELECT name FROM repo_secrets WHERE repo_id = $1 ORDER BY name', [r.rows[0]!.id]);
    return view(r.rows[0]!, names.rows.map((x) => x.name));
  });

  app.get<{ Params: { owner: string; name: string } }>('/v1/repos/:owner/:name', { preHandler: app.requireToken }, async (req, reply) => {
    const full = fullName(req.params);
    const repo = full ? await findRepo(req.tenantId, full) : undefined;
    if (!repo) return reply.code(404).send(notFound);
    const names = await db.query<{ name: string }>('SELECT name FROM repo_secrets WHERE repo_id = $1 ORDER BY name', [repo.id]);
    return view(repo, names.rows.map((x) => x.name));
  });

  app.put<{ Params: { owner: string; name: string; secret: string } }>('/v1/repos/:owner/:name/secrets/:secret', { preHandler: app.requireToken }, async (req, reply) => {
    const full = fullName(req.params);
    const repo = full ? await findRepo(req.tenantId, full) : undefined;
    if (!repo) return reply.code(404).send(notFound);
    if (!store) return reply.code(503).send(noStore);
    if (!SECRET_NAME.test(req.params.secret)) {
      return reply.code(400).send({ error: 'invalid_secret_name', message: 'Имя секрета: ^[a-z0-9][a-z0-9-_.]{0,63}$' });
    }
    const body = SecretBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_secret', message: 'Тело запроса: { "value": "<непустая строка>" }' });
    await store.put(repo.id, req.params.secret, body.data.value);
    return reply.code(204).send();
  });

  app.delete<{ Params: { owner: string; name: string; secret: string } }>('/v1/repos/:owner/:name/secrets/:secret', { preHandler: app.requireToken }, async (req, reply) => {
    const full = fullName(req.params);
    const repo = full ? await findRepo(req.tenantId, full) : undefined;
    if (!repo) return reply.code(404).send(notFound);
    if (!store) return reply.code(503).send(noStore);
    await store.delete(repo.id, req.params.secret);
    return reply.code(204).send();
  });
}
