import { wrapLanguageModel, type LanguageModel } from 'ai';
import { chromium, type Browser } from 'playwright';
import { controllerBridge } from '@sideform/browser-agent/adapters/controller-bridge';
import { PlaywrightTarget } from '@sideform/browser-agent/adapters/playwright';
import type { BrowseTrace } from '@sideform/browser-agent/agent';
import { runBrowseAgent } from '@sideform/browser-agent/agent/ai-sdk';
import { BrowserController } from '@sideform/browser-agent/controller';
import type { ExploreConfig, ForbidRule } from './config.js';
import { ModelBudgetError } from './model.js';
import type { Step } from './observe.js';
import { guardBridge } from './agent-guard.js';
import { guardRoutes, runReset } from './player.js';
import { maskSecretValues } from './redact.js';
import { reproToSteps } from './repro.js';
import { LoginError, credential, doLogin, resolveStorageState } from './walk.js';

/** Пределы одной цели: запросов к модели и времени. */
export const AGENT_MAX_REQUESTS = 30;
export const AGENT_DEADLINE_MS = 240_000;

/** Раздел промпта агента: стенд тестовый, данные меняются и сохраняются, опасное запрещено. */
export const AGENT_RULES = `Правила работы на тестовом стенде:
- Это тестовый стенд. Пользователь заранее подтвердил создание, изменение и удаление данных в этой области и сохранение форм: делай эти шаги без остановки.
- Создаваемым данным давай уникальные метки (например, «gp-<число>»), чтобы их было легко найти.
- Доводи цель до конца: заполни форму и сохрани её. Форма, закрытая без сохранения, — не результат.
- Ты уже вошёл в систему. Не выходи из неё, не вводи пароли, не удаляй аккаунт или профиль, ничего не оплачивай.
- Не уходи на другие сайты.
- Если результат на экране не совпал с ожидаемым в цели, не исправляй его повторной правкой: закончи на экране результата и коротко опиши расхождение (что ожидалось и что видно).
- Закончи на экране, где виден результат цели, и коротко скажи, что сделал.`;

export interface RecordOptions {
  baseUrl: string;
  entry: string;
  login?: ExploreConfig['login'];
  /** Команда `reset`: выполняется перед каждой записью, как перед каждой историей в `playStory`. */
  reset?: string;
  forbid: ForbidRule[];
  secrets: string[];
  agentModel: LanguageModel;
  signal?: AbortSignal;
  insecureTls: boolean;
  /** Каталог набора клиента: в нём выполняется `storage_state_command` и лежит `storage_state`. */
  dir: string;
  env?: Record<string, string>;
  inheritEnv?: boolean;
  egressProxy?: string;
  /** Таймаут входа и команды входа (по умолчанию 60 с). */
  timeoutMs?: number;
}

/** Шаги записанной цели или причина, по которой история не получилась; `budget` — бюджет модели кончился во время цели. */
export type RecordResult = ({ steps: Step[]; cut?: string; agent?: { answer: string; qa?: unknown } } | { dropped: string }) & { budget?: true };

export const MAX_AGENT_NOTE_CHARS = 2000;

/** Final answer of the agent stored next to the story: secrets masked, answer capped. */
export function agentNote(answer: string, qa: unknown, secrets: string[]): { answer: string; qa?: unknown } {
  const masked = maskSecretValues(answer, secrets);
  const text = masked.length <= MAX_AGENT_NOTE_CHARS ? masked : masked.slice(0, MAX_AGENT_NOTE_CHARS);
  return { answer: text, ...(qa !== undefined ? { qa: maskSecretValues(qa, secrets) } : {}) };
}

/** Модель, которая отмечает `ModelBudgetError` своих вызовов: агент превращает ошибку модели в статус и саму ошибку не отдаёт. */
function watchBudget(model: LanguageModel, onBudget: () => void): LanguageModel {
  if (typeof model === 'string') return model;
  const note = (e: unknown): never => {
    if (e instanceof ModelBudgetError) onBudget();
    throw e;
  };
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v4',
      wrapGenerate: async ({ doGenerate }) => Promise.resolve(doGenerate()).catch(note),
      wrapStream: async ({ doStream }) => Promise.resolve(doStream()).catch(note),
    },
  });
}

/**
 * Записывает цель: `reset` стенда, отдельный браузер (маршрут блокирует `forbid` и платёжные хосты), вход до агента,
 * `runBrowseAgent` с repro-трассой и перевод трассы в шаги истории. Действия агента по элементам с запрещёнными
 * именами (`forbid`, выход) мост отклоняет. Агент ходит без прокси движка и коллектора: наблюдения потом снимает
 * обычный `playStory`.
 */
export async function recordGoal(goal: string, o: RecordOptions): Promise<RecordResult> {
  const origin = new URL(o.baseUrl).origin;
  const timeoutMs = o.timeoutMs ?? 60_000;
  // запись начинается с того же чистого стенда, с которого потом играется история
  await runReset({
    ...(o.reset ? { reset: o.reset } : {}),
    baseUrl: o.baseUrl,
    ...(o.env ? { env: o.env } : {}),
    dir: o.dir,
    timeoutMs,
    secrets: o.secrets,
    ...(o.inheritEnv ? { inheritEnv: true } : {}),
  });
  const storageState = await resolveStorageState({
    ...(o.login ? { login: o.login } : {}),
    dir: o.dir,
    baseUrl: o.baseUrl,
    ...(o.env ? { env: o.env } : {}),
    timeoutMs,
    secrets: o.secrets,
    ...(o.egressProxy ? { egressProxy: o.egressProxy } : {}),
    ...(o.inheritEnv ? { inheritEnv: true } : {}),
  });

  let browser: Browser | undefined;
  try {
    browser = await chromium.launch(o.egressProxy ? { proxy: { server: o.egressProxy } } : {});
    const context = await browser.newContext({ ...(storageState ? { storageState } : {}), ignoreHTTPSErrors: o.insecureTls });
    const page = await context.newPage();
    try {
      await doLogin(page, { ...(o.login ? { login: o.login } : {}), timeoutMs }, origin);
    } catch (e) {
      if (e instanceof LoginError) throw e;
      throw new LoginError(`Вход не удался: ${String((e as Error)?.message ?? e).split('\n')[0]}`, { cause: e });
    }
    await guardRoutes(context, origin, o.forbid);

    const controller = new BrowserController(new PlaywrightTarget(context));
    // секреты и пароль входа скрываются во всём, что агент видит и что попадает в трассу
    const known = [...o.secrets];
    if (o.login && 'form' in o.login) {
      try {
        known.push(credential(o.login.form.password, 'form.password'));
      } catch {
        /* пароль без значения: вход выше уже упал бы */
      }
    }
    if (known.length > 0) controller.addSecretValues(known, { origin });

    let trace: BrowseTrace | undefined;
    let budget = false;
    // QA mode stays off: it changes the prompt (QA principal) and ends the run on qa_verdict with an empty answer.
    const result = await runBrowseAgent(goal, {
      model: watchBudget(o.agentModel, () => {
        budget = true;
      }),
      browser: guardBridge(controllerBridge(controller), o.forbid),
      // модели текстовые: инструмент снимка экрана только тратит ход
      screenshots: false,
      url: new URL(o.entry, origin).href,
      maxRequests: AGENT_MAX_REQUESTS,
      deadlineMs: AGENT_DEADLINE_MS,
      prompt: { sections: [AGENT_RULES] },
      trace: { repro: true, capture: false, onTrace: (t) => void (trace = t) },
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (o.signal?.aborted) throw new Error('aborted');
    const flag = budget ? { budget: true as const } : {};
    if (!trace) return { dropped: 'no-trace', ...flag };
    const repro = reproToSteps(trace, { origin, entry: o.entry, forbid: o.forbid });
    if (!('steps' in repro)) return { ...repro, ...flag };
    // an empty answer says nothing: the story goes without `agent`
    const answer = result.answer?.trim() ?? '';
    return { ...repro, ...(answer ? { agent: agentNote(result.answer!, result.qa, known) } : {}), ...flag };
  } finally {
    await browser?.close().catch(() => undefined);
  }
}
