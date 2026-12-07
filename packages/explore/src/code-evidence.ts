import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { FileIndex } from './code-tools.js';
import { AREA_NAME_RE } from './config.js';
import { maskSecretLines, specKindOf } from './spec.js';

const run = promisify(execFile);

export const CODE_PROMPT_VERSION = 1;
const MAX_FACTS = 40;
const MAX_SUSPICIONS = 8;
const CONTEXT_LINES = 6;
const GIT_TIMEOUT_MS = 5000;

const kindSchema = z.enum(['test', 'doc', 'schema', 'i18n']);

const factSchema = z.object({
  id: z.string(),
  about: z.string(),
  says: z.string(),
  file: z.string(),
  line: z.number(),
  quote: z.string(),
  kind: kindSchema,
});

const suspicionSchema = z.object({
  id: z.string(),
  title: z.string(),
  where: z.string(),
  field: z.string().optional(),
  input: z.string().optional(),
  expected: z.string().optional(),
  truth: z.array(z.string()),
  steps: z.string(),
  confidence: z.number(),
  unproven: z.literal(true).optional(),
});

const evidenceSchema = z.object({ facts: z.array(factSchema), suspicions: z.array(suspicionSchema) });

export type CodeEvidence = z.infer<typeof evidenceSchema>;

export const submitSchema = z.object({
  facts: z.array(
    z.object({
      about: z.string(),
      says: z.string(),
      file: z.string(),
      line: z.number(),
      quote: z.string(),
      kind: kindSchema,
    }),
  ),
  suspicions: z.array(
    z.object({
      title: z.string(),
      where: z.string(),
      field: z.string().optional(),
      input: z.string().optional(),
      expected: z.string().optional(),
      /** Fact ids in submitted order: F1 is the first fact. */
      truth: z.array(z.string()),
      steps: z.string(),
      confidence: z.number(),
    }),
  ),
});

export type Dropped = { item: string; reason: 'not-in-file' | 'implementation' | 'unknown-file' | 'cap' };

const droppedSchema = z.object({ item: z.string(), reason: z.enum(['not-in-file', 'implementation', 'unknown-file', 'cap']) });

export type CodeResult = { evidence: CodeEvidence; dropped: Dropped[] };

async function readIndexed(index: FileIndex, rel: string): Promise<string | undefined> {
  try {
    return await readFile(join(index.root, rel), 'utf8');
  } catch {
    return undefined;
  }
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function describeFact(id: string, file: string): string {
  return `${id} ${file}`;
}

export async function validateEvidence(raw: z.infer<typeof submitSchema>, index: FileIndex): Promise<CodeResult> {
  const dropped: Dropped[] = [];
  const kept: CodeEvidence['facts'] = [];
  const keptIds = new Set<string>();
  const cache = new Map<string, string | undefined>();

  for (let i = 0; i < raw.facts.length; i++) {
    const f = raw.facts[i]!;
    const id = `F${i + 1}`;
    const rel = index.resolve(f.file);
    if (rel === undefined) {
      dropped.push({ item: describeFact(id, f.file), reason: 'unknown-file' });
      continue;
    }
    const kind = specKindOf(rel);
    if (kind === 'code') {
      dropped.push({ item: describeFact(id, rel), reason: 'implementation' });
      continue;
    }
    if (!cache.has(rel)) cache.set(rel, await readIndexed(index, rel));
    const text = cache.get(rel);
    const hit = text === undefined ? undefined : locateQuote(text, f.quote);
    if (!hit) {
      dropped.push({ item: describeFact(id, rel), reason: 'not-in-file' });
      continue;
    }
    if (kept.length >= MAX_FACTS) {
      dropped.push({ item: describeFact(id, rel), reason: 'cap' });
      continue;
    }
    kept.push({ id, about: f.about, says: f.says, file: rel, line: hit.first + 1, quote: f.quote, kind });
    keptIds.add(id);
  }

  const ranked = raw.suspicions
    .map((s, i) => ({ s, i }))
    .sort((a, b) => b.s.confidence - a.s.confidence || a.i - b.i);
  const suspicions: CodeEvidence['suspicions'] = [];
  for (const { s } of ranked) {
    const id = `C${suspicions.length + 1}`;
    if (suspicions.length >= MAX_SUSPICIONS) {
      dropped.push({ item: `${id} ${s.title}`, reason: 'cap' });
      continue;
    }
    const truth = s.truth.map((t) => t.trim().toUpperCase()).filter((t) => keptIds.has(t));
    suspicions.push({
      id,
      title: s.title,
      where: s.where,
      ...(s.field !== undefined ? { field: s.field } : {}),
      ...(s.input !== undefined ? { input: s.input } : {}),
      ...(s.expected !== undefined ? { expected: s.expected } : {}),
      truth: [...new Set(truth)],
      steps: s.steps,
      confidence: s.confidence,
      ...(truth.length === 0 ? { unproven: true as const } : {}),
    });
  }
  return { evidence: { facts: kept, suspicions }, dropped };
}

/** Finds the whitespace-collapsed quote in the text; returns the 0-based first and last line it covers and the split lines. */
function locateQuote(text: string, quote: string): { first: number; last: number; src: string[] } | undefined {
  const q = collapse(quote);
  if (q === '') return undefined;
  // Whitespace-collapsed text; lineOf has one entry per UTF-16 unit of `flat`.
  const src = text.split(/\r\n|\n|\r/);
  let flat = '';
  const lineOf: number[] = [];
  let pendingSpace = false;
  src.forEach((line, n) => {
    for (let k = 0; k < line.length; k++) {
      if (/\s/.test(line[k]!)) {
        pendingSpace = flat !== '';
        continue;
      }
      if (pendingSpace) {
        flat += ' ';
        lineOf.push(n);
        pendingSpace = false;
      }
      flat += line[k]!;
      lineOf.push(n);
    }
    pendingSpace = flat !== '';
  });
  const at = flat.indexOf(q);
  if (at < 0) return undefined;
  return { first: lineOf[at]!, last: lineOf[at + q.length - 1]!, src };
}

/** The quote's lines from the file with `lines` lines before and after; undefined when the file or the quote is not there. */
export async function quoteContext(index: FileIndex, file: string, quote: string, lines = CONTEXT_LINES): Promise<string | undefined> {
  const rel = index.resolve(file);
  if (rel === undefined) return undefined;
  const text = await readIndexed(index, rel);
  if (text === undefined) return undefined;
  const hit = locateQuote(text, quote);
  if (!hit) return undefined;
  // masking keeps one line per line, so the quote's line numbers still hold
  const masked = maskSecretLines(hit.src.join('\n')).split('\n');
  return masked.slice(Math.max(0, hit.first - lines), Math.min(hit.src.length, hit.last + lines + 1)).join('\n');
}

async function git(root: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run('git', args, { cwd: root, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch {
    return undefined;
  }
}

async function indexFingerprint(index: FileIndex): Promise<string> {
  const h = createHash('sha256');
  const BATCH = 64;
  for (let b = 0; b < index.files.length; b += BATCH) {
    const rows = await Promise.all(
      index.files.slice(b, b + BATCH).map(async (rel) => {
        try {
          const s = await stat(join(index.root, rel));
          return `${rel}\t${s.size}\t${s.mtimeMs}`;
        } catch {
          return `${rel}\t-`;
        }
      }),
    );
    h.update(rows.join('\n') + '\n');
  }
  return h.digest('hex');
}

/**
 * The cache key of one area's reading: prompt version, model (id, base URL, reasoning effort), area entry and hints,
 * HEAD when the root is in git, and the index fingerprint (paths, sizes, mtimes). No `git status`: greenproof's own
 * writes (laws, findings) would change it on every run, and the fingerprint already sees every edit of an indexed file.
 */
export async function codeCacheKey(o: { modelId: string; baseUrl: string; effort: string; entry: string; hints?: string; index: FileIndex }): Promise<string> {
  const head = await git(o.index.root, ['rev-parse', 'HEAD']);
  const state = `${head?.trim() ?? 'no-git'}\n${await indexFingerprint(o.index)}`;
  return createHash('sha256')
    .update(JSON.stringify([CODE_PROMPT_VERSION, o.modelId, o.baseUrl, o.effort, o.entry, o.hints ?? '', state]))
    .digest('hex');
}

export function codeCachePath(dir: string, area: string): string {
  if (!AREA_NAME_RE.test(area)) throw new Error(`Invalid area name "${area}": latin letters, digits, _ and -`);
  return join(dir, 'greenproof', 'code', `${area}.json`);
}

const cacheFileSchema = z.object({ key: z.string(), evidence: evidenceSchema, dropped: z.array(droppedSchema), at: z.string() });

export async function loadCodeCache(dir: string, area: string, key: string): Promise<CodeResult | undefined> {
  try {
    const parsed = cacheFileSchema.safeParse(JSON.parse(await readFile(codeCachePath(dir, area), 'utf8')));
    if (!parsed.success || parsed.data.key !== key) return undefined;
    return { evidence: parsed.data.evidence, dropped: parsed.data.dropped };
  } catch {
    return undefined;
  }
}

export async function saveCodeCache(dir: string, area: string, key: string, v: CodeResult): Promise<void> {
  const path = codeCachePath(dir, area);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ key, evidence: v.evidence, dropped: v.dropped, at: new Date().toISOString() }, null, 2) + '\n');
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
