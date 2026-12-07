import { resolve } from 'node:path';
import { codeCacheKey, loadCodeCache, saveCodeCache } from './code-evidence.js';
import { CODE_DEFAULT_EFFORT, readCode, type CodeOutcome, type ReadCodeOptions } from './code-reader.js';
import { buildFileIndex, type FileIndex } from './code-tools.js';
import { CODE_DEFAULTS, type ExploreConfig } from './config.js';
import { readModelEnv, type ModelClient } from './model.js';

export interface StartCodeReadingOptions {
  dir: string;
  area: string;
  areaCfg: { entry: string; hints?: string };
  cfg: ExploreConfig;
  client: ModelClient;
  secrets: string[];
  /** Folders and files of greenproof's own output; the reader never sees them. */
  exclude: string[];
  /** The login storage_state file (a secret); the reader never sees it. */
  stateFile?: string;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
  /** Tests: replaces `readCode`. */
  read?: (o: ReadCodeOptions) => Promise<CodeOutcome>;
}

export interface CodeReading {
  /** Settles, never rejects. */
  result: Promise<CodeOutcome>;
  /** The file index the reader works on (for the consumers' quote lookups); undefined when the reader is off. */
  index: Promise<FileIndex | undefined>;
  /** Stops the reader. Safe to call any number of times. */
  abort(): void;
}

/** Exclude list and login state file of greenproof's own files; the CLI and `runExplore` must agree on them. */
export function codeExcludes(o: { dir: string; outDir?: string; cfg: ExploreConfig }): { exclude: string[]; stateFile?: string } {
  const login = o.cfg.login;
  return {
    exclude: [resolve(o.dir, 'greenproof'), resolve(o.dir, '.greenproof'), ...(o.outDir ? [resolve(o.outDir)] : [])],
    ...(login && !('form' in login) ? { stateFile: resolve(o.dir, login.storage_state) } : {}),
  };
}

const off = (extra: Partial<CodeOutcome> = {}): CodeOutcome => ({ outcome: 'off', dropped: [], seconds: 0, toolCalls: 0, blocked: 0, costUsd: 0, tokens: 0, ...extra });

/**
 * Starts the code reader in the background (index, cache, reader). The result never rejects: every failure is an
 * outcome. Nothing runs when the reader is off in the config, or in model replay or record mode without an injected `read`.
 */
export function startCodeReading(o: StartCodeReadingOptions): CodeReading {
  const ac = new AbortController();
  const link = (): void => ac.abort();
  if (o.signal?.aborted) ac.abort();
  else o.signal?.addEventListener('abort', link, { once: true });
  const abort = (): void => {
    o.signal?.removeEventListener('abort', link);
    ac.abort();
  };

  const code = o.cfg.code ?? CODE_DEFAULTS;
  // replay and record never reach a live reader: its calls are not on cassette, so a recording would not replay
  const mode = process.env.GREENPROOF_MODEL_MODE;
  const disabled = code.reader === 'off' || ((mode === 'replay' || mode === 'record') && !o.read);
  const read = o.read ?? readCode;

  const indexP: Promise<FileIndex | undefined> = disabled
    ? Promise.resolve(undefined)
    : buildFileIndex({
        root: resolve(o.dir, o.cfg.repo ?? '.'),
        exclude: o.exclude,
        ...(o.stateFile ? { stateFile: o.stateFile } : {}),
      }).then(
        (i) => i,
        () => undefined,
      );

  const run = async (): Promise<CodeOutcome> => {
    if (disabled) return off();
    const index = await indexP;
    if (!index) return off({ error: 'repository index could not be built' });
    if (index.files.length === 0) {
      o.onProgress?.('Код: репозиторий пуст, чтение пропущено');
      return off();
    }
    if (ac.signal.aborted) return off({ outcome: 'aborted' });
    let key: string | undefined;
    try {
      const env = readModelEnv(o.cfg.model);
      key = await codeCacheKey({
        modelId: process.env.GREENPROOF_CODE_MODEL || env.modelId || '',
        baseUrl: env.baseUrl ?? '',
        effort: o.cfg.model.reasoning_effort ?? CODE_DEFAULT_EFFORT,
        entry: o.areaCfg.entry,
        ...(o.areaCfg.hints ? { hints: o.areaCfg.hints } : {}),
        index,
      });
      const hit = await loadCodeCache(o.dir, o.area, key);
      if (hit) return { outcome: 'cached', evidence: hit.evidence, dropped: hit.dropped, seconds: 0, toolCalls: 0, blocked: 0, costUsd: 0, tokens: 0 };
    } catch {
      key = undefined;
    }
    o.onProgress?.('Код: чтение исходников (фон)');
    const res = await read({
      index,
      area: o.area,
      entry: o.areaCfg.entry,
      ...(o.areaCfg.hints ? { hints: o.areaCfg.hints } : {}),
      model: o.cfg.model,
      client: o.client,
      secrets: o.secrets,
      maxMinutes: code.max_minutes,
      maxToolCalls: code.max_tool_calls,
      maxUsd: code.max_usd ?? CODE_DEFAULTS.max_usd,
      maxTokens: code.max_tokens ?? CODE_DEFAULTS.max_tokens,
      signal: ac.signal,
      ...(o.onProgress ? { onProgress: o.onProgress } : {}),
    });
    if (res.outcome === 'done' && res.evidence && key) {
      try {
        await saveCodeCache(o.dir, o.area, key, { evidence: res.evidence, dropped: res.dropped });
      } catch {
        // the cache is an optimisation
      }
    }
    return res;
  };

  const result = run().catch((e: unknown): CodeOutcome => off({ outcome: 'failed', error: e instanceof Error ? e.message : String(e) }));
  return { result, index: indexP, abort };
}

/** Awaits `p` for at most `ms` (or until `signal` aborts); `'late'` when it is still pending then. */
export function awaitWithin<T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | 'late'> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const late = new Promise<'late'>((res) => {
    timer = setTimeout(() => res('late'), Math.max(0, ms));
    if (signal?.aborted) res('late');
    else if (signal) {
      onAbort = () => res('late');
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return Promise.race([p, late]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  });
}
