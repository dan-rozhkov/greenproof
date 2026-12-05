import { needsRun, parseGatePolicy, type GatePolicy } from '@greenproof/engine';
import {
  CHECK_RUN_NAME,
  GateTooLargeError,
  GitHubAccessError,
  GitHubPermissionError,
  type CheckRunParams,
} from './github/app.js';
import { resolveEventRepo } from './installations.js';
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

  const existing = await db.query('SELECT 1 FROM gate_checks WHERE repo_id = $1 AND pr_number = $2 AND head_sha = $3', [repoRes.repoId, p.number, pr.head.sha]);
  if (existing.rowCount) return res('gate_duplicate');

  const ctx: Ctx = { deps, log, p, installationId, repoName, tenantId: repoRes.tenantId, repoId: repoRes.repoId };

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

  let checkRunId: number;
  try {
    checkRunId = await github.createCheckRun(installationId, repoName, {
      name: CHECK_RUN_NAME,
      headSha: pr.head.sha,
      status: 'queued',
      output: { title: pol.stand === 'deployment' ? 'Ожидание preview-деплоя' : 'В очереди', summary: pol.stand === 'deployment' ? `Ждём успешный деплой коммита ${pr.head.sha.slice(0, 7)} (до ${pol.wait_minutes} мин).` : 'Прогон поставлен в очередь.' },
    });
  } catch (e) {
    if (e instanceof GitHubPermissionError) {
      log.warn(`гейт ${repoName}#${p.number}: ${e.message}`);
      return res('gate_permissions_missing');
    }
    throw e;
  }
  const ins = await db.query(
    `INSERT INTO gate_checks (tenant_id, repo_id, pr_number, head_sha, base_sha, check_run_id, state, changed_files, private, policy)
     VALUES ($1, $2, $3, $4, $5, $6, 'waiting_deploy', $7, $8, $9)
     ON CONFLICT (repo_id, pr_number, head_sha) DO NOTHING`,
    [ctx.tenantId, ctx.repoId, p.number, pr.head.sha, pr.base.sha, checkRunId, changed, p.repository.private, JSON.stringify(pol)],
  );
  if (ins.rowCount === 0) return res('gate_duplicate');
  return res('gate_waiting', 202);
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
    if (e instanceof GitHubPermissionError) {
      ctx.log.warn(`гейт ${ctx.repoName}#${p.number}: ${e.message}`);
      return res('gate_permissions_missing');
    }
    throw e;
  }
  await deps.db.query(
    `INSERT INTO gate_checks (tenant_id, repo_id, pr_number, head_sha, base_sha, check_run_id, state, changed_files, private, policy, conclusion)
     VALUES ($1, $2, $3, $4, $5, $6, 'done', $7, $8, $9, $10)
     ON CONFLICT (repo_id, pr_number, head_sha) DO NOTHING`,
    [ctx.tenantId, ctx.repoId, p.number, p.pull_request.head.sha, p.pull_request.base.sha, checkRunId, changed, p.repository.private, JSON.stringify(policy), t.conclusion],
  );
  return res(outcome);
}
