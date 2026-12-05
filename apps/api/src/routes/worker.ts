import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { UploadReportSchema } from '@greenproof/engine';
import { gateIdle, settleInBackground } from '../gate.js';
import { GitHubAccessError } from '../github/app.js';
import { claim, finish, heartbeat, type FinishInput } from '../runs.js';
import { createSecretStore, type SecretStore } from '../secrets.js';
import type { ServerDeps } from '../server.js';
import { FINISH_BODY_LIMIT, sanitizeForJsonb } from './reports.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Lease = z.object({ leaseSec: z.number().int().min(10).max(3600).default(120), workerId: z.string().min(1).max(200).optional() });
const Attempt = z.number().int().min(1);
const HeartbeatBody = z.object({ attempt: Attempt, leaseSec: z.number().int().min(10).max(3600).default(120) });
const ErrorBody = z.object({
  attempt: Attempt,
  error: z.object({ code: z.string().min(1).max(100), message: z.string().min(1).max(10_000) }),
  log: z.string().max(5 * 1024 * 1024).optional(),
});

const TOKEN_MIN_VALIDITY_MS = 30 * 60_000;
const sha = (s: string) => createHash('sha256').update(s).digest();

export function registerWorkerRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const { db, config } = deps;
  app.addHook('onClose', async () => { await gateIdle(); });
  let store: SecretStore | undefined = deps.secrets;
  if (!store && config.masterKey) store = createSecretStore(db, Buffer.from(config.masterKey, 'base64'));

  // Сравнение хэшей одинаковой длины: константное время, длина токена не утекает.
  const auth = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!config.workerToken) {
      return void reply.code(503).send({ error: 'worker_api_disabled', message: 'GREENPROOF_WORKER_TOKEN не задан' });
    }
    const h = req.headers.authorization ?? '';
    const given = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (!timingSafeEqual(sha(given), sha(config.workerToken))) {
      return void reply.code(401).send({ error: 'unauthorized', message: 'Неверный токен воркера' });
    }
  };
  const badId = { error: 'not_found', message: 'Прогон не найден' };
  const conflict = { error: 'run_not_running', message: 'Прогон не выполняется: аренда истекла или он уже завершён' };

  app.post('/v1/worker/claim', { onRequest: auth }, async (req, reply) => {
    const body = Lease.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'bad_request', message: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const c = await claim(db, { leaseSec: body.data.leaseSec, ...(body.data.workerId ? { workerId: body.data.workerId } : {}), ...(store ? { loadSecrets: (id: string) => store!.getAll(id) } : {}) });
    if (!c) return reply.code(204).send();
    return {
      run: { id: c.run.id, attempt: c.attempt, lease_until: c.run.leaseUntil },
      repo: { full_name: c.repoFullName, installation_id: c.installationId },
      commit_sha: c.run.commitSha,
      ref: c.run.ref,
      base_url: c.baseUrl,
      target_files: c.targetFiles,
      variables: c.variables,
      secrets: c.secrets,
      egress_allow: c.egressAllow,
    };
  });

  app.post<{ Params: { id: string } }>('/v1/worker/runs/:id/heartbeat', { onRequest: auth }, async (req, reply) => {
    if (!UUID.test(req.params.id)) return reply.code(404).send(badId);
    const body = HeartbeatBody.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'bad_request', message: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (!(await heartbeat(db, req.params.id, body.data.leaseSec, body.data.attempt))) return reply.code(409).send(conflict);
    return { ok: true };
  });

  // Токен установки по требованию воркера: ключ App остаётся только в API. Только для running-прогона своей попытки.
  app.post<{ Params: { id: string } }>('/v1/worker/runs/:id/token', { onRequest: auth }, async (req, reply) => {
    if (!UUID.test(req.params.id)) return reply.code(404).send(badId);
    const body = z.object({ attempt: Attempt }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'bad_request', message: 'Нужен attempt (целое >= 1) из ответа claim' });
    if (!deps.github) return reply.code(503).send({ error: 'github_disabled', message: 'GitHub App не настроен' });
    const row = (await db.query(
      `SELECT r.installation_id FROM runs u LEFT JOIN repos r ON r.id = u.repo_id WHERE u.id = $1 AND u.status = 'running' AND u.attempts = $2`,
      [req.params.id, body.data.attempt],
    )).rows[0] as { installation_id: string | number | null } | undefined;
    if (!row) return reply.code(409).send(conflict);
    if (row.installation_id === null) return reply.code(422).send({ error: 'repo_missing', message: 'Репозиторий прогона удалён или не привязан к установке приложения greenproof. Подключите репозиторий заново.' });
    try {
      // Токен нужен на весь прогон (клон + подмодули): не отдаём из кэша тот, у которого осталось мало жизни.
      const t = await deps.github.installationToken(Number(row.installation_id), { minValidityMs: TOKEN_MIN_VALIDITY_MS });
      reply.header('cache-control', 'no-store');
      return { token: t.token, expiresAt: t.expiresAt };
    } catch (e) {
      if (e instanceof GitHubAccessError) return reply.code(403).send({ error: e.code, message: e.message });
      throw e;
    }
  });

  app.post<{ Params: { id: string } }>('/v1/worker/runs/:id/finish', { bodyLimit: FINISH_BODY_LIMIT, onRequest: auth }, async (req, reply) => {
    if (!UUID.test(req.params.id)) return reply.code(404).send(badId);
    const body = req.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return reply.code(400).send({ error: 'bad_request', message: 'Ожидается JSON-объект { report } или { error, log? }' });
    }
    const b = body as Record<string, unknown>;
    const att = Attempt.safeParse(b.attempt);
    if (!att.success) return reply.code(400).send({ error: 'bad_request', message: 'Нужен attempt (целое >= 1) из ответа claim' });
    let input: FinishInput;
    if ('report' in b) {
      const parsed = UploadReportSchema.safeParse(b.report);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_report', message: 'Отчёт не соответствует схеме', issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) });
      }
      const log = z.string().max(5 * 1024 * 1024).optional().safeParse(b.log);
      if (!log.success) return reply.code(400).send({ error: 'bad_request', message: 'log: ожидается строка до 5 МБ' });
      input = sanitizeForJsonb({ report: parsed.data, ...(log.data !== undefined ? { log: log.data } : {}) }) as FinishInput;
    } else {
      const e = ErrorBody.safeParse(b);
      if (!e.success) return reply.code(400).send({ error: 'bad_request', message: 'Нужен report или error { code, message }' });
      input = sanitizeForJsonb({ error: e.data.error, ...(e.data.log !== undefined ? { log: e.data.log } : {}) });
    }
    if (!(await finish(db, req.params.id, att.data, input))) return reply.code(409).send(conflict);
    // Закрыть проверку гейта в фоне: сбой не ломает ответ воркеру (его запрос ограничен по времени), sweeper повторит.
    settleInBackground(deps, req.params.id, { warn: (m) => req.log.warn(m) });
    return { ok: true };
  });
}
