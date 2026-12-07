import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import { submitSchema, validateEvidence, type CodeEvidence, type Dropped } from './code-evidence.js';
import { makeCodeTools, type FileIndex, type ToolReply } from './code-tools.js';
import type { ExploreConfig } from './config.js';
import { checkModelEnv, readModelEnv, type ModelClient } from './model.js';
import { maskSecretValues } from './redact.js';

export type CodeOutcomeKind = 'done' | 'cached' | 'off' | 'failed' | 'timeout' | 'budget' | 'no-answer' | 'late' | 'aborted';

export interface CodeOutcome {
  outcome: CodeOutcomeKind;
  evidence?: CodeEvidence;
  dropped: Dropped[];
  seconds: number;
  toolCalls: number;
  blocked: number;
  costUsd: number;
  /** The reader's own tokens: input + cacheRead + cacheWrite + output. */
  tokens: number;
  error?: string;
}

export interface ReadCodeOptions {
  index: FileIndex;
  area: string;
  entry: string;
  hints?: string;
  model: ExploreConfig['model'];
  client: ModelClient;
  secrets: string[];
  maxMinutes: number;
  maxToolCalls: number;
  /** The reader's own caps; hitting one ends the run with outcome `budget`. */
  maxUsd: number;
  maxTokens: number;
  signal?: AbortSignal;
  /** User-facing progress lines (Russian). */
  onProgress?: (line: string) => void;
  /** Tests: replaces the provider stream (pi-agent-core `streamFn`). */
  streamFn?: unknown;
}

export const CODE_READER_SYSTEM_PROMPT = `You study the source code of a web application to prepare the testing of one area of its UI.
Your tools are read-only: ls, find, grep and read over the repository. You never run code. You finish only by calling submit; a plain text answer is not an answer.

What to find, for the given area:
- Where it lives: routes, controllers, forms, fields, and the data transformations behind them (parsers, formatters, rounding, totals, ordering, limits, defaults).
- Facts: what the application's own tests, docs, schemas and translations state about those fields and behaviours. Quote verbatim, 1 to 8 lines, with the real file and the line where the quote starts. A quote that is not in the file is dropped.
- Suspicions: places where the implementation looks inconsistent with a fact, or handles an edge value the tests never try (decimals, rounding, empty or zero, time zones, locales, limits). Give a concrete input and the visible output that is right for it, computed exactly from a cited fact, and how a user reproduces it in the UI in the words of the UI. Cite the facts in truth by their ids: F1 is the first fact you submit.

Truth comes only from tests, docs, schemas and translations. The implementation is the map: it tells you where to look, never what is correct. A test that asserts a value is truth; a test that lacks a case is only a hint. Do not cite implementation files as facts.
Work in few steps: find the area's code, read its tests and docs, then submit. At most 40 facts and 8 suspicions, best confidence first. Do not invent files, lines or quotes.`;

const NUDGE = 'You have not called submit. Finish now: call submit with the facts you quoted and your suspicions (empty arrays if there are none).';

/** Reason shown for every non-submit call once the reader is wrapping up. */
const WRAP_UP = 'The reading budget is nearly spent: no more reading. Call submit now with the facts you already quoted and your suspicions (empty arrays if there are none).';

/** Share of each cap after which only submit may run, so a run near its cap still returns what it found. */
export const WRAP_UP_AT = { usd: 0.7, tokens: 0.7, toolCalls: 0.8, time: 0.75 } as const;

/** At least this many of the newest tool results stay whole. */
const KEEP_RESULTS = 16;
/**
 * Old results are stubbed in batches of this size, so the request prefix stays the same for several calls in a row
 * and the provider's prompt cache keeps working (stubbing one result per call would change the prefix every time).
 */
const STUB_STEP = 8;
/** After an abort, how long to wait for the provider stream to wind down before giving up on it. */
const ABORT_GRACE_MS = 2000;
const PROGRESS_EVERY = 25;
/** `reasoning` is on for every model; the effort comes from `explore.model.reasoning_effort`. */
export const CODE_DEFAULT_EFFORT = 'low';

/** Dynamic-import failure of an optional dependency. */
const isMissingModule = (e: unknown): boolean => (e as { code?: string })?.code === 'ERR_MODULE_NOT_FOUND';

const text = (t: string) => [{ type: 'text' as const, text: t }];

function submitParameters(): object {
  const { $schema: _omit, ...schema } = z.toJSONSchema(submitSchema) as Record<string, unknown>;
  return schema;
}

function buildTools(o: { index: FileIndex; secrets: string[]; onBlocked: () => void; onSubmit: (r: { evidence: CodeEvidence; dropped: Dropped[] }) => void }): AgentTool<any>[] {
  const code = makeCodeTools(o.index, o.secrets);
  const reply = (r: ToolReply) => {
    if (r.blocked) o.onBlocked();
    return { content: text(maskSecretValues(r.text, o.secrets)), details: undefined };
  };
  const str = { type: 'string' };
  const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
  return [
    {
      name: 'ls',
      label: 'ls',
      description: 'List a folder of the repository: sub-folders with file counts and files. Without path, the repository root.',
      parameters: obj({ path: str }),
      execute: async (_id, p: { path?: string }) => reply(await code.ls(p)),
    },
    {
      name: 'find',
      label: 'find',
      description: 'Find repository files by glob or by substring of the path. At most 200 results.',
      parameters: obj({ pattern: str }, ['pattern']),
      execute: async (_id, p: { pattern: string }) => reply(await code.find(p)),
    },
    {
      name: 'grep',
      label: 'grep',
      description: 'Search file lines with a JavaScript regular expression (an invalid one is searched literally), optionally under a path. At most 200 matching lines.',
      parameters: obj({ pattern: str, path: str, ignoreCase: { type: 'boolean' } }, ['pattern']),
      execute: async (_id, p: { pattern: string; path?: string; ignoreCase?: boolean }) => reply(await code.grep(p)),
    },
    {
      name: 'read',
      label: 'read',
      description: 'Read numbered lines of one repository file (from and to are 1-based, inclusive). At most 400 lines per call.',
      parameters: obj({ path: str, from: { type: 'number' }, to: { type: 'number' } }, ['path']),
      execute: async (_id, p: { path: string; from?: number; to?: number }) => reply(await code.read(p)),
    },
    {
      name: 'submit',
      label: 'submit',
      description: 'Finish: submit the cited facts and the suspicions. Facts must quote tests, docs, schemas or translations verbatim. The only way to end the run.',
      parameters: submitParameters(),
      execute: async (_id, params: unknown) => {
        const parsed = submitSchema.safeParse(params);
        if (!parsed.success) {
          throw new Error(`Invalid submit arguments: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
        }
        const result = await validateEvidence(parsed.data, o.index);
        o.onSubmit(result);
        const dropped = result.dropped.length > 0 ? ` (${result.dropped.length} items dropped)` : '';
        return { content: text(`Submitted${dropped}.`), details: undefined, terminate: true };
      },
    },
  ];
}

/** One-line stub for an old tool result: what was asked, not what came back. */
function stubFor(call: { name: string; arguments: Record<string, unknown> } | undefined): string {
  if (!call) return '[old tool result]';
  const a = call.arguments;
  switch (call.name) {
    case 'read': {
      const from = typeof a.from === 'number' ? a.from : 1;
      const to = typeof a.to === 'number' ? a.to : from + 399;
      return `[old tool result: read ${String(a.path)} lines ${from}-${to}]`;
    }
    case 'grep':
      return `[old tool result: grep ${String(a.pattern)} in ${typeof a.path === 'string' ? a.path : '.'}]`;
    case 'find':
      return `[old tool result: find ${String(a.pattern)}]`;
    case 'ls':
      return `[old tool result: ls ${typeof a.path === 'string' ? a.path : '.'}]`;
    default:
      return `[old tool result: ${call.name}]`;
  }
}

/** Keeps the newest KEEP_RESULTS to KEEP_RESULTS + STUB_STEP - 1 tool results whole and stubs the older ones in batches. Never mutates its input. */
export function stubOldToolResults(messages: AgentMessage[]): AgentMessage[] {
  const resultAt: number[] = [];
  messages.forEach((m, i) => {
    if ((m as { role?: string }).role === 'toolResult') resultAt.push(i);
  });
  const over = resultAt.length - KEEP_RESULTS;
  const old = new Set(resultAt.slice(0, over > 0 ? Math.floor(over / STUB_STEP) * STUB_STEP : 0));
  if (old.size === 0) return messages;
  const calls = new Map<string, { name: string; arguments: Record<string, unknown> }>();
  for (const m of messages) {
    const a = m as { role?: string; content?: { type: string; id?: string; name?: string; arguments?: Record<string, unknown> }[] };
    if (a.role !== 'assistant' || !Array.isArray(a.content)) continue;
    for (const b of a.content) if (b.type === 'toolCall' && b.id && b.name) calls.set(b.id, { name: b.name, arguments: b.arguments ?? {} });
  }
  return messages.map((m, i) => {
    if (!old.has(i)) return m;
    const r = m as { toolCallId: string };
    return { ...(m as object), content: text(stubFor(calls.get(r.toolCallId))) } as AgentMessage;
  });
}

/** GREENPROOF_MODEL_LOG: the reader's whole transcript (masked) in one file, like the other model calls. Never throws. */
async function logTranscript(messages: AgentMessage[], secrets: string[]): Promise<void> {
  const logDir = process.env.GREENPROOF_MODEL_LOG;
  if (!logDir) return;
  try {
    await mkdir(logDir, { recursive: true });
    await writeFile(join(logDir, `${Date.now()}-code-reader.json`), maskSecretValues(JSON.stringify({ purpose: 'code-reader', messages }, null, 2), secrets) + '\n');
  } catch {
    // a debug log must never break the reader
  }
}

type AssistantLike = {
  role?: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total?: number; totalFromProvider?: boolean } };
};

/**
 * Reads the repository for one area with a pi agent loop and greenproof's own read-only tools and returns validated
 * evidence. Never rejects: every failure is an outcome. pi modules are loaded here, dynamically.
 */
export async function readCode(o: ReadCodeOptions): Promise<CodeOutcome> {
  const t0 = Date.now();
  let toolCalls = 0;
  let blocked = 0;
  let costUsd = 0;
  let tokens = 0;
  const secrets = [...o.secrets];
  const done = (outcome: CodeOutcomeKind, extra: { evidence?: CodeEvidence; dropped?: Dropped[]; error?: string } = {}): CodeOutcome => ({
    outcome,
    dropped: extra.dropped ?? [],
    ...(extra.evidence ? { evidence: extra.evidence } : {}),
    seconds: (Date.now() - t0) / 1000,
    toolCalls,
    blocked,
    costUsd,
    tokens,
    ...(extra.error !== undefined ? { error: maskSecretValues(extra.error, secrets) } : {}),
  });

  try {
    if (o.signal?.aborted) return done('aborted');
    if (o.client.exhausted()) return done('budget', { error: 'the shared model budget is already spent' });
    const env = readModelEnv(o.model);
    checkModelEnv(env);
    if (env.apiKey) secrets.push(env.apiKey);
    const modelId = process.env.GREENPROOF_CODE_MODEL || env.modelId;

    let core: typeof import('@earendil-works/pi-agent-core');
    let streamFn: unknown = o.streamFn;
    try {
      core = await import('@earendil-works/pi-agent-core');
      if (streamFn === undefined) streamFn = (await import('@earendil-works/pi-ai/api/openai-completions')).streamSimple;
    } catch (e) {
      if (isMissingModule(e)) return done('off', { error: 'code reader needs the optional packages @earendil-works/pi-agent-core and @earendil-works/pi-ai' });
      throw e;
    }

    const price = o.model.price;
    const model = {
      id: modelId,
      name: modelId,
      api: 'openai-completions',
      provider: 'greenproof',
      baseUrl: env.baseUrl,
      reasoning: true,
      input: ['text'],
      cost: { input: price?.input ?? 0, output: price?.output ?? 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: o.model.max_output_tokens ?? 16_000,
      ...(o.model.headers ? { headers: o.model.headers } : {}),
      // Same rule as ModelClient: max_completion_tokens only for api.openai.com unless the config says otherwise.
      compat: { maxTokensField: o.model.max_tokens_param ?? (new URL(env.baseUrl).hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens') },
    };

    let submitted: { evidence: CodeEvidence; dropped: Dropped[] } | undefined;
    let budgetHit = false;
    let limitHit = false;
    let wrapUp = false;
    let timedOut = false;
    let abortedByCaller = false;
    let lastError: string | undefined;

    const agent = new core.Agent({
      initialState: {
        systemPrompt: CODE_READER_SYSTEM_PROMPT,
        model: model as never,
        tools: buildTools({ index: o.index, secrets, onBlocked: () => void blocked++, onSubmit: (r) => void (submitted = r) }),
        thinkingLevel: o.model.reasoning_effort ?? CODE_DEFAULT_EFFORT,
      },
      streamFn: streamFn as never,
      toolExecution: 'sequential',
      getApiKey: () => env.apiKey ?? 'unused',
      // The same request body fields as the other model calls (OpenRouter: usage.include); the request's own fields win.
      onPayload: (payload) => ({ ...env.extraBody, ...(payload as object) }),
      transformContext: async (messages) => maskSecretValues(stubOldToolResults(messages), secrets),
      // The count itself is taken from tool_execution_start (it also sees calls with invalid arguments); this only refuses to run the excess call.
      beforeToolCall: async (ctx) => {
        if (limitHit) return { block: true, reason: `Tool-call limit (${o.maxToolCalls}) reached; the run is over.` };
        if (wrapUp && ctx.toolCall.name !== 'submit') return { block: true, reason: WRAP_UP };
        return undefined;
      },
    });

    let wake: () => void = () => {};
    const stopped = new Promise<void>((resolve) => (wake = resolve));
    const stop = (): void => {
      agent.abort();
      wake();
    };
    const startWrapUp = (why: string): void => {
      if (wrapUp) return;
      wrapUp = true;
      o.onProgress?.(`Код: чтение исходников, завершаю (${why})`);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, o.maxMinutes * 60_000);
    const wrapTimer = setTimeout(() => startWrapUp('время'), o.maxMinutes * 60_000 * WRAP_UP_AT.time);
    wrapTimer.unref?.();
    const onAbort = (): void => {
      abortedByCaller = true;
      stop();
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });

    agent.subscribe((ev) => {
      if (ev.type === 'tool_execution_start') {
        if (toolCalls >= o.maxToolCalls) {
          limitHit = true;
          stop();
          return;
        }
        toolCalls++;
        if (toolCalls >= o.maxToolCalls * WRAP_UP_AT.toolCalls) startWrapUp('вызовы инструментов');
        if (toolCalls === 1 || toolCalls % PROGRESS_EVERY === 0) o.onProgress?.(`Код: чтение исходников, вызовов инструментов ${toolCalls}`);
        return;
      }
      if (ev.type !== 'message_end') return;
      const m = ev.message as AssistantLike;
      if (m.role !== 'assistant' || !m.usage) return;
      if (m.stopReason === 'error') lastError = m.errorMessage ?? 'the model request failed';
      const u = m.usage;
      const fromProvider = u.cost?.totalFromProvider === true && typeof u.cost.total === 'number' ? u.cost.total : undefined;
      const input = u.input + u.cacheRead + u.cacheWrite;
      const cost = fromProvider ?? (price ? (input * price.input + u.output * price.output) / 1_000_000 : undefined);
      tokens += input + u.output;
      if (cost !== undefined) {
        costUsd += cost;
        // The reader has its own caps: its USD joins the shared spend, its tokens never count toward model_tokens.
        o.client.chargeUsd?.(cost);
      }
      if (costUsd >= o.maxUsd * WRAP_UP_AT.usd) startWrapUp('бюджет $');
      else if (tokens >= o.maxTokens * WRAP_UP_AT.tokens) startWrapUp('бюджет токенов');
      if (!budgetHit && (costUsd >= o.maxUsd || tokens >= o.maxTokens)) {
        budgetHit = true;
        lastError = costUsd >= o.maxUsd ? `code reader budget reached: $${costUsd.toFixed(4)} of $${o.maxUsd}` : `code reader token limit reached: ${tokens} of ${o.maxTokens}`;
        stop();
      }
    });

    const first = maskSecretValues(
      [`Area: ${o.area}`, `Entry route: ${o.entry}`, ...(o.hints ? [`Hints from the project owner: ${o.hints}`] : []), `Repository: ${o.index.files.length} files${o.index.capped ? ' (index capped)' : ''}.`].join('\n'),
      secrets,
    );
    const halted = (): boolean => budgetHit || limitHit || timedOut || abortedByCaller;
    const run = (async () => {
      await agent.prompt(first);
      if (!submitted && !halted() && !lastError) await agent.prompt(NUDGE);
    })().catch((e: unknown) => {
      lastError = e instanceof Error ? e.message : String(e);
    });

    try {
      await Promise.race([run, stopped.then(() => new Promise<void>((resolve) => setTimeout(resolve, ABORT_GRACE_MS).unref()))]);
    } finally {
      clearTimeout(timer);
      clearTimeout(wrapTimer);
      o.signal?.removeEventListener('abort', onAbort);
    }
    await logTranscript(agent.state.messages, secrets);

    if (submitted) return done('done', submitted);
    if (budgetHit) return done('budget', { error: lastError });
    if (limitHit) return done('failed', { error: `tool-call limit (${o.maxToolCalls}) reached` });
    if (timedOut) return done('timeout', { error: `time limit (${o.maxMinutes} min) reached` });
    if (abortedByCaller) return done('aborted');
    if (lastError) return done('failed', { error: lastError });
    return done('no-answer');
  } catch (e) {
    return done('failed', { error: e instanceof Error ? e.message : String(e) });
  }
}
