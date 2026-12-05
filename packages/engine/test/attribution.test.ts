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
    expect(classifyAttempt({ ...base, failureMessage: 'Timed out 4000ms waiting for locator', rule: r500 })).toBe('accidental');
  });
  it('таймаут раннера без сообщения -> accidental', () => {
    expect(classifyAttempt({ ...base, timedOut: true, rule: r500 })).toBe('accidental');
  });
  it('сообщение с 500 -> caught, даже с таймаутом', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'status 500', rule: r500 })).toBe('caught');
    expect(classifyAttempt({ ...base, failureMessage: 'timeout: got 500', rule: r500 })).toBe('caught');
  });
  it('обычное падение без таймаута -> caught', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'expected true', rule: r500 })).toBe('caught');
    expect(classifyAttempt({ ...base, rule: r500 })).toBe('caught');
  });
  it('признак из json_path value / redirect / path', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'timeout; Received: free', rule: rJson })).toBe('caught');
    expect(classifyAttempt({ ...base, failureMessage: 'timeout at /nowhere', rule: rRedirect })).toBe('caught');
    expect(classifyAttempt({ ...base, failureMessage: 'timeout GET /api/plan', rule: rJson })).toBe('caught');
  });
  it('path с * не служит признаком', () => {
    expect(classifyAttempt({ ...base, failureMessage: 'timeout on /api/*', rule: rDelay })).toBe('accidental');
  });
  it('delay_ms: таймаут -> accidental, признак -> caught', () => {
    expect(classifyAttempt({ ...base, timedOut: true, rule: rDelay })).toBe('accidental');
    expect(classifyAttempt({ ...base, failureMessage: 'exceeded', rule: rDelay })).toBe('accidental');
  });
  it('timedOut без failed считается упавшим', () => {
    expect(classifyAttempt({ ...base, failed: false, timedOut: true, rule: r500 })).toBe('accidental');
  });
});
