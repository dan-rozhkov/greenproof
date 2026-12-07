import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { buildFileIndex, type FileIndex } from '../src/code-tools.js';
import { CODE_READER_SYSTEM_PROMPT, readCode, type ReadCodeOptions } from '../src/code-reader.js';
import { createModelClient, type ModelClient } from '../src/model.js';

let dir: string;
let index: FileIndex;

const TEST_FILE = ['<?php', 'class DurationTest {', '  // 1.5 hours is 1:30', '  function testDecimal() { assertSame(5400, parse("1.5")); }', '}'].join('\n');

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'code-reader-'));
  await mkdir(join(dir, 'src/Utils'), { recursive: true });
  await mkdir(join(dir, 'tests/Utils'), { recursive: true });
  await writeFile(join(dir, 'src/Utils/Duration.php'), '<?php\nclass Duration { function parseDecimal($s) { return 1; } }\n');
  await writeFile(join(dir, 'tests/Utils/DurationTest.php'), TEST_FILE);
  index = await buildFileIndex({ root: dir });
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

type Step = { text?: string; calls?: { name: string; args: unknown }[]; delayMs?: number; usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number; cost?: number } };

function assistant(step: Step, model: { id: string }): AssistantMessage {
  const u = step.usage ?? { input: 10, output: 5 };
  const content: AssistantMessage['content'] = [];
  if (step.text !== undefined) content.push({ type: 'text', text: step.text });
  (step.calls ?? []).forEach((c, i) => content.push({ type: 'toolCall', id: `call_${Math.random().toString(36).slice(2)}_${i}`, name: c.name, arguments: c.args as never }));
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'greenproof',
    model: model.id,
    usage: {
      input: u.input,
      output: u.output,
      cacheRead: u.cacheRead ?? 0,
      cacheWrite: u.cacheWrite ?? 0,
      totalTokens: u.input + u.output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: u.cost ?? 0, ...(u.cost !== undefined ? { totalFromProvider: true } : {}) },
    },
    stopReason: step.calls?.length ? 'toolUse' : 'stop',
    timestamp: Date.now(),
  };
}

/** Replays scripted assistant messages; records a deep copy of every request context. Plain text "ok" when the script is over. */
function fake(script: Step[]) {
  const requests: { role: string; text: string }[][] = [];
  let n = 0;
  const streamFn = (model: { id: string }, context: { messages: unknown[] }, options?: { signal?: AbortSignal }) => {
    requests.push(
      (context.messages as { role: string; content: unknown }[]).map((m) => ({
        role: m.role,
        text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      })),
    );
    const step = script[n++] ?? { text: 'ok' };
    const stream = createAssistantMessageEventStream();
    const msg = assistant(step, model);
    queueMicrotask(async () => {
      // like a real provider stream: an already aborted request ends at once
      if (options?.signal?.aborted) {
        stream.push({ type: 'error', reason: 'aborted', error: { ...assistant({ text: '', usage: { input: 0, output: 0 } }, model), content: [], stopReason: 'aborted' } });
        return;
      }
      stream.push({ type: 'start', partial: msg });
      if (step.delayMs) {
        const aborted = await new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), step.delayMs);
          options?.signal?.addEventListener('abort', () => (clearTimeout(t), resolve(true)), { once: true });
        });
        if (aborted) {
          stream.push({ type: 'error', reason: 'aborted', error: { ...msg, stopReason: 'aborted' } });
          return;
        }
      }
      stream.push({ type: 'done', reason: step.calls?.length ? 'toolUse' : 'stop', message: msg });
    });
    return stream;
  };
  return { streamFn, requests };
}

/** A shared client that records the reader's USD charges; `charge` (shared tokens) must never be called by the reader. */
function client(opts: { exhausted?: boolean } = {}) {
  const charges: number[] = [];
  const c = {
    charge: () => {
      throw new Error('the reader must not charge shared tokens');
    },
    chargeUsd: (usd: number) => void charges.push(usd),
    exhausted: () => opts.exhausted === true,
  } as unknown as ModelClient;
  return { c, charges };
}

const MODEL: ReadCodeOptions['model'] = { api_key_env: 'GP_TEST_NO_SUCH_KEY', structured: 'json_schema', base_url: 'http://127.0.0.1:9/v1', id: 'fake/model' };

function opts(streamFn: unknown, c: ModelClient, extra: Partial<ReadCodeOptions> = {}): ReadCodeOptions {
  return { index, area: 'timesheet', entry: '/timesheet', model: MODEL, client: c, secrets: [], maxMinutes: 5, maxToolCalls: 100, maxUsd: 0.3, maxTokens: 5_000_000, streamFn, ...extra };
}

const VALID = {
  facts: [
    { about: 'decimal hours', says: '1.5 is 1:30', file: 'tests/Utils/DurationTest.php', line: 3, quote: '// 1.5 hours is 1:30', kind: 'test' },
    { about: 'invented', says: 'nothing', file: 'tests/Utils/DurationTest.php', line: 1, quote: 'this text is not in the file', kind: 'test' },
  ],
  suspicions: [{ title: 'decimal truncated', where: 'src/Utils/Duration.php:2', truth: ['F1'], steps: 'type 1.5 in Duration', confidence: 0.8 }],
};

describe('readCode', () => {
  it('system prompt states the contract', () => {
    for (const w of ['submit', 'read-only', 'verbatim', 'tests', 'map']) expect(CODE_READER_SYSTEM_PROMPT).toContain(w);
  });

  it('grep -> read -> submit finishes with validated evidence and charges the USD of every priced message', async () => {
    const f = fake([
      { calls: [{ name: 'grep', args: { pattern: 'parseDecimal' } }], usage: { input: 100, output: 7, cacheRead: 20, cacheWrite: 3, cost: 0.01 } },
      { calls: [{ name: 'read', args: { path: 'tests/Utils/DurationTest.php' } }] },
      { calls: [{ name: 'submit', args: VALID }] },
    ]);
    const { c, charges } = client();
    const progress: string[] = [];
    const r = await readCode(opts(f.streamFn, c, { onProgress: (l) => progress.push(l) }));
    expect(r.error).toBeUndefined();
    expect(r.outcome).toBe('done');
    expect(r.toolCalls).toBe(3);
    expect(r.evidence?.facts).toHaveLength(1);
    expect(r.dropped.map((d) => d.reason)).toEqual(['not-in-file']);
    expect(r.evidence?.suspicions).toHaveLength(1);
    // only the first message has a known cost (no price in the config): only it is charged
    expect(charges).toEqual([0.01]);
    expect(r.costUsd).toBeCloseTo(0.01);
    expect(r.tokens).toBe(123 + 7 + 15 + 15);
    expect(progress.length).toBeGreaterThan(0);
  });

  it('a path outside the index is "not available" and counted as blocked', async () => {
    const f = fake([{ calls: [{ name: 'read', args: { path: '/etc/hosts' } }] }, { calls: [{ name: 'submit', args: { facts: [], suspicions: [] } }] }]);
    const r = await readCode(opts(f.streamFn, client().c));
    expect(r.blocked).toBe(1);
    expect(r.outcome).toBe('done');
    expect(f.requests[1]!.some((m) => m.role === 'toolResult' && m.text.includes('not available'))).toBe(true);
  });

  it('an invalid submit comes back as a tool error naming the problem; a valid one then finishes', async () => {
    const f = fake([{ calls: [{ name: 'submit', args: { facts: 'x', suspicions: [] } }] }, { calls: [{ name: 'submit', args: VALID }] }]);
    const r = await readCode(opts(f.streamFn, client().c));
    const second = f.requests[1]!.filter((m) => m.role === 'toolResult');
    expect(second).toHaveLength(1);
    expect(second[0]!.text).toMatch(/facts/);
    expect(second[0]!.text).toMatch(/Validation failed|invalid|expected/i);
    expect(r.outcome).toBe('done');
    expect(r.toolCalls).toBe(2);
  });

  it('plain text twice: exactly one steering message mentioning submit, then no-answer', async () => {
    const f = fake([{ text: 'I looked around' }, { text: 'still thinking' }]);
    const r = await readCode(opts(f.streamFn, client().c));
    expect(r.outcome).toBe('no-answer');
    const lastReq = f.requests.at(-1)!;
    const steering = lastReq.filter((m) => m.role === 'user' && m.text.includes('submit'));
    expect(steering).toHaveLength(1);
    expect(f.requests).toHaveLength(2);
  });

  it('plain text once after a nudge may still submit', async () => {
    const f = fake([{ text: 'hmm' }, { calls: [{ name: 'submit', args: VALID }] }]);
    const r = await readCode(opts(f.streamFn, client().c));
    expect(r.outcome).toBe('done');
  });

  it('tool-call limit fails with a message about the limit', async () => {
    const call = { name: 'ls', args: {} };
    const f = fake([{ calls: [call] }, { calls: [call] }, { calls: [call] }, { calls: [call] }]);
    const r = await readCode(opts(f.streamFn, client().c, { maxToolCalls: 2 }));
    expect(r.outcome).toBe('failed');
    expect(r.error).toMatch(/tool-call limit/);
    expect(r.toolCalls).toBe(2);
  });

  it('time limit gives timeout', async () => {
    const f = fake([{ text: 'slow', delayMs: 5000 }]);
    const t0 = Date.now();
    const r = await readCode(opts(f.streamFn, client().c, { maxMinutes: 0.001 }));
    expect(r.outcome).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('the own max_usd cap gives budget', async () => {
    const f = fake([{ calls: [{ name: 'ls', args: {} }], usage: { input: 10, output: 5, cost: 0.2 } }, { calls: [{ name: 'ls', args: {} }], usage: { input: 10, output: 5, cost: 0.2 } }, { calls: [{ name: 'submit', args: VALID }] }]);
    const { c, charges } = client();
    const r = await readCode(opts(f.streamFn, c, { maxUsd: 0.3 }));
    expect(r.outcome).toBe('budget');
    expect(r.error).toMatch(/code reader budget/);
    expect(r.evidence).toBeUndefined();
    expect(charges).toEqual([0.2, 0.2]);
  });

  it('a shared client already exhausted: budget at once, no model request', async () => {
    const f = fake([{ calls: [{ name: 'submit', args: VALID }] }]);
    const r = await readCode(opts(f.streamFn, client({ exhausted: true }).c));
    expect(r.outcome).toBe('budget');
    expect(f.requests).toHaveLength(0);
  });

  it('reader tokens never drain the shared model_tokens: a 2M-token reader leaves a 300k shared client untouched', async () => {
    const shared = createModelClient({ model: { ...MODEL, price: { input: 0.01, output: 0.01 } }, budgetUsd: 5, budgetTokens: 300_000, secrets: [], transport: () => { throw new Error('no network'); } });
    const big = { calls: [{ name: 'ls', args: {} }], usage: { input: 150_000, output: 50_000, cacheRead: 200_000, cacheWrite: 100_000 } };
    const f = fake(Array.from({ length: 30 }, () => big));
    const r = await readCode(opts(f.streamFn, shared, { maxTokens: 2_000_000, model: { ...MODEL, price: { input: 0.01, output: 0.01 } } }));
    expect(r.outcome).toBe('budget');
    expect(r.error).toMatch(/token limit/);
    // stops at its own cap: 4 messages of 500k tokens each
    expect(r.tokens).toBe(2_000_000);
    // the fifth request, if any, ends aborted at once
    expect(f.requests.length).toBeLessThanOrEqual(5);
    expect(shared.exhausted()).toBe(false);
    expect(shared.spentTokens).toBe(0);
    // its USD joins the shared spend
    expect(shared.spentUsd).toBeCloseTo(r.costUsd);
    expect(r.costUsd).toBeCloseTo(0.02);
  });

  it('aborting the signal gives aborted', async () => {
    const ctl = new AbortController();
    const f = fake([{ text: 'slow', delayMs: 5000 }]);
    setTimeout(() => ctl.abort(), 50);
    const r = await readCode(opts(f.streamFn, client().c, { signal: ctl.signal }));
    expect(r.outcome).toBe('aborted');
  });

  it('a stream that throws gives failed, never a rejection', async () => {
    const r = await readCode(opts(() => { throw new Error('boom s3cr3t'); }, client().c, { secrets: ['s3cr3t'] }));
    expect(r.outcome).toBe('failed');
    expect(r.error).toContain('boom');
    expect(r.error).not.toContain('s3cr3t');
  });

  it('missing model settings give failed with the config message', async () => {
    const r = await readCode(opts(fake([]).streamFn, client().c, { model: { ...MODEL, base_url: undefined, id: undefined } }));
    expect(r.outcome).toBe('failed');
  });

  it('secrets never appear in a request', async () => {
    const f = fake([{ calls: [{ name: 'ls', args: {} }] }, { calls: [{ name: 'submit', args: VALID }] }]);
    await readCode(opts(f.streamFn, client().c, { secrets: ['s3cr3t'], hints: 'log in with password s3cr3t please' }));
    expect(f.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(f.requests)).not.toContain('s3cr3t');
  });

  it('old tool results become one-line stubs in batches of 8, keeping at least the newest 16 whole', async () => {
    const reads = Array.from({ length: 45 }, () => ({ calls: [{ name: 'read', args: { path: 'tests/Utils/DurationTest.php', from: 1, to: 3 } }] }));
    const f = fake([...reads, { calls: [{ name: 'submit', args: VALID }] }]);
    const r = await readCode(opts(f.streamFn, client().c));
    expect(r.outcome).toBe('done');
    const stubbed = (req: number) => f.requests[req]!.filter((m) => m.role === 'toolResult' && m.text.includes('[old tool result: read tests/Utils/DurationTest.php lines 1-3]')).length;
    // request n carries n tool results
    expect(stubbed(23)).toBe(0);
    expect(stubbed(24)).toBe(8);
    expect(stubbed(31)).toBe(8);
    expect(stubbed(32)).toBe(16);
    const results = f.requests[45]!.filter((m) => m.role === 'toolResult');
    expect(results).toHaveLength(45);
    expect(stubbed(45)).toBe(24);
    expect(results.slice(24).some((m) => m.text.includes('old tool result'))).toBe(false);
    expect(results[44]!.text).toContain('class DurationTest');
  });

  it('near the USD cap only submit may run, and the run still returns its evidence', async () => {
    const pricey = { calls: [{ name: 'ls', args: {} }], usage: { input: 10, output: 5, cost: 0.11 } };
    // 0.11 + 0.11 = 0.22 >= 0.7 * 0.3: the third ls is blocked, then the model submits
    const f = fake([pricey, pricey, { calls: [{ name: 'ls', args: {} }] }, { calls: [{ name: 'submit', args: VALID }] }]);
    const lines: string[] = [];
    const r = await readCode(opts(f.streamFn, client().c, { maxUsd: 0.3, onProgress: (l) => void lines.push(l) }));
    expect(r.outcome).toBe('done');
    expect(r.evidence?.facts).toHaveLength(1);
    expect(JSON.stringify(f.requests[3])).toContain('reading budget is nearly spent');
    expect(lines.some((l) => l.includes('завершаю'))).toBe(true);
  });

  it('near the tool-call limit only submit may run', async () => {
    const ls = { calls: [{ name: 'ls', args: {} }] };
    const f = fake([ls, ls, ls, ls, { calls: [{ name: 'submit', args: VALID }] }]);
    const r = await readCode(opts(f.streamFn, client().c, { maxToolCalls: 5 }));
    expect(r.outcome).toBe('done');
    // the 4th call (80% of 5) starts the wrap-up: it is blocked, not run
    expect(JSON.stringify(f.requests[4])).toContain('reading budget is nearly spent');
  });

  it('GREENPROOF_MODEL_LOG gets the masked reader transcript', async () => {
    const logDir = join(dir, 'model-log');
    process.env.GREENPROOF_MODEL_LOG = logDir;
    try {
      const f = fake([{ calls: [{ name: 'ls', args: {} }] }, { calls: [{ name: 'submit', args: VALID }] }]);
      await readCode(opts(f.streamFn, client().c, { secrets: ['s3cr3t'], hints: 'password s3cr3t' }));
    } finally {
      delete process.env.GREENPROOF_MODEL_LOG;
    }
    const files = (await readdir(logDir)).filter((n) => n.endsWith('-code-reader.json'));
    expect(files).toHaveLength(1);
    const body = await readFile(join(logDir, files[0]!), 'utf8');
    expect(body).toContain('"purpose": "code-reader"');
    expect(body).toContain('submit');
    expect(body).not.toContain('s3cr3t');
  });
});
