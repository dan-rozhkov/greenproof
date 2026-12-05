import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { GitHubAccessError } from '../github/app.js';
import { verifyWebhook } from '../github/webhook.js';
import { parseGatePolicy } from '@greenproof/engine';
import { DeploymentStatusEvent, onDeploymentStatus, onPullRequest, readConfig } from '../gate.js';
import { resolveEventRepo, upsertInstallationRepo } from '../installations.js';
import { enqueue } from '../runs.js';
import type { ServerDeps } from '../server.js';
import { normalizeRepoName } from './repos.js';
import { sanitizeForJsonb } from './reports.js';

/** Потолок GitHub для тела webhook — 25 МБ. */
const WEBHOOK_BODY_LIMIT = 25 * 1024 * 1024;
/** Строка доставки без исхода дольше этого срока считается оборвавшейся обработкой. */
const STALE_MINUTES = 5;

const Repo = z.object({ full_name: z.string().min(1) });
const Inst = z.object({ id: z.number().int(), account: z.object({ login: z.string() }).optional() });
const InstallationEvent = z.object({ action: z.string(), installation: Inst, repositories: z.array(Repo).optional() });
const ReposEvent = z.object({
  action: z.string(),
  installation: Inst,
  repositories_added: z.array(Repo).optional(),
  repositories_removed: z.array(Repo).optional(),
});
const PushEvent = z.object({
  ref: z.string(),
  after: z.string(),
  deleted: z.boolean().optional(),
  repository: Repo.extend({ default_branch: z.string().optional() }),
  installation: z.object({ id: z.number().int() }).optional(),
});
export const PullRequestEvent = z.object({
  action: z.string(),
  number: z.number().int(),
  pull_request: z.object({
    draft: z.boolean().optional(),
    head: z.object({ sha: z.string().min(1), repo: z.object({ full_name: z.string().min(1) }).nullable() }),
    base: z.object({ sha: z.string().min(1), repo: z.object({ full_name: z.string().min(1) }) }),
  }),
  repository: Repo.extend({ private: z.boolean().default(false), default_branch: z.string().default('main') }),
  installation: z.object({ id: z.number().int() }).optional(),
});
export type PullRequestEventT = z.infer<typeof PullRequestEvent>;

interface Result { status: number; outcome: string }
interface Log { warn(msg: string): void }
const ok = (outcome: string, status = 200): Result => ({ status, outcome });

/** Блок gate есть и валиден. Ошибка разбора — не «гейт включён»: push идёт обычным прогоном (PR создаст neutral с ошибкой). */
function hasGatePolicy(config: string): boolean {
  try {
    return parseGatePolicy(config) !== null;
  } catch {
    return false;
  }
}

export function registerGithubRoutes(app: FastifyInstance, deps: ServerDeps): void {
  // Отдельный контекст: сырой Buffer для подписи нужен только здесь, остальные маршруты парсят JSON как раньше.
  void app.register(async (scope) => {
    for (const type of ['application/json', 'application/x-www-form-urlencoded']) {
      scope.addContentTypeParser(type, { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    }
    scope.post('/github/webhook', { bodyLimit: WEBHOOK_BODY_LIMIT }, async (req, reply) => {
      const secret = deps.config.githubWebhookSecret;
      const github = deps.github;
      if (!secret || !github) return reply.code(503).send({ error: 'github_not_configured', message: 'GitHub App не настроен' });
      const raw = req.body as Buffer;
      const sig = req.headers['x-hub-signature-256'];
      if (!verifyWebhook(secret, raw, typeof sig === 'string' ? sig : undefined)) {
        return reply.code(401).send({ error: 'invalid_signature', message: 'Неверная подпись webhook' });
      }
      const event = req.headers['x-github-event'];
      const delivery = req.headers['x-github-delivery'];
      if (typeof event !== 'string' || typeof delivery !== 'string' || delivery === '') {
        return reply.code(400).send({ error: 'bad_request', message: 'Нужны заголовки X-GitHub-Event и X-GitHub-Delivery' });
      }
      let payload: unknown;
      try {
        // Подпись считается по сырому телу; для формы JSON лежит в поле payload.
        const text = (req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')
          ? (new URLSearchParams(raw.toString('utf8')).get('payload') ?? '')
          : raw.toString('utf8');
        payload = JSON.parse(text);
      } catch {
        return reply.code(400).send({ error: 'invalid_json', message: 'Тело webhook не JSON' });
      }

      if (!(await claimDelivery(deps.db, delivery, event, payload))) return reply.code(200).send({ outcome: 'duplicate' });
      // GitHub доставки сам не повторяет: сбой обработки пишем как retry, повтор делает reprocessPendingDeliveries.
      const result = await runDelivery(deps, req.log, delivery, event, payload);
      return reply.code(result.status).send({ outcome: result.outcome });
    });
  });
}

/**
 * Атомарно занимает доставку и сохраняет payload. false — дубль (исход уже записан или обработка идёт).
 * Ручной повтор доставки из GitHub обрабатывается заново, если исход `retry` или обработка оборвалась (исхода нет дольше STALE_MINUTES).
 */
async function claimDelivery(db: Pool, id: string, event: string, payload: unknown): Promise<boolean> {
  const json = JSON.stringify(sanitizeForJsonb(payload));
  const ins = await db.query(
    'INSERT INTO webhook_deliveries (id, event, payload, attempts) VALUES ($1, $2, $3, 1) ON CONFLICT (id) DO NOTHING',
    [id, event, json],
  );
  if (ins.rowCount === 1) return true;
  const re = await db.query(
    `UPDATE webhook_deliveries SET outcome = NULL, updated_at = now(), attempts = attempts + 1, payload = $3
     WHERE id = $1 AND (outcome = 'retry' OR (outcome IS NULL AND updated_at < now() - make_interval(mins => $2)))`,
    [id, STALE_MINUTES, json],
  );
  return re.rowCount === 1;
}

/** Маскирует токены и обрезает: текст ошибки попадает в БД. */
function safeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/(gh[pousr]_\w+|Bearer\s+\S+|eyJ[\w-]+\.[\w-]+\.[\w-]+|x-access-token:[^@\s]+)/g, '***').slice(0, 500);
}

/** Обрабатывает занятую доставку и записывает исход. Любой сбой обработчика — outcome `retry` + 202. */
async function runDelivery(deps: ServerDeps, log: Log, id: string, event: string, payload: unknown): Promise<Result> {
  let result: Result;
  try {
    result = await handle(deps, log, event, id, payload);
  } catch (e) {
    try {
      await deps.db.query("UPDATE webhook_deliveries SET outcome = 'retry', last_error = $2, updated_at = now() WHERE id = $1", [id, safeError(e)]);
    } catch (inner) {
      // Исходная ошибка важнее: не даём сбою записи её заслонить.
      log.warn(`не удалось записать retry для доставки ${id}: ${safeError(inner)}`);
    }
    return { status: 202, outcome: 'retry' };
  }
  await deps.db.query('UPDATE webhook_deliveries SET outcome = $2, last_error = NULL, updated_at = now() WHERE id = $1', [id, result.outcome]);
  return result;
}

/**
 * Повторяет доставки с outcome `retry` (старше olderThanSec с последней попытки) и оборванные (outcome NULL старше
 * STALE_MINUTES), по сохранённому payload. Каждая попытка увеличивает attempts; исчерпавшие maxAttempts получают
 * outcome `failed` с последней ошибкой. Возвращает число повторно обработанных доставок.
 * Строки занимаются через FOR UPDATE SKIP LOCKED, параллельные вызовы не пересекаются.
 */
export async function reprocessPendingDeliveries(
  deps: ServerDeps & { log?: Log },
  opts: { olderThanSec?: number; maxAttempts?: number } = {},
): Promise<number> {
  const olderThanSec = opts.olderThanSec ?? 60;
  const maxAttempts = opts.maxAttempts ?? 5;
  const log: Log = deps.log ?? console;
  const pending = `(outcome = 'retry' AND updated_at < now() - make_interval(secs => $1))
     OR (outcome IS NULL AND updated_at < now() - make_interval(mins => ${STALE_MINUTES}))`;
  await deps.db.query(
    `UPDATE webhook_deliveries SET outcome = 'failed', last_error = COALESCE(last_error, 'обработка оборвалась'), updated_at = now()
     WHERE id IN (SELECT id FROM webhook_deliveries WHERE attempts >= $2 AND (${pending}) FOR UPDATE SKIP LOCKED)`,
    [olderThanSec, maxAttempts],
  );
  const claimed = await deps.db.query<{ id: string; event: string; payload: unknown }>(
    `UPDATE webhook_deliveries SET outcome = NULL, updated_at = now(), attempts = attempts + 1
     WHERE id IN (SELECT id FROM webhook_deliveries WHERE attempts < $2 AND payload IS NOT NULL AND (${pending}) ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 100)
     RETURNING id, event, payload`,
    [olderThanSec, maxAttempts],
  );
  for (const d of claimed.rows) await runDelivery(deps, log, d.id, d.event, d.payload);
  return claimed.rows.length;
}

async function handle(deps: ServerDeps, log: Log, event: string, delivery: string, payload: unknown): Promise<Result> {
  switch (event) {
    case 'ping':
      return ok('ping');
    case 'installation': {
      const p = InstallationEvent.safeParse(payload);
      return p.success ? onInstallation(deps.db, log, p.data) : ok('invalid_payload');
    }
    case 'installation_repositories': {
      const p = ReposEvent.safeParse(payload);
      return p.success ? onInstallationRepos(deps.db, log, p.data) : ok('invalid_payload');
    }
    case 'push': {
      const p = PushEvent.safeParse(payload);
      return p.success ? onPush(deps, delivery, p.data) : ok('invalid_payload');
    }
    case 'pull_request': {
      const p = PullRequestEvent.safeParse(payload);
      return p.success ? onPullRequest(deps, p.data, log) : ok('invalid_payload');
    }
    case 'deployment_status': {
      const p = DeploymentStatusEvent.safeParse(payload);
      return p.success ? onDeploymentStatus(deps, p.data, log) : ok('invalid_payload');
    }
    default:
      return ok('ignored');
  }
}

/** Гарантирует строку установки (события могут прийти не по порядку); возвращает её арендатора. */
async function ensureInstallation(db: Pool, inst: z.infer<typeof Inst>): Promise<string | null> {
  const r = await db.query<{ tenant_id: string | null }>(
    `INSERT INTO installations (id, account_login) VALUES ($1, $2)
     ON CONFLICT (id) DO UPDATE SET account_login = COALESCE($3, installations.account_login)
     RETURNING tenant_id`,
    [inst.id, inst.account?.login ?? '', inst.account?.login ?? null],
  );
  return r.rows[0]!.tenant_id;
}

async function addRepo(db: Pool, log: Log, installationId: number, tenantId: string | null, fullName: string): Promise<void> {
  if (!(await upsertInstallationRepo(db, installationId, tenantId, fullName))) {
    log.warn(`репозиторий ${fullName} уже закреплён за другой установкой, установка ${installationId} его не перехватывает`);
  }
}

async function onInstallation(db: Pool, log: Log, p: z.infer<typeof InstallationEvent>): Promise<Result> {
  const tenantId = await ensureInstallation(db, p.installation);
  const id = p.installation.id;
  switch (p.action) {
    case 'created': {
      await db.query('UPDATE installations SET deleted_at = NULL, suspended_at = NULL WHERE id = $1', [id]);
      for (const r of p.repositories ?? []) await addRepo(db, log, id, tenantId, r.full_name);
      // Без арендатора прогоны не создаются, пока админ не выполнит link-installation.
      return ok(tenantId === null ? 'unlinked' : 'installation_created');
    }
    case 'deleted':
      // Одна транзакция: без частичного состояния «установка удалена, репозитории ещё привязаны».
      // Строки арендатора хранят настройки и секреты: только отвязываем (их подхватит переустановка). Безарендные — след установки.
      await inTx(db, async (c) => {
        await c.query('UPDATE installations SET deleted_at = now() WHERE id = $1', [id]);
        await c.query('DELETE FROM repos WHERE installation_id = $1 AND tenant_id IS NULL', [id]);
        await c.query('UPDATE repos SET installation_id = NULL WHERE installation_id = $1', [id]);
      });
      return ok('installation_deleted');
    case 'suspend':
      await db.query('UPDATE installations SET suspended_at = now() WHERE id = $1', [id]);
      return ok('installation_suspended');
    case 'unsuspend':
      await db.query('UPDATE installations SET suspended_at = NULL WHERE id = $1', [id]);
      return ok('installation_unsuspended');
    default:
      return ok('ignored');
  }
}

async function onInstallationRepos(db: Pool, log: Log, p: z.infer<typeof ReposEvent>): Promise<Result> {
  const tenantId = await ensureInstallation(db, p.installation);
  const id = p.installation.id;
  if (p.action === 'added') {
    for (const r of p.repositories_added ?? []) await addRepo(db, log, id, tenantId, r.full_name);
    return ok('repositories_added');
  }
  if (p.action === 'removed') {
    for (const r of p.repositories_removed ?? []) {
      const name = normalizeRepoName(r.full_name);
      // Строки без арендатора — только след установки: удаляем. Строки арендатора хранят настройки и секреты: только отвязываем.
      await db.query('DELETE FROM repos WHERE installation_id = $1 AND full_name = $2 AND tenant_id IS NULL', [id, name]);
      await db.query('UPDATE repos SET installation_id = NULL WHERE installation_id = $1 AND full_name = $2', [id, name]);
    }
    return ok('repositories_removed');
  }
  return ok('ignored');
}

async function onPush(deps: ServerDeps, delivery: string, p: z.infer<typeof PushEvent>): Promise<Result> {
  const { db } = deps;
  if (p.deleted === true || /^0+$/.test(p.after)) return ok('branch_deleted');
  if (!p.ref.startsWith('refs/heads/')) return ok('not_branch');
  if (!p.installation) return ok('ignored');
  const res = await resolveEventRepo(db, p.installation.id, p.repository.full_name);
  if (!res.ok) return ok(res.outcome);
  const inst = { tenant_id: res.tenantId };
  const repo = { id: res.repoId };

  let config: string | null = null;
  try {
    config = await readConfig(deps, p.installation.id, p.repository.full_name, p.after);
  } catch (e) {
    if (e instanceof GitHubAccessError) return ok('access_revoked');
    throw e; // лимит, настройка приложения, сеть: runDelivery запишет retry
  }
  if (config === null) return ok('no_config', 202);
  // Гейт включён (блок gate в конфиге ветки по умолчанию): коммиты PR проверяет гейт, push-прогоны — только для ветки
  // по умолчанию. Решение по ветке по умолчанию, не по пушнутому коммиту: ветка не может сама отключить гейт для себя.
  if (p.repository.default_branch !== undefined && p.ref !== `refs/heads/${p.repository.default_branch}`) {
    let defaultConfig: string | null;
    try {
      defaultConfig = await readConfig(deps, p.installation.id, p.repository.full_name, p.repository.default_branch);
    } catch (e) {
      if (e instanceof GitHubAccessError) return ok('access_revoked');
      throw e;
    }
    if (defaultConfig !== null && hasGatePolicy(defaultConfig)) return ok('gate_pr_only');
  }
  const run = await enqueue(db, { tenantId: inst.tenant_id, repoId: repo.id, commitSha: p.after, ref: p.ref, deliveryId: delivery });
  return run ? ok('enqueued', 202) : ok('duplicate');
}

async function inTx(db: Pool, fn: (c: PoolClient) => Promise<void>): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
