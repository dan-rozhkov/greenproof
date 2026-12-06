import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { wrapLanguageModel, type LanguageModel } from 'ai';
import type { ExploreConfig } from './config.js';
import { ModelBudgetError, ModelConfigError, type ModelClient } from './model.js';
import { maskSecretValues } from './redact.js';

type Usage = { inputTokens: { total: number | undefined }; outputTokens: { total: number | undefined } };

const NO_MODEL_MESSAGE =
  'Не указана модель: задайте explore.model.id и explore.model.base_url (или GREENPROOF_LLM_MODEL и GREENPROOF_LLM_BASE_URL)';

/** Стоимость вызова, если провайдер (OpenRouter) её сообщил. */
function costOf(meta: unknown): number | undefined {
  const cost = (meta as { openrouter?: { usage?: { cost?: unknown } } } | undefined)?.openrouter?.usage?.cost;
  return typeof cost === 'number' ? cost : undefined;
}

/**
 * Модель для браузерного агента (AI SDK) на том же OpenAI-совместимом провайдере, что и `ModelClient`:
 * расход каждого вызова списывается с его общего бюджета, секреты маскируются в запросе.
 * `baseModel` — подмена внутренней модели (тесты).
 */
export function createAgentModel(opts: {
  model: ExploreConfig['model'];
  client: ModelClient;
  secrets: string[];
  baseModel?: Parameters<typeof wrapLanguageModel>[0]['model'];
}): LanguageModel {
  const baseUrl = opts.model.base_url || process.env.GREENPROOF_LLM_BASE_URL || undefined;
  const modelId = opts.model.id || process.env.GREENPROOF_LLM_MODEL || undefined;
  if (!baseUrl || !modelId) throw new ModelConfigError(NO_MODEL_MESSAGE);
  try {
    new URL(baseUrl);
  } catch (e) {
    throw new ModelConfigError('Некорректный explore.model.base_url', { cause: e });
  }
  const apiKeyEnv = opts.model.api_key_env;
  const apiKey = apiKeyEnv ? process.env[apiKeyEnv] || undefined : undefined;
  if (!apiKey) throw new ModelConfigError(`Нет ключа модели: задайте переменную ${apiKeyEnv ?? 'GREENPROOF_LLM_API_KEY'}`);

  const inner =
    opts.baseModel ??
    createOpenAICompatible({ name: 'greenproof', baseURL: baseUrl, apiKey, headers: opts.model.headers }).chatModel(modelId);

  const charge = (usage: Usage, meta: unknown): void => {
    opts.client.charge({
      inputTokens: usage.inputTokens.total ?? 0,
      outputTokens: usage.outputTokens.total ?? 0,
      costUsd: costOf(meta),
    });
  };
  // Бюджет уже исчерпан после прошлого вызова: следующий до модели не доходит.
  let exhausted: ModelBudgetError | undefined;
  const chargeOnce = (usage: Usage, meta: unknown): void => {
    try {
      charge(usage, meta);
    } catch (e) {
      if (e instanceof ModelBudgetError) exhausted = e;
      throw e;
    }
  };

  return wrapLanguageModel({
    model: inner,
    middleware: {
      specificationVersion: 'v4',
      transformParams: async ({ params }) => {
        if (exhausted) throw exhausted;
        return { ...params, prompt: maskSecretValues(params.prompt, opts.secrets) };
      },
      wrapGenerate: async ({ doGenerate }) => {
        const r = await doGenerate();
        chargeOnce(r.usage, r.providerMetadata);
        return r;
      },
      wrapStream: async ({ doStream }) => {
        const r = await doStream();
        const stream = r.stream.pipeThrough(
          new TransformStream({
            transform(chunk, controller) {
              if (chunk.type === 'finish') chargeOnce(chunk.usage, chunk.providerMetadata);
              controller.enqueue(chunk);
            },
          }),
        );
        return { ...r, stream };
      },
    },
  });
}
