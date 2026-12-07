import { describe, expect, it } from 'vitest';
import { formatProgress, progressReporter } from '../src/progress.js';

describe('formatProgress', () => {
  it('prefixes elapsed minutes and seconds', () => {
    expect(formatProgress('Цели', 0, 192_000)).toBe('[+03:12] Цели');
    expect(formatProgress('x', 1000, 1000)).toBe('[+00:00] x');
    expect(formatProgress('x', 0, 100 * 60_000 + 5_000)).toBe('[+100:05] x');
  });
});

describe('progressReporter', () => {
  it('prefixes only when GREENPROOF_PROGRESS_TIMES=1', () => {
    const out: string[] = [];
    const on = progressReporter({ GREENPROOF_PROGRESS_TIMES: '1' }, 0, (l) => out.push(l), () => 61_000);
    on('Цели');
    const off = progressReporter({}, 0, (l) => out.push(l), () => 61_000);
    off('Цели');
    expect(out).toEqual(['[+01:01] Цели', 'Цели']);
  });
});
