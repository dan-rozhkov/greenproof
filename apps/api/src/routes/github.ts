import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { GitHubAccessError, GitHubRateLimitError } from '../github/app.js';
import { verifyWebhook } from '../github/webhook.js';
import { upsertInstallationRepo } from '../installations.js';
import { enqueue } from '../runs.js';
import type { ServerDeps } from '../server.js';
import { normalizeRepoName } from './repos.js';

/** Потолок GitHub для тела webhook — 25 МБ. */
const WEBHOOK_BODY_LIMIT = 25 * 1024 * 1024;
const CONFIG_FILES = ['greenproof.yml', 'vgate.yml'] as const;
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
  repository: Repo,
  installation: z.object({ id: z.number().int() }).optional(),
});

interface Result { status: number; outcome: string; retryAfterSec?: number }
const ok = (outcome: string, status = 200): Result => ({ status, outcome });

export function registerGithubRoutes(app: FastifyInstance, deps: ServerDeps): void {
  // Отдельный контекст: сырой Buffer для подписи нужен только здесь, остальные маршруты парсят JSON как раньше.
  void app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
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
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        return reply.code(400).send({ error: 'invalid_json', message: 'Тело webhook не JSON' });
      }

      const claimed = await claimDelivery(deps.db, delivery, event);
      if (!claimed) return reply.code(200).send({ outcome: 'duplicate' });

      let result: Result;
      try {
        result = await handle(deps, event, delivery, payload);
      } catch (e) {
        // Необработанный сбой (БД и т. п.): доставку можно повторить.
        await finishDelivery(deps.db, delivery, 'retry');
        throw e;
      }
      await finishDelivery(deps.db, delivery, result.outcome);
      if (result.retryAfterSec !== undefined) reply.header('retry-after', String(result.retryAfterSec));
      return reply.code(result.status).send(result.status >= 400 ? { error: result.outcome, message: 'Временная ошибка GitHub, повторите доставку' } : { outcome: result.outcome });
    });
  });
}

/**
 * Атомарно занимает доставку. false — это дубль (исход уже записан).
 * Повторно обрабатываются доставки с исходом `retry` (мы ответили 503) и оборванные (исхода нет дольше STALE_MINUTES).
 */
async function claimDelivery(db: Pool, id: string, event: string): Promise<boolean> {
  const ins = await db.query('INSERT INTO webhook_deliveries (id, event) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [id, event]);
  if (ins.rowCount === 1) return true;
  const re = await db.query(
    `UPDATE webhook_deliveries SET outcome = NULL, received_at = now()
     WHERE id = $1 AND (outcome = 'retry' OR (outcome IS NULL AND received_at < now() - make_interval(mins => $2)))`,
    [id, STALE_MINUTES],
  );
  return re.rowCount === 1;
}

async function finishDelivery(db: Pool, id: string, outcome: string): Promise<void> {
  await db.query('UPDATE webhook_deliveries SET outcome = $2 WHERE id = $1', [id, outcome]);
}

async function handle(deps: ServerDeps, event: string, delivery: string, payload: unknown): Promise<Result> {
  switch (event) {
    case 'ping':
      return ok('ping');
    case 'installation': {
      const p = InstallationEvent.safeParse(payload);
      return p.success ? onInstallation(deps.db, p.data) : ok('invalid_payload');
    }
    case 'installation_repositories': {
      const p = ReposEvent.safeParse(payload);
      return p.success ? onInstallationRepos(deps.db, p.data) : ok('invalid_payload');
    }
    case 'push': {
      const p = PushEvent.safeParse(payload);
      return p.success ? onPush(deps, delivery, p.data) : ok('invalid_payload');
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

async function onInstallation(db: Pool, p: z.infer<typeof InstallationEvent>): Promise<Result> {
  const tenantId = await ensureInstallation(db, p.installation);
  const id = p.installation.id;
  switch (p.action) {
    case 'created': {
      await db.query('UPDATE installations SET deleted_at = NULL, suspended_at = NULL WHERE id = $1', [id]);
      for (const r of p.repositories ?? []) await upsertInstallationRepo(db, id, tenantId, r.full_name);
      // Без арендатора прогоны не создаются, пока админ не выполнит link-installation.
      return ok(tenantId === null ? 'unlinked' : 'installation_created');
    }
    case 'deleted':
      await db.query('UPDATE installations SET deleted_at = now() WHERE id = $1', [id]);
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

async function onInstallationRepos(db: Pool, p: z.infer<typeof ReposEvent>): Promise<Result> {
  const tenantId = await ensureInstallation(db, p.installation);
  const id = p.installation.id;
  if (p.action === 'added') {
    for (const r of p.repositories_added ?? []) await upsertInstallationRepo(db, id, tenantId, r.full_name);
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
  const inst = (
    await db.query<{ tenant_id: string | null; suspended_at: Date | null; deleted_at: Date | null }>(
      'SELECT tenant_id, suspended_at, deleted_at FROM installations WHERE id = $1',
      [p.installation.id],
    )
  ).rows[0];
  if (!inst) return ok('unknown_installation');
  if (inst.deleted_at || inst.suspended_at) return ok('installation_inactive');
  if (inst.tenant_id === null) return ok('unlinked');
  // Только (installation_id, full_name): чужие ручные строки с тем же именем не затрагиваются.
  const repo = (
    await db.query<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM repos WHERE installation_id = $1 AND full_name = $2', [
      p.installation.id,
      normalizeRepoName(p.repository.full_name),
    ])
  ).rows[0];
  if (!repo || repo.tenant_id !== inst.tenant_id) return ok('unknown_repo');

  let found = false;
  try {
    for (const file of CONFIG_FILES) {
      const content = await deps.github!.getFile(p.installation.id, p.repository.full_name, file, p.after);
      if (content !== null) {
        found = true;
        break;
      }
    }
  } catch (e) {
    if (e instanceof GitHubAccessError) return ok('access_revoked');
    // Лимит, неверная настройка приложения или сбой сети: 503, GitHub повторит доставку.
    const retryAfterSec = e instanceof GitHubRateLimitError && e.retryAfterSec !== null ? e.retryAfterSec : undefined;
    return { status: 503, outcome: 'retry', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }
  if (!found) return ok('no_config', 202);
  const run = await enqueue(db, { tenantId: inst.tenant_id, repoId: repo.id, commitSha: p.after, ref: p.ref, deliveryId: delivery });
  return run ? ok('queued', 202) : ok('duplicate');
}
