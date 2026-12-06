import { describe, expect, it } from 'vitest';
import { stopExitCode } from '../src/local.js';

describe('stopExitCode', () => {
  it('сигнала не было → обычный выход', () => {
    expect(stopExitCode(undefined, { partial_reason: undefined })).toBeUndefined();
  });
  it('частичный по остановке → 130 / 143', () => {
    expect(stopExitCode('SIGINT', { partial_reason: 'stopped_by_user' })).toBe(130);
    expect(stopExitCode('SIGTERM', { partial_reason: 'stopped_by_user' })).toBe(143);
  });
  it('сигнал, но отчёт полный или частичный по бюджету → обычный выход', () => {
    expect(stopExitCode('SIGINT', {})).toBeUndefined();
    expect(stopExitCode('SIGINT', { partial_reason: 'budget' })).toBeUndefined();
  });
  it('прогон оборван без отчёта → 130 / 143', () => {
    expect(stopExitCode('SIGINT')).toBe(130);
    expect(stopExitCode('SIGTERM')).toBe(143);
  });
  it('жёсткий сигнал после полного отчёта → 130 / 143', () => {
    expect(stopExitCode('SIGINT', {}, true)).toBe(130);
    expect(stopExitCode('SIGTERM', {}, true)).toBe(143);
    expect(stopExitCode('SIGINT', { partial_reason: 'budget' }, true)).toBe(130);
  });
});
