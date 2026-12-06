import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { AREA_NAME_RE } from './config.js';
import type { Locator } from './observe.js';
import { MAX_RELATIONS } from './relation.js';

export interface Probe { same?: string[]; values?: string[] }
export interface RelationInput { page: string; locator: Locator }
export type Observe = { net: string; json: string } | { screen: { role: string; name: string }; unseen?: true };
export interface Law {
  id: string;
  text: string;
  status: 'draft' | 'accepted' | 'rejected';
  endpoints: string[];
  observes: Observe[];
  source: string;
  kind?: 'relation';
  input?: RelationInput;
  rule?: string;
  output?: string;
  probes?: Probe[];
  examples?: string[];
  /** Expected output per input value (relations): the text that must be visible after saving. */
  expect?: { value: string; shown: string }[];
  /** Verbatim quote from `source` that states the rule (relations). */
  evidence?: string;
  stories?: string[];
  conflicts?: string[];
}
export interface LawsFile { area: string; laws: Law[] }

const NET_RE = /^\s*([A-Za-z]+)\s+(\/[^\s?#]*)\s*$/;
const JSON_PATH_RE = /^\$(\.\w+|\[\d+\])*$/;

const observe = z.union([
  z.object({ net: z.string().min(1), json: z.string().min(1) }).strict(),
  z
    .object({
      screen: z.object({ role: z.string().min(1), name: z.string().min(1) }).strict(),
      unseen: z.literal(true).optional(),
    })
    .strict(),
]);

const str = z.string().min(1);
const locator = z.union([
  z.object({ kind: z.literal('testid'), value: str }).strict(),
  z.object({ kind: z.literal('attr'), name: z.enum(['data-test', 'data-qa']), value: str }).strict(),
  z.object({ kind: z.literal('role'), role: str, name: str.optional() }).strict(),
  z.object({ kind: z.enum(['placeholder', 'label', 'alt', 'text', 'title', 'css']), value: str }).strict(),
]);
const probe = z.union([
  z.object({ same: z.array(str).min(2) }).strict(),
  z.object({ values: z.array(str).min(1) }).strict(),
]);

const law = z
  .object({
    id: z.string().regex(/^L[1-9]\d*$/, 'должен быть вида L1'),
    text: z.string().min(1),
    status: z.enum(['draft', 'accepted', 'rejected']),
    endpoints: z.array(z.string().min(1)),
    observes: z.array(observe),
    source: z.string().min(1),
    kind: z.literal('relation').optional(),
    input: z.object({ page: str, locator }).strict().optional(),
    rule: z.string().optional(),
    output: z.string().optional(),
    probes: z.array(probe).optional(),
    examples: z.array(str).optional(),
    expect: z.array(z.object({ value: str, shown: str }).strict()).optional(),
    evidence: z.string().min(1).optional(),
    stories: z.array(str).optional(),
    conflicts: z.array(str).optional(),
  })
  .strict();

const lawsFile = z
  .object({ area: z.string().min(1), laws: z.array(law) })
  .strict()
  .superRefine((f, ctx) => {
    const seen = new Set<number>();
    f.laws.forEach((l, i) => {
      const n = idNum(l.id);
      if (seen.has(n)) ctx.addIssue({ code: 'custom', path: ['laws', i, 'id'], message: `дубль id ${l.id}` });
      seen.add(n);
      const bad = (path: (string | number)[], message: string): void => {
        ctx.addIssue({ code: 'custom', path: ['laws', i, ...path], message });
      };
      if (l.kind === 'relation') {
        if (!l.input) bad(['input'], 'у закона relation обязателен input');
        if (!l.rule?.trim()) bad(['rule'], 'у закона relation обязателен непустой rule');
        if (!l.output?.trim()) bad(['output'], 'у закона relation обязателен непустой output');
      }
      if (l.kind !== 'relation' && l.expect) bad(['expect'], 'expect допустим только у закона relation');
      l.endpoints.forEach((e, j) => {
        if (!NET_RE.test(e)) bad(['endpoints', j], 'должно быть вида "METHOD /path" (без ? и #)');
      });
      l.observes.forEach((o, j) => {
        if (!('net' in o)) return;
        if (!NET_RE.test(o.net)) bad(['observes', j, 'net'], 'должно быть вида "METHOD /path" (без ? и #)');
        if (!JSON_PATH_RE.test(o.json)) bad(['observes', j, 'json'], 'должен быть JSON-путём вида $.items[0].total');
      });
    });
  });

function describeIssues(issues: z.core.$ZodIssue[]): string {
  return issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

function parseLaws(raw: unknown, where: string): LawsFile {
  const res = lawsFile.safeParse(raw);
  if (!res.success) throw new Error(`Некорректный файл законов ${where}: ${describeIssues(res.error.issues)}`);
  return res.data;
}

export function lawsPath(dir: string, area: string): string {
  if (!AREA_NAME_RE.test(area)) throw new Error(`Недопустимое имя области "${area}": латиница, цифры, _ и -`);
  return join(dir, 'greenproof', 'laws', `${area}.yml`);
}

export async function loadLaws(path: string, expectedArea?: string): Promise<LawsFile | null> {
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
    throw new Error(`Некорректный файл законов ${path}: ошибка YAML: ${(e as Error).message}`);
  }
  const file = parseLaws(raw, path);
  if (expectedArea !== undefined) assertArea(file, expectedArea, path);
  return file;
}

export function assertArea(file: LawsFile, expected: string, where = 'файл законов'): void {
  if (file.area !== expected) {
    throw new Error(`Некорректный файл законов ${where}: area "${file.area}" не совпадает с областью "${expected}"`);
  }
}

/** Валидирует и пишет атомарно (временный файл + rename): при ошибке прежний файл не меняется. */
export async function saveLaws(path: string, file: LawsFile): Promise<void> {
  const valid = parseLaws(file, path);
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

const idNum = (id: string): number => Number(id.slice(1));
const norm = (s: string): string => s.trim().toLowerCase();

export const isRelation = (l: Law): boolean => l.kind === 'relation';

/** Accepted laws plus draft relations (drafts of facts are not active). */
/**
 * Laws the oracle sees in a run: accepted laws and draft relations. Draft relations are capped at MAX_RELATIONS: only the
 * newest ones (highest id) stay active; older draft relations beyond the cap stay in the laws file as drafts but take no
 * part in this run (no oracle payload, no probes, no provisional findings) until a human accepts or rejects newer ones.
 */
export function activeLaws(laws: Law[]): Law[] {
  const drafts = laws.filter((l) => l.status === 'draft' && isRelation(l)).sort((a, b) => idNum(b.id) - idNum(a.id));
  const kept = new Set(drafts.slice(0, MAX_RELATIONS).map((l) => l.id));
  return laws.filter((l) => l.status === 'accepted' || kept.has(l.id));
}

/**
 * Принятые и отклонённые законы остаются как есть, прежние черновики того же вида заменяются новыми.
 * Черновик с текстом принятого или отклонённого закона отбрасывается. Новые id идут после наибольшего из прежних.
 */
export function mergeDraft(
  existing: LawsFile | null,
  area: string,
  drafts: Omit<Law, 'id' | 'status'>[],
  kind: 'fact' | 'relation' = 'fact',
): LawsFile {
  if (existing) assertArea(existing, area);
  const old = existing?.laws ?? [];
  // Only drafts of the same kind are replaced.
  const kept = old.filter((l) => l.status !== 'draft' || isRelation(l) !== (kind === 'relation'));
  const fixedTexts = new Set(kept.map((l) => norm(l.text)));
  let next = Math.max(0, ...old.map((l) => idNum(l.id))) + 1;
  const fresh: Law[] = [];
  const seen = new Set<string>();
  for (const d of drafts) {
    const t = norm(d.text);
    if (fixedTexts.has(t) || seen.has(t)) continue;
    seen.add(t);
    fresh.push({ ...d, id: `L${next++}`, status: 'draft' });
  }
  const laws = [...kept, ...fresh].sort((a, b) => idNum(a.id) - idNum(b.id));
  return { area: existing?.area ?? area, laws };
}

/** `GET /api/plan` → `{ method: 'GET', path: '/api/plan' }`. */
export function parseObserveNet(s: string): { method: string; path: string } {
  const m = NET_RE.exec(s);
  if (!m) throw new Error(`observes.net должен быть вида "METHOD /path" (без ? и #), получено "${s}"`);
  return { method: m[1]!.toUpperCase(), path: m[2]! };
}
