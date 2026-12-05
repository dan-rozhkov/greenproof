import type { Pool } from 'pg';
import { z } from 'zod';
import { evaluateGate, matchTargets, needsRun, parseEnvironmentFilter, parseGatePolicy, type GatePolicy, type Report } from '@greenproof/engine';
import {
  CHECK_RUN_NAME,
  GateTooLargeError,
  GitHubAccessError,
  GitHubPermissionError,
  GitHubRejectedError,
  type CheckRunParams,
} from './github/app.js';
import { resolveEventRepo } from './installations.js';
import { enqueue } from './runs.js';
import type { PullRequestEventT } from './routes/github.js';
import type { ServerDeps } from './server.js';

export interface GateResultOutcome { status: number; outcome: string }
interface Log { warn(msg: string): void }

const CONFIG_FILES = ['greenproof.yml', 'vgate.yml'] as const;
const HANDLED_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

const res = (outcome: string, status = 200): GateResultOutcome => ({ status, outcome });

/** Текст `greenproof.yml` (или устаревшего `vgate.yml`) на ref; null — файла нет. */
export async function readConfig(deps: ServerDeps, installationId: number, repo: string, ref: string): Promise<string | null> {
  for (const file of CONFIG_FILES) {
    const content = await deps.github!.getFile(installationId, repo, file, ref);
    if (content !== null) return content;
  }
  return null;
}

type Terminal = { conclusion: 'success' | 'neutral'; title: string; summary: string };

/**
 * Webhook `pull_request`: создаёт проверку `greenproof / test strength` и ожидание гейта.
 * Политика (`gate`) читается из базового коммита PR: автор PR не может ослабить гейт в том же PR.
 */
export async function onPullRequest(deps: ServerDeps, p: PullRequestEventT, log: Log = console): Promise<GateResultOutcome> {
  const { db } = deps;
  const github = deps.github!;
  if (!HANDLED_ACTIONS.has(p.action)) return res('gate_ignored');
  if (!p.installation) return res('gate_ignored');
  const repoRes = await resolveEventRepo(db, p.installation.id, p.repository.full_name);
  if (!repoRes.ok) return res(repoRes.outcome);
  const pr = p.pull_request;
  // новый коммит в PR отменяет проверки прежних коммитов (в том числе у черновика)
  await supersede(deps, repoRes.repoId, p.number, pr.head.sha, log);
  if (pr.draft === true) return res('gate_draft');

  const installationId = p.installation.id;
  const repoName = p.repository.full_name;

  let config: string | null;
  try {
    config = await readConfig(deps, installationId, repoName, pr.base.sha);
  } catch (e) {
    if (e instanceof GitHubAccessError) return res('access_revoked');
    throw e;
  }
  // Нет базового конфига — гейта нет (парсить нечего); ошибка разбора блока — отдельный исход ниже.
  let policy: GatePolicy | null = null;
  let policyError: string | undefined;
  if (config !== null) {
    try {
      policy = parseGatePolicy(config);
    } catch (e) {
      policyError = e instanceof Error ? e.message : String(e);
    }
  }
  if (policy === null && policyError === undefined) return res('gate_no_policy');

  const ctx: Ctx = { deps, log, p, installationId, repoName, tenantId: repoRes.tenantId, repoId: repoRes.repoId };

  // Дублем считаются только живые (ждёт/в очереди/идёт) и закрытые проверки. superseded/expired для того же sha
  // (force-push A→B→A, reopened после истечения) получают свежую проверку: см. upsert ниже и в finishAtCreation.
  const existing = await findCheck(db, ctx.repoId, p.number, pr.head.sha);
  if (existing && existing.state !== 'superseded' && existing.state !== 'expired') return handleExisting(ctx, existing);

  if (policyError !== undefined) {
    return finishAtCreation(ctx, { conclusion: 'neutral', title: 'Некорректный gate в greenproof.yml', summary: `${policyError}\n\nИсправьте блок gate в базовой ветке.` }, {}, 'gate_invalid_policy');
  }
  const pol = policy!;
  if (pr.head.repo === null || pr.head.repo.full_name.toLowerCase() !== pr.base.repo.full_name.toLowerCase()) {
    return finishAtCreation(ctx, { conclusion: 'neutral', title: 'PR из форка не проверяется', summary: 'PR из форка не запускается в контейнере greenproof: тесты форка могли бы прочитать секреты репозитория.' }, pol, 'gate_fork');
  }

  let changed: string[];
  try {
    const files = await github.listPullFiles(installationId, repoName, p.number);
    changed = files.filter((f) => f.status !== 'removed').map((f) => f.path);
  } catch (e) {
    if (e instanceof GateTooLargeError) {
      return finishAtCreation(ctx, { conclusion: 'neutral', title: 'PR слишком большой', summary: 'GitHub отдаёт не больше 3000 файлов PR, список может быть неполным: проверка не выполнялась.' }, pol, 'gate_too_large');
    }
    if (e instanceof GitHubPermissionError) {
      log.warn(`гейт ${repoName}#${p.number}: ${e.message}`);
      return res('gate_permissions_missing');
    }
    throw e;
  }
  if (!needsRun(changed)) {
    return finishAtCreation(ctx, { conclusion: 'success', title: 'PR не меняет тесты', summary: 'PR не меняет тесты: поломки не запускались.' }, pol, 'gate_no_tests', changed);
  }

  // Строка создаётся до check run и постановки прогона: любой сбой дальше (GitHub, БД, очередь) доводится повтором
  // доставки по этой же строке (handleExisting), а не плодит check runs и не оставляет проверку без прогона.
  const row = await upsertPending(ctx, changed, pol);
  if (!row) {
    const cur = await findCheck(db, ctx.repoId, p.number, pr.head.sha);
    return cur ? handleExisting(ctx, cur) : res('gate_duplicate');
  }
  return completeCreation(ctx, row);
}

const rowStatus = (row: GateCheckRow): CheckRunParams => {
  const pol = row.policy;
  if (row.state !== 'waiting_deploy') return { status: 'in_progress', output: { title: 'Идёт проверка тестов PR', summary: 'Поломки гоняются только для тестов, которые изменил этот PR.' } };
  const dep = pol.stand === 'deployment';
  return {
    status: 'queued',
    output: { title: dep ? 'Ожидание preview-деплоя' : 'В очереди', summary: dep ? `Ждём успешный деплой коммита ${row.head_sha.slice(0, 7)} (до ${pol.wait_minutes} мин).` : 'Прогон поставлен в очередь.' },
  };
};

/** Исход, при котором повтор бессмыслен (нет прав, коммит исчез): доставка закрывается, а не уходит в retry. */
function terminalGithubOutcome(e: unknown): string | null {
  if (e instanceof GitHubPermissionError) return 'gate_permissions_missing';
  if (e instanceof GitHubRejectedError) return 'gate_check_rejected';
  return null;
}

async function findCheck(db: Pool, repoId: string, prNumber: number, headSha: string): Promise<GateCheckRow | undefined> {
  return (await db.query<GateCheckRow>('SELECT * FROM gate_checks WHERE repo_id = $1 AND pr_number = $2 AND head_sha = $3', [repoId, prNumber, headSha])).rows[0];
}

/** Вставляет ожидание; для superseded/expired того же sha — сбрасывает строку в свежее ожидание. null — строка живая или закрытая. */
async function upsertPending(ctx: Ctx, changed: string[], pol: GatePolicy): Promise<GateCheckRow | null> {
  const { p } = ctx;
  const r = await ctx.deps.db.query<GateCheckRow>(
    `INSERT INTO gate_checks (tenant_id, repo_id, pr_number, head_sha, base_sha, state, changed_files, private, policy)
     VALUES ($1, $2, $3, $4, $5, 'waiting_deploy', $6, $7, $8)
     ON CONFLICT (repo_id, pr_number, head_sha) DO UPDATE SET
       base_sha = EXCLUDED.base_sha, state = 'waiting_deploy', check_run_id = NULL, run_id = NULL, conclusion = NULL,
       changed_files = EXCLUDED.changed_files, private = EXCLUDED.private, policy = EXCLUDED.policy,
       attempts = 0, created_at = now(), updated_at = now()
     WHERE gate_checks.state IN ('superseded', 'expired')
     RETURNING *`,
    [ctx.tenantId, ctx.repoId, p.number, p.pull_request.head.sha, p.pull_request.base.sha, changed, p.repository.private, JSON.stringify(pol)],
  );
  return r.rows[0] ?? null;
}

/**
 * Повтор события для уже существующей строки. Закрытая или ждущая деплой с check run — дубль; недоделанная
 * (нет check run, либо ждёт, а прогон не поставлен из-за сбоя) — дозавершается по сохранённой политике.
 */
async function handleExisting(ctx: Ctx, row: GateCheckRow): Promise<GateResultOutcome> {
  const live = row.state === 'waiting_deploy' || row.state === 'queued' || row.state === 'running';
  const incomplete = live && (row.check_run_id === null || (row.state === 'waiting_deploy' && row.policy.stand === 'base_url'));
  if (!incomplete) return res('gate_duplicate');
  return completeCreation(ctx, row);
}

/** Создаёт check run строки (если нет) и ставит прогон, когда стенд известен. Идемпотентно. */
async function completeCreation(ctx: Ctx, row: GateCheckRow): Promise<GateResultOutcome> {
  const { deps, log, p, installationId, repoName } = ctx;
  const github = deps.github!;
  if (row.check_run_id === null) {
    let checkRunId: number;
    try {
      checkRunId = await github.createCheckRun(installationId, repoName, { name: CHECK_RUN_NAME, headSha: row.head_sha, ...rowStatus(row) });
    } catch (e) {
      const outcome = terminalGithubOutcome(e);
      if (outcome === null) throw e; // строка остаётся без check run: повтор доставки дозавершит
      log.warn(`гейт ${repoName}#${p.number}: ${(e as Error).message}`);
      // прогон ещё не поставлен (ждёт): убираем недоделанную строку, чтобы следующее событие начало заново
      await deps.db.query(`DELETE FROM gate_checks WHERE id = $1 AND check_run_id IS NULL AND state = 'waiting_deploy'`, [row.id]);
      return res(outcome);
    }
    const set = await deps.db.query<GateCheckRow>('UPDATE gate_checks SET check_run_id = $2, updated_at = now() WHERE id = $1 AND check_run_id IS NULL RETURNING *', [row.id, checkRunId]);
    if (set.rowCount === 0) {
      // параллельная доставка успела создать свой check run: наш лишний закрываем, чтобы не висел queued
      await github
        .updateCheckRun(installationId, repoName, checkRunId, { status: 'completed', conclusion: 'neutral', output: { title: 'Дубль проверки', summary: 'Для этого коммита проверка уже создана.' } })
        .catch((e: unknown) => log.warn(`гейт ${repoName}#${p.number}: не удалось закрыть дубль проверки: ${e instanceof Error ? e.message.slice(0, 200) : 'ошибка'}`));
      return res('gate_duplicate');
    }
    row = set.rows[0]!;
  }
  if (row.state !== 'waiting_deploy') return res('gate_duplicate');
  const pol = row.policy;
  if (pol.stand === 'deployment') {
    // preview мог задеплоиться раньше, чем появилась строка (ветку пушнули до PR, черновик, reopened)
    try {
      const filter = parseEnvironmentFilter(pol.environment);
      const found = (await github.listSuccessfulDeployments(installationId, repoName, row.head_sha)).find((d) => filter(d.environment) && /^https?:\/\//i.test(d.url));
      if (found && (await queueGateRun(deps, row, found.url, log))) return res('gate_queued', 202);
    } catch (e) {
      log.warn(`гейт ${repoName}#${p.number}: не удалось прочитать прежние деплои: ${e instanceof Error ? e.message.slice(0, 200) : 'ошибка'}`);
    }
    return res('gate_waiting', 202);
  }
  // стенд — общий base_url репозитория: прогон ставится сразу (сбой очереди — исключение: доставка повторится)
  return (await queueGateRun(deps, row, undefined, log)) ? res('gate_queued', 202) : res('gate_duplicate');
}

interface Ctx {
  deps: ServerDeps;
  log: Log;
  p: PullRequestEventT;
  installationId: number;
  repoName: string;
  tenantId: string;
  repoId: string;
}

/** Проверка, которая закрывается сразу при создании (neutral/success без прогона): check run completed + строка done. */
async function finishAtCreation(
  ctx: Ctx,
  t: Terminal,
  policy: Partial<GatePolicy>,
  outcome: string,
  changed: string[] = [],
): Promise<GateResultOutcome> {
  const { deps, p } = ctx;
  const params: CheckRunParams & { name: string; headSha: string } = {
    name: CHECK_RUN_NAME,
    headSha: p.pull_request.head.sha,
    status: 'completed',
    conclusion: t.conclusion,
    output: { title: t.title, summary: t.summary },
  };
  let checkRunId: number;
  try {
    checkRunId = await deps.github!.createCheckRun(ctx.installationId, ctx.repoName, params);
  } catch (e) {
    const outcome = terminalGithubOutcome(e);
    if (outcome === null) throw e;
    ctx.log.warn(`гейт ${ctx.repoName}#${p.number}: ${(e as Error).message}`);
    return res(outcome);
  }
  await deps.db.query(
    `INSERT INTO gate_checks (tenant_id, repo_id, pr_number, head_sha, base_sha, check_run_id, state, changed_files, private, policy, conclusion)
     VALUES ($1, $2, $3, $4, $5, $6, 'done', $7, $8, $9, $10)
     ON CONFLICT (repo_id, pr_number, head_sha) DO UPDATE SET
       base_sha = EXCLUDED.base_sha, check_run_id = EXCLUDED.check_run_id, state = 'done', run_id = NULL,
       changed_files = EXCLUDED.changed_files, private = EXCLUDED.private, policy = EXCLUDED.policy,
       conclusion = EXCLUDED.conclusion, attempts = 0, created_at = now(), updated_at = now()
     WHERE gate_checks.state IN ('superseded', 'expired')`,
    [ctx.tenantId, ctx.repoId, p.number, p.pull_request.head.sha, p.pull_request.base.sha, checkRunId, changed, p.repository.private, JSON.stringify(policy), t.conclusion],
  );
  return res(outcome);
}

export interface GateCheckRow {
  id: string;
  tenant_id: string;
  repo_id: string;
  pr_number: number;
  head_sha: string;
  base_sha: string;
  check_run_id: string | null;
  state: string;
  run_id: string | null;
  changed_files: string[];
  private: boolean;
  policy: GatePolicy;
  conclusion: string | null;
  attempts: number;
  created_at: Date;
}

/** Установка и имя репозитория для вызовов GitHub API по строке проверки. */
async function repoTarget(db: Pool, repoId: string): Promise<{ installationId: number; fullName: string } | null> {
  const r = (await db.query<{ installation_id: string | null; full_name: string }>('SELECT installation_id, full_name FROM repos WHERE id = $1', [repoId])).rows[0];
  if (!r || r.installation_id === null) return null;
  return { installationId: Number(r.installation_id), fullName: r.full_name };
}

/** Обновляет check run проверки; сбой GitHub не должен ломать вызывающего: пишется в журнал. */
export async function updateCheck(deps: ServerDeps, check: Pick<GateCheckRow, 'repo_id' | 'check_run_id'>, patch: CheckRunParams, log: Log = console): Promise<void> {
  if (check.check_run_id === null || !deps.github) return;
  try {
    const t = await repoTarget(deps.db, check.repo_id);
    if (!t) return;
    await deps.github.updateCheckRun(t.installationId, t.fullName, Number(check.check_run_id), patch);
  } catch (e) {
    log.warn(`гейт: не удалось обновить проверку ${check.check_run_id}: ${e instanceof Error ? e.message.slice(0, 200) : 'ошибка'}`);
  }
}

/**
 * Атомарно переводит ожидание в `queued` и ставит прогон (одна транзакция: дубль события не поставит второй прогон).
 * baseUrl — URL preview-деплоя; undefined — стенд из настроек репозитория. false — ожидание уже взято.
 */
export async function queueGateRun(deps: ServerDeps, check: GateCheckRow, baseUrl: string | undefined, log: Log = console): Promise<boolean> {
  const client = await deps.db.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query(`UPDATE gate_checks SET state = 'queued', updated_at = now() WHERE id = $1 AND state = 'waiting_deploy' RETURNING id`, [check.id]);
    if (upd.rowCount !== 1) {
      await client.query('ROLLBACK');
      return false;
    }
    const run = await enqueue(client, {
      tenantId: check.tenant_id,
      repoId: check.repo_id,
      commitSha: check.head_sha,
      ref: `refs/pull/${check.pr_number}/head`,
      prNumber: check.pr_number,
      targetFiles: check.changed_files,
      ...(baseUrl !== undefined ? { baseUrlOverride: baseUrl } : {}),
    });
    await client.query('UPDATE gate_checks SET run_id = $2 WHERE id = $1', [check.id, run!.id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  await markInProgress(deps, check, log);
  return true;
}

/**
 * Check run → `in_progress`, только пока проверка не закрыта: воркер мог успеть завершить прогон (и закрыть check run),
 * позднее `in_progress` перетёрло бы итог.
 */
export async function markInProgress(deps: ServerDeps, check: GateCheckRow, log: Log = console): Promise<void> {
  const cur = (await deps.db.query<{ state: string; check_run_id: string | null }>('SELECT state, check_run_id FROM gate_checks WHERE id = $1', [check.id])).rows[0];
  if (!cur || (cur.state !== 'queued' && cur.state !== 'running')) return;
  await updateCheck(deps, { repo_id: check.repo_id, check_run_id: cur.check_run_id }, { status: 'in_progress', output: { title: 'Идёт проверка тестов PR', summary: 'Поломки гоняются только для тестов, которые изменил этот PR.' } }, log);
}

export const DeploymentStatusEvent = z.object({
  deployment_status: z.object({ state: z.string(), environment_url: z.string().nullish() }),
  deployment: z.object({ sha: z.string().min(1), environment: z.string().default('') }),
  repository: z.object({ full_name: z.string().min(1) }),
  installation: z.object({ id: z.number().int() }).optional(),
});
export type DeploymentStatusEventT = z.infer<typeof DeploymentStatusEvent>;

/** Webhook `deployment_status`: успешный preview-деплой ожидающего sha ставит прогон гейта. */
export async function onDeploymentStatus(deps: ServerDeps, p: DeploymentStatusEventT, log: Log = console): Promise<GateResultOutcome> {
  if (p.deployment_status.state !== 'success') return res('gate_ignored');
  const url = p.deployment_status.environment_url;
  if (!url || !p.installation) return res('gate_ignored');
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return res('gate_ignored');
  } catch {
    return res('gate_ignored');
  }
  const repoRes = await resolveEventRepo(deps.db, p.installation.id, p.repository.full_name);
  if (!repoRes.ok) return res(repoRes.outcome);
  const rows = (
    await deps.db.query<GateCheckRow>(`SELECT * FROM gate_checks WHERE repo_id = $1 AND head_sha = $2 AND state = 'waiting_deploy'`, [repoRes.repoId, p.deployment.sha])
  ).rows;
  let queued = false;
  for (const check of rows) {
    if (check.policy.stand !== 'deployment') continue;
    if (!parseEnvironmentFilter(check.policy.environment)(p.deployment.environment)) continue;
    if (await queueGateRun(deps, check, url, log)) queued = true;
  }
  return queued ? res('gate_queued', 202) : res('gate_ignored');
}

/**
 * Новый коммит в PR: прежние проверки (ждут деплой, в очереди или идут) → `superseded`, check → neutral «устарело»,
 * их прогоны → failed/superseded (воркер получит 409 на heartbeat/finish, результат отбрасывается).
 */
export async function supersede(deps: ServerDeps, repoId: string, prNumber: number, keepSha: string, log: Log = console): Promise<number> {
  const old = (
    await deps.db.query<GateCheckRow>(
      `UPDATE gate_checks SET state = 'superseded', conclusion = 'neutral', updated_at = now()
       WHERE repo_id = $1 AND pr_number = $2 AND head_sha <> $3 AND state IN ('waiting_deploy', 'queued', 'running')
       RETURNING *`,
      [repoId, prNumber, keepSha],
    )
  ).rows;
  for (const c of old) {
    if (c.run_id) {
      await deps.db.query(
        `UPDATE runs SET status = 'failed', error_code = 'superseded', error_message = 'Устарело: в PR появился новый коммит',
           lease_until = NULL, finished_at = now()
         WHERE id = $1 AND status IN ('queued', 'running')`,
        [c.run_id],
      );
    }
    await updateCheck(deps, c, { status: 'completed', conclusion: 'neutral', output: { title: 'Устарело: есть новый коммит', summary: 'В PR появился новый коммит, результат для этого коммита не нужен.' } }, log);
  }
  return old.length;
}

/** Ожидания старше `wait_minutes` → `expired`, check → neutral «нет preview-деплоя за N минут». Возвращает число закрытых. */
export async function expireGateChecks(deps: ServerDeps, log: Log = console): Promise<number> {
  const expired = (
    await deps.db.query<GateCheckRow>(
      `UPDATE gate_checks SET state = 'expired', conclusion = 'neutral', updated_at = now()
       WHERE state = 'waiting_deploy' AND created_at + ((policy->>'wait_minutes')::numeric * interval '1 minute') < now()
       RETURNING *`,
    )
  ).rows;
  for (const c of expired) {
    const n = c.policy.wait_minutes;
    await updateCheck(deps, c, {
      status: 'completed',
      conclusion: 'neutral',
      output: { title: `Нет preview-деплоя за ${n} минут`, summary: `За ${n} минут не пришёл успешный деплой коммита ${c.head_sha.slice(0, 7)}. Проверьте, что preview публикует GitHub Deployments, или задайте gate.stand: base_url.` },
    }, log);
  }
  return expired.length;
}

const FAILURE_HINTS: Record<string, string> = {
  stand_unavailable: 'Стенд недоступен из контейнера greenproof. Проверьте адрес preview-деплоя и gate.stand_auth.',
  stand_mismatch: 'На адресе стенда отвечает не то приложение.',
  timeout: 'Прогон прерван по таймауту.',
  worker_lost: 'Воркер перестал отвечать во время прогона.',
  config_missing: 'В коммите PR нет greenproof.yml.',
  config_error: 'Ошибка конфигурации greenproof в коммите PR.',
  report_invalid: 'Отчёт прогона не принят.',
  github_access_revoked: 'Доступ приложения greenproof к репозиторию отозван.',
};
const TITLE_MAX = 200;
/** Сбоев закрытия проверки (сеть, лимит) до отказа от повторов. */
export const MAX_SETTLE_ATTEMPTS = 5;

/** Сбой закрытия, который повтором не лечится. */
class TerminalSettleError extends Error {}

interface SettleRow extends GateCheckRow {
  run_status: 'done' | 'failed' | 'expired';
  report: Report | null;
  error_code: string | null;
  share_token: string;
}

/**
 * Закрывает проверки, чьи прогоны завершились (done/failed/expired): считает решение `evaluateGate` и обновляет check run.
 * Идемпотентно: `state = 'done'` ставится атомарно, повторный вызов ничего не обновляет. Инфраструктурный сбой прогона —
 * `neutral` с кодом ошибки (текст ошибки и журнал прогона в проверку не попадают). Возвращает число закрытых.
 */
export async function settleGateChecks(deps: ServerDeps, onlyRunId?: string, log: Log = console): Promise<number> {
  const { db, github } = deps;
  if (!github) return 0;
  const rows = (
    await db.query<SettleRow>(
      `SELECT g.*, r.status AS run_status, r.report, r.error_code, r.share_token
       FROM gate_checks g JOIN runs r ON r.id = g.run_id
       WHERE g.state IN ('queued', 'running') AND r.status IN ('done', 'failed', 'expired')
         AND ($1::uuid IS NULL OR g.run_id = $1)
       ORDER BY g.created_at`,
      [onlyRunId ?? null],
    )
  ).rows;
  let closed = 0;
  for (const c of rows) {
    const claimed = await db.query<{ attempts: number }>(
      `UPDATE gate_checks SET state = 'done', attempts = attempts + 1, updated_at = now() WHERE id = $1 AND state IN ('queued', 'running') RETURNING attempts`,
      [c.id],
    );
    if (claimed.rowCount !== 1) continue;
    try {
      const target = await repoTarget(db, c.repo_id);
      if (!target) throw new TerminalSettleError('репозиторий проверки не привязан к установке (отвязан или удалён)');
      const out = await decide(deps, c, target);
      if (c.check_run_id !== null) {
        await github.updateCheckRun(target.installationId, target.fullName, Number(c.check_run_id), {
          status: 'completed',
          conclusion: out.conclusion,
          output: { title: out.title.slice(0, TITLE_MAX), summary: out.summary },
          ...(out.detailsUrl ? { detailsUrl: out.detailsUrl } : {}),
        });
      }
      await db.query('UPDATE gate_checks SET conclusion = $2 WHERE id = $1', [c.id, out.conclusion]);
      closed++;
    } catch (e) {
      const msg = e instanceof Error ? e.message.slice(0, 200) : 'ошибка';
      const attempts = claimed.rows[0]!.attempts;
      // повтор не поможет: нет прав / доступ отозван / коммит или проверка исчезли / репозиторий отвязан → окончательно
      const terminal = e instanceof TerminalSettleError || e instanceof GitHubPermissionError || e instanceof GitHubAccessError || e instanceof GitHubRejectedError;
      if (terminal || attempts >= MAX_SETTLE_ATTEMPTS) {
        await db.query(`UPDATE gate_checks SET conclusion = 'unknown', updated_at = now() WHERE id = $1 AND state = 'done' AND conclusion IS NULL`, [c.id]);
        log.warn(`гейт: проверка ${c.id} закрыта без обновления check run (${terminal ? 'окончательный сбой' : `${attempts} попыток`}): ${msg}`);
        continue;
      }
      // остальные сбои (лимит, сеть) — вернуть в работу: следующий проход sweeper повторит, пока не исчерпан лимит попыток
      await db.query(`UPDATE gate_checks SET state = $2, updated_at = now() WHERE id = $1 AND state = 'done' AND conclusion IS NULL`, [c.id, c.state]);
      log.warn(`гейт: не удалось закрыть проверку ${c.id} (попытка ${attempts} из ${MAX_SETTLE_ATTEMPTS}): ${msg}`);
    }
  }
  return closed;
}

async function decide(
  deps: ServerDeps,
  c: SettleRow,
  target: { installationId: number; fullName: string },
): Promise<{ conclusion: 'success' | 'failure' | 'neutral'; title: string; summary: string; detailsUrl?: string }> {
  if (c.run_status !== 'done' || !c.report) {
    const code = c.error_code ?? c.run_status;
    return {
      conclusion: 'neutral',
      title: `Прогон не выполнен: ${code}`,
      summary: `Прогон не выполнен (${code}). ${FAILURE_HINTS[code] ?? 'Это не вина автора PR: проверка нейтральна.'}`,
    };
  }
  const report = c.report;
  const { byTest } = matchTargets(c.changed_files, report.tests);
  const baseSources: Record<string, string | null> = {};
  for (const path of new Set(byTest.values())) {
    baseSources[path] = await deps.github!.getFile(target.installationId, target.fullName, path, c.base_sha);
  }
  const g = evaluateGate(report, c.policy, { changedFiles: c.changed_files, baseSources });
  const publicUrl = deps.config.publicUrl;
  return {
    conclusion: g.conclusion,
    title: g.title,
    summary: g.summaryMarkdown,
    // публичный репозиторий: проверку видят все, а отчёт содержит пути запросов и вывод тестов — ссылки нет
    ...(c.private && publicUrl ? { detailsUrl: `${publicUrl.replace(/\/+$/, '')}/r/${c.run_id}/${c.share_token}` } : {}),
  };
}

const pendingSettles = new Set<Promise<unknown>>();

/**
 * Закрывает проверку прогона в фоне: ответ воркеру не ждёт последовательных вызовов GitHub (запрос воркера ограничен по
 * времени). Сбой пишется в журнал; страховка — sweeper.
 */
export function settleInBackground(deps: ServerDeps, runId: string, log: Log): void {
  const p: Promise<unknown> = settleGateChecks(deps, runId, log)
    .catch((e: unknown) => log.warn(`гейт: settleGateChecks упал: ${e instanceof Error ? e.message.slice(0, 200) : 'ошибка'}`))
    .finally(() => pendingSettles.delete(p));
  pendingSettles.add(p);
}

/** Дожидается фоновых закрытий (остановка сервера, тесты). */
export async function gateIdle(): Promise<void> {
  while (pendingSettles.size > 0) await Promise.all([...pendingSettles]);
}
