import { describe, expect, it } from 'vitest';
import { classifyAttempt } from '../src/pipeline/attribution.js';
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
  it('таймаут без признаков -> accidental', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'TimeoutError: page.waitForSelector: Timeout 2000ms exceeded', rule: r500 })).toBe('accidental');
    expect(classifyAttempt({ ...base, failureMessage: 'Test timeout of 30000ms exceeded.', rule: r500 })).toBe('accidental');
    expect(classifyAttempt({ ...base, failureMessage: 'connect ETIMEDOUT', rule: r500 })).toBe('accidental');
  });
  it('таймаут раннера без сообщения -> accidental', () => {
    expect(classifyAttempt({ ...base, timedOut: true, rule: r500 })).toBe('accidental');
  });
  it('утверждение (expect/Expected/AssertionError) -> caught даже с таймаутом', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'Timed out 5000ms waiting for expect(locator).toHaveText(expected)', rule: r500 })).toBe('caught');
    expect(classifyAttempt({ ...base, failureMessage: 'AssertionError: 1 !== 2', rule: r500 })).toBe('caught');
    expect(classifyAttempt({ ...base, failureMessage: 'Expected: "Pro"', rule: rJson })).toBe('caught');
  });
  it('сообщение с \\b500\\b -> caught; 5000ms не считается', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'status 500', rule: r500 })).toBe('caught');
    expect(classifyAttempt({ ...base, failureMessage: 'timeout: got 500', rule: r500 })).toBe('caught');
    expect(classifyAttempt({ ...base, failureMessage: 'Timeout 5000ms exceeded', rule: r500 })).toBe('accidental');
  });
  it('прочая ошибка без признаков -> accidental', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'boom', rule: r500 })).toBe('accidental');
    expect(classifyAttempt({ ...base, rule: r500 })).toBe('accidental');
  });
  it('признак из json_path value (строка >= 3) / redirect / path', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'timeout; got free', rule: rJson })).toBe('caught');
    expect(classifyAttempt({ ...base, failureMessage: 'timeout at /nowhere', rule: rRedirect })).toBe('caught');
    expect(classifyAttempt({ ...base, failureMessage: 'timeout GET /api/plan', rule: rJson })).toBe('caught');
  });
  it('короткое/нестроковое значение json_path не признак', () => {
    const rShort: CorruptionRule = { ...rJson, match: { method: 'GET', path: '/api/*' }, action: { json_path: '$.n', value: 5 } };
    expect(classifyAttempt({ ...base, failureMessage: 'timeout 5 items', rule: rShort })).toBe('accidental');
    const rTwo: CorruptionRule = { ...rShort, action: { json_path: '$.n', value: 'no' } };
    expect(classifyAttempt({ ...base, failureMessage: 'timeout no way', rule: rTwo })).toBe('accidental');
  });
  it('path с * не служит признаком', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'timeout on /api/*', rule: rDelay })).toBe('accidental');
  });
  it('delay_ms: таймаут -> accidental', () => {
    expect(classifyAttempt({ ...base, timedOut: true, rule: rDelay })).toBe('accidental');
    expect(classifyAttempt({ ...base, failureMessage: 'exceeded', rule: rDelay })).toBe('accidental');
  });
  it('timedOut без failed считается упавшим', () => {
    expect(classifyAttempt({ ...base, failed: false, timedOut: true, rule: r500 })).toBe('accidental');
  });
});
