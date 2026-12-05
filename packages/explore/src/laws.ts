import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { AREA_NAME_RE } from './config.js';

export type Observe = { net: string; json: string } | { screen: { role: string; name: string } };
export interface Law {
  id: string;
  text: string;
  status: 'draft' | 'accepted' | 'rejected';
  endpoints: string[];
  observes: Observe[];
  source: string;
}
export interface LawsFile { area: string; laws: Law[] }

const NET_RE = /^\s*([A-Za-z]+)\s+(\/[^\s?#]*)\s*$/;
const JSON_PATH_RE = /^\$(\.\w+|\[\d+\])*$/;

const observe = z.union([
  z.object({ net: z.string().min(1), json: z.string().min(1) }).strict(),
  z.object({ screen: z.object({ role: z.string().min(1), name: z.string().min(1) }).strict() }).strict(),
]);

const law = z
  .object({
    id: z.string().regex(/^L[1-9]\d*$/, 'должен быть вида L1'),
    text: z.string().min(1),
    status: z.enum(['draft', 'accepted', 'rejected']),
    endpoints: z.array(z.string().min(1)),
    observes: z.array(observe),
    source: z.string().min(1),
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

/**
 * Принятые и отклонённые законы остаются как есть, прежние черновики заменяются новыми.
 * Черновик с текстом принятого или отклонённого закона отбрасывается. Новые id идут после наибольшего из прежних.
 */
export function mergeDraft(existing: LawsFile | null, area: string, drafts: Omit<Law, 'id' | 'status'>[]): LawsFile {
  if (existing) assertArea(existing, area);
  const old = existing?.laws ?? [];
  const kept = old.filter((l) => l.status !== 'draft');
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
