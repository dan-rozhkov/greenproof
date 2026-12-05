import { describe, expect, it } from 'vitest';
import { BASE_SHA, HEAD_SHA, REPO, gateYml, plainYml, prEvent, useGateEnv } from './gate-helpers.js';

describe('webhook pull_request: проверка гейта', () => {
  const e = useGateEnv();
  const runs = async () => (await e.t.pool.query('SELECT * FROM runs')).rows;

  it('PR с gate в базе и checkout.spec.ts: строка waiting_deploy, check queued', async () => {
    e.setPr(['e2e/checkout.spec.ts']);
    const r = await e.send('pull_request', prEvent());
    expect(r.outcome).toBe('gate_waiting');
    const rows = await e.checks();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'waiting_deploy', pr_number: 42, head_sha: HEAD_SHA, base_sha: BASE_SHA, private: true });
    expect(rows[0]!.changed_files).toEqual(['e2e/checkout.spec.ts']);
    expect(rows[0]!.policy).toMatchObject({ stand: 'deployment', wait_minutes: 30 });
    expect(e.gh.checkRuns).toHaveLength(1);
    expect(e.gh.checkRuns[0]!.name).toBe('greenproof / test strength');
    expect(e.gh.checkRuns[0]!.current.status).toBe('queued');
    expect(Number(rows[0]!.check_run_id)).toBe(e.gh.checkRuns[0]!.id);
    expect(await runs()).toHaveLength(0);
  });

  it('повтор той же доставки и повторное событие для того же sha не дублируют проверку', async () => {
    e.setPr(['a.spec.ts']);
    await e.send('pull_request', prEvent(), 'same');
    expect((await e.send('pull_request', prEvent(), 'same')).outcome).toBe('duplicate');
    expect((await e.send('pull_request', prEvent({ action: 'reopened' }))).outcome).toBe('gate_duplicate');
    expect(e.gh.checkRuns).toHaveLength(1);
    expect(await e.checks()).toHaveLength(1);
  });

  it('PR без блока в базе, но с блоком в head: gate_no_policy, check нет', async () => {
    e.setPr(['a.spec.ts'], { yml: plainYml });
    e.gh.files.set(`${REPO}@${HEAD_SHA}:greenproof.yml`, gateYml());
    const r = await e.send('pull_request', prEvent());
    expect(r.outcome).toBe('gate_no_policy');
    expect(e.gh.checkRuns).toHaveLength(0);
    expect(await e.checks()).toHaveLength(0);
  });

  it('нет конфига в базе вовсе: gate_no_policy', async () => {
    e.setPr(['a.spec.ts'], { yml: null });
    expect((await e.send('pull_request', prEvent())).outcome).toBe('gate_no_policy');
  });

  it('PR удаляет блок gate в head, в базе он есть: проверка создаётся по политике базы', async () => {
    e.setPr(['a.spec.ts'], { yml: gateYml('{ wait_minutes: 7 }') });
    e.gh.files.set(`${REPO}@${HEAD_SHA}:greenproof.yml`, plainYml);
    const r = await e.send('pull_request', prEvent());
    expect(r.outcome).toBe('gate_waiting');
    expect((await e.checks())[0]!.policy.wait_minutes).toBe(7);
  });

  it('невалидный gate в базе: check neutral с текстом ошибки, не 500', async () => {
    e.setPr(['a.spec.ts'], { yml: gateYml('{ fail_one: [harmful] }') });
    const r = await e.send('pull_request', prEvent());
    expect(r.status).toBe(200);
    expect(r.outcome).toBe('gate_invalid_policy');
    const cr = e.gh.checkRuns[0]!;
    expect(cr.current).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(cr.current.output!.summary).toContain('Некорректный gate');
    expect(cr.current.output!.summary).toContain('fail_one');
  });

  it('fork: neutral, runs пусто', async () => {
    e.setPr(['a.spec.ts']);
    const r = await e.send('pull_request', prEvent({ fork: true }));
    expect(r.outcome).toBe('gate_fork');
    expect(e.gh.checkRuns[0]!.current).toMatchObject({ conclusion: 'neutral' });
    expect(e.gh.checkRuns[0]!.current.output!.title).toContain('форка');
    expect(await runs()).toHaveLength(0);
  });

  it('draft: ничего; ready_for_review создаёт проверку', async () => {
    e.setPr(['a.spec.ts']);
    expect((await e.send('pull_request', prEvent({ draft: true }))).outcome).toBe('gate_draft');
    expect(e.gh.checkRuns).toHaveLength(0);
    expect((await e.send('pull_request', prEvent({ action: 'ready_for_review' }))).outcome).toBe('gate_waiting');
    expect(e.gh.checkRuns).toHaveLength(1);
  });

  it('другие действия (closed, labeled) игнорируются', async () => {
    e.setPr(['a.spec.ts']);
    expect((await e.send('pull_request', prEvent({ action: 'closed' }))).outcome).toBe('gate_ignored');
    expect(e.gh.checkRuns).toHaveLength(0);
  });

  it('только README.md: success «PR не меняет тесты», runs пусто', async () => {
    e.setPr(['README.md']);
    const r = await e.send('pull_request', prEvent());
    expect(r.outcome).toBe('gate_no_tests');
    expect(e.gh.checkRuns[0]!.current).toMatchObject({ status: 'completed', conclusion: 'success' });
    expect(e.gh.checkRuns[0]!.current.output!.title).toBe('PR не меняет тесты');
    expect((await e.checks())[0]!.state).toBe('done');
    expect(await runs()).toHaveLength(0);
  });

  it('только удалённый тестовый файл: то же', async () => {
    e.setPr([], { removed: ['old.spec.ts'] });
    expect((await e.send('pull_request', prEvent())).outcome).toBe('gate_no_tests');
    expect(e.gh.checkRuns[0]!.current.conclusion).toBe('success');
  });

  it('пустой список файлов: success «PR не меняет тесты»', async () => {
    e.setPr([]);
    expect((await e.send('pull_request', prEvent())).outcome).toBe('gate_no_tests');
  });

  it('3000 файлов: neutral «PR слишком большой»', async () => {
    e.setPr(['a.spec.ts']);
    e.gh.tooLarge = true;
    const r = await e.send('pull_request', prEvent());
    expect(r.outcome).toBe('gate_too_large');
    expect(e.gh.checkRuns[0]!.current).toMatchObject({ conclusion: 'neutral' });
    expect(e.gh.checkRuns[0]!.current.output!.title).toBe('PR слишком большой');
  });

  it('createCheckRun 403: исход gate_permissions_missing, доставка не уходит в retry', async () => {
    e.setPr(['a.spec.ts']);
    e.gh.forbidChecks();
    const r = await e.send('pull_request', prEvent());
    expect(r.status).toBe(200);
    expect(r.outcome).toBe('gate_permissions_missing');
    expect(await e.outcome(r.delivery)).toBe('gate_permissions_missing');
    expect(await e.checks()).toHaveLength(0);
  });

  it('гонка: строка уже вставлена другой доставкой — лишний check run закрывается neutral, а не висит queued', async () => {
    e.setPr(['a.spec.ts']);
    const orig = e.gh.createCheckRun.bind(e.gh);
    e.gh.createCheckRun = async (...a) => {
      const id = await orig(...a);
      // «победитель» успевает вставить строку, пока мы создавали check run
      await e.t.pool.query(
        `INSERT INTO gate_checks (tenant_id, repo_id, pr_number, head_sha, base_sha, state, changed_files, private, policy) VALUES ($1, $2, 42, $3, $4, 'waiting_deploy', ARRAY['a.spec.ts'], true, '{}')`,
        [e.tenant, e.repoId, HEAD_SHA, BASE_SHA],
      );
      return id;
    };
    expect((await e.send('pull_request', prEvent())).outcome).toBe('gate_duplicate');
    expect(e.gh.checkRuns).toHaveLength(1);
    expect(e.gh.checkRuns[0]!.current.status).toBe('completed');
    expect(e.gh.checkRuns[0]!.current.conclusion).toBe('neutral');
  });

  it('неизвестная установка и чужой репозиторий не создают проверку', async () => {
    e.setPr(['a.spec.ts']);
    const ev = prEvent();
    ev.installation.id = 999;
    expect((await e.send('pull_request', ev)).outcome).toBe('unknown_installation');
    expect(e.gh.checkRuns).toHaveLength(0);
  });
});

describe('push при включённом гейте', () => {
  const e = useGateEnv();
  const push = (ref: string) => ({ ref, after: 'c'.repeat(40), deleted: false, repository: { full_name: REPO, default_branch: 'main' }, installation: { id: 11 } });
  const runs = async () => (await e.t.pool.query('SELECT * FROM runs')).rows;

  it('push в не-дефолтную ветку при gate → gate_pr_only, прогона нет', async () => {
    e.gh.files.set(`${REPO}@${'c'.repeat(40)}:greenproof.yml`, gateYml());
    expect((await e.send('push', push('refs/heads/feature'))).outcome).toBe('gate_pr_only');
    expect(await runs()).toHaveLength(0);
  });

  it('push в дефолтную ветку → enqueued', async () => {
    e.gh.files.set(`${REPO}@${'c'.repeat(40)}:greenproof.yml`, gateYml());
    expect((await e.send('push', push('refs/heads/main'))).outcome).toBe('enqueued');
    expect(await runs()).toHaveLength(1);
  });

  it('без gate push в любую ветку → enqueued как раньше', async () => {
    e.gh.files.set(`${REPO}@${'c'.repeat(40)}:greenproof.yml`, plainYml);
    expect((await e.send('push', push('refs/heads/feature'))).outcome).toBe('enqueued');
  });
});
