import path from 'node:path';

export type TestId = string; // `${file}::${name}`, file — относительный POSIX-путь или classname
export interface TestCase {
  id: TestId;
  file: string;
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
  failureMessage?: string;
}

export function testId(file: string, name: string): TestId {
  return `${file}::${name}`;
}

/** Приводит путь к POSIX; абсолютный путь делает относительным к root, если он внутри root. */
export function normalizePath(file: string, root?: string): string {
  let p = file.replace(/\\/g, '/');
  if (root && path.posix.isAbsolute(p)) {
    const r = path.posix.relative(root.replace(/\\/g, '/'), p);
    if (r && !r.startsWith('..')) p = r;
  }
  return p.replace(/^\.\//, '');
}
