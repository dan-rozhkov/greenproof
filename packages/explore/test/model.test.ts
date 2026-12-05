import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import OpenAI from 'openai';
import { z } from 'zod';
import {
  createModelClient, createOpenAITransport, toStrictSchema, extractJson, ModelAuthError, ModelBudgetError, ModelConfigError, ModelOutputError, ModelRefusalError, type Transport,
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
  const mk = (fn: () => unknown, m: Partial<typeof model> & Record<string, unknown> = {}) => {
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
    expect(a.max_completion_tokens).toBe(16000);
    expect(a.reasoning_effort).toBeUndefined();
    expect(a.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'p', strict: true } });
    expect(c.spentUsd).toBeCloseTo(0.024, 6);
    expect(c.spentTokens).toBe(2000);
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
    await expect(createModelClient({ model, budgetUsd: 5, secrets: [], transport: t }).generate({ purpose: 'p', system: 's', payload: {}, schema })).rejects.toThrow(/GREENPROOF_MODEL_MODE/);
    expect(t).not.toHaveBeenCalled();
  });
  it('повреждённая кассета -> ModelOutputError', async () => {
    process.env.GREENPROOF_MODEL_MODE = 'replay';
    process.env.GREENPROOF_MODEL_CASSETTE = dir;
    await writeFile(join(dir, 'p.json'), JSON.stringify({ promptHash: 1 }));
    await expect(createModelClient({ model, budgetUsd: 5, secrets: [], transport: () => ok({}) }).generate({ purpose: 'p', system: 's', payload: {}, schema })).rejects.toThrow(/кассета повреждена: .*p\.json/);
  });
});
