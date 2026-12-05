import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ReportSchema } from '@greenproof/engine';
import { claim, finish, heartbeat } from '../runs.js';
import { createSecretStore, SecretDecryptError, type SecretStore } from '../secrets.js';
import type { ServerDeps } from '../server.js';
import { REPORT_BODY_LIMIT, sanitizeForJsonb } from './reports.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Lease = z.object({ leaseSec: z.number().int().min(10).max(3600).default(120), workerId: z.string().min(1).max(200).optional() });
const HeartbeatBody = z.object({ leaseSec: z.number().int().min(10).max(3600).default(120) });
const ErrorBody = z.object({
  error: z.object({ code: z.string().min(1).max(100), message: z.string().min(1).max(10_000) }),
  log: z.string().max(5 * 1024 * 1024).optional(),
});

const sha = (s: string) => createHash('sha256').update(s).digest();

export function registerWorkerRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const { db, config } = deps;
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
    const c = await claim(db, { leaseSec: body.data.leaseSec, ...(body.data.workerId ? { workerId: body.data.workerId } : {}) });
    if (!c) return reply.code(204).send();
    let secrets: Record<string, string> = {};
    try {
      if (store && c.run.repoId) secrets = await store.getAll(c.run.repoId);
    } catch (err) {
      if (!(err instanceof SecretDecryptError)) throw err;
      await finish(db, c.run.id, { error: { code: 'secrets_unavailable', message: `Не удалось расшифровать секреты репозитория (${err.secretName}). Задайте секрет заново.` } });
      return reply.code(204).send();
    }
    return {
      run: { id: c.run.id, attempts: c.run.attempts, lease_until: c.run.leaseUntil },
      repo: { full_name: c.repoFullName, installation_id: c.installationId },
      commit_sha: c.run.commitSha,
      ref: c.run.ref,
      base_url: c.baseUrl,
      variables: c.variables,
      secrets,
      egress_allow: c.egressAllow,
    };
  });

  app.post<{ Params: { id: string } }>('/v1/worker/runs/:id/heartbeat', { onRequest: auth }, async (req, reply) => {
    if (!UUID.test(req.params.id)) return reply.code(404).send(badId);
    const body = HeartbeatBody.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'bad_request', message: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (!(await heartbeat(db, req.params.id, body.data.leaseSec))) return reply.code(409).send(conflict);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/v1/worker/runs/:id/finish', { bodyLimit: REPORT_BODY_LIMIT, onRequest: auth }, async (req, reply) => {
    if (!UUID.test(req.params.id)) return reply.code(404).send(badId);
    const body = req.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return reply.code(400).send({ error: 'bad_request', message: 'Ожидается JSON-объект { report } или { error, log? }' });
    }
    const b = body as Record<string, unknown>;
    let input: Parameters<typeof finish>[2];
    if ('report' in b) {
      const parsed = ReportSchema.safeParse(b.report);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_report', message: 'Отчёт не соответствует схеме', issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) });
      }
      input = { report: sanitizeForJsonb(parsed.data) };
    } else {
      const e = ErrorBody.safeParse(b);
      if (!e.success) return reply.code(400).send({ error: 'bad_request', message: 'Нужен report или error { code, message }' });
      input = sanitizeForJsonb({ error: e.data.error, ...(e.data.log !== undefined ? { log: e.data.log } : {}) });
    }
    if (!(await finish(db, req.params.id, input))) return reply.code(409).send(conflict);
    return { ok: true };
  });
}
