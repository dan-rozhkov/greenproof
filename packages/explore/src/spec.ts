import { readdir, readFile, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { isSecretFile } from './context.js';
import type { Locator } from './observe.js';

export interface SpecExcerpt {
  file: string;
  kind: 'test' | 'doc' | 'schema' | 'i18n' | 'code';
  /** Keys of the fields this file was found for. */
  fields: string[];
  text: string;
}

export const SPEC_FILE_CHARS = 3_000;
export const SPEC_TOTAL_CHARS = 24_000;
export const SPEC_TOP_PER_FIELD = 3;
const CONTEXT_LINES = 6;
const MAX_FILE_BYTES = 1_000_000;
const MAX_CONTENT_SCORE = 10;
const GAP_LINE = '...';
export const MAX_SCANNED_FILES = 20_000;
const MASKED = '<masked>';
/** A secret-looking key, an optional closing quote, then `:`, `=` or `=>` and a value: `"password": "x"`, `'DB_PASSWORD' => 'x'`, `APP_KEY=x`. */
const SECRET_ASSIGN = /(password|passwd|secret|token|api[_-]?key|private[_-]?key|client[_-]?secret|app[_-]?key|access[_-]?key|auth)["'`]?\s*(=>|:|=)\s*\S/i;
/** A connection URL with credentials: `scheme://user:pass@host`. */
const SECRET_URL = /\w+:\/\/[^:\s/]+:[^@\s]+@/;
/** Well-known token shapes: Stripe, GitHub, Slack, AWS access key ids. */
const SECRET_TOKEN = /sk_live_|sk_test_|ghp_|xox[bp]-|AKIA[0-9A-Z]{16}/;
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

const SKIP_DIRS = new Set([
  'node_modules', 'vendor', '.git', 'dist', 'build', 'var', 'cache', '.cache', 'coverage', '.venv', 'venv', '__pycache__',
  '.next', '.nuxt', 'target', 'out', 'storage', '.idea', '.gradle', '.greenproof',
]);
const SKIP_PATHS = ['public/build', 'public/assets'];
const SKIP_FILES = /(^|\/)(package-lock\.json|composer\.lock|yarn\.lock|pnpm-lock\.yaml)$|\.(lock|map)$/;
const STOP_WORDS = new Set([
  'form', 'edit', 'input', 'field', 'name', 'select', 'textbox', 'combobox', 'button', 'create', 'new', 'save',
  'value', 'type', 'the', 'and', 'for', 'with', 'from', 'your', 'you', 'are', 'not', 'add', 'submit', 'cancel',
  'text', 'number', 'checkbox', 'radio', 'spinbutton', 'searchbox', 'required', 'optional', 'id',
]);
const KIND_BONUS: Record<SpecExcerpt['kind'], number> = { test: 6, schema: 4, doc: 3, i18n: 1, code: 0 };

/** Search keywords of an input locator: words of its name/label/value, lowercased, camelCase and punctuation split. */
export function fieldKeywords(locator: Locator): string[] {
  const raw = locator.kind === 'role' ? (locator.name ?? '') : locator.value;
  const words = raw
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .split(/[^\p{L}]+/u)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return [...new Set(words)];
}

export function specKindOf(file: string): SpecExcerpt['kind'] {
  const parts = file.split('/');
  const base = parts[parts.length - 1]!;
  const dirs = parts.slice(0, -1).map((p) => p.toLowerCase());
  if (
    dirs.some((d) => d === 'test' || d === 'tests' || d === 'spec' || d === 'specs' || d === '__tests__') ||
    /(Test|_test|\.spec|\.test)\.[^.]+$/.test(base) ||
    /^test_.+\.[^.]+$/.test(base)
  ) return 'test';
  if (/openapi|swagger|json-schema/i.test(base) || /\.(graphql|gql)$/.test(base)) return 'schema';
  if (/\.(md|rst|adoc)$/i.test(base) || dirs.includes('docs')) return 'doc';
  if (dirs.some((d) => d === 'translations' || d === 'locales' || d === 'i18n') || /\.(xlf|po)$/i.test(base)) return 'i18n';
  return 'code';
}

/** A line that alone gives a secret away: a secret key with a value, a URL with credentials, a known token shape. */
export function isSecretLine(line: string): boolean {
  return SECRET_ASSIGN.test(line) || SECRET_URL.test(line) || SECRET_TOKEN.test(line);
}

/**
 * Secret lines never leave the machine: each is replaced by `<masked>`, and so is every line of a PEM private key
 * block, from its BEGIN line through its END line. Mask a whole file before cutting it: a block cut in half is not
 * recognised.
 */
export function maskSecretLines(text: string): string {
  let pem = false;
  return text
    .split('\n')
    .map((l) => {
      if (pem || PEM_BEGIN.test(l)) {
        pem = !PEM_END.test(l);
        return MASKED;
      }
      return isSecretLine(l) ? MASKED : l;
    })
    .join('\n');
}

export function looksMinified(text: string): boolean {
  return text.slice(0, 8192).split('\n').some((l) => l.length > 1000);
}

export async function listRepoFiles(root: string, exclude: Set<string>, stateFile: string | undefined, max: number): Promise<{ files: string[]; capped: boolean }> {
  const out: string[] = [];
  let capped = false;
  async function go(rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (out.length >= max) {
        capped = true;
        return;
      }
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = join(root, r);
      if (exclude.has(abs)) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !SKIP_PATHS.some((p) => r === p || r.endsWith(`/${p}`))) await go(r);
      } else if (e.isFile() && !SKIP_FILES.test(r) && !isSecretFile(r, stateFile)) out.push(r);
    }
  }
  await go('');
  return { files: out.sort(), capped };
}

const isLetter = (c: string | undefined): boolean => c !== undefined && /\p{L}/u.test(c);

/** Whole-word, case-insensitive hit of `kw` at `i`; camelCase boundaries (parseDuration, DurationTest) count. */
function isWordAt(text: string, i: number, len: number): boolean {
  const prev = text[i - 1];
  const next = text[i + len];
  const first = text[i]!;
  const prevOk = !isLetter(prev) || (prev !== undefined && /\p{Ll}/u.test(prev) && /\p{Lu}/u.test(first));
  const nextOk = !(next !== undefined && /\p{Ll}/u.test(next));
  return prevOk && nextOk;
}

function hitLines(text: string, keywords: string[]): number[] {
  const lines = text.split('\n');
  const hits: number[] = [];
  lines.forEach((line, n) => {
    const low = line.toLowerCase();
    for (const kw of keywords) {
      let from = 0;
      for (;;) {
        const i = low.indexOf(kw, from);
        if (i < 0) break;
        if (isWordAt(line, i, kw.length)) {
          hits.push(n);
          return;
        }
        from = i + 1;
      }
    }
  });
  return hits;
}

function countHits(text: string, kw: string): number {
  const low = text.toLowerCase();
  let n = 0;
  let from = 0;
  while (n < MAX_CONTENT_SCORE) {
    const i = low.indexOf(kw, from);
    if (i < 0) break;
    if (isWordAt(text, i, kw.length)) n++;
    from = i + 1;
  }
  return n;
}

/** Basename without extension and the test marker: DurationTest.php, duration_test.py, test_duration.py, duration.spec.ts. */
function stemOf(base: string): string {
  return base
    .replace(/\.[^.]+$/, '')
    .replace(/\.(spec|test)$/i, '')
    .replace(/(Test|_test)$/, '')
    .replace(/^test_/i, '')
    .toLowerCase();
}

/** Hit lines plus context, merged; the densest ranges win when the cap does not fit them all. */
function excerptOf(text: string, keywords: string[]): string {
  const lines = text.split('\n');
  const hits = hitLines(text, keywords);
  if (!hits.length) return '';
  const ranges: { from: number; to: number; hits: number }[] = [];
  for (const h of hits) {
    const from = Math.max(0, h - CONTEXT_LINES);
    const to = Math.min(lines.length - 1, h + CONTEXT_LINES);
    const last = ranges[ranges.length - 1];
    if (last && from <= last.to + 1) {
      last.to = Math.max(last.to, to);
      last.hits++;
    } else ranges.push({ from, to, hits: 1 });
  }
  const render = (r: { from: number; to: number }): string => lines.slice(r.from, r.to + 1).join('\n');
  const chosen = new Set<number>();
  let used = 0;
  const byDensity = ranges.map((r, i) => ({ r, i })).sort((a, b) => b.r.hits / (b.r.to - b.r.from + 1) - a.r.hits / (a.r.to - a.r.from + 1) || a.i - b.i);
  for (const { r, i } of byDensity) {
    const len = render(r).length + GAP_LINE.length + 2;
    if (used + len <= SPEC_FILE_CHARS) {
      chosen.add(i);
      used += len;
    } else if (chosen.size === 0) {
      chosen.add(i);
      used = SPEC_FILE_CHARS;
    }
  }
  const parts = ranges.flatMap((r, i) => (chosen.has(i) ? [render(r)] : []));
  const first = [...chosen][0];
  if (chosen.size === 1 && first !== undefined && render(ranges[first]!).length > SPEC_FILE_CHARS) {
    return render(ranges[first]!).slice(0, SPEC_FILE_CHARS);
  }
  return parts.join(`\n${GAP_LINE}\n`).slice(0, SPEC_FILE_CHARS);
}

interface Candidate {
  file: string;
  kind: SpecExcerpt['kind'];
  /** Per keyword: path score plus capped content hits. */
  perKw: number[];
  score: number;
}

/** Keyword search over the app's own repository: tests, docs, schemas, translations and code that mention the fields. */
export async function findSpecs(opts: {
  root: string;
  fields: { key: string; keywords: string[] }[];
  budgetChars?: number;
  /** Absolute paths (files or folders) to skip: greenproof's own output must not become evidence. */
  exclude?: string[];
  /** Absolute path of the login storage_state file. */
  stateFile?: string;
  /** Scan cap (default MAX_SCANNED_FILES). */
  maxFiles?: number;
}): Promise<{ excerpts: SpecExcerpt[]; truncated: string[] }> {
  const budget = opts.budgetChars ?? SPEC_TOTAL_CHARS;
  const fields = opts.fields.filter((f) => f.keywords.length > 0);
  if (!fields.length) return { excerpts: [], truncated: [] };
  const exclude = new Set((opts.exclude ?? []).map((p) => (p.endsWith(sep) ? p.slice(0, -1) : p)));
  const state = opts.stateFile && opts.stateFile.startsWith(opts.root + sep) ? opts.stateFile.slice(opts.root.length + 1).split(sep).join('/') : undefined;
  const listed = await listRepoFiles(opts.root, exclude, state, opts.maxFiles ?? MAX_SCANNED_FILES);
  const files = listed.files;
  const notes: string[] = listed.capped ? [`spec search: scanned only the first ${opts.maxFiles ?? MAX_SCANNED_FILES} files of the repository`] : [];

  // One pass over the repository: a candidate per file and field. Texts are not kept: selected files are re-read.
  const perField: Candidate[][] = fields.map(() => []);
  const BATCH = 64;
  for (let b = 0; b < files.length; b += BATCH) {
    await Promise.all(
      files.slice(b, b + BATCH).map(async (file) => {
        const abs = join(opts.root, file);
        let text: string;
        try {
          if ((await stat(abs)).size > MAX_FILE_BYTES) return;
          const buf = await readFile(abs);
          if (buf.subarray(0, 8192).includes(0)) return;
          text = buf.toString('utf8');
        } catch {
          return;
        }
        if (looksMinified(text)) return;
        const kind = specKindOf(file);
        // The implementation is what is under test, not a statement of what is right: a bug in it would become the rule.
        if (kind === 'code') return;
        const parts = file.split('/');
        const base = parts[parts.length - 1]!.toLowerCase();
        const dirs = parts.slice(0, -1).join('/').toLowerCase();
        const stem = stemOf(parts[parts.length - 1]!);
        fields.forEach((f, i) => {
          const perKw = f.keywords.map((kw) => {
            let path = 0;
            if (base.includes(kw)) path += stem === kw ? 30 : 10;
            else if (dirs.includes(kw)) path += 3;
            return path + countHits(text, kw);
          });
          if (perKw.every((x) => x === 0)) return;
          perField[i]!.push({ file, kind, perKw, score: 0 });
        });
      }),
    );
  }

  // Rare keywords weigh more: in a form `timesheet_edit_form[duration]` the word shared by half the files says little.
  fields.forEach((f, i) => {
    const cs = perField[i]!;
    const df = f.keywords.map((_, k) => cs.filter((c) => c.perKw[k]! > 0).length);
    const w = df.map((d) => Math.log(1 + files.length / Math.max(d, 1)));
    const wmax = Math.max(...w);
    for (const c of cs) c.score = c.perKw.reduce((n, x, k) => n + x * (w[k]! / wmax), 0) + KIND_BONUS[c.kind];
  });

  // Selection: the top files per field, at least one test file among them when any test file matched.
  const chosen = new Map<string, { kind: SpecExcerpt['kind']; fields: string[] }>();
  fields.forEach((f, i) => {
    const sorted = perField[i]!.sort((a, c) => c.score - a.score || (a.file < c.file ? -1 : 1));
    let top = sorted.slice(0, SPEC_TOP_PER_FIELD);
    const bestTest = sorted.find((c) => c.kind === 'test');
    if (bestTest && !top.some((c) => c.kind === 'test')) top = [...top.slice(0, SPEC_TOP_PER_FIELD - 1), bestTest];
    for (const c of top) {
      const e = chosen.get(c.file) ?? { kind: c.kind, fields: [] };
      e.fields.push(f.key);
      chosen.set(c.file, e);
    }
  });

  const excerpts: SpecExcerpt[] = [];
  const truncated: string[] = [...notes];
  let used = 0;
  const byKey = new Map(fields.map((f) => [f.key, f.keywords]));
  for (const [file, e] of chosen) {
    const keywords = [...new Set(e.fields.flatMap((k) => byKey.get(k) ?? []))];
    let full: string;
    try {
      full = (await readFile(join(opts.root, file))).toString('utf8');
    } catch {
      continue;
    }
    const text = excerptOf(maskSecretLines(full), keywords);
    if (!text) continue;
    if (used + text.length > budget) {
      truncated.push(`${file}: spec excerpt for ${e.fields.join(', ')} did not fit (limit ${budget} characters)`);
      continue;
    }
    used += text.length;
    excerpts.push({ file, kind: e.kind, fields: e.fields, text });
  }
  return { excerpts, truncated };
}
