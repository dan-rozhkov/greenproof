import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubAccessError, type FinishInput } from '@greenproof/api';
import { isReservedVariableName, UploadReportSchema, secretEnvName } from '@greenproof/engine';
import { WorkerApiError, type ClaimResponse, type WorkerApi } from './api-client.js';
import { cloneRepo } from './clone.js';
import type { WorkerConfig } from './config.js';
import { cleanupRun, createNetwork, names, runRunner, startEgress, writeEnvFile, type EnvFile, type RunnerHandle } from './docker.js';
import { buildAllowList, EgressAllowError } from './allow-list.js';
import { apiAllowEntry } from './egress/proxy.js';

export interface ExecuteDeps {
  api: WorkerApi;
  config: WorkerConfig;
  /** Строка журнала воркера (на stderr/в тесте); секреты и токен маскируются до вызова. */
  log?: (line: string) => void;
  /** Подмена клонирования в тестах. */
  clone?: typeof cloneRepo;
  /** Жёсткая остановка (второй SIGTERM): убить контейнер, прибрать, не публиковать результат. */
  signal?: AbortSignal;
}

export const STAND_MESSAGE = 'Прогон не начат: стенд недоступен — base_url не задан или не отвечает. Укажите доступный из интернета base_url в настройках репозитория или запустите агента в CI (модель B).';
/** Журнал ≤ 2 МБ, stdout раннера ≤ 24 МБ (STDOUT_LIMIT): вместе укладываются в лимит finish API (32 МБ). */
const LOG_LIMIT = 2 * 1024 * 1024;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Код выхода 2 раннера со стендовой ошибкой → код прогона; иначе null. */
export function mapStandFailure(code: number | null, stderr: string): { code: 'stand_unavailable' | 'stand_mismatch'; message: string } | null {
  if (code !== 2) return null;
  const lines = (re: RegExp) => stderr.split('\n').filter((l) => re.test(l)).join('\n');
  const mismatch = lines(/отвечает не то приложение/);
  if (mismatch) return { code: 'stand_mismatch', message: `Прогон не начат. ${tail(mismatch)}` };
  if (/Стенд недоступен|Сертификат стенда/.test(stderr)) {
    return { code: 'stand_unavailable', message: tail(lines(/Стенд недоступен|Сертификат стенда/)) + ' Или запустите агента в CI (модель B).' };
  }
  return null;
}

/** Отчёт выглядит подозрительно: нет junit, стенд под подозрением или все тесты красные на baseline. */
export function reportLooksSuspicious(r: { degraded: string[]; tests: { baseline: string }[] }): boolean {
  return r.degraded.includes('no-junit') || r.degraded.includes('stand-suspect') || (r.tests.length > 0 && r.tests.every((t) => t.baseline === 'failed'));
}

function maskAll(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets.filter((x) => x.length >= 4).sort((a, b) => b.length - a.length)) out = out.split(s).join('***');
  return out;
}

/**
 * Журнал: копится сырым, при переполнении СНАЧАЛА маскируется целиком, потом обрезается с головы
 * (обрезка не может разрезать секрет); при выдаче маскируется ещё раз (секрет, разорванный границей чанков).
 */
export function createLogBuffer(mask: (t: string) => string, limit: number): { append(t: string): void; get(): string } {
  let raw = '';
  return {
    append(t) {
      raw += t;
      if (raw.length > limit * 2) raw = mask(raw).slice(-limit * 2);
    },
    get() {
      const m = mask(raw);
      return m.length > limit ? `…(начало журнала обрезано)\n${m.slice(-limit)}` : m;
    },
  };
}

/**
 * finish с запасным планом на 413 (тело больше лимита API): повтор без журнала, и если снова 413 —
 * прогон завершается ошибкой report_invalid. Остальные ошибки пробрасываются.
 */
export async function finishWithFallback(api: WorkerApi, runId: string, attempt: number, input: FinishInput, wlog: (l: string) => void = () => {}): Promise<{ ok: boolean; sent: FinishInput }> {
  const tooBig = (e: unknown) => e instanceof WorkerApiError && e.status === 413;
  try {
    return { ok: await api.finish(runId, attempt, input), sent: input };
  } catch (e) {
    if (!tooBig(e)) throw e;
  }
  wlog('finish: тело больше лимита API (413), повторяю без журнала');
  const { log: _log, ...noLog } = input;
  void _log;
  try {
    return { ok: await api.finish(runId, attempt, noLog as FinishInput), sent: noLog as FinishInput };
  } catch (e) {
    if (!tooBig(e)) throw e;
  }
  wlog('finish: отчёт не помещается в лимит API, завершаю прогон ошибкой report_invalid');
  const sent: FinishInput = { error: { code: 'report_invalid', message: 'Отчёт слишком большой' } };
  return { ok: await api.finish(runId, attempt, sent), sent };
}

class Fail extends Error {
  constructor(public code: string, message: string) { super(message); }
}

const tail = (s: string, n = 1500) => (s.length > n ? `…${s.slice(-n)}` : s).trim();

/**
 * Один прогон целиком: токен → клон → сеть/egress/раннер → отчёт → finish. Уборка (контейнеры, сеть, клон, env-файл)
 * всегда в finally. Потеря аренды (409 на heartbeat или finish) — остановиться без публикации результата.
 */
export async function executeRun(claimed: ClaimResponse, deps: ExecuteDeps): Promise<void> {
  const { api, config } = deps;
  const runId = claimed.run.id;
  const attempt = claimed.run.attempt;
  const secretValues = Object.values(claimed.secrets);
  const maskList = [...secretValues]; // токен добавляется сюда и остаётся: маскируем и после того, как он отброшен
  const mask = (t: string) => maskAll(t, maskList);
  const wlog = (line: string) => deps.log?.(mask(`[${runId}] ${line}`));

  const logBuf = createLogBuffer(mask, LOG_LIMIT);
  const append = logBuf.append;
  const currentLog = logBuf.get;
  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

  let lost = false;
  let runner: RunnerHandle | undefined;
  const onLost = () => {
    lost = true;
    void runner?.kill();
  };
  const hb = setInterval(() => {
    api.heartbeat(runId, attempt, config.leaseSec).then(
      (ok) => { if (!ok) { wlog('аренда потеряна (409 на heartbeat), останавливаюсь'); onLost(); } },
      (e: unknown) => wlog(`heartbeat не удался: ${errText(e)}`),
    );
  }, config.heartbeatMs);
  const onAbort = () => { wlog('получена команда остановки, прерываю прогон'); lost = true; void runner?.kill(); };
  deps.signal?.addEventListener('abort', onAbort);
  if (deps.signal?.aborted) lost = true;

  let parent: string | undefined;
  let envFile: EnvFile | undefined;
  try {
    const outcome = await (async (): Promise<{ report: unknown } | Fail | 'lost'> => {
      // 1. стенд: без base_url прогон не начинается (достижимость проверяет CLI раннера через egress)
      const baseUrl = claimed.base_url;
      if (!claimed.commit_sha) return new Fail('commit_missing', 'У прогона не указан коммит (commit_sha): нечего клонировать. Запустите прогон заново из push или вручную.');
      let baseOk = false;
      try { baseOk = baseUrl !== null && ['http:', 'https:'].includes(new URL(baseUrl).protocol); } catch { /* не URL */ }
      if (!baseOk || baseUrl === null) return new Fail('stand_unavailable', STAND_MESSAGE);

      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(claimed.variables)) {
        if (!VAR_NAME.test(k) || isReservedVariableName(k)) return new Fail('invalid_variable', `Переменная "${k}" недопустима: имя должно быть вида [A-Za-z_][A-Za-z0-9_]* и не начинаться с GREENPROOF_.`);
        env[k] = String(v);
      }
      for (const [k, v] of Object.entries(claimed.secrets)) env[secretEnvName(k)] = v;

      let allow: string[];
      try {
        allow = buildAllowList({ baseUrl, apiUrl: config.apiUrl, repoAllow: claimed.egress_allow });
      } catch (e) {
        if (e instanceof EgressAllowError) return new Fail('invalid_egress_allow', e.message);
        throw e;
      }

      // 2. токен установки → клон → токен отбрасывается
      let token: string | undefined;
      try {
        token = (await api.installationToken(runId, attempt)).token;
        maskList.push(token);
      } catch (e) {
        if (e instanceof WorkerApiError) {
          if (e.status === 409) return 'lost';
          if (e.code === 'repo_missing') return new Fail(e.code, e.message);
          if (e.code === 'github_access_revoked' || e.code === 'submodule_access_denied') return new Fail(e.code, e.message);
        }
        throw e;
      }
      if (lost) return 'lost';
      parent = mkdtempSync(join(config.tmpDir ?? tmpdir(), 'gp-clone-'));
      chmodSync(parent, 0o755); // контейнер (не root) должен дойти до смонтированного каталога
      const src = join(parent, 'src');
      try {
        const r = await (deps.clone ?? cloneRepo)({
          repo: claimed.repo.full_name, sha: claimed.commit_sha, token, dest: src,
          ...(config.gitBaseUrl ? { gitBaseUrl: config.gitBaseUrl } : {}),
        });
        append(r.log);
      } catch (e) {
        if (e instanceof GitHubAccessError) return new Fail(e.code, e.message);
        throw e;
      } finally {
        token = undefined;
      }
      if (lost) return 'lost';
      if (!existsSync(join(src, 'greenproof.yml')) && !existsSync(join(src, 'vgate.yml'))) {
        return new Fail('config_missing', `В коммите ${claimed.commit_sha?.slice(0, 7)} нет greenproof.yml (или vgate.yml) в корне репозитория.`);
      }

      // 3. сеть, egress, раннер
      await createNetwork(config, runId, attempt);
      const proxy = await startEgress(config, runId, attempt, { allow, trusted: [apiAllowEntry(config.apiUrl)] });
      env.GREENPROOF_EGRESS_PROXY = proxy;
      envFile = writeEnvFile(env, config.tmpDir);
      if (lost) return 'lost';
      wlog('запускаю контейнер раннера');
      runner = runRunner(config, runId, attempt, {
        srcDir: src, envFile, baseUrl, ...(claimed.target_files ? { targetFiles: claimed.target_files } : {}), network: names(runId, attempt).network, timeoutSec: config.runTimeoutSec,
        onStderr: (c) => append(c),
      });
      const res = await runner.done;
      res.stderr = mask(res.stderr);
      envFile.dispose();
      if (lost) return 'lost';

      if (res.timedOut) return new Fail('timeout', `Прогон прерван по таймауту ${config.runTimeoutSec} с.`);
      if (res.code === 0) {
        if (res.stdoutTruncated) return new Fail('report_invalid', 'Отчёт раннера слишком большой.');
        let json: unknown;
        try { json = JSON.parse(res.stdout); } catch { return new Fail('report_invalid', 'Раннер завершился успешно, но отчёт не является JSON.'); }
        const parsed = UploadReportSchema.safeParse(json);
        if (!parsed.success) {
          return new Fail('report_invalid', `Отчёт раннера не соответствует схеме: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
        }
        if (reportLooksSuspicious(parsed.data)) {
          append('\nВНИМАНИЕ: отчёт выглядит подозрительно (нет junit, базовый прогон упал для всех тестов или на base_url отвечает не то приложение). Проверьте вывод набора выше: возможно, набор не запустился.\n');
        }
        return { report: parsed.data };
      }
      const standFail = mapStandFailure(res.code, res.stderr);
      if (standFail) return new Fail(standFail.code, standFail.message);
      if (res.code === 2) return new Fail('config_error', `Ошибка конфигурации greenproof: ${tail(res.stderr)}`);
      return new Fail('runner_failed', `Раннер завершился с кодом ${res.code}: ${tail(res.stderr)}`);
    })().catch((e: unknown): Fail | 'lost' => {
      if (e instanceof WorkerApiError && e.status === 409) return 'lost';
      const msg = errText(e);
      wlog(`внутренняя ошибка: ${msg}`);
      append(`\n${e instanceof Error ? (e.stack ?? msg) : msg}\n`);
      return new Fail('internal_error', `Внутренняя ошибка воркера: ${tail(msg, 500)}`);
    });

    if (outcome === 'lost' || lost) { wlog('результат не публикуется: аренда потеряна или воркер остановлен'); return; }
    const input = outcome instanceof Fail
      ? { error: { code: outcome.code, message: mask(outcome.message) }, log: currentLog() }
      : { report: outcome.report, log: currentLog() };
    try {
      const { ok, sent } = await finishWithFallback(api, runId, attempt, input, wlog);
      wlog(ok ? `завершён: ${'report' in sent ? 'done' : `failed (${sent.error.code})`}` : 'finish отклонён (409): прогон перехвачен другим воркером');
    } catch (e) {
      wlog(`finish не удался: ${errText(e)}`);
    }
  } finally {
    clearInterval(hb);
    deps.signal?.removeEventListener('abort', onAbort);
    await cleanupRun(config, runId, attempt);
    envFile?.dispose();
    if (parent) rmSync(parent, { recursive: true, force: true });
  }
}
