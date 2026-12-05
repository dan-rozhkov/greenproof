import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { egressEntryProblem, isReservedVariableName, secretEnvName } from '@greenproof/engine';
import type { ServiceConfig } from '../config.js';
import { createSecretStore, type SecretStore } from '../secrets.js';

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SECRET_NAME = /^[a-z0-9][a-z0-9-_.]{0,63}$/;
const VAR_NAME = /^[A-Z_][A-Z0-9_]*$/;
const MAX_SECRETS = 100;
const NO_CREDS = 'Логин и пароль в base_url не храним: передайте адрес через секрет и ${VAR} в greenproof.yml';

/**
 * Единая форма имени репозитория: GitHub нечувствителен к регистру, поэтому в БД и во всех поисках
 * (webhook, прогоны) используется нижний регистр. Любой код, ищущий repos.full_name, обязан вызывать эту функцию.
 *
 * Строки repos, созданные вручную или агентом, — настройки арендатора: они ищутся только по
 * (tenant_id, full_name) и никогда не сопоставляются между арендаторами. Webhook и прогоны находят репозиторий
 * только по (installation_id, full_name) или (tenant_id, full_name).
 */
export function normalizeRepoName(full: string): string {
  return full.toLowerCase();
}

const noNul = (v: string) => !v.includes('\u0000');
const Str = (max: number) => z.string().max(max).refine(noNul, 'нулевой символ недопустим');

const Settings = z.object({
  base_url: Str(2048).superRefine((u, ctx) => {
    let url: URL;
    try { url = new URL(u); } catch { ctx.addIssue({ code: 'custom', message: 'base_url должен быть адресом http(s)' }); return; }
    if (!['http:', 'https:'].includes(url.protocol)) ctx.addIssue({ code: 'custom', message: 'base_url должен быть адресом http(s)' });
    else if (url.username !== '' || url.password !== '') ctx.addIssue({ code: 'custom', message: NO_CREDS });
  }).nullable().optional(),
  variables: z.record(z.string(), Str(4096)).superRefine((v, ctx) => {
    const names = Object.keys(v);
    if (names.length > 100) ctx.addIssue({ code: 'custom', message: 'не больше 100 переменных' });
    for (const n of names) {
      if (n.length > 64 || !VAR_NAME.test(n)) ctx.addIssue({ code: 'custom', message: `имя переменной ${JSON.stringify(n.slice(0, 70))}: ^[A-Z_][A-Z0-9_]*$, до 64 символов` });
      else if (isReservedVariableName(n)) ctx.addIssue({ code: 'custom', message: `имя переменной ${n} зарезервировано: GREENPROOF_*, HTTP_PROXY, HTTPS_PROXY, NO_PROXY, ALL_PROXY задаёт сам greenproof` });
    }
  }).optional(),
  egress_allow: z.array(Str(260).superRefine((e, ctx) => {
    const why = egressEntryProblem(e);
    if (why) ctx.addIssue({ code: 'custom', message: `запись "${e.slice(0, 80)}" отклонена: ${why}` });
  })).max(50).optional(),
}).strict();

const SecretBody = z.object({ value: z.string().min(1).max(16 * 1024).refine(noNul, 'нулевой символ недопустим') }).strict();

const badName = { error: 'invalid_secret_name', message: 'Имя секрета: ^[a-z0-9][a-z0-9-_.]{0,63}$' };
const notFound = { error: 'not_found', message: 'Репозиторий не найден' };

interface RepoRow { id: string; full_name: string; base_url: string | null; variables: Record<string, string>; egress_allow: string[] }

export function registerRepoRoutes(app: FastifyInstance, deps: { db: Pool; config: ServiceConfig; secrets?: SecretStore }): void {
  const { db } = deps;
  let store = deps.secrets;
  if (!store && deps.config.masterKey) store = createSecretStore(db, Buffer.from(deps.config.masterKey, 'base64'));
  const noStore = { error: 'secrets_unavailable', message: 'Хранилище секретов не настроено' };

  const fullName = (p: { owner: string; name: string }) => (SEGMENT.test(p.owner) && SEGMENT.test(p.name) ? normalizeRepoName(`${p.owner}/${p.name}`) : null);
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
      return reply.code(400).send(badName);
    }
    const body = SecretBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_secret', message: 'Тело запроса: { "value": "<непустая строка до 16 КиБ без нулевых символов>" }' });
    // Разные имена могут давать одну переменную GREENPROOF_SECRET_*: молча затёртый секрет — худший сбой.
    const envName = secretEnvName(req.params.secret);
    const others = await db.query<{ name: string }>('SELECT name FROM repo_secrets WHERE repo_id = $1 AND name <> $2', [repo.id, req.params.secret]);
    const clash = others.rows.find((x) => secretEnvName(x.name) === envName);
    if (clash) return reply.code(409).send({ error: 'secret_name_collision', message: `Секрет "${req.params.secret}" даёт ту же переменную ${envName}, что и существующий секрет "${clash.name}". Выберите другое имя или удалите "${clash.name}".` });
    const cnt = await db.query<{ n: number; has: boolean }>('SELECT count(*)::int AS n, bool_or(name = $2) AS has FROM repo_secrets WHERE repo_id = $1', [repo.id, req.params.secret]);
    if (cnt.rows[0]!.n >= MAX_SECRETS && !cnt.rows[0]!.has) return reply.code(400).send({ error: 'too_many_secrets', message: `Не больше ${MAX_SECRETS} секретов на репозиторий` });
    await store.put(repo.id, req.params.secret, body.data.value);
    return reply.code(204).send();
  });

  app.delete<{ Params: { owner: string; name: string; secret: string } }>('/v1/repos/:owner/:name/secrets/:secret', { preHandler: app.requireToken }, async (req, reply) => {
    const full = fullName(req.params);
    const repo = full ? await findRepo(req.tenantId, full) : undefined;
    if (!repo) return reply.code(404).send(notFound);
    if (!store) return reply.code(503).send(noStore);
    if (!SECRET_NAME.test(req.params.secret)) return reply.code(400).send(badName);
    const ex = await db.query('SELECT 1 FROM repo_secrets WHERE repo_id = $1 AND name = $2', [repo.id, req.params.secret]);
    if (ex.rowCount === 0) return reply.code(404).send({ error: 'not_found', message: 'Секрет не найден' });
    await store.delete(repo.id, req.params.secret);
    return reply.code(204).send();
  });
}
