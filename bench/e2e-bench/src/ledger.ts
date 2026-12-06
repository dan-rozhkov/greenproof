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

const VARIANTS = ['buggy', 'clean', 'decoy'];
const unitGroup = (r: AttemptRecord): string => `${r.caseId}|${r.level}|${r.model}|${r.repeat}`;

/**
 * One record per key: the last valid one wins; a key with no valid record keeps its last invalid one.
 * Regress records that carry a unitId are chosen per unit instead: all three come from one runRegress call
 * (laws built on clean in that call), the latest unit whose three records are all valid. With no complete unit
 * the latest unit is returned with every record marked invalid, so nothing of it counts and it is retried.
 * Order follows the first appearance of each key. Use this for scoring: retries must not double count.
 */
export function latestValid(records: AttemptRecord[]): AttemptRecord[] {
  const by = new Map<string, AttemptRecord>();
  const units = new Map<string, Map<string, AttemptRecord[]>>(); // group -> unitId -> records
  const order: string[] = [];
  for (const r of records) {
    if (r.mode === 'regress' && r.unitId) {
      const g = unitGroup(r);
      const m = units.get(g) ?? new Map<string, AttemptRecord[]>();
      if (!units.has(g)) {
        units.set(g, m);
        order.push(`u:${g}`);
      }
      m.set(r.unitId, [...(m.get(r.unitId) ?? []), r]);
      continue;
    }
    const prev = by.get(r.key);
    if (!prev) order.push(`k:${r.key}`);
    if (!prev || r.valid || !prev.valid) by.set(r.key, r);
  }
  const complete = (rs: AttemptRecord[]): boolean => VARIANTS.every((v) => rs.some((r) => r.variant === v && r.valid));
  const out: AttemptRecord[] = [];
  for (const o of order) {
    if (o.startsWith('k:')) {
      out.push(by.get(o.slice(2))!);
      continue;
    }
    const us = [...units.get(o.slice(2))!.values()];
    const done = [...us].reverse().find(complete);
    if (done) out.push(...done);
    else
      out.push(
        ...us[us.length - 1]!.map((r) => ({ ...r, valid: false, invalidReason: r.valid ? 'incomplete regress unit' : (r.invalidReason ?? 'invalid') })),
      );
  }
  return out;
}

export function readRecords(path: string): AttemptRecord[] {
  return latestValid(readAllRecords(path));
}

/** Keys that have a valid record: invalid ones are retried on the next run. */
export function doneKeys(path: string): Set<string> {
  return new Set(readRecords(path).filter((r) => r.valid).map((r) => r.key));
}
