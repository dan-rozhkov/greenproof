import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateText, type ModelMessage } from 'ai';
import { z } from 'zod';
import { MockLanguageModelV3 } from 'ai/test';
import type { LanguageModelV3GenerateResult } from '@ai-sdk/provider';
import { AGENT_TEXT_BUDGET_START_TOKENS, createAgentModel } from '../src/agent-model.js';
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

  it('без ключа модель строится: локальному провайдеру ключ не нужен, Authorization не уходит', async () => {
    vi.stubEnv('GP_TEST_KEY', '');
    const local = { ...cfg, base_url: 'http://127.0.0.1:11434/v1' };
    const client = createModelClient({ model: local, budgetUsd: 5, secrets: [] });
    const f = fakeFetch({ usage: { prompt_tokens: 3, completion_tokens: 2 } });
    const model = createAgentModel({ model: local, client, secrets: [], fetch: f.fetch });
    await generateText({ model, prompt: 'привет' });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.headers.authorization).toBeUndefined();
    expect(client.spentTokens).toBe(5);
  });
});

/** Подменная сеть: ответ Chat Completions с заданным `usage`; запросы (тело и заголовки) запоминаются. */
function fakeFetch(extra: Record<string, unknown>) {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), headers });
    const res = {
      id: 'r1',
      object: 'chat.completion',
      created: 0,
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      ...extra,
    };
    return new Response(JSON.stringify(res), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

describe('createAgentModel: провайдер', () => {
  const or = { ...cfg, base_url: 'https://openrouter.ai/api/v1' };

  it('OpenRouter: запрос несёт usage.include, стоимость из usage.cost ответа списывается в долларах', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    const client = createModelClient({ model: or, budgetUsd: 5, secrets: [] });
    const f = fakeFetch({ usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0125 } });
    const model = createAgentModel({ model: or, client, secrets: [], fetch: f.fetch });
    await generateText({ model, prompt: 'привет' });
    expect(f.calls[0]!.body).toMatchObject({ usage: { include: true }, provider: { require_parameters: true }, model: 'test-model' });
    expect(f.calls[0]!.headers.authorization).toBe('Bearer k');
    expect(client.spentUsd).toBeCloseTo(0.0125, 6);
    expect(client.costKnown).toBe(true);
    expect(client.spentTokens).toBe(15);
  });

  it('extra_body из конфига уходит в тело запроса агента', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    const m = { ...cfg, extra_body: { reasoning: { enabled: false } } };
    const client = createModelClient({ model: m, budgetUsd: 5, secrets: [] });
    const f = fakeFetch({ usage: { prompt_tokens: 1, completion_tokens: 1 } });
    await generateText({ model: createAgentModel({ model: m, client, secrets: [], fetch: f.fetch }), prompt: 'x' });
    expect(f.calls[0]!.body).toMatchObject({ reasoning: { enabled: false } });
    expect(f.calls[0]!.body.usage).toBeUndefined();
  });

  it('GREENPROOF_AGENT_MODEL подменяет id модели агента, адрес и ключ те же', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    vi.stubEnv('GREENPROOF_AGENT_MODEL', 'fast/agent-model');
    const client = createModelClient({ model: cfg, budgetUsd: 5, secrets: [] });
    const f = fakeFetch({ usage: { prompt_tokens: 1, completion_tokens: 1 } });
    await generateText({ model: createAgentModel({ model: cfg, client, secrets: [], fetch: f.fetch }), prompt: 'x' });
    expect(f.calls[0]!.body.model).toBe('fast/agent-model');
    expect(f.calls[0]!.url).toBe('https://llm.example/v1/chat/completions');
    expect(f.calls[0]!.headers.authorization).toBe('Bearer k');
  });

  it('старые большие снимки страниц в истории заменяются заглушкой, последние остаются', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    const client = createModelClient({ model: cfg, budgetUsd: 5, budgetTokens: 10_000_000, secrets: [] });
    const base = mock(1, 1);
    const model = createAgentModel({ model: cfg, client, secrets: [], baseModel: base });
    const page = (i: number) => `PAGE${i}${'x'.repeat(8000)}`;
    const messages: ModelMessage[] = [{ role: 'user', content: 'цель' }];
    for (let i = 0; i < 12; i++) {
      messages.push({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: `c${i}`, toolName: 'browse_snapshot', input: {} }] });
      messages.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: `c${i}`, toolName: 'browse_snapshot', output: { type: 'text', value: page(i) } }] });
    }
    await generateText({ model, messages });
    const sent = JSON.stringify(base.doGenerateCalls[0]!.prompt);
    expect(sent).toContain('[Earlier browse_snapshot result shortened');
    expect(sent).not.toContain(page(0));
    expect(sent).toContain(page(11));
  });

  it('короткая история (ниже порога) уходит без изменений', async () => {
    vi.stubEnv('GP_TEST_KEY', 'k');
    const client = createModelClient({ model: cfg, budgetUsd: 5, secrets: [] });
    const base = mock(1, 1);
    const model = createAgentModel({ model: cfg, client, secrets: [], baseModel: base });
    const messages: ModelMessage[] = [{ role: 'user', content: 'цель' }];
    for (let i = 0; i < 12; i++) {
      messages.push({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: `c${i}`, toolName: 'browse_snapshot', input: {} }] });
      messages.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: `c${i}`, toolName: 'browse_snapshot', output: { type: 'text', value: `P${i}${'x'.repeat(2500)}` } }] });
    }
    expect(AGENT_TEXT_BUDGET_START_TOKENS).toBe(16_000);
    await generateText({ model, messages });
    expect(JSON.stringify(base.doGenerateCalls[0]!.prompt)).not.toContain('[Earlier ');
  });
});
