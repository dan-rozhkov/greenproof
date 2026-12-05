import { describe, expect, it } from 'vitest';
import { isStandSuspect } from '../src/pipeline/stand-suspect.js';
import type { RequestLogEntry } from '../src/proxy/proxy.js';

const e = (o: Partial<RequestLogEntry> = {}): RequestLogEntry => ({ method: 'GET', host: 'h', path: '/', status: 200, ...o });
const t = (status: 'passed' | 'failed') => ({ status });

describe('isStandSuspect', () => {
  it('ответ стенда и зелёный тест — не подозрительно', () => {
    expect(isStandSuspect([e()], [t('passed')])).toBe(false);
  });
  it('пустой лог — подозрительно', () => {
    expect(isStandSuspect([], [t('passed')])).toBe(true);
  });
  it('только сторонние хосты — подозрительно', () => {
    expect(isStandSuspect([e({ thirdParty: true })], [t('passed')])).toBe(true);
  });
  it('только ошибки прокси (502 без ответа upstream, обрыв) — подозрительно', () => {
    expect(isStandSuspect([e({ status: 502, proxyGenerated: true }), e({ status: 0, proxyGenerated: true })], [t('passed')])).toBe(true);
  });
  it('все красные — подозрительно', () => {
    expect(isStandSuspect([e()], [t('failed'), t('failed')])).toBe(true);
  });
  it('нет тестов — не подозрительно по "все красные"', () => {
    expect(isStandSuspect([e()], [])).toBe(false);
  });
});
