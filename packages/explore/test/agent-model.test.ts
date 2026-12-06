import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateText } from 'ai';
import { z } from 'zod';
import { MockLanguageModelV3 } from 'ai/test';
import type { LanguageModelV3GenerateResult } from '@ai-sdk/provider';
import { createAgentModel } from '../src/agent-model.js';
import { ModelBudgetError, ModelConfigError, createModelClient } from '../src/model.js';

const cfg = { base_url: 'https://llm.example/v1', id: 'test-model', api_key_env: 'GP_TEST_KEY', structured: 'json_schema' as const };

const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: output, text: output, reasoning: undefined },
});

const mock = (input: number, output: number, providerMetadata?: Record<string, Record<string, number | string | Record<string, number>>>) =>
  new MockLanguageModelV3({
    doGenerate: async (): Promise<LanguageModelV3GenerateResult> => ({
      content: [{ type: 'text' as const, text: 'ok' }],
      finishReason: { unified: 'stop' as const, raw: undefined },
      usage: usage(input, output),
      warnings: [],
      ...(providerMetadata ? { providerMetadata } : {}),
    }),
  });

afterEach(() => vi.unstubAllEnvs());

describe('createAgentModel', () => {
  it('вызов с usage 100/50 списывает 150 токенов с общего клиента', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    const client = createModelClient({ model: cfg, budgetUsd: 5, secrets: [] });
    const model = createAgentModel({ model: cfg, client, secrets: [], baseModel: mock(100, 50) });
    await generateText({ model, prompt: 'привет' });
    expect(client.spentTokens).toBe(150);
  });

  it('стоимость берётся из providerMetadata.openrouter.usage.cost', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    const client = createModelClient({ model: cfg, budgetUsd: 5, secrets: [] });
    const model = createAgentModel({ model: cfg, client, secrets: [], baseModel: mock(10, 10, { openrouter: { usage: { cost: 0.25 } } }) });
    await generateText({ model, prompt: 'привет' });
    expect(client.spentUsd).toBeCloseTo(0.25, 6);
  });

  it('превышение бюджета токенов бросает ModelBudgetError, следующий вызов не доходит до модели', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    const client = createModelClient({ model: cfg, budgetUsd: 5, budgetTokens: 100, secrets: [] });
    const base = mock(100, 50);
    const model = createAgentModel({ model: cfg, client, secrets: [], baseModel: base });
    await expect(generateText({ model, prompt: 'раз' })).rejects.toBeInstanceOf(ModelBudgetError);
    expect(base.doGenerateCalls).toHaveLength(1);
    await expect(generateText({ model, prompt: 'два' })).rejects.toBeInstanceOf(ModelBudgetError);
    expect(base.doGenerateCalls).toHaveLength(1);
  });

  it('секрет в промпте не доходит до модели', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    const client = createModelClient({ model: cfg, budgetUsd: 5, secrets: [] });
    const base = mock(1, 1);
    const model = createAgentModel({ model: cfg, client, secrets: ['pw-secret-777'], baseModel: base });
    await generateText({ model, prompt: 'пароль pw-secret-777' });
    const sent = JSON.stringify(base.doGenerateCalls[0]!.prompt);
    expect(sent).not.toContain('pw-secret-777');
    expect(sent).toContain('***');
  });

  it('файловая часть Uint8Array доходит до модели тем же объектом', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    const client = createModelClient({ model: cfg, budgetUsd: 5, secrets: [] });
    const base = mock(1, 1);
    const model = createAgentModel({ model: cfg, client, secrets: ['pw-secret-777'], baseModel: base });
    const data = new Uint8Array([1, 2, 3]);
    await generateText({ model, messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'file', data, mediaType: 'image/png' }] }] });
    const parts = base.doGenerateCalls[0]!.prompt.flatMap((m) => (Array.isArray(m.content) ? (m.content as unknown[]) : [])) as { type: string; data?: unknown }[];
    expect(parts.find((p) => p.type === 'file')!.data).toBe(data);
  });

  it('бюджет, исчерпанный другим вызовом клиента, блокирует вызов агента до модели', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    const client = createModelClient({ model: cfg, budgetUsd: 5, budgetTokens: 100, secrets: [], transport: async () => ({ value: { a: 1 }, inputTokens: 100, outputTokens: 0, stop: 'end_turn' as const }) });
    const base = mock(1, 1);
    const model = createAgentModel({ model: cfg, client, secrets: [], baseModel: base });
    await client.generate({ purpose: 'p', system: 's', payload: {}, schema: z.object({ a: z.number() }) });
    expect(client.exhausted()).toBe(true);
    await expect(generateText({ model, prompt: 'x' })).rejects.toBeInstanceOf(ModelBudgetError);
    expect(base.doGenerateCalls).toHaveLength(0);
  });

  it('без base_url — ModelConfigError', () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    vi.stubEnv('GREENPROOF_LLM_BASE_URL', '');
    const client = createModelClient({ model: cfg, budgetUsd: 5, secrets: [] });
    expect(() => createAgentModel({ model: { ...cfg, base_url: undefined }, client, secrets: [] })).toThrow(ModelConfigError);
  });

  it('без ключа — ModelConfigError', () => {
    vi.stubEnv('GP_TEST_KEY', '');
    const client = createModelClient({ model: cfg, budgetUsd: 5, secrets: [] });
    expect(() => createAgentModel({ model: cfg, client, secrets: [] })).toThrow(ModelConfigError);
  });
});
