import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { AREA_NAME_RE } from './config.js';
import type { Law } from './laws.js';
import type { Fact, Violation } from './oracle.js';

export type FindingStatus = 'new' | 'confirmed' | 'false_alarm' | 'fixed';
export interface Finding {
  id: string;
  law: string;
  story: string;
  step: number;
  expected: string;
  actual: string;
  facts: Fact[];
  evidence: string[];
  status: FindingStatus;
  /** Одна строка причины: ставит человек при `false_alarm` и `confirmed`. */
  reason?: string;
  /** Found on a draft relation law that is not accepted yet. */
  provisional?: true;
}
export interface FindingsFile { area: string; findings: Finding[] }

export const factSchema = z.union([
  z.object({ kind: z.literal('net'), method: z.string(), path: z.string(), json: z.string(), expected: z.unknown(), actual: z.unknown() }).strict(),
  z.object({ kind: z.literal('screen'), role: z.string(), name: z.string(), expected: z.string(), actual: z.string() }).strict(),
]);

const finding = z
  .object({
    id: z.string().regex(/^F[1-9]\d*$/, 'должен быть вида F1'),
    law: z.string().min(1),
    story: z.string().min(1),
    step: z.number().int().nonnegative(),
    expected: z.string(),
    actual: z.string(),
    facts: z.array(factSchema),
    evidence: z.array(z.string()),
    status: z.enum(['new', 'confirmed', 'false_alarm', 'fixed']),
    reason: z.string().optional(),
    provisional: z.literal(true).optional(),
  })
  .strict();

const findingsFile = z
  .object({ area: z.string().min(1), findings: z.array(finding) })
  .strict()
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    f.findings.forEach((x, i) => {
      if (seen.has(x.id)) ctx.addIssue({ code: 'custom', path: ['findings', i, 'id'], message: `дубль id ${x.id}` });
      seen.add(x.id);
    });
  });

function parseFindings(raw: unknown, where: string): FindingsFile {
  const res = findingsFile.safeParse(raw);
  if (!res.success) {
    throw new Error(`Некорректный файл находок ${where}: ${res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  }
  return res.data as FindingsFile;
}

export function findingsPath(dir: string, area: string): string {
  if (!AREA_NAME_RE.test(area)) throw new Error(`Недопустимое имя области "${area}": латиница, цифры, _ и -`);
  return join(dir, 'greenproof', 'findings', `${area}.yml`);
}

export async function loadFindings(path: string, area?: string): Promise<FindingsFile | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new Error(`Некорректный файл находок ${path}: ошибка YAML: ${(e as Error).message}`);
  }
  const file = parseFindings(raw, path);
  if (area !== undefined && file.area !== area) {
    throw new Error(`Некорректный файл находок ${path}: area "${file.area}" не совпадает с областью "${area}"`);
  }
  return file;
}

/** Валидирует и пишет атомарно (временный файл + rename): при ошибке прежний файл не меняется. */
export async function saveFindings(path: string, file: FindingsFile): Promise<void> {
  const valid = parseFindings(file, path);
  const text = stringifyYaml(valid, { lineWidth: 0 });
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/** Ключ находки: закон и «где» расхождение (net: метод, путь, json-путь; screen: роль, имя); тексты ожидания и факта не входят. */
export function findingKey(f: { law: string; facts: Fact[] }): string {
  const parts = f.facts.map((x) => (x.kind === 'net' ? `net ${x.method.toUpperCase()} ${x.path} ${x.json}` : `screen ${x.role} ${x.name}`));
  return `${f.law}|${[...new Set(parts)].sort().join(';')}`;
}

/** `true` только если каждый из `times` повторов вернул нарушение с тем же ключом. */
export async function confirmByRepeat(run: () => Promise<Violation[]>, v: Violation, times = 2): Promise<boolean> {
  const key = findingKey(v);
  for (let i = 0; i < times; i++) {
    const found = await run();
    if (!found.some((x) => findingKey(x) === key)) return false;
  }
  return true;
}

const idNum = (id: string): number => Number(id.slice(1));

/** Новые находки → `new` с id после наибольшего; существующие по ключу остаются как есть (в том числе `status` и `reason` человека). */
export function mergeFindings(existing: FindingsFile | null, area: string, found: Finding[]): FindingsFile {
  if (existing && existing.area !== area) {
    throw new Error(`Некорректный файл находок: area "${existing.area}" не совпадает с областью "${area}"`);
  }
  const old = existing?.findings ?? [];
  const keys = new Set(old.map(findingKey));
  let next = Math.max(0, ...old.map((f) => idNum(f.id))) + 1;
  const fresh: Finding[] = [];
  for (const f of found) {
    const k = findingKey(f);
    if (keys.has(k)) continue;
    keys.add(k);
    const { reason: _r, ...rest } = f;
    fresh.push({ ...rest, id: `F${next++}`, status: 'new' });
  }
  return { area, findings: [...old, ...fresh].sort((a, b) => idNum(a.id) - idNum(b.id)) };
}

/** Hides findings of rejected laws; clears `provisional` once the law is accepted. */
export function visibleFindings<F extends { law: string; provisional?: true }>(findings: F[], laws: Law[]): F[] {
  const status = new Map(laws.map((l) => [l.id, l.status]));
  const out: F[] = [];
  for (const f of findings) {
    const st = status.get(f.law);
    if (st === 'rejected') continue;
    if (st === 'accepted' && f.provisional) {
      const { provisional: _p, ...rest } = f;
      out.push(rest as F);
    } else out.push(f);
  }
  return out;
}
