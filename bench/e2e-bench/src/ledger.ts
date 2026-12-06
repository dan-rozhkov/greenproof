// Append-only journal of attempts (attempts.jsonl): one JSON record per line.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AttemptRecord } from './attempt.ts';

export function appendRecord(path: string, r: AttemptRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(r)}\n`);
}

export function readRecords(path: string): AttemptRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as AttemptRecord);
}

/** Keys of valid attempts only: invalid ones are retried on the next run. */
export function doneKeys(path: string): Set<string> {
  return new Set(readRecords(path).filter((r) => r.valid).map((r) => r.key));
}
