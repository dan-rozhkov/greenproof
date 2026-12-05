import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseGatePolicy, parseEnvironmentFilter, resolveStandAuth } from '../src/gate/policy.js';
import { loadConfig } from '../src/config.js';

const MIN = 'app:\n  base_url: http://localhost:3000\nrun:\n  command: npx playwright test\n';

describe('parseGatePolicy', () => {
  it('без блока gate — null', () => {
    expect(parseGatePolicy(MIN)).toBeNull();
  });

  it('пустой gate — умолчания', () => {
    expect(parseGatePolicy(`${MIN}gate: {}\n`)).toEqual({
      stand: 'deployment',
      wait_minutes: 30,
      fail_on: ['harmful', 'catches_nothing'],
      min_strength: null,
    });
  });

  it('читает только gate и игнорирует остальные ключи', () => {
    const p = parseGatePolicy('totally: unknown\ngate:\n  wait_minutes: 5\n  stand: base_url\n');
    expect(p?.wait_minutes).toBe(5);
    expect(p?.stand).toBe('base_url');
  });

  it('опечатка в ключе — ошибка «Некорректный gate»', () => {
    expect(() => parseGatePolicy(`${MIN}gate:\n  fail_one: [harmful]\n`)).toThrow(/Некорректный gate/);
  });

  it('min_strength вне 0..1 — ошибка', () => {
    expect(() => parseGatePolicy(`${MIN}gate:\n  min_strength: 1.5\n`)).toThrow(/Некорректный gate/);
  });

  it('невалидные regex и имя заголовка отвергаются', () => {
    expect(() => parseGatePolicy(`${MIN}gate:\n  environment: /(/i\n`)).toThrow(/Некорректный gate/);
    expect(() => parseGatePolicy(`${MIN}gate:\n  stand_auth: { header: "bad header", secret: x }\n`)).toThrow(/Некорректный gate/);
  });

  it('невалидный YAML — ошибка «Некорректный gate»', () => {
    expect(() => parseGatePolicy('gate: [unclosed')).toThrow(/Некорректный gate/);
  });
});

describe('parseEnvironmentFilter', () => {
  it('/preview/i фильтрует Preview – web, не production', () => {
    const f = parseEnvironmentFilter('/preview/i');
    expect(f('Preview – web')).toBe(true);
    expect(f('production')).toBe(false);
  });
  it('обычная строка — точное совпадение; нет фильтра — всё', () => {
    expect(parseEnvironmentFilter('staging')('staging')).toBe(true);
    expect(parseEnvironmentFilter('staging')('staging-2')).toBe(false);
    expect(parseEnvironmentFilter(undefined)('whatever')).toBe(true);
  });
});

describe('resolveStandAuth', () => {
  afterEach(() => { delete process.env.GREENPROOF_SECRET_VERCEL_BYPASS; });
  const policy = parseGatePolicy('gate:\n  stand_auth: { header: x-vercel-protection-bypass, secret: vercel-bypass }\n')!;
  it('читает GREENPROOF_SECRET_VERCEL_BYPASS', () => {
    expect(resolveStandAuth(policy, { GREENPROOF_SECRET_VERCEL_BYPASS: 'tok' })).toEqual({ header: 'x-vercel-protection-bypass', value: 'tok' });
  });
  it('нет переменной — ошибка с именем секрета', () => {
    expect(() => resolveStandAuth(policy, {})).toThrow('Не задан секрет "vercel-bypass" для gate.stand_auth');
  });
  it('нет stand_auth — undefined', () => {
    expect(resolveStandAuth(parseGatePolicy('gate: {}\n')!, {})).toBeUndefined();
  });
});

describe('loadConfig + gate', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gp-gate-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
  it('принимает блок gate', async () => {
    await writeFile(join(dir, 'greenproof.yml'), `${MIN}gate:\n  min_strength: 0.7\n`);
    const c = await loadConfig(dir);
    expect(c.gate?.min_strength).toBe(0.7);
    expect(c.gate?.stand).toBe('deployment');
  });
});
