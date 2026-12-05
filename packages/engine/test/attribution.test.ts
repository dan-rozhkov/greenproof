import { describe, expect, it } from 'vitest';
import { classifyAttempt, explainAttempt } from '../src/pipeline/attribution.js';
import type { CorruptionRule } from '../src/corruptions/schema.js';

const r500: CorruptionRule = { id: 'a', match: { method: 'GET', path: '/api/plan' }, action: { fail: 500 } };
const rJson: CorruptionRule = { id: 'b', match: { method: 'GET', path: '/api/plan' }, action: { json_path: '$.plan', value: 'free' } };
const rRedirect: CorruptionRule = { id: 'c', match: { method: 'GET', path: '/dashboard' }, action: { redirect: '/nowhere' } };
const rDelay: CorruptionRule = { id: 'd', match: { method: 'GET', path: '/api/*' }, action: { delay_ms: 30000 } };
const base = { failed: true, timedOut: false, corruptedHits: 1 };

describe('classifyAttempt', () => {
  it('0 хитов -> not_applicable, даже если упал', () => {
    expect(classifyAttempt({ ...base, corruptedHits: 0, rule: r500 })).toBe('not_applicable');
  });
  it('не упал -> missed', () => {
    expect(classifyAttempt({ ...base, failed: false, rule: r500 })).toBe('missed');
  });
  it('упал, чистый перепрогон тоже красный -> indeterminate', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'boom', cleanRerunFailed: true, rule: r500 })).toBe('indeterminate');
  });
  const ex = (o: Parameters<typeof explainAttempt>[0]) => explainAttempt(o);
  it('1: нет текста — timedOut -> accidental/timeout, иначе caught/hits-no-message', () => {
    expect(ex({ ...base, timedOut: true, rule: r500 })).toEqual({ status: 'accidental', reason: 'timeout' });
    expect(ex({ ...base, rule: r500 })).toEqual({ status: 'caught', reason: 'hits-no-message' });
  });
  it('2: маркер в заголовке -> caught/marker', () => {
    expect(ex({ ...base, failureMessage: 'Error: plan request failed with status 500.', rule: r500 })).toEqual({ status: 'caught', reason: 'marker' });
    expect(ex({ ...base, failureMessage: 'timeout: got 500', rule: r500 }).status).toBe('caught');
    expect(ex({ ...base, failureMessage: 'Timeout 5000ms exceeded', rule: r500 }).status).toBe('accidental');
    expect(ex({ ...base, failureMessage: 'Timeout 2000ms exceeded after 500.5 s', rule: r500 }).status).toBe('accidental');
    expect(ex({ ...base, failureMessage: 'timeout; got free', rule: rJson }).status).toBe('caught');
    expect(ex({ ...base, failureMessage: 'timeout at /nowhere', rule: rRedirect }).status).toBe('caught');
    expect(ex({ ...base, failureMessage: 'timeout GET /api/plan', rule: rJson }).status).toBe('caught');
  });
  it('короткое/нестроковое значение json_path и path с * не признак', () => {
    const rShort: CorruptionRule = { ...rJson, match: { method: 'GET', path: '/api/*' }, action: { json_path: '$.n', value: 5 } };
    expect(ex({ ...base, failureMessage: 'Timeout 2000ms exceeded, 5 items', rule: rShort }).status).toBe('accidental');
    const rTwo: CorruptionRule = { ...rShort, action: { json_path: '$.n', value: 'no' } };
    expect(ex({ ...base, failureMessage: 'Timeout 2000ms exceeded, no way', rule: rTwo }).status).toBe('accidental');
    expect(ex({ ...base, failureMessage: 'Timeout 2000ms exceeded on /api/*', rule: rDelay }).status).toBe('accidental');
  });
  it('3: таймаут утверждения — Received с значением -> caught, не найден -> accidental', () => {
    const miss = 'Timed out 4000ms waiting for expect(locator).toHaveText(expected)\nReceived: "other"';
    expect(ex({ ...base, failureMessage: miss, rule: r500 })).toEqual({ status: 'caught', reason: 'assertion-mismatch' });
    const nf = 'Timed out 5000ms waiting for expect(locator).toBeVisible()\nExpected: visible\nReceived: <element(s) not found>';
    expect(ex({ ...base, failureMessage: nf, rule: rDelay })).toEqual({ status: 'accidental', reason: 'assertion-timeout' });
    const pw = 'expect(locator).toBeVisible() failed\n  Locator: x\n  Expected: visible\n  Timeout: 2000ms\n  Error: element(s) not found';
    expect(ex({ ...base, failureMessage: pw, rule: r500 }).status).toBe('accidental');
    const pw2 = 'expect(locator).toHaveText(expected) failed\n  Expected: "Pro"\n  Received: "Не удалось"\n  Timeout: 5000ms';
    expect(ex({ ...base, failureMessage: pw2, rule: r500 }).status).toBe('caught');
  });
  it('4: прочие таймауты -> accidental/timeout; code frame не в счёт', () => {
    for (const m of ['TimeoutError: page.waitForSelector: Timeout 2000ms exceeded', 'Test timeout of 30000ms exceeded.', 'connect ETIMEDOUT']) {
      expect(ex({ ...base, failureMessage: m, rule: r500 })).toEqual({ status: 'accidental', reason: 'timeout' });
    }
    const frame = 'page.waitForURL: Timeout 30000ms exceeded.\n  at foo (x.ts:1)\n> 5 |   await expect(page.getByTestId(\'plan\')).toHaveText(\'Pro\');\n    |   ^\n  6 | x';
    expect(ex({ ...base, failureMessage: frame, rule: r500 }).status).toBe('accidental');
  });
  it('5: утверждение без таймаута -> caught/assertion', () => {
    expect(ex({ ...base, failureMessage: 'AssertionError: 1 !== 2', rule: r500 })).toEqual({ status: 'caught', reason: 'assertion' });
    expect(ex({ ...base, failureMessage: 'Expected: "Pro"', rule: rJson }).status).toBe('caught');
  });
  it('6: прочая ошибка -> caught/error-after-corruption', () => {
    expect(ex({ ...base, failureMessage: 'TypeError: x is undefined', rule: r500 })).toEqual({ status: 'caught', reason: 'error-after-corruption' });
  });
  it('timedOut без failed считается упавшим; classifyAttempt = status', () => {
    expect(classifyAttempt({ ...base, failed: false, timedOut: true, rule: r500 })).toBe('accidental');
  });
});
