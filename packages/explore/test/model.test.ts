import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import OpenAI from 'openai';
import { z } from 'zod';
import {
  createModelClient, createOpenAITransport, toStrictSchema, stripOptionalNulls, extractJson, ModelAuthError, ModelBudgetError, ModelConfigError, ModelOutputError, ModelRefusalError, type Transport,
} from '../src/model.js';

const schema = z.object({ answer: z.string() });
const model = { base_url: 'https://llm.example/v1', id: 'test-model', api_key_env: 'GREENPROOF_LLM_API_KEY', structured: 'json_schema' as const, price: { input: 4, output: 20 } };
const ok = (value: unknown, i = 10, o = 10): ReturnType<Transport> =>
  Promise.resolve({ value, inputTokens: i, outputTokens: o, stop: 'end_turn' as const });

let dir: string;
const saved = { mode: process.env.GREENPROOF_MODEL_MODE, cas: process.env.GREENPROOF_MODEL_CASSETTE };
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gp-model-')); });
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const [k, v] of [['GREENPROOF_MODEL_MODE', saved.mode], ['GREENPROOF_MODEL_CASSETTE', saved.cas]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe('createModelClient', () => {
  it('request reasoningEffort is used only when the config sets none', async () => {
    const run = async (cfg: Record<string, unknown>, reasoningEffort?: 'low' | 'medium' | 'high') => {
      const spy = vi.fn<Transport>(() => ok({ answer: 'a' }));
      const c = createModelClient({ model: { ...model, ...cfg }, budgetUsd: 5, secrets: [], transport: spy });
      await c.generate({ purpose: 'p', system: 's', payload: {}, schema, ...(reasoningEffort ? { reasoningEffort } : {}) });
      return spy.mock.calls[0]![0].reasoningEffort;
    };
    expect(await run({}, 'low')).toBe('low');
    expect(await run({ reasoning_effort: 'high' }, 'low')).toBe('high');
    expect(await run({})).toBeUndefined();
  });
  it('fast asks OpenRouter for the throughput-sorted provider unless the config sets a sort', async () => {
    const run = async (cfg: Record<string, unknown>, fast?: true) => {
      const spy = vi.fn<Transport>(() => ok({ answer: 'a' }));
      const c = createModelClient({ model: { ...model, ...cfg }, budgetUsd: 5, secrets: [], transport: spy });
      await c.generate({ purpose: 'p', system: 's', payload: {}, schema, ...(fast ? { fast } : {}) });
      return spy.mock.calls[0]![0].extraBody;
    };
    const or = { base_url: 'https://openrouter.ai/api/v1' };
    expect((await run(or, true))?.provider).toEqual({ require_parameters: true, sort: 'throughput' });
    expect((await run({ ...or, extra_body: { provider: { sort: 'price' } } }, true))?.provider).toMatchObject({ sort: 'price' });
    expect((await run({}, true))).not.toHaveProperty('provider');
    expect((await run(or))?.provider).toEqual({ require_parameters: true });
  });
  it('an empty answer text is reported as an empty answer', async () => {
    const t: Transport = () => Promise.resolve({ text: '', inputTokens: 1, outputTokens: 1, stop: 'end_turn' });
    const c = createModelClient({ model, budgetUsd: 5, secrets: [], transport: t });
    const p = c.generate({ purpose: 'p', system: 's', payload: {}, schema });
    await expect(p).rejects.toBeInstanceOf(ModelOutputError);
    await expect(p).rejects.toThrow(/пустой ответ/);
  });
  it('маскирует payload перед транспортом и сериализует с отступом 2', async () => {
    const spy = vi.fn<Transport>(() => ok({ answer: 'a' }));
    const c = createModelClient({ model, budgetUsd: 5, secrets: ['hunter2'], transport: spy });
    await c.generate({ purpose: 'p', system: 'S', payload: { note: 'pw hunter2', session: 'abc' }, schema });
    const body = spy.mock.calls[0]![0];
    expect(body.user).not.toContain('hunter2');
    expect(body.user).not.toContain('abc');
    expect(body.user).toBe(JSON.stringify({ note: 'pw ***', session: '***' }, null, 2));
    expect(body).toMatchObject({ model: 'test-model', structured: 'json_schema', maxTokens: 16000, system: 'S', baseUrl: 'https://llm.example/v1' });
  });
  it('refusal -> ModelRefusalError с категорией', async () => {
    const t: Transport = () => Promise.resolve({ value: null, inputTokens: 1, outputTokens: 1, stop: 'refusal', refusalCategory: 'cyber' });
    const c = createModelClient({ model, budgetUsd: 5, secrets: [], transport: t });
    const p = c.generate({ purpose: 'p', system: 's', payload: {}, schema });
    await expect(p).rejects.toBeInstanceOf(ModelRefusalError);
    await expect(p).rejects.toThrow(/cyber/);
  });
  it('max_tokens и невалидное значение -> ModelOutputError', async () => {
    const t1: Transport = () => Promise.resolve({ value: null, inputTokens: 1, outputTokens: 1, stop: 'max_tokens' });
    await expect(createModelClient({ model, budgetUsd: 5, secrets: [], transport: t1 }).generate({ purpose: 'p', system: 's', payload: {}, schema })).rejects.toBeInstanceOf(ModelOutputError);
    const c = createModelClient({ model, budgetUsd: 5, secrets: [], transport: () => ok({ wrong: 1 }) });
    await expect(c.generate({ purpose: 'p', system: 's', payload: {}, schema })).rejects.toBeInstanceOf(ModelOutputError);
  });
  it('бюджет: второй вызов после исчерпания -> ModelBudgetError', async () => {
    const c = createModelClient({ model, budgetUsd: 0.001, secrets: [], transport: () => ok({ answer: 'a' }, 1000, 1000) });
    await c.generate({ purpose: 'p', system: 's', payload: {}, schema });
    expect(c.spentUsd).toBeCloseTo(0.024, 6);
    await expect(c.generate({ purpose: 'p', system: 's', payload: {}, schema })).rejects.toBeInstanceOf(ModelBudgetError);
  });
  it('chargeUsd adds to spent USD only: no tokens, never throws, even past the budget', () => {
    const c = createModelClient({ model, budgetUsd: 0.5, budgetTokens: 100, secrets: [], transport: () => ok({ answer: 'a' }) });
    expect(() => c.chargeUsd!(0.7)).not.toThrow();
    expect(c.spentUsd).toBeCloseTo(0.7);
    expect(c.spentTokens).toBe(0);
    expect(c.costKnown).toBe(true);
    // USD is shared: the next generate sees the spend
    expect(c.exhausted()).toBe(true);
  });
  it('нет модели или base_url -> ModelConfigError (наследник ModelAuthError)', () => {
    const saved = { u: process.env.GREENPROOF_LLM_BASE_URL, m: process.env.GREENPROOF_LLM_MODEL };
    delete process.env.GREENPROOF_LLM_BASE_URL; delete process.env.GREENPROOF_LLM_MODEL;
    try {
      const bad = { api_key_env: 'K', structured: 'json_schema' as const };
      expect(() => createModelClient({ model: bad, budgetUsd: 1, secrets: [] })).toThrow(ModelConfigError);
      expect(() => createModelClient({ model: bad, budgetUsd: 1, secrets: [] })).toThrow(/Не указана модель: задайте explore\.model\.id и explore\.model\.base_url/);
      expect(() => createModelClient({ model: { ...bad, id: 'm' }, budgetUsd: 1, secrets: [] })).toThrow(ModelAuthError);
      process.env.GREENPROOF_LLM_BASE_URL = 'https://x.example/v1'; process.env.GREENPROOF_LLM_MODEL = 'm';
      expect(() => createModelClient({ model: bad, budgetUsd: 1, secrets: [] })).not.toThrow();
    } finally {
      for (const [k, v] of [['GREENPROOF_LLM_BASE_URL', saved.u], ['GREENPROOF_LLM_MODEL', saved.m]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
  it('лимит токенов действует без цены; бюджет $ — только при известной стоимости', async () => {
    const noPrice = { ...model, price: undefined };
    const c = createModelClient({ model: noPrice, budgetUsd: 0.000001, budgetTokens: 100, secrets: [], transport: () => ok({ answer: 'a' }, 60, 60) });
    await c.generate({ purpose: 'p', system: 's', payload: {}, schema });
    expect(c.costKnown).toBe(false);
    expect(c.spentTokens).toBe(120);
    await expect(c.generate({ purpose: 'p', system: 's', payload: {}, schema })).rejects.toThrow(/Лимит токенов/);
  });
  it('replay читает кассету; нет файла -> ошибка с путём', async () => {
    process.env.GREENPROOF_MODEL_MODE = 'replay';
    process.env.GREENPROOF_MODEL_CASSETTE = dir;
    const t = vi.fn<Transport>(() => ok({ answer: 'live' }));
    await writeFile(join(dir, 'p.json'), JSON.stringify({ promptHash: 'x', value: { answer: 'cass' }, inputTokens: 100, outputTokens: 50 }));
    const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const c = createModelClient({ model, budgetUsd: 5, secrets: [], transport: t });
    expect(await c.generate({ purpose: 'p', system: 's', payload: {}, schema })).toEqual({ answer: 'cass' });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(t).not.toHaveBeenCalled();
    expect(c.spentUsd).toBeGreaterThan(0);
    await expect(c.generate({ purpose: 'missing', system: 's', payload: {}, schema })).rejects.toThrow(/нет записи кассеты .*missing\.json/);
  });
  it('record пишет кассету, replay потом её читает без предупреждения', async () => {
    process.env.GREENPROOF_MODEL_MODE = 'record';
    process.env.GREENPROOF_MODEL_CASSETTE = dir;
    const rec = createModelClient({ model, budgetUsd: 5, secrets: [], transport: () => ok({ answer: 'rec' }, 7, 3) });
    await rec.generate({ purpose: 'q', system: 's', payload: { a: 1 }, schema });
    const file = JSON.parse(await readFile(join(dir, 'q.json'), 'utf8'));
    expect(file).toMatchObject({ value: { answer: 'rec' }, inputTokens: 7, outputTokens: 3 });
    expect(file.promptHash).toMatch(/^[0-9a-f]{64}$/);
    process.env.GREENPROOF_MODEL_MODE = 'replay';
    const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const rep = createModelClient({ model, budgetUsd: 5, secrets: [], transport: () => { throw new Error('no'); } });
    expect(await rep.generate({ purpose: 'q', system: 's', payload: { a: 1 }, schema })).toEqual({ answer: 'rec' });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('боевой транспорт (подменённый client)', () => {
  const resp = (over: Record<string, unknown> = {}, usage: Record<string, unknown> = {}) => ({
    choices: [{ finish_reason: 'stop', message: { content: '{"answer":"x"}', refusal: null }, ...over }],
    usage: { prompt_tokens: 1000, completion_tokens: 1000, ...usage },
  });
  const mk = (fn: () => unknown, m: Record<string, unknown> = {}) => {
    const create = vi.fn(async (..._a: unknown[]) => fn());
    const client = { chat: { completions: { create } } };
    return { create, c: createModelClient({ model: { ...model, ...m } as any, budgetUsd: 5, secrets: [], transport: createOpenAITransport(client) }) };
  };
  const args = (create: ReturnType<typeof vi.fn>) => (create.mock.calls[0] as unknown[])[0] as Record<string, any>;
  const gen = (c: ReturnType<typeof mk>['c']) => c.generate({ purpose: 'p', system: 's', payload: {}, schema });

  it('json_schema: response_format strict, сообщения, max_completion_tokens; цена по price', async () => {
    const { create, c } = mk(() => resp());
    expect(await gen(c)).toEqual({ answer: 'x' });
    const a = args(create);
    expect(a.model).toBe('test-model');
    expect(a.messages.map((m: any) => m.role)).toEqual(['system', 'user']);
    expect(a.max_tokens).toBe(16000);
    expect(a.max_completion_tokens).toBeUndefined();
    expect(a.response_format.json_schema.name).toBe('response');
    expect(a.reasoning_effort).toBeUndefined();
    expect(a.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'response', strict: true } });
    expect(c.spentUsd).toBeCloseTo(0.024, 6);
    expect(c.spentTokens).toBe(2000);
  });
  it('length без текста ответа -> сообщение, что лимит ушёл на рассуждения; с текстом -> просто обрезан', async () => {
    const empty = gen(mk(() => resp({ finish_reason: 'length', message: { content: '', refusal: null } })).c);
    await expect(empty).rejects.toBeInstanceOf(ModelOutputError);
    await expect(empty).rejects.toThrow(/16000\): весь лимит ушёл на рассуждения/);
    const partial = gen(mk(() => resp({ finish_reason: 'length', message: { content: '{"answer":', refusal: null } })).c);
    await expect(partial).rejects.toThrow(/^Ответ модели обрезан по лимиту токенов$/);
  });
  it('max_output_tokens перекрывает и умолчание, и maxTokens запроса; сообщение об обрезке показывает действующее значение', async () => {
    const a = mk(() => resp(), { max_output_tokens: 8000 });
    await a.c.generate({ purpose: 'p', system: 's', payload: {}, schema, maxTokens: 48000 });
    expect(args(a.create).max_tokens).toBe(8000);
    const b = mk(() => resp());
    await b.c.generate({ purpose: 'p', system: 's', payload: {}, schema, maxTokens: 48000 });
    expect(args(b.create).max_tokens).toBe(48000);
    const t = mk(() => resp({ finish_reason: 'length', message: { content: '', refusal: null } }), { max_output_tokens: 8000 });
    await expect(t.c.generate({ purpose: 'p', system: 's', payload: {}, schema, maxTokens: 48000 })).rejects.toThrow(/\(8000\): весь лимит/);
  });
  it('reasoning_effort передаётся, если задан', async () => {
    const { create, c } = mk(() => resp(), { reasoning_effort: 'low' });
    await gen(c);
    expect(args(create).reasoning_effort).toBe('low');
  });
  it('usage.cost берётся приоритетнее price; без price и cost стоимость неизвестна', async () => {
    const a = mk(() => resp({}, { cost: 0.5 }));
    await gen(a.c);
    expect(a.c.spentUsd).toBe(0.5);
    expect(a.c.costKnown).toBe(true);
    const b = mk(() => resp(), { price: undefined });
    await gen(b.c);
    expect(b.c.spentUsd).toBe(0);
    expect(b.c.costKnown).toBe(false);
  });
  it('схема в системном промпте во всех режимах; json_schema тоже', async () => {
    const { create, c } = mk(() => resp());
    await gen(c);
    expect(args(create).messages[0].content).toContain('"answer"');
  });
  it('JSON с обёрткой ``` разбирается в любом режиме', async () => {
    const { c } = mk(() => resp({ message: { content: '```json\n{"answer":"w"}\n```' } }));
    expect(await gen(c)).toEqual({ answer: 'w' });
  });
  it('OpenRouter: provider/usage по умолчанию, extra_body перекрывает; api.openai.com -> max_completion_tokens; max_tokens_param', async () => {
    const or = mk(() => resp(), { base_url: 'https://openrouter.ai/api/v1' });
    await gen(or.c);
    expect(args(or.create)).toMatchObject({ provider: { require_parameters: true }, usage: { include: true }, max_tokens: 16000 });
    const ov = mk(() => resp(), { base_url: 'https://openrouter.ai/api/v1', extra_body: { provider: { order: ['x'] } } });
    await gen(ov.c);
    expect(args(ov.create).provider).toEqual({ order: ['x'] });
    expect(args(ov.create).usage).toEqual({ include: true });
    const oa = mk(() => resp(), { base_url: 'https://api.openai.com/v1' });
    await gen(oa.c);
    expect(args(oa.create).max_completion_tokens).toBe(16000);
    expect(args(oa.create).max_tokens).toBeUndefined();
    const ex = mk(() => resp(), { base_url: 'https://api.openai.com/v1', max_tokens_param: 'max_tokens' });
    await gen(ex.c);
    expect(args(ex.create).max_tokens).toBe(16000);
    expect(args(ex.create).max_completion_tokens).toBeUndefined();
    const plain = mk(() => resp());
    await gen(plain.c);
    expect(args(plain.create).provider).toBeUndefined();
  });
  it('стоимость неизвестна при явном budgetUsd -> warnings', async () => {
    const t: Transport = () => ok({ answer: 'a' });
    const c = createModelClient({ model: { ...model, price: undefined }, budgetUsd: 5, budgetUsdExplicit: true, secrets: [], transport: t });
    await c.generate({ purpose: 'p', system: 's', payload: {}, schema });
    expect(c.warnings).toHaveLength(1);
    expect(c.warnings![0]).toMatch(/model_usd/);
    const q = createModelClient({ model: { ...model, price: undefined }, budgetUsd: 5, secrets: [], transport: t });
    await q.generate({ purpose: 'p', system: 's', payload: {}, schema });
    expect(q.warnings).toHaveLength(0);
  });
  it('400/422 -> ModelConfigError; 429/500 -> ModelOutputError; текст очищен от ключа', async () => {
    process.env.GP_TEST_KEY = 'sk-abc123';
    try {
      const e400 = new OpenAI.BadRequestError(400, { message: 'bad sk-abc123' }, 'bad sk-abc123', new Headers());
      const err = await gen(mk(() => { throw e400; }, { api_key_env: 'GP_TEST_KEY' }).c).catch((x) => x);
      expect(err).toBeInstanceOf(ModelConfigError);
      expect(err.message).toMatch(/провайдер отклонил запрос: .*\(проверьте structured \/ max_tokens_param \/ reasoning_effort\)/);
      expect(err.message).not.toContain('sk-abc123');
      const e422 = new OpenAI.UnprocessableEntityError(422, { message: 'x' }, 'x', new Headers());
      expect(await gen(mk(() => { throw e422; }).c).catch((x) => x)).toBeInstanceOf(ModelConfigError);
      const e429 = new OpenAI.RateLimitError(429, { message: 'slow down' }, 'slow down', new Headers());
      const r = await gen(mk(() => { throw e429; }).c).catch((x) => x);
      expect(r).toBeInstanceOf(ModelOutputError);
      expect(r.message).toMatch(/slow down/);
      const e500 = new OpenAI.InternalServerError(500, { message: 'boom' }, 'boom', new Headers());
      expect(await gen(mk(() => { throw e500; }).c).catch((x) => x)).toBeInstanceOf(ModelOutputError);
    } finally { delete process.env.GP_TEST_KEY; }
  });
  it('ответ без choices / с error / finish_reason error -> ModelOutputError с текстом провайдера', async () => {
    const a = await gen(mk(() => ({ error: { message: 'upstream down' } })).c).catch((x) => x);
    expect(a).toBeInstanceOf(ModelOutputError);
    expect(a.message).toMatch(/upstream down/);
    await expect(gen(mk(() => ({ choices: [], usage: {} })).c)).rejects.toBeInstanceOf(ModelOutputError);
    await expect(gen(mk(() => resp({ finish_reason: 'error', error: { message: 'mid-stream' } })).c)).rejects.toThrow(/mid-stream/);
  });
  it('словарь (z.record) в json_schema -> ModelConfigError', async () => {
    const { c } = mk(() => resp());
    await expect(c.generate({ purpose: 'p', system: 's', payload: {}, schema: z.object({ m: z.record(z.string(), z.string()) }) })).rejects.toBeInstanceOf(ModelConfigError);
  });
  it('клиент SDK создаётся с явным baseURL без утечки OPENAI_* из env', async () => {
    const saved = { o: process.env.OPENAI_ORG_ID, p: process.env.OPENAI_PROJECT_ID, b: process.env.OPENAI_BASE_URL };
    process.env.OPENAI_ORG_ID = 'org-leak'; process.env.OPENAI_PROJECT_ID = 'proj-leak'; process.env.OPENAI_BASE_URL = 'https://leak.example/v1';
    const fetchMock = vi.fn(async (_u: unknown, _i: unknown) => new Response(JSON.stringify(resp()), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const c = createModelClient({ model: { ...model, headers: { 'X-Title': 'gp' } }, budgetUsd: 5, secrets: [], transport: createOpenAITransport() });
      await gen(c);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(String(url)).toMatch(/^https:\/\/llm\.example\/v1\/chat\/completions/);
      const h = new Headers((init as RequestInit).headers);
      expect(h.get('openai-organization')).toBeNull();
      expect(h.get('openai-project')).toBeNull();
      expect(h.get('x-title')).toBe('gp');
    } finally {
      vi.unstubAllGlobals();
      for (const [k, v] of [['OPENAI_ORG_ID', saved.o], ['OPENAI_PROJECT_ID', saved.p], ['OPENAI_BASE_URL', saved.b]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
  it('stripOptionalNulls: $ref и anyOf', () => {
    const sch = z.toJSONSchema(z.object({ x: z.union([z.object({ a: z.string(), b: z.string().optional() }), z.array(z.string())]) }));
    expect(stripOptionalNulls({ x: { a: '1', b: null } }, sch)).toEqual({ x: { a: '1' } });
    const ref = { $defs: { D: { type: 'object', properties: { a: {}, b: {} }, required: ['a'] } }, type: 'object', properties: { d: { $ref: '#/$defs/D' } }, required: ['d'] };
    expect(stripOptionalNulls({ d: { a: 1, b: null } }, ref)).toEqual({ d: { a: 1 } });
  });
  it('json_object: схема в системном промпте', async () => {
    const { create, c } = mk(() => resp(), { structured: 'json_object' });
    await gen(c);
    const a = args(create);
    expect(a.response_format).toEqual({ type: 'json_object' });
    expect(a.messages[0].content).toContain('"answer"');
  });
  it('prompt: без response_format, JSON вырезается из ``` блока и из текста', async () => {
    const t1 = mk(() => resp({ message: { content: 'Вот:\n```json\n{"answer":"f"}\n```' } }), { structured: 'prompt' });
    expect(await gen(t1.c)).toEqual({ answer: 'f' });
    expect(args(t1.create).response_format).toBeUndefined();
    expect(args(t1.create).messages[0].content).toContain('"answer"');
    const t2 = mk(() => resp({ message: { content: 'ответ {"answer":"g"} готово' } }), { structured: 'prompt' });
    expect(await gen(t2.c)).toEqual({ answer: 'g' });
    expect(extractJson('{"a":1}')).toBe('{"a":1}');
  });
  it('необязательные поля приходят null и убираются перед zod', async () => {
    const { c } = mk(() => resp({ message: { content: '{"a":"x","b":null}' } }));
    expect(await c.generate({ purpose: 'p', system: 's', payload: {}, schema: z.object({ a: z.string(), b: z.string().optional() }) })).toEqual({ a: 'x' });
  });
  it('length -> обрезан; content_filter и refusal -> ModelRefusalError; не JSON и неверная схема -> ModelOutputError', async () => {
    await expect(gen(mk(() => resp({ finish_reason: 'length' })).c)).rejects.toThrow(/обрезан/);
    await expect(gen(mk(() => resp({ finish_reason: 'content_filter' })).c)).rejects.toBeInstanceOf(ModelRefusalError);
    const r = mk(() => resp({ message: { content: null, refusal: 'нельзя' } }));
    await expect(gen(r.c)).rejects.toThrow(/нельзя/);
    expect(r.c.spentUsd).toBeGreaterThan(0);
    await expect(gen(mk(() => resp({ message: { content: 'не json' } })).c)).rejects.toBeInstanceOf(ModelOutputError);
    await expect(gen(mk(() => resp({ message: { content: '{"zzz":1}' } })).c)).rejects.toBeInstanceOf(ModelOutputError);
  });
  it('401 -> ModelAuthError с именем переменной, cause сохранён', async () => {
    const e = new OpenAI.AuthenticationError(401, { message: 'bad key' }, 'bad key', new Headers());
    const err = await gen(mk(() => { throw e; }, { api_key_env: 'MY_KEY' }).c).catch((x) => x);
    expect(err).toBeInstanceOf(ModelAuthError);
    expect(err.message).toBe('Нет доступа к модели: задайте переменную MY_KEY');
    expect(err.cause).toBe(e);
  });
  it('403 и 404 -> ModelAuthError с id модели и текстом провайдера', async () => {
    for (const E of [OpenAI.PermissionDeniedError, OpenAI.NotFoundError] as const) {
      const status = E === OpenAI.PermissionDeniedError ? 403 : 404;
      const e = new (E as any)(status, { message: 'nope' }, 'nope', new Headers());
      const err = await gen(mk(() => { throw e; }).c).catch((x) => x);
      expect(err).toBeInstanceOf(ModelAuthError);
      expect(err.message).toMatch(/Нет доступа к модели test-model: .*nope/);
      expect(err.cause).toBe(e);
    }
  });
  it('404 OpenRouter «No endpoints … requested parameters» -> подсказка про structured: json_object', async () => {
    const msg = 'No endpoints found that can handle the requested parameters.';
    const e = new (OpenAI.NotFoundError as any)(404, { message: msg }, msg, new Headers());
    const err = await gen(mk(() => { throw e; }).c).catch((x) => x);
    expect(err).toBeInstanceOf(ModelAuthError);
    expect(err.message).toMatch(/GREENPROOF_LLM_STRUCTURED=json_object/);
    const plain = new (OpenAI.NotFoundError as any)(404, { message: 'nope' }, 'nope', new Headers());
    expect((await gen(mk(() => { throw plain; }).c).catch((x) => x)).message).not.toMatch(/json_object/);
  });
  it('соединение -> ModelOutputError с адресом без учётных данных; ключ не попадает в текст', async () => {
    process.env.GP_TEST_KEY = 'sk-super-secret';
    try {
      const e = new OpenAI.APIConnectionError({ message: 'connect failed sk-super-secret' });
      const { c } = mk(() => { throw e; }, { base_url: 'https://user:pw@llm.example/v1', api_key_env: 'GP_TEST_KEY' });
      const err = await gen(c).catch((x) => x);
      expect(err).toBeInstanceOf(ModelOutputError);
      expect(err.message).toContain('llm.example');
      expect(err.message).not.toContain('sk-super-secret');
      expect(err.message).not.toContain('pw@');
      expect(err.cause).toBe(e);
    } finally { delete process.env.GP_TEST_KEY; }
  });
  it('заголовки уходят в клиента; ключ не попадает в запрос и кассету', async () => {
    process.env.GP_TEST_KEY = 'sk-super-secret';
    process.env.GREENPROOF_MODEL_MODE = 'record';
    process.env.GREENPROOF_MODEL_CASSETTE = dir;
    try {
      const { create, c } = mk(() => resp(), { headers: { 'HTTP-Referer': 'https://app.example', 'X-Title': 'greenproof' }, api_key_env: 'GP_TEST_KEY' });
      await gen(c);
      expect((create.mock.calls[0] as unknown[])[1]).toEqual({ headers: { 'HTTP-Referer': 'https://app.example', 'X-Title': 'greenproof' } });
      expect(JSON.stringify(create.mock.calls[0])).not.toContain('sk-super-secret');
      expect(await readFile(join(dir, 'p.json'), 'utf8')).not.toContain('sk-super-secret');
    } finally { delete process.env.GP_TEST_KEY; }
  });
  it('record сохраняет costUsd в кассете', async () => {
    process.env.GREENPROOF_MODEL_MODE = 'record';
    process.env.GREENPROOF_MODEL_CASSETTE = dir;
    await gen(mk(() => resp({}, { cost: 0.25 })).c);
    expect(JSON.parse(await readFile(join(dir, 'p.json'), 'utf8')).costUsd).toBe(0.25);
  });
});

describe('toStrictSchema', () => {
  it('additionalProperties:false, все свойства в required, необязательные nullable, без unsupported-ключей', () => {
    const sch = z.object({
      name: z.string().min(1).max(5).regex(/x/),
      tags: z.array(z.object({ k: z.string(), v: z.number().int().min(0).optional() })).max(15),
      url: z.string().url().optional(),
    });
    const out = toStrictSchema(z.toJSONSchema(sch)) as any;
    const text = JSON.stringify(out);
    for (const bad of ['maxItems', 'minLength', 'maxLength', 'pattern', 'format', 'minimum', '$schema']) expect(text).not.toContain(`"${bad}"`);
    expect(out.additionalProperties).toBe(false);
    expect(out.required).toEqual(['name', 'tags', 'url']);
    expect(out.properties.url.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);
    const item = out.properties.tags.items;
    expect(item.additionalProperties).toBe(false);
    expect(item.required).toEqual(['k', 'v']);
    expect(item.properties.v.anyOf[1]).toEqual({ type: 'null' });
  });
});

describe('кассета и режим', () => {
  it('неизвестный GREENPROOF_MODEL_MODE -> ошибка без вызова', async () => {
    process.env.GREENPROOF_MODEL_MODE = 'live';
    const t = vi.fn<Transport>(() => ok({ answer: 'a' }));
    const bad = { api_key_env: 'K', structured: 'json_schema' as const };
    expect(() => createModelClient({ model: bad, budgetUsd: 5, secrets: [], transport: t })).toThrow(/GREENPROOF_MODEL_MODE/);
    expect(t).not.toHaveBeenCalled();
  });
  it('повреждённая кассета -> ModelOutputError', async () => {
    process.env.GREENPROOF_MODEL_MODE = 'replay';
    process.env.GREENPROOF_MODEL_CASSETTE = dir;
    await writeFile(join(dir, 'p.json'), JSON.stringify({ promptHash: 1 }));
    await expect(createModelClient({ model, budgetUsd: 5, secrets: [], transport: () => ok({}) }).generate({ purpose: 'p', system: 's', payload: {}, schema })).rejects.toThrow(/кассета повреждена: .*p\.json/);
  });
});
