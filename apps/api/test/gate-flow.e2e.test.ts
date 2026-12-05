import { describe, expect, it } from 'vitest';
import { gateIdle } from '../src/gate.js';
import { HEAD_SHA, REPO, mkReport, mkTest, prEvent, useGateEnv } from './gate-helpers.js';

const TOKEN = 'w'.repeat(20);
const DEPLOY = 'https://pr-42.preview.example.com';
const FILE = 'e2e/tests/dashboard.spec.ts';

describe('гейт: сквозной сценарий (фейк GitHub + реальный сервер)', () => {
  const e = useGateEnv({ GREENPROOF_WORKER_TOKEN: TOKEN });
  const post = (url: string, payload: unknown) => e.server().inject({ method: 'POST', url, headers: { authorization: `Bearer ${TOKEN}` }, payload: payload as object });

  /** pull_request → deployment_status → claim → finish; возвращает ответ claim. */
  async function flow(tests: ReturnType<typeof mkTest>[], opts: { private?: boolean } = {}) {
    e.setPr([FILE]);
    expect((await e.send('pull_request', prEvent({ private: opts.private ?? true }))).outcome).toBe('gate_waiting');
    expect((await e.send('deployment_status', {
      deployment_status: { state: 'success', environment_url: DEPLOY },
      deployment: { sha: HEAD_SHA, environment: 'Preview' },
      repository: { full_name: REPO },
      installation: { id: 11 },
    })).outcome).toBe('gate_queued');
    const claim = await post('/v1/worker/claim', {});
    expect(claim.statusCode).toBe(200);
    const c = claim.json() as { run: { id: string; attempt: number }; base_url: string; target_files: string[]; commit_sha: string };
    expect(c.base_url).toBe(DEPLOY);
    expect(c.target_files).toEqual([FILE]);
    expect(c.commit_sha).toBe(HEAD_SHA);
    const fin = await post(`/v1/worker/runs/${c.run.id}/finish`, { attempt: c.run.attempt, report: mkReport(tests) });
    expect(fin.statusCode).toBe(200);
    await gateIdle(); // закрытие проверки идёт в фоне
    return c;
  }
  const t = (name: string, v: 'strong' | 'catches_nothing', value: number) => mkTest(name, v, value, 'dashboard.spec.ts');
  const check = () => e.gh.checkRuns[0]!;

  it('url only → failure с заголовком «1 из 2 новых тестов ничего не ловят»', async () => {
    await flow([t('shows pro plan', 'strong', 1), t('url only', 'catches_nothing', 0)]);
    expect(check().current).toMatchObject({ status: 'completed', conclusion: 'failure' });
    expect(check().current.output!.title).toBe('1 из 2 новых тестов ничего не ловят');
    expect(check().current.output!.summary).toContain('url only');
    expect(check().current.detailsUrl).toMatch(/^https:\/\/gp\.example\.com\/r\//);
    // история: queued → in_progress → completed
    expect(check().history.map((h) => h.status)).toEqual(['queued', 'in_progress', 'completed']);
  });

  it('сильный тест → success', async () => {
    await flow([t('shows pro plan', 'strong', 1)]);
    expect(check().current).toMatchObject({ status: 'completed', conclusion: 'success' });
  });

  it('публичный репозиторий → без details_url, сводка остаётся', async () => {
    await flow([t('url only', 'catches_nothing', 0)], { private: false });
    expect(check().current.detailsUrl).toBeUndefined();
    expect(check().current.conclusion).toBe('failure');
    expect(check().current.output!.summary).toContain('url only');
  });
});
