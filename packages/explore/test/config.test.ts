import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '@greenproof/engine';
import { loadExploreConfig } from '../src/config.js';

describe('loadExploreConfig', () => {
  it('reset: без explore.reset берётся run.reset, явный сильнее', () => {
    const raw = { areas: { a: { entry: '/a' } } };
    expect(loadExploreConfig(raw, { reset: 'npm run db:reset' }).reset).toBe('npm run db:reset');
    expect(loadExploreConfig({ ...raw, reset: 'own' }, { reset: 'npm run db:reset' }).reset).toBe('own');
    expect(loadExploreConfig(raw).reset).toBeUndefined();
  });

  it('repo: optional path, empty string rejected', () => {
    const raw = { areas: { a: { entry: '/a' } } };
    expect(loadExploreConfig(raw).repo).toBeUndefined();
    expect(loadExploreConfig({ ...raw, repo: '../app' }).repo).toBe('../app');
    expect(() => loadExploreConfig({ ...raw, repo: '' })).toThrow();
  });

  it('code: defaults, partial override, strict', () => {
    const raw = { areas: { a: { entry: '/a' } } };
    expect(loadExploreConfig(raw).code).toEqual({ reader: 'agent', max_minutes: 8, max_tool_calls: 250, wait_seconds: 240, max_usd: 0.3, max_tokens: 5_000_000 });
    expect(loadExploreConfig({ ...raw, code: { reader: 'off' } }).code).toEqual({ reader: 'off', max_minutes: 8, max_tool_calls: 250, wait_seconds: 240, max_usd: 0.3, max_tokens: 5_000_000 });
    expect(loadExploreConfig({ ...raw, code: { max_usd: 1, max_tokens: 100 } }).code).toMatchObject({ max_usd: 1, max_tokens: 100 });
    expect(() => loadExploreConfig({ ...raw, code: { max_usd: 0 } })).toThrow(/code\.max_usd/);
    expect(() => loadExploreConfig({ ...raw, code: { reader: 'x' } })).toThrow(/code\.reader/);
    expect(() => loadExploreConfig({ ...raw, code: { nope: 1 } })).toThrow(/code/);
  });

  it('defaults', () => {
    const c = loadExploreConfig({ areas: { billing: { entry: '/billing' } } });
    expect(c.forbid).toEqual([]);
    expect(c.budget).toEqual({ model_usd: 5, model_tokens: 300000, browser_minutes: 30, stories: 120 });
    expect(c.model).toEqual({ api_key_env: 'GREENPROOF_LLM_API_KEY', structured: 'json_schema', base_url: undefined, id: undefined });
    expect(c.login).toBeUndefined();
  });

  it('stories: по умолчанию agent, model принимается, прочее — ошибка с путём', () => {
    const raw = { areas: { a: { entry: '/a' } } };
    expect(loadExploreConfig(raw).stories).toBe('agent');
    expect(loadExploreConfig({ ...raw, stories: 'model' }).stories).toBe('model');
    expect(() => loadExploreConfig({ ...raw, stories: 'bogus' })).toThrow(/Некорректный блок explore: stories/);
  });

  it('rejects unknown area key with path', () => {
    expect(() => loadExploreConfig({ areas: { billing: { entry: '/billing', foo: 1 } } })).toThrow(
      /Некорректный блок explore: .*areas\.billing/,
    );
  });

  it('требует хотя бы одну область и путь entry', () => {
    expect(() => loadExploreConfig({ areas: {} })).toThrow(/areas/);
    expect(() => loadExploreConfig({ areas: { a: { entry: 'billing' } } })).toThrow(/areas\.a\.entry/);
  });

  it('forbid: role/name и path/method', () => {
    const c = loadExploreConfig({
      areas: { a: { entry: '/a' } },
      forbid: [{ role: 'button', name: '/удалить/i' }, { path: '/api/payments/**', method: 'POST' }],
    });
    expect(c.forbid).toHaveLength(2);
    expect(() => loadExploreConfig({ areas: { a: { entry: '/a' } }, forbid: [{ role: 'button' }] })).toThrow(/forbid/);
  });

  it('login accepts storage_state or form, not both', () => {
    const area = { areas: { a: { entry: '/a' } } };
    expect(loadExploreConfig({ ...area, login: { storage_state: 'auth.json', storage_state_command: 'node x.mjs' } }).login).toEqual({
      storage_state: 'auth.json',
      storage_state_command: 'node x.mjs',
    });
    expect(loadExploreConfig({ ...area, login: { form: { url: '/login', user: 'u', password: 'p' } } }).login).toBeDefined();
    expect(() =>
      loadExploreConfig({ ...area, login: { storage_state: 'a.json', form: { url: '/login', user: 'u', password: 'p' } } }),
    ).toThrow(/Некорректный блок explore: .*login/);
    expect(() => loadExploreConfig({ ...area, login: {} })).toThrow(/login/);
  });

  it('budget и model переопределяются', () => {
    const c = loadExploreConfig({
      areas: { a: { entry: '/a' } },
      budget: { model_usd: 1 },
      model: { id: 'm1', base_url: 'https://openrouter.ai/api/v1', reasoning_effort: 'low', structured: 'json_object', price: { input: 1, output: 2 }, headers: { 'X-Title': 'gp' } },
    });
    expect(c.budget).toEqual({ model_usd: 1, model_tokens: 300000, browser_minutes: 30, stories: 120 });
    expect(c.model).toMatchObject({ id: 'm1', base_url: 'https://openrouter.ai/api/v1', reasoning_effort: 'low', structured: 'json_object', price: { input: 1, output: 2 }, headers: { 'X-Title': 'gp' } });
  });

  it('structured по умолчанию из GREENPROOF_LLM_STRUCTURED; конфиг важнее; без обоих json_schema; иное значение -> ошибка', () => {
    const saved = process.env.GREENPROOF_LLM_STRUCTURED;
    try {
      delete process.env.GREENPROOF_LLM_STRUCTURED;
      expect(loadExploreConfig({ areas: { a: { entry: '/a' } } }).model.structured).toBe('json_schema');
      process.env.GREENPROOF_LLM_STRUCTURED = 'json_object';
      expect(loadExploreConfig({ areas: { a: { entry: '/a' } } }).model.structured).toBe('json_object');
      expect(loadExploreConfig({ areas: { a: { entry: '/a' } }, model: { structured: 'prompt' } }).model.structured).toBe('prompt');
      process.env.GREENPROOF_LLM_STRUCTURED = 'xml';
      expect(() => loadExploreConfig({ areas: { a: { entry: '/a' } } })).toThrow(/GREENPROOF_LLM_STRUCTURED/);
    } finally {
      if (saved === undefined) delete process.env.GREENPROOF_LLM_STRUCTURED; else process.env.GREENPROOF_LLM_STRUCTURED = saved;
    }
  });

  it('reasoning_effort по умолчанию из GREENPROOF_LLM_REASONING_EFFORT; конфиг важнее; иное значение -> ошибка model', () => {
    const saved = process.env.GREENPROOF_LLM_REASONING_EFFORT;
    try {
      process.env.GREENPROOF_LLM_REASONING_EFFORT = 'low';
      expect(loadExploreConfig({ areas: { a: { entry: '/a' } } }).model.reasoning_effort).toBe('low');
      expect(loadExploreConfig({ areas: { a: { entry: '/a' } }, model: { reasoning_effort: 'high' } }).model.reasoning_effort).toBe('high');
      process.env.GREENPROOF_LLM_REASONING_EFFORT = 'max';
      expect(() => loadExploreConfig({ areas: { a: { entry: '/a' } } })).toThrow(/GREENPROOF_LLM_REASONING_EFFORT/);
      delete process.env.GREENPROOF_LLM_REASONING_EFFORT;
      expect(loadExploreConfig({ areas: { a: { entry: '/a' } } }).model.reasoning_effort).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.GREENPROOF_LLM_REASONING_EFFORT; else process.env.GREENPROOF_LLM_REASONING_EFFORT = saved;
    }
  });

  it('max_output_tokens: из конфига или GREENPROOF_LLM_MAX_OUTPUT_TOKENS; конфиг важнее; мусор -> ошибка', () => {
    const saved = process.env.GREENPROOF_LLM_MAX_OUTPUT_TOKENS;
    const a = { areas: { a: { entry: '/a' } } };
    try {
      delete process.env.GREENPROOF_LLM_MAX_OUTPUT_TOKENS;
      expect(loadExploreConfig(a).model.max_output_tokens).toBeUndefined();
      expect(loadExploreConfig({ ...a, model: { max_output_tokens: 4000 } }).model.max_output_tokens).toBe(4000);
      expect(() => loadExploreConfig({ ...a, model: { max_output_tokens: 0 } })).toThrow(/model/);
      process.env.GREENPROOF_LLM_MAX_OUTPUT_TOKENS = '16384';
      expect(loadExploreConfig(a).model.max_output_tokens).toBe(16384);
      expect(loadExploreConfig({ ...a, model: { max_output_tokens: 4000 } }).model.max_output_tokens).toBe(4000);
      for (const bad of ['abc', '0', '-5', '1.5']) {
        process.env.GREENPROOF_LLM_MAX_OUTPUT_TOKENS = bad;
        expect(() => loadExploreConfig(a)).toThrow(/GREENPROOF_LLM_MAX_OUTPUT_TOKENS/);
      }
    } finally {
      if (saved === undefined) delete process.env.GREENPROOF_LLM_MAX_OUTPUT_TOKENS; else process.env.GREENPROOF_LLM_MAX_OUTPUT_TOKENS = saved;
    }
  });

  it('model: base_url и id по умолчанию из env; неизвестные ключи и effort xhigh отклоняются', () => {
    const saved = { u: process.env.GREENPROOF_LLM_BASE_URL, m: process.env.GREENPROOF_LLM_MODEL };
    process.env.GREENPROOF_LLM_BASE_URL = 'http://localhost:11434/v1';
    process.env.GREENPROOF_LLM_MODEL = 'llama3';
    try {
      const c = loadExploreConfig({ areas: { a: { entry: '/a' } } });
      expect(c.model).toMatchObject({ base_url: 'http://localhost:11434/v1', id: 'llama3' });
      expect(loadExploreConfig({ areas: { a: { entry: '/a' } }, model: { id: 'x' } }).model.id).toBe('x');
      expect(() => loadExploreConfig({ areas: { a: { entry: '/a' } }, model: { effort: 'high' } })).toThrow(/model/);
      expect(() => loadExploreConfig({ areas: { a: { entry: '/a' } }, model: { reasoning_effort: 'xhigh' } })).toThrow(/model/);
    } finally {
      for (const [k, v] of [['GREENPROOF_LLM_BASE_URL', saved.u], ['GREENPROOF_LLM_MODEL', saved.m]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  it('undefined/не объект → понятная ошибка', () => {
    expect(() => loadExploreConfig(undefined)).toThrow(/Некорректный блок explore/);
  });
});

describe('ревью Task 1', () => {
  it('имя области: ../ и пробелы отклоняются', () => {
    for (const k of ['../x', 'a b', '-a', 'a/b']) {
      expect(() => loadExploreConfig({ areas: { [k]: { entry: '/a' } } })).toThrow(/Некорректный блок explore/);
    }
    expect(loadExploreConfig({ areas: { 'a-b_1': { entry: '/a' } } }).areas['a-b_1']).toBeDefined();
  });

  it('forbid.name: битый регэксп → forbid.0.name', () => {
    expect(() => loadExploreConfig({ areas: { a: { entry: '/a' } }, forbid: [{ role: 'button', name: '/(/i' }] })).toThrow(/forbid\.0\.name/);
    expect(() => loadExploreConfig({ areas: { a: { entry: '/a' } }, forbid: [{ role: 'button', name: '/x/zz' }] })).toThrow(/forbid\.0\.name/);
    expect(loadExploreConfig({ areas: { a: { entry: '/a' } }, forbid: [{ role: 'button', name: '/удалить/i' }, { role: 'link', name: 'Выход' }] }).forbid).toHaveLength(2);
  });
});

describe('engine loadConfig keeps explore raw', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gp-exp-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('greenproof.yml с блоком explore грузится движком', async () => {
    await writeFile(
      join(dir, 'greenproof.yml'),
      'app:\n  base_url: http://localhost:3000\nrun:\n  command: npx playwright test\nexplore:\n  areas:\n    billing:\n      entry: /billing\n',
    );
    const c = await loadConfig(dir);
    expect(c.explore).toEqual({ areas: { billing: { entry: '/billing' } } });
    expect(loadExploreConfig(c.explore).areas.billing?.entry).toBe('/billing');
  });
});
