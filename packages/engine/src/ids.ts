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
  if (root) {
    const drive = /^([A-Za-z]):\//;
    let r0 = root.replace(/\\/g, '/');
    const dp = drive.exec(p);
    const dr = drive.exec(r0);
    if (dp && dr && dp[1]!.toLowerCase() === dr[1]!.toLowerCase()) {
      // Windows: пути регистронезависимы
      const lowRoot = r0.slice(2).toLowerCase().replace(/\/+$/, '');
      const rest = p.slice(2);
      if (rest.toLowerCase() === lowRoot || rest.toLowerCase().startsWith(lowRoot + '/')) {
        return normalizePath(rest.slice(lowRoot.length).replace(/^\//, ''));
      }
      return p;
    }
    if (path.posix.isAbsolute(p) && path.posix.isAbsolute(r0)) {
      const r = path.posix.relative(r0, p);
      if (r && r !== '..' && !r.startsWith('../')) p = r;
    }
  }
  return p.replace(/^\.\//, '');
}
