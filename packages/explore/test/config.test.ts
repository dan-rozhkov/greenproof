import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '@greenproof/engine';
import { loadExploreConfig } from '../src/config.js';

describe('loadExploreConfig', () => {
  it('defaults', () => {
    const c = loadExploreConfig({ areas: { billing: { entry: '/billing' } } });
    expect(c.forbid).toEqual([]);
    expect(c.budget).toEqual({ model_usd: 5, browser_minutes: 30, stories: 120 });
    expect(c.model).toEqual({ id: 'claude-opus-5-5', effort: 'high' });
    expect(c.login).toBeUndefined();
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
      model: { id: 'claude-sonnet-5-5', effort: 'low' },
    });
    expect(c.budget).toEqual({ model_usd: 1, browser_minutes: 30, stories: 120 });
    expect(c.model).toEqual({ id: 'claude-sonnet-5-5', effort: 'low' });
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
