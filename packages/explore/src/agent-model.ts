import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { wrapLanguageModel, type LanguageModel } from 'ai';
import type { ExploreConfig } from './config.js';
import { ModelBudgetError, checkModelEnv, readModelEnv, type ModelClient } from './model.js';
import { maskSecretValues } from './redact.js';
import { applyTextBudget } from './text-budget.js';

type Usage = { inputTokens: { total: number | undefined }; outputTokens: { total: number | undefined } };

/** Имя провайдера AI SDK: под ним в `providerMetadata` лежит стоимость вызова. */
const PROVIDER = 'greenproof';

/**
 * С какого размера истории (оценка токенов, символы / 4) старые снимки страниц заменяются заглушкой.
 * В Sideform 64000; у нас ниже: каждая цель короткая, а стоимость важнее.
 * Counts only the history (no system prompt, no tool schemas): see `applyTextBudget`.
 */
export const AGENT_TEXT_BUDGET_START_TOKENS = 16_000;

/** Стоимость из тела ответа: OpenRouter кладёт её в `usage.cost` (при `usage: { include: true }` в запросе). */
function usageCost(body: unknown): number | undefined {
  const cost = (body as { usage?: { cost?: unknown } } | undefined)?.usage?.cost;
  return typeof cost === 'number' ? cost : undefined;
}

/** Стоимость вызова, которую положил `metadataExtractor` провайдера. */
function costOf(meta: unknown): number | undefined {
  const cost = (meta as Record<string, { costUsd?: unknown } | undefined> | undefined)?.[PROVIDER]?.costUsd;
  return typeof cost === 'number' ? cost : undefined;
}

/** Переносит `usage.cost` ответа (обычного и потокового) в `providerMetadata.greenproof.costUsd`. */
const costExtractor = {
  extractMetadata: async ({ parsedBody }: { parsedBody: unknown }) => {
    const c = usageCost(parsedBody);
    return c === undefined ? undefined : { [PROVIDER]: { costUsd: c } };
  },
  createStreamExtractor: () => {
    let c: number | undefined;
    return {
      processChunk: (chunk: unknown) => {
        c = usageCost(chunk) ?? c;
      },
      buildMetadata: () => (c === undefined ? undefined : { [PROVIDER]: { costUsd: c } }),
    };
  },
};

/**
 * Модель для браузерного агента (AI SDK) на том же OpenAI-совместимом провайдере, что и `ModelClient`:
 * те же адрес, ключ (необязателен: локальный провайдер работает без него) и поля тела запроса (для OpenRouter —
 * `usage.include`, поэтому стоимость видна в долларах). `GREENPROOF_AGENT_MODEL` подменяет только id модели.
 * Расход каждого вызова списывается с общего бюджета, секреты маскируются в запросе, старые снимки страниц
 * в истории заменяются заглушкой. `baseModel` — подмена внутренней модели, `fetch` — подмена сети (тесты).
 */
export function createAgentModel(opts: {
  model: ExploreConfig['model'];
  client: ModelClient;
  secrets: string[];
  baseModel?: Parameters<typeof wrapLanguageModel>[0]['model'];
  fetch?: typeof globalThis.fetch;
}): LanguageModel {
  const env = readModelEnv(opts.model);
  checkModelEnv(env);
  const modelId = process.env.GREENPROOF_AGENT_MODEL || env.modelId;
  const extraBody = env.extraBody;

  const inner =
    opts.baseModel ??
    createOpenAICompatible({
      name: PROVIDER,
      baseURL: env.baseUrl,
      ...(env.apiKey ? { apiKey: env.apiKey } : {}),
      ...(opts.model.headers ? { headers: opts.model.headers } : {}),
      includeUsage: true,
      // как в ModelClient: поля модели и сообщения важнее extra_body
      transformRequestBody: (args) => ({ ...extraBody, ...args }),
      metadataExtractor: costExtractor,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    }).chatModel(modelId);

  const charge = (usage: Usage, meta: unknown): void => {
    opts.client.charge({
      inputTokens: usage.inputTokens.total ?? 0,
      outputTokens: usage.outputTokens.total ?? 0,
      costUsd: costOf(meta),
    });
  };

  return wrapLanguageModel({
    model: inner,
    middleware: {
      specificationVersion: 'v4',
      transformParams: async ({ params }) => {
        if (opts.client.exhausted()) throw new ModelBudgetError('Бюджет модели исчерпан: вызов агента не отправлен');
        const { messages } = applyTextBudget(params.prompt, { startTokens: AGENT_TEXT_BUDGET_START_TOKENS });
        return { ...params, prompt: maskSecretValues(messages, opts.secrets) };
      },
      wrapGenerate: async ({ doGenerate }) => {
        const r = await doGenerate();
        charge(r.usage, r.providerMetadata);
        return r;
      },
      wrapStream: async ({ doStream }) => {
        const r = await doStream();
        const stream = r.stream.pipeThrough(
          new TransformStream({
            transform(chunk, controller) {
              if (chunk.type === 'finish') charge(chunk.usage, chunk.providerMetadata);
              controller.enqueue(chunk);
            },
          }),
        );
        return { ...r, stream };
      },
    },
  });
}
