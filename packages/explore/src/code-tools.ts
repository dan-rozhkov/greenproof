import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { matchGlob } from '@greenproof/engine';
import { maskSecretValues } from './redact.js';
import { listRepoFiles, looksMinified, maskSecretLines, MAX_SCANNED_FILES } from './spec.js';

const MAX_FILE_BYTES = 1_000_000;
const READ_MAX_LINES = 400;
const READ_MAX_CHARS = 30_000;
const MAX_RESULTS = 200;
const GREP_LINE_CHARS = 300;
const NOT_AVAILABLE = 'not available';
const MORE_MATCHES = '… more matches';
/** Matching time one grep call may spend in its worker; a catastrophic pattern is cut off here. */
const GREP_TIMEOUT_MS = 3000;
/** Longer lines are not matched at all (they are data, and the main source of catastrophic backtracking). */
const GREP_MAX_LINE_CHARS = 2000;
export const GREP_TIMED_OUT = 'grep timed out: simplify the pattern';

/** The matcher thread: gets lines (null = skip), answers with the indices of the matching ones. */
const GREP_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const re = new RegExp(workerData.source, workerData.flags);
parentPort.on('message', (lines) => {
  const hits = [];
  for (let i = 0; i < lines.length; i++) if (lines[i] !== null && re.test(lines[i])) hits.push(i);
  parentPort.postMessage(hits);
});
`;

/**
 * Matches line batches against one regular expression in a worker thread, so that a catastrophic pattern cannot
 * freeze the process. `match` resolves `undefined` once the total matching time of this matcher passes `timeoutMs`;
 * the worker is terminated then.
 */
function regexMatcher(re: RegExp, timeoutMs: number): { match(lines: (string | null)[]): Promise<number[] | undefined>; close(): Promise<void> } {
  const worker = new Worker(GREP_WORKER, { eval: true, workerData: { source: re.source, flags: re.flags } });
  worker.unref();
  let left = timeoutMs;
  let dead = false;
  let pending: ((hits: number[] | undefined) => void) | undefined;
  const settle = (hits: number[] | undefined): void => {
    const p = pending;
    pending = undefined;
    p?.(hits);
  };
  worker.on('message', (hits: number[]) => settle(hits));
  worker.on('error', () => {
    dead = true;
    settle(undefined);
  });
  worker.on('exit', () => {
    dead = true;
    settle(undefined);
  });
  return {
    match(lines) {
      if (dead || left <= 0) return Promise.resolve(undefined);
      const t0 = Date.now();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          dead = true;
          void worker.terminate();
          settle(undefined);
        }, left);
        pending = (hits) => {
          clearTimeout(timer);
          left -= Date.now() - t0;
          resolve(hits);
        };
        worker.postMessage(lines);
      });
    },
    async close() {
      dead = true;
      await worker.terminate();
    },
  };
}

export interface FileIndex {
  /** Real path of the repository root. */
  root: string;
  /** Index-relative paths, sorted. */
  files: string[];
  capped: boolean;
  has(rel: string): boolean;
  /** Turns a model path (relative or absolute) into an index-relative path; undefined when it is not in the index. */
  resolve(path: string): string | undefined;
}

export interface ToolReply {
  text: string;
  blocked?: boolean;
}

/** Real path of `p`; when it does not exist, the real path of its nearest existing ancestor plus the rest. */
async function realish(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(await realish(parent), basename(p));
  }
}

/** The repository files a code reader may see: no secrets, vcs or vendor folders, binaries, big or minified files, symlinks out of the root. */
export async function buildFileIndex(o: { root: string; exclude?: string[]; stateFile?: string; maxFiles?: number }): Promise<FileIndex> {
  const root = await realpath(o.root);
  const exclude = new Set(await Promise.all((o.exclude ?? []).map((p) => realish(p.endsWith(sep) ? p.slice(0, -1) : p))));
  const stateReal = o.stateFile ? await realish(o.stateFile) : undefined;
  const state = stateReal && stateReal.startsWith(root + sep) ? stateReal.slice(root.length + 1).split(sep).join('/') : undefined;
  const listed = await listRepoFiles(root, exclude, state, o.maxFiles ?? MAX_SCANNED_FILES);

  const keep = new Array<boolean>(listed.files.length).fill(false);
  const BATCH = 64;
  for (let b = 0; b < listed.files.length; b += BATCH) {
    await Promise.all(
      listed.files.slice(b, b + BATCH).map(async (rel, k) => {
        const abs = join(root, rel);
        try {
          const real = await realpath(abs);
          if (!real.startsWith(root + sep)) return;
          if ((await stat(real)).size > MAX_FILE_BYTES) return;
          const buf = await readFile(real);
          if (buf.subarray(0, 8192).includes(0)) return;
          if (looksMinified(buf.toString('utf8', 0, 8192))) return;
          keep[b + k] = true;
        } catch {
          // unreadable: not indexed
        }
      }),
    );
  }
  const files = listed.files.filter((_, i) => keep[i]);
  const set = new Set(files);
  return {
    root,
    files,
    capped: listed.capped,
    has: (rel) => set.has(rel),
    resolve(path) {
      let rel = path.trim();
      if (isAbsolute(rel)) {
        if (!rel.startsWith(root + sep)) return undefined;
        rel = rel.slice(root.length + 1);
      }
      rel = normalize(rel).split(sep).join('/');
      if (rel === '..' || rel.startsWith('../')) return undefined;
      return set.has(rel) ? rel : undefined;
    },
  };
}

/** A line bound from the model: undefined when absent, null when it is not a number (a numeric string counts). */
function lineNumber(v: unknown): number | undefined | null {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' && !(typeof v === 'string' && v.trim() !== '')) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compile(pattern: string, ignoreCase: boolean): RegExp {
  const flags = ignoreCase ? 'i' : '';
  try {
    return new RegExp(pattern, flags);
  } catch {
    return new RegExp(escapeRegExp(pattern), flags);
  }
}

/** Read-only tools over a file index: they never spawn a process, write a file or open the network. */
export function makeCodeTools(
  index: FileIndex,
  secrets: string[],
): {
  ls(a: { path?: string }): Promise<ToolReply>;
  find(a: { pattern: string }): Promise<ToolReply>;
  grep(a: { pattern: string; path?: string; ignoreCase?: boolean }): Promise<ToolReply>;
  read(a: { path: string; from?: number; to?: number }): Promise<ToolReply>;
} {
  const mask = (text: string): string => maskSecretValues(text, secrets);
  const blocked = (): ToolReply => ({ text: NOT_AVAILABLE, blocked: true });
  const readIndexed = async (rel: string): Promise<string | undefined> => {
    try {
      return await readFile(join(index.root, rel), 'utf8');
    } catch {
      return undefined;
    }
  };
  /** Files under a path prefix (a directory or one file); undefined when the path leaves the index. */
  const scope = (path: string | undefined): string[] | undefined => {
    const p = (path ?? '').trim();
    if (p === '' || p === '.' || p === './') return index.files;
    const rel = index.resolve(p);
    if (rel) return [rel];
    const dir = normalize(isAbsolute(p) && p.startsWith(index.root + sep) ? p.slice(index.root.length + 1) : p)
      .split(sep)
      .join('/')
      .replace(/\/$/, '');
    if (isAbsolute(dir) || dir === '..' || dir.startsWith('../') || dir === '') return undefined;
    const inside = index.files.filter((f) => f.startsWith(`${dir}/`));
    return inside.length ? inside : undefined;
  };
  const listing = (items: string[], empty: string): ToolReply => {
    if (!items.length) return { text: empty };
    const shown = items.slice(0, MAX_RESULTS);
    return { text: mask([...shown, ...(items.length > MAX_RESULTS ? [MORE_MATCHES] : [])].join('\n')) };
  };

  return {
    async ls({ path }) {
      const files = scope(path);
      const p = (path ?? '').trim();
      const root = p === '' || p === '.' || p === './';
      if (!files) return blocked();
      const dir = root ? '' : normalize(p).split(sep).join('/').replace(/\/$/, '');
      if (!root && index.has(dir)) return { text: mask(dir) };
      const dirs = new Map<string, number>();
      const direct: string[] = [];
      for (const f of files) {
        const rest = dir ? f.slice(dir.length + 1) : f;
        const slash = rest.indexOf('/');
        if (slash < 0) direct.push(rest);
        else dirs.set(rest.slice(0, slash), (dirs.get(rest.slice(0, slash)) ?? 0) + 1);
      }
      const lines = [...[...dirs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, c]) => `${n}/ (${c})`), ...direct.sort()];
      return listing(lines, '(empty)');
    },

    async find({ pattern }) {
      const pat = pattern.trim();
      if (!pat) return { text: 'no matches' };
      const low = pat.toLowerCase();
      // a glob without a folder matches at any depth: `*.test.ts` is `**/*.test.ts`
      const glob = pat.includes('/') ? pat : `**/${pat}`;
      const hits = index.files.filter((f) => (pat.includes('*') ? matchGlob(glob, f) : f.toLowerCase().includes(low)));
      return listing(hits, 'no matches');
    },

    async grep({ pattern, path, ignoreCase }) {
      const files = scope(path);
      if (!files) return blocked();
      const matcher = regexMatcher(compile(pattern, ignoreCase === true), GREP_TIMEOUT_MS);
      const out: string[] = [];
      let more = false;
      try {
        outer: for (const f of files) {
          const text = await readIndexed(f);
          if (text === undefined) continue;
          // Mask before matching: a probe such as `^password = h` must not reveal a masked value.
          const lines = maskSecretLines(text)
            .split('\n')
            .map((l) => mask(l));
          const hits = await matcher.match(lines.map((l) => (l.length > GREP_MAX_LINE_CHARS ? null : l)));
          if (hits === undefined) return { text: GREP_TIMED_OUT };
          for (const n of hits) {
            if (out.length >= MAX_RESULTS) {
              more = true;
              break outer;
            }
            out.push(`${f}:${n + 1}: ${lines[n]!.slice(0, GREP_LINE_CHARS)}`);
          }
        }
      } finally {
        await matcher.close();
      }
      if (!out.length) return { text: 'no matches' };
      return { text: mask([...out, ...(more ? [MORE_MATCHES] : [])].join('\n')) };
    },

    async read({ path, from, to }) {
      const rel = index.resolve(path);
      if (!rel) return blocked();
      const f = lineNumber(from);
      const t = lineNumber(to);
      if (f === null || t === null || (f !== undefined && t !== undefined && t < f)) return { text: `bad range: from=${String(from)}, to=${String(to)}` };
      const text = await readIndexed(rel);
      if (text === undefined) return blocked();
      // the whole file is masked first: a PEM key block is recognised only from its BEGIN line
      const lines = maskSecretLines(text).split('\n');
      if (lines[lines.length - 1] === '') lines.pop();
      const start = Math.max(1, Math.floor(f ?? 1));
      const end = Math.min(lines.length, Math.floor(t ?? lines.length), start + READ_MAX_LINES - 1);
      if (start > lines.length) return { text: `file has ${lines.length} lines` };
      const out: string[] = [];
      let chars = 0;
      let next = start;
      for (; next <= end; next++) {
        const row = `${next}: ${lines[next - 1]!}`;
        if (out.length > 0 && chars + row.length + 1 > READ_MAX_CHARS) break;
        out.push(row);
        chars += row.length + 1;
      }
      const wanted = Math.min(lines.length, Math.floor(t ?? lines.length));
      if (next <= wanted) out.push(`… more: from=${next}`);
      return { text: mask(out.join('\n')) };
    },
  };
}
