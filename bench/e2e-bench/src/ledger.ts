// Append-only journal of attempts (attempts.jsonl): one JSON record per line.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AttemptRecord } from './attempt.ts';

export function appendRecord(path: string, r: AttemptRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(r)}\n`);
}

/** Every parseable line as written; lines that fail to parse are skipped with a warning. */
export function readAllRecords(path: string): AttemptRecord[] {
  if (!existsSync(path)) return [];
  const out: AttemptRecord[] = [];
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((l, i) => {
      if (l.trim() === '') return;
      try {
        out.push(JSON.parse(l) as AttemptRecord);
      } catch {
        console.error(`${path}:${i + 1}: unreadable line skipped`);
      }
    });
  return out;
}

/**
 * One record per key: the last valid one wins; a key with no valid record keeps its last invalid one.
 * Order follows the first appearance of each key. Use this for scoring: retries must not double count.
 */
export function latestValid(records: AttemptRecord[]): AttemptRecord[] {
  const by = new Map<string, AttemptRecord>();
  for (const r of records) {
    const prev = by.get(r.key);
    if (!prev || r.valid || !prev.valid) by.set(r.key, r);
  }
  return [...by.values()];
}

export function readRecords(path: string): AttemptRecord[] {
  return latestValid(readAllRecords(path));
}

/** Keys that have a valid record: invalid ones are retried on the next run. */
export function doneKeys(path: string): Set<string> {
  return new Set(readRecords(path).filter((r) => r.valid).map((r) => r.key));
}
