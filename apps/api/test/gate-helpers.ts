import { createHmac } from 'node:crypto';
import { beforeAll, afterAll, beforeEach } from 'vitest';
import { loadConfig, type ServiceConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { buildServer } from '../src/server.js';
import { FakeGitHubClient } from './github/fake-client.js';
import { createTestDb, type TestDb } from './helpers.js';

export const SECRET = 'whsec';
export const REPO = 'acme/web';
export const INST = 11;
export const BASE_SHA = 'b'.repeat(40);
export const HEAD_SHA = 'a'.repeat(40);

export const gateYml = (gate = '{}') => `app:\n  base_url: http://x\nrun:\n  command: x\ngate: ${gate}\n`;
export const plainYml = 'app:\n  base_url: http://x\nrun:\n  command: x\n';

export function prEvent(over: { action?: string; number?: number; draft?: boolean; head?: string; base?: string; fork?: boolean; private?: boolean } = {}) {
  return {
    action: over.action ?? 'opened',
    number: over.number ?? 42,
    pull_request: {
      draft: over.draft ?? false,
      head: { sha: over.head ?? HEAD_SHA, repo: { full_name: over.fork ? 'evil/web' : REPO } },
      base: { sha: over.base ?? BASE_SHA, repo: { full_name: REPO } },
    },
    repository: { full_name: REPO, private: over.private ?? true, default_branch: 'main' },
    installation: { id: INST },
  };
}

export interface GateEnv {
  t: TestDb;
  gh: FakeGitHubClient;
  tenant: string;
  repoId: string;
  config: ServiceConfig;
  server(): ReturnType<typeof buildServer>;
  send(event: string, payload: unknown, delivery?: string): Promise<{ status: number; outcome: string | undefined; delivery: string }>;
  outcome(delivery: string): Promise<string | undefined>;
  checks(): Promise<Record<string, any>[]>;
  /** Файлы PR и базовый конфиг. */
  setPr(files: string[], opts?: { number?: number; yml?: string | null; removed?: string[] }): void;
}

/** Общая оснастка тестов гейта: БД, фейк GitHub, подписанные webhook. Хуки регистрируются в текущем describe. */
export function useGateEnv(configEnv: Record<string, string> = {}): GateEnv {
  const env = { seq: 0 } as unknown as GateEnv & { seq: number };
  beforeAll(async () => {
    env.t = await createTestDb();
    await migrate(env.t.pool);
  });
  afterAll(async () => { await env.t.drop(); });
  beforeEach(async () => {
    env.gh = new FakeGitHubClient();
    await env.t.pool.query('DELETE FROM gate_checks; DELETE FROM runs; DELETE FROM repos; DELETE FROM installations; DELETE FROM webhook_deliveries; DELETE FROM tenants');
    env.tenant = (await env.t.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 't') RETURNING id`)).rows[0].id;
    await env.t.pool.query(`INSERT INTO installations (id, tenant_id, account_login) VALUES ($1, $2, 'acme')`, [INST, env.tenant]);
    env.repoId = (await env.t.pool.query(`INSERT INTO repos (tenant_id, installation_id, full_name, base_url) VALUES ($1, $2, $3, 'https://stand.example.com') RETURNING id`, [env.tenant, INST, REPO])).rows[0].id;
    env.config = loadConfig({ DATABASE_URL: 'x', GITHUB_WEBHOOK_SECRET: SECRET, PUBLIC_URL: 'https://gp.example.com', ...configEnv });
  });
  env.server = () => buildServer({ db: env.t.pool, config: env.config, github: env.gh });
  env.send = async (event, payload, delivery) => {
    const raw = JSON.stringify(payload);
    const id = delivery ?? `d-${++env.seq}`;
    const r = await env.server().inject({
      method: 'POST',
      url: '/github/webhook',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': id,
        'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`,
      },
      payload: raw,
    });
    return { status: r.statusCode, outcome: (r.json() as { outcome?: string }).outcome, delivery: id };
  };
  env.outcome = async (id) => (await env.t.pool.query('SELECT outcome FROM webhook_deliveries WHERE id=$1', [id])).rows[0]?.outcome;
  env.checks = async () => (await env.t.pool.query('SELECT * FROM gate_checks ORDER BY created_at, id')).rows;
  env.setPr = (files, opts = {}) => {
    const yml = opts.yml === undefined ? gateYml() : opts.yml;
    if (yml !== null) env.gh.files.set(`${REPO}@${BASE_SHA}:greenproof.yml`, yml);
    env.gh.pullFiles.set(`${REPO}#${opts.number ?? 42}`, [
      ...files.map((path) => ({ path, status: 'modified' })),
      ...(opts.removed ?? []).map((path) => ({ path, status: 'removed' })),
    ]);
  };
  return env;
}

export type V = 'strong' | 'catches_nothing' | 'harmful' | 'partial';
export const mkTest = (name: string, verdict: V, value: number | null, file = 'checkout.spec.ts') => ({
  id: `${file}::${name}`,
  file,
  name,
  baseline: 'passed',
  verdict,
  score: { caught: value === null ? 0 : Math.round(value * 6), accidental: 0, applicable: value === null ? 0 : 6, value },
  visited: [],
});
export const mkReport = (tests: ReturnType<typeof mkTest>[]) => ({
  schemaVersion: 1, catalogVersion: 'x', startedAt: 'a', finishedAt: 'b', durationMs: 1,
  config: { command: 'c', mode: 'both', base_url: 'https://pr-42.preview.example.com' },
  degraded: [], partial: false, sensitivity: { status: 'available' }, budget: { limitMinutes: 60, usedMinutes: 1 },
  signals: [], tests, corruptions: [], attempts: [],
  summary: { tests: tests.length, harmful: 0, catchesNothing: 0, uncaughtCorruptions: [] },
});

