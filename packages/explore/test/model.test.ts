import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import {
  createModelClient, createAnthropicTransport, ModelAuthError, ModelBudgetError, ModelOutputError, ModelRefusalError, type Transport,
} from '../src/model.js';

const schema = z.object({ answer: z.string() });
const model = { id: 'claude-opus-5-5', effort: 'high' as const };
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
    expect(body).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', maxTokens: 16000, system: 'S' });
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
  it('неизвестная модель -> ошибка с перечнем', () => {
    expect(() => createModelClient({ model: { id: 'foo', effort: 'high' }, budgetUsd: 1, secrets: [] }))
      .toThrow(/нет цены для модели foo, укажите одну из .*claude-opus-5-5/);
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
  const resp = (over: Record<string, unknown> = {}) => ({
    content: [{ type: 'text', text: '{"answer":"x"}' }],
    stop_reason: 'end_turn', stop_details: null, model: 'claude-opus-5-5',
    usage: { input_tokens: 1000, output_tokens: 1000 }, ...over,
  });
  const mk = (fn: () => unknown) => {
    const create = vi.fn(async () => fn());
    const client = { beta: { messages: { create } } } as unknown as Parameters<typeof createAnthropicTransport>[0];
    return { create, c: createModelClient({ model, budgetUsd: 5, secrets: [], transport: createAnthropicTransport(client) }) };
  };
  const gen = (c: ReturnType<typeof mk>['c']) => c.generate({ purpose: 'p', system: 's', payload: {}, schema });

  it('create с betas/fallbacks и json_schema; разбор и учёт стоимости', async () => {
    const { create, c } = mk(() => resp());
    expect(await gen(c)).toEqual({ answer: 'x' });
    const arg = (create.mock.calls[0] as unknown[])[0] as Record<string, any>;
    expect(arg.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(arg.fallbacks).toBe('default');
    expect(arg.output_config.format.type).toBe('json_schema');
    expect(arg.output_config.effort).toBe('high');
    expect(c.spentUsd).toBeCloseTo(0.024, 6);
  });
  it('схема для API: без maxItems, у объектов additionalProperties:false', async () => {
    const { create, c } = mk(() => resp({ content: [{ type: 'text', text: '{"items":[{"a":"x"}]}' }] }));
    await c.generate({ purpose: 'p', system: 's', payload: {}, schema: z.object({ items: z.array(z.object({ a: z.string() })).max(15) }) });
    const arg = (create.mock.calls[0] as unknown[])[0] as Record<string, any>;
    const sch = JSON.stringify(arg.output_config.format.schema);
    expect(sch).not.toContain('"maxItems"');
    const s = arg.output_config.format.schema;
    expect(s.additionalProperties).toBe(false);
    expect(s.properties.items.items.additionalProperties).toBe(false);
  });
  it('refusal учитывает стоимость и даёт категорию', async () => {
    const { c } = mk(() => resp({ stop_reason: 'refusal', content: [], stop_details: { category: 'cyber' } }));
    await expect(gen(c)).rejects.toThrow(/cyber/);
    expect(c.spentUsd).toBeGreaterThan(0);
  });
  it('max_tokens -> обрезан; не JSON -> ModelOutputError', async () => {
    await expect(gen(mk(() => resp({ stop_reason: 'max_tokens' })).c)).rejects.toThrow(/обрезан/);
    await expect(gen(mk(() => resp({ content: [{ type: 'text', text: 'не json' }] })).c)).rejects.toBeInstanceOf(ModelOutputError);
  });
  it('цена по реально ответившей модели', async () => {
    const { c } = mk(() => resp({ model: 'claude-sonnet-5-5' }));
    await gen(c);
    expect(c.spentUsd).toBeCloseTo(0.012, 6);
  });
  it('CredentialsError / 401 -> ModelAuthError с советом про вход, cause сохранён', async () => {
    const e = new Anthropic.CredentialsError('no creds');
    const err = await gen(mk(() => { throw e; }).c).catch((x) => x);
    expect(err).toBeInstanceOf(ModelAuthError);
    expect(err.message).toMatch(/ant auth login/);
    expect(err.cause).toBe(e);
  });
  it('403 -> ModelAuthError без совета про вход, с сообщением API', async () => {
    const e = new Anthropic.PermissionDeniedError(403, { error: { message: 'no model' } }, 'no model', new Headers());
    const err = await gen(mk(() => { throw e; }).c).catch((x) => x);
    expect(err).toBeInstanceOf(ModelAuthError);
    expect(err.message).toMatch(/Нет доступа к модели claude-opus-5-5: /);
    expect(err.message).not.toMatch(/ant auth login/);
    expect(err.cause).toBe(e);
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
