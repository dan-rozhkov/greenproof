import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import OpenAI from 'openai';
import { z } from 'zod';
import type { ExploreConfig } from './config.js';
import { redact } from './redact.js';

export type StructuredMode = 'json_schema' | 'json_object' | 'prompt';

export type Transport = (body: {
  model: string;
  purpose: string;
  system: string;
  user: string;
  maxTokens: number;
  schema: z.ZodType<unknown>;
  structured: StructuredMode;
  reasoningEffort?: 'low' | 'medium' | 'high';
  price?: { input: number; output: number };
  headers?: Record<string, string>;
  baseUrl?: string;
  apiKeyEnv?: string;
}) => Promise<{
  /** Уже разобранное значение (кассета, тесты). */
  value?: unknown;
  /** Сырой текст ответа модели: `generate` сам разберёт его как JSON. */
  text?: string;
  inputTokens: number;
  outputTokens: number;
  /** Стоимость, если её сообщил провайдер или посчитана по `price`. */
  costUsd?: number;
  stop: 'end_turn' | 'refusal' | 'max_tokens';
  refusalCategory?: string;
}>;

export interface ModelClient {
  generate<T>(req: { purpose: string; system: string; payload: unknown; schema: z.ZodType<T>; maxTokens?: number }): Promise<T>;
  /** Потрачено $ (только по вызовам, где стоимость известна). */
  readonly spentUsd: number;
  readonly spentTokens?: number;
  /** Известна ли стоимость хотя бы одного вызова. */
  readonly costKnown?: boolean;
}

export class ModelBudgetError extends Error {}
export class ModelRefusalError extends Error {}
export class ModelOutputError extends Error {}
export class ModelAuthError extends Error {}
/** Модель не настроена: CLI отдаёт код 2 (наследник `ModelAuthError`). */
export class ModelConfigError extends ModelAuthError {}

const NO_MODEL_MESSAGE =
  'Не указана модель: задайте explore.model.id и explore.model.base_url (или GREENPROOF_LLM_MODEL и GREENPROOF_LLM_BASE_URL)';

type OpenAILike = { chat: { completions: { create: (params: any, options?: any) => Promise<any> } } };

const UNSUPPORTED_KEYS = new Set([
  'minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties', 'patternProperties', 'propertyNames',
  'unevaluatedProperties', 'unevaluatedItems', 'contains', 'minContains', 'maxContains', 'default', '$schema', 'examples',
]);

/** Приводит JSON Schema к strict-подмножеству structured outputs: additionalProperties:false, все свойства в required, без неподдерживаемых ключей. */
export function toStrictSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toStrictSchema);
  if (node === null || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (UNSUPPORTED_KEYS.has(k)) continue;
    if (k === 'properties' && v && typeof v === 'object') {
      const required = new Set(Array.isArray(src.required) ? (src.required as string[]) : []);
      const props: Record<string, unknown> = {};
      for (const [name, sub] of Object.entries(v as Record<string, unknown>)) {
        const strict = toStrictSchema(sub);
        props[name] = required.has(name) ? strict : { anyOf: [strict, { type: 'null' }] };
      }
      out.properties = props;
    } else if (k === 'oneOf') {
      out.anyOf = toStrictSchema(v);
    } else if (k === 'required') {
      continue;
    } else {
      out[k] = toStrictSchema(v);
    }
  }
  if (out.properties && typeof out.properties === 'object') {
    out.required = Object.keys(out.properties);
    out.additionalProperties = false;
  } else if (src.type === 'object' && out.additionalProperties === undefined) {
    out.additionalProperties = false;
    out.required = [];
  }
  return out;
}

/** Убирает `null` у полей, которые в исходной схеме необязательны (strict-режим вернул их как null). */
export function stripOptionalNulls(value: unknown, original: unknown): unknown {
  const sch = original as Record<string, any> | null;
  if (!sch || typeof sch !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => stripOptionalNulls(v, sch.items));
  if (value && typeof value === 'object') {
    const required = new Set<string>(Array.isArray(sch.required) ? sch.required : []);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const sub = sch.properties?.[k];
      if (v === null && sub && !required.has(k)) continue;
      out[k] = sub ? stripOptionalNulls(v, sub) : v;
    }
    return out;
  }
  return value;
}

/** Вырезает JSON из ответа: блок ``` или первый {..}. */
export function extractJson(text: string): string {
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) return fence[1]!.trim();
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  return a >= 0 && b > a ? text.slice(a, b + 1) : text.trim();
}

function safeUrl(u: string | undefined): string {
  if (!u) return '(не задан)';
  try {
    const x = new URL(u);
    x.username = '';
    x.password = '';
    return x.toString();
  } catch {
    return '(некорректный адрес)';
  }
}

/** Транспорт по умолчанию: Chat Completions любого OpenAI-совместимого провайдера. */
export function createOpenAITransport(client?: OpenAILike): Transport {
  let lazy: OpenAILike | undefined;
  return async (b) => {
    const key = b.apiKeyEnv ? process.env[b.apiKeyEnv] || undefined : undefined;
    const scrub = (t: string): string => (key ? t.split(key).join('***') : t);
    try {
      const c = client ?? (lazy ??= new OpenAI({ baseURL: b.baseUrl, apiKey: key ?? 'none' }) as unknown as OpenAILike);
      const jsonSchema = z.toJSONSchema(b.schema) as Record<string, unknown>;
      let system = b.system;
      let response_format: unknown;
      if (b.structured === 'json_schema') {
        response_format = { type: 'json_schema', json_schema: { name: b.purpose, strict: true, schema: toStrictSchema(jsonSchema) } };
      } else {
        if (b.structured === 'json_object') response_format = { type: 'json_object' };
        system += `\n\nОтвет — один JSON-объект строго по этой JSON Schema, без пояснений:\n${JSON.stringify(jsonSchema)}`;
      }
      const res = await c.chat.completions.create(
        {
          model: b.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: b.user },
          ],
          ...(response_format ? { response_format } : {}),
          max_completion_tokens: b.maxTokens,
          ...(b.reasoningEffort ? { reasoning_effort: b.reasoningEffort } : {}),
        },
        b.headers && Object.keys(b.headers).length > 0 ? { headers: b.headers } : undefined,
      );
      const choice = res.choices?.[0];
      const usage = res.usage ?? {};
      const inputTokens = Number(usage.prompt_tokens ?? 0);
      const outputTokens = Number(usage.completion_tokens ?? 0);
      const costUsd =
        typeof usage.cost === 'number'
          ? usage.cost
          : b.price
            ? (inputTokens * b.price.input + outputTokens * b.price.output) / 1_000_000
            : undefined;
      const base = { inputTokens, outputTokens, costUsd };
      const refusal = choice?.message?.refusal;
      if (refusal) return { ...base, stop: 'refusal', refusalCategory: String(refusal).slice(0, 200) };
      if (choice?.finish_reason === 'content_filter') return { ...base, stop: 'refusal', refusalCategory: 'content_filter' };
      if (choice?.finish_reason === 'length') return { ...base, stop: 'max_tokens' };
      const raw = typeof choice?.message?.content === 'string' ? choice.message.content : '';
      const text = b.structured === 'prompt' ? extractJson(raw) : raw;
      return { ...base, text, stop: 'end_turn' };
    } catch (e) {
      if (e instanceof OpenAI.AuthenticationError) {
        throw new ModelAuthError(`Нет доступа к модели: задайте переменную ${b.apiKeyEnv ?? 'GREENPROOF_LLM_API_KEY'}`, { cause: e });
      }
      if (e instanceof OpenAI.PermissionDeniedError || e instanceof OpenAI.NotFoundError) {
        throw new ModelAuthError(`Нет доступа к модели ${b.model}: ${scrub(e.message)}`, { cause: e });
      }
      if (e instanceof OpenAI.APIConnectionError) {
        throw new ModelOutputError(`Нет соединения с ${safeUrl(b.baseUrl)}: ${scrub(e.message)}`, { cause: e });
      }
      throw e;
    }
  };
}

const cassetteSchema = z.object({
  promptHash: z.string(),
  value: z.unknown(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
});

type Cassette = z.infer<typeof cassetteSchema>;

export function createModelClient(opts: {
  model: ExploreConfig['model'];
  budgetUsd: number;
  budgetTokens?: number;
  secrets: string[];
  transport?: Transport;
}): ModelClient {
  const baseUrl = opts.model.base_url || process.env.GREENPROOF_LLM_BASE_URL || undefined;
  const modelId = opts.model.id || process.env.GREENPROOF_LLM_MODEL || undefined;
  const mode = process.env.GREENPROOF_MODEL_MODE || undefined;
  // Кассета в режиме replay модель не зовёт: настройки модели ей не нужны.
  if (mode !== 'replay') {
    if (!baseUrl || !modelId) throw new ModelConfigError(NO_MODEL_MESSAGE);
    try {
      new URL(baseUrl);
    } catch (e) {
      throw new ModelConfigError(`Некорректный explore.model.base_url: ${safeUrl(baseUrl)}`, { cause: e });
    }
  }
  const budgetTokens = opts.budgetTokens ?? 300_000;
  const price = opts.model.price;
  const transport = opts.transport ?? createOpenAITransport();
  let spent = 0;
  let tokens = 0;
  let costKnown = false;

  return {
    get spentUsd() {
      return spent;
    },
    get spentTokens() {
      return tokens;
    },
    get costKnown() {
      return costKnown;
    },
    async generate<T>(req: { purpose: string; system: string; payload: unknown; schema: z.ZodType<T>; maxTokens?: number }): Promise<T> {
      if (costKnown && spent >= opts.budgetUsd) {
        throw new ModelBudgetError(`Бюджет модели исчерпан: потрачено $${spent.toFixed(4)} из $${opts.budgetUsd}`);
      }
      if (tokens >= budgetTokens) {
        throw new ModelBudgetError(`Лимит токенов модели исчерпан: потрачено ${tokens} из ${budgetTokens}`);
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(req.purpose)) throw new Error(`Недопустимый purpose "${req.purpose}"`);
      const user = JSON.stringify(redact(req.payload, opts.secrets), null, 2);
      const hash = createHash('sha256').update(req.system + user).digest('hex');
      if (mode !== undefined && mode !== 'replay' && mode !== 'record') {
        throw new Error(`Неизвестный GREENPROOF_MODEL_MODE "${mode}": допустимо replay или record`);
      }
      const cassetteDir = process.env.GREENPROOF_MODEL_CASSETTE;
      const file = cassetteDir ? join(cassetteDir, `${req.purpose}.json`) : undefined;
      if (mode && !file) throw new Error('GREENPROOF_MODEL_CASSETTE не задан для режима кассеты');
      const account = (i: number, o: number, costUsd: number | undefined): void => {
        tokens += i + o;
        const c = costUsd ?? (price ? (i * price.input + o * price.output) / 1_000_000 : undefined);
        if (c !== undefined) {
          spent += c;
          costKnown = true;
        }
      };

      let value: unknown;
      if (mode === 'replay') {
        let c: Cassette;
        try {
          c = cassetteSchema.parse(JSON.parse(await readFile(file!, 'utf8')));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new ModelOutputError(`нет записи кассеты ${file}`);
          throw new ModelOutputError(`кассета повреждена: ${file}`, { cause: e });
        }
        if (c.promptHash !== hash) {
          process.stderr.write(`Предупреждение: запрос не совпадает с кассетой ${file} (promptHash), ответ взят из кассеты\n`);
        }
        account(c.inputTokens, c.outputTokens, c.costUsd);
        value = c.value;
      } else {
        const r = await transport({
          model: modelId!,
          purpose: req.purpose,
          system: req.system,
          user,
          maxTokens: req.maxTokens ?? 16000,
          schema: req.schema as z.ZodType<unknown>,
          structured: opts.model.structured,
          reasoningEffort: opts.model.reasoning_effort,
          price,
          headers: opts.model.headers,
          baseUrl,
          apiKeyEnv: opts.model.api_key_env,
        });
        account(r.inputTokens, r.outputTokens, r.costUsd);
        if (r.stop === 'refusal') {
          throw new ModelRefusalError(`Модель отказалась отвечать${r.refusalCategory ? ` (${r.refusalCategory})` : ''}`);
        }
        if (r.stop === 'max_tokens') throw new ModelOutputError('Ответ модели обрезан по лимиту токенов');
        if (r.text !== undefined) {
          try {
            value = JSON.parse(r.text);
          } catch (e) {
            throw new ModelOutputError(`Ответ модели не JSON: ${(e as Error).message}`, { cause: e });
          }
          if (opts.model.structured === 'json_schema') {
            value = stripOptionalNulls(value, z.toJSONSchema(req.schema as z.ZodType<unknown>));
          }
        } else {
          value = r.value;
        }
        if (mode === 'record') {
          await mkdir(cassetteDir!, { recursive: true });
          const c: Cassette = { promptHash: hash, value, inputTokens: r.inputTokens, outputTokens: r.outputTokens, ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}) };
          await writeFile(file!, JSON.stringify(c, null, 2) + '\n');
        }
      }

      const parsed = req.schema.safeParse(value);
      if (!parsed.success) {
        throw new ModelOutputError(`Невалидный ответ модели: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
      }
      return parsed.data;
    },
  };
}
