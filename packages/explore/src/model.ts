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
  maxTokensParam?: 'max_completion_tokens' | 'max_tokens';
  extraBody?: Record<string, unknown>;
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
  /** Обрезано по лимиту, а текста ответа нет: всё ушло на рассуждения. */
  reasoningOnly?: boolean;
}>;

export interface ModelClient {
  generate<T>(req: { purpose: string; system: string; payload: unknown; schema: z.ZodType<T>; maxTokens?: number; reasoningEffort?: 'low' | 'medium' | 'high'; fast?: true }): Promise<T>;
  /** Списывает чужой вызов (например, агента на AI SDK) с общего бюджета; бросает `ModelBudgetError`, если бюджет превышен. */
  charge(usage: { inputTokens: number; outputTokens: number; costUsd?: number }): void;
  /**
   * Adds a caller's own-budget spend (the code reader) to the spent USD only: its tokens do not count toward
   * `model_tokens`, and it never throws. Optional so that hand-built test clients need not implement it.
   */
  chargeUsd?(costUsd: number): void;
  /** Бюджет ($ или токены) исчерпан: следующий вызов модели недопустим. */
  exhausted(): boolean;
  /** Потрачено $ (только по вызовам, где стоимость известна). */
  readonly spentUsd: number;
  readonly spentTokens?: number;
  /** Известна ли стоимость хотя бы одного вызова. */
  readonly costKnown?: boolean;
  /** Предупреждения для человека (например, стоимость неизвестна при заданном model_usd). */
  readonly warnings?: readonly string[];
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
    } else if (k === 'additionalProperties' && v !== false && v !== null && typeof v === 'object') {
      throw new ModelConfigError('Схема не поддерживается в strict-режиме (словарь с произвольными ключами): используйте structured: json_object');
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
export function stripOptionalNulls(value: unknown, original: unknown, root: unknown = original): unknown {
  if (!original || typeof original !== 'object') return value;
  let sch = original as Record<string, any>;
  for (let i = 0; i < 20 && typeof sch.$ref === 'string'; i++) {
    const m = /^#\/\$defs\/(.+)$/.exec(sch.$ref);
    const next = m ? (root as Record<string, any>)?.$defs?.[m[1]!] : undefined;
    if (!next) return value;
    sch = next;
  }
  const branches: unknown[] | undefined = Array.isArray(sch.anyOf) ? sch.anyOf : Array.isArray(sch.oneOf) ? sch.oneOf : undefined;
  if (branches) {
    const isArr = Array.isArray(value);
    const isObj = !isArr && value !== null && typeof value === 'object';
    for (const br of branches) {
      const r = br as Record<string, any>;
      const t = r?.type;
      const fits = isArr ? t === 'array' : isObj ? t === 'object' || r?.properties !== undefined || r?.$ref !== undefined : false;
      if (fits) return stripOptionalNulls(value, br, root);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => stripOptionalNulls(v, sch.items, root));
  if (value && typeof value === 'object') {
    const required = new Set<string>(Array.isArray(sch.required) ? sch.required : []);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const sub = sch.properties?.[k];
      if (v === null && sub && !required.has(k)) continue;
      out[k] = sub ? stripOptionalNulls(v, sub, root) : v;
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

function hostOf(u: string | undefined): string {
  try {
    return new URL(u ?? '').hostname.toLowerCase();
  } catch {
    return '';
  }
}

const isOpenRouter = (host: string): boolean => host === 'openrouter.ai' || host.endsWith('.openrouter.ai');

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
      if (!client && !b.baseUrl) throw new ModelConfigError(NO_MODEL_MESSAGE);
      const c =
        client ??
        (lazy ??= new OpenAI({
          baseURL: b.baseUrl,
          apiKey: key ?? 'none',
          organization: null,
          project: null,
          defaultHeaders: b.headers,
        }) as unknown as OpenAILike);
      const jsonSchema = z.toJSONSchema(b.schema) as Record<string, unknown>;
      const system = `${b.system}\n\nОтвет — один JSON-объект строго по этой JSON Schema, без пояснений:\n${JSON.stringify(jsonSchema)}`;
      let response_format: unknown;
      if (b.structured === 'json_schema') {
        response_format = { type: 'json_schema', json_schema: { name: 'response', strict: true, schema: toStrictSchema(jsonSchema) } };
      } else if (b.structured === 'json_object') {
        response_format = { type: 'json_object' };
      }
      const res = await c.chat.completions.create(
        {
          ...(b.extraBody ?? {}),
          model: b.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: b.user },
          ],
          ...(response_format ? { response_format } : {}),
          [b.maxTokensParam ?? 'max_completion_tokens']: b.maxTokens,
          ...(b.reasoningEffort ? { reasoning_effort: b.reasoningEffort } : {}),
        },
        b.headers && Object.keys(b.headers).length > 0 ? { headers: b.headers } : undefined,
      );
      const choice = res?.choices?.[0];
      const providerMsg = (x: any): string | undefined => (x?.message ?? (typeof x === 'string' ? x : undefined)) as string | undefined;
      if (!choice || res.error || choice.finish_reason === 'error') {
        const m = providerMsg(res?.error) ?? providerMsg(choice?.error) ?? 'ответ без choices';
        throw new ModelOutputError(`Провайдер вернул ошибку: ${scrub(String(m))}`);
      }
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
      if (choice?.finish_reason === 'length') {
        const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
        return { ...base, stop: 'max_tokens', reasoningOnly: content.trim() === '' };
      }
      const raw = typeof choice?.message?.content === 'string' ? choice.message.content : '';
      return { ...base, text: raw, stop: 'end_turn' };
    } catch (e) {
      if (e instanceof OpenAI.AuthenticationError) {
        throw new ModelAuthError(`Нет доступа к модели: задайте переменную ${b.apiKeyEnv ?? 'GREENPROOF_LLM_API_KEY'}`, { cause: e });
      }
      if (e instanceof OpenAI.PermissionDeniedError || e instanceof OpenAI.NotFoundError) {
        const hint = /no endpoints found that can handle the requested parameters/i.test(e.message)
          ? ' (провайдер не поддерживает параметры запроса: попробуйте structured: json_object или GREENPROOF_LLM_STRUCTURED=json_object)'
          : '';
        throw new ModelAuthError(`Нет доступа к модели ${b.model}: ${scrub(e.message)}${hint}`, { cause: e });
      }
      if (e instanceof OpenAI.BadRequestError || e instanceof OpenAI.UnprocessableEntityError) {
        throw new ModelConfigError(
          `провайдер отклонил запрос: ${scrub(e.message)} (проверьте structured / max_tokens_param / reasoning_effort)`,
          { cause: e },
        );
      }
      if (e instanceof OpenAI.RateLimitError || e instanceof OpenAI.InternalServerError) {
        throw new ModelOutputError(`Провайдер недоступен: ${scrub(e.message)}`, { cause: e });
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

/** Провайдер модели из `explore.model` и окружения: общий для `ModelClient` и модели агента. */
export interface ModelEnv {
  baseUrl?: string;
  modelId?: string;
  /** Ключ из `api_key_env`; локальному провайдеру (Ollama, LM Studio) ключ не нужен. */
  apiKey?: string;
  /** Поля тела запроса: для OpenRouter — `usage.include` (стоимость в ответе) и `require_parameters`, затем `extra_body`. */
  extraBody: Record<string, unknown>;
}

export function readModelEnv(model: ExploreConfig['model']): ModelEnv {
  const baseUrl = model.base_url || process.env.GREENPROOF_LLM_BASE_URL || undefined;
  const modelId = model.id || process.env.GREENPROOF_LLM_MODEL || undefined;
  const apiKey = model.api_key_env ? process.env[model.api_key_env] || undefined : undefined;
  const extraBody = {
    ...(isOpenRouter(hostOf(baseUrl)) ? { provider: { require_parameters: true }, usage: { include: true } } : {}),
    ...(model.extra_body ?? {}),
  };
  return { baseUrl, modelId, ...(apiKey ? { apiKey } : {}), extraBody };
}

/** Модель и адрес заданы, адрес корректен; иначе `ModelConfigError`. */
export function checkModelEnv(env: ModelEnv): asserts env is ModelEnv & { baseUrl: string; modelId: string } {
  if (!env.baseUrl || !env.modelId) throw new ModelConfigError(NO_MODEL_MESSAGE);
  try {
    new URL(env.baseUrl);
  } catch (e) {
    throw new ModelConfigError(`Некорректный explore.model.base_url: ${safeUrl(env.baseUrl)}`, { cause: e });
  }
}

export function createModelClient(opts: {
  model: ExploreConfig['model'];
  budgetUsd: number;
  budgetTokens?: number;
  /** `budget.model_usd` задан явно: если стоимость так и не стала известна, выдаётся предупреждение. */
  budgetUsdExplicit?: boolean;
  secrets: string[];
  transport?: Transport;
}): ModelClient {
  const mode = process.env.GREENPROOF_MODEL_MODE || undefined;
  if (mode !== undefined && mode !== 'replay' && mode !== 'record') {
    throw new Error(`Неизвестный GREENPROOF_MODEL_MODE "${mode}": допустимо replay или record`);
  }
  const env = readModelEnv(opts.model);
  // Кассета в режиме replay модель не зовёт: настройки модели ей не нужны.
  if (mode !== 'replay') checkModelEnv(env);
  const { baseUrl, modelId, extraBody } = env;
  const budgetTokens = opts.budgetTokens ?? 300_000;
  const price = opts.model.price;
  const host = hostOf(baseUrl);
  const maxTokensParam = opts.model.max_tokens_param ?? (host === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens');
  const warnings: string[] = [];
  const transport = opts.transport ?? createOpenAITransport();
  let spent = 0;
  let tokens = 0;
  let costKnown = false;

  const account = (i: number, o: number, costUsd: number | undefined): void => {
    tokens += i + o;
    const c = costUsd ?? (price ? (i * price.input + o * price.output) / 1_000_000 : undefined);
    if (c !== undefined) {
      spent += c;
      costKnown = true;
    }
  };

  /** Бросает ModelBudgetError, если бюджет исчерпан (одна и та же граница для generate и charge). */
  const check = (): void => {
    if (costKnown && spent >= opts.budgetUsd) {
      throw new ModelBudgetError(`Бюджет модели исчерпан: потрачено $${spent.toFixed(4)} из $${opts.budgetUsd}`);
    }
    if (tokens >= budgetTokens) {
      throw new ModelBudgetError(`Лимит токенов модели исчерпан: потрачено ${tokens} из ${budgetTokens}`);
    }
  };

  return {
    charge(u) {
      account(u.inputTokens, u.outputTokens, u.costUsd);
      check();
    },
    chargeUsd(c) {
      if (!Number.isFinite(c) || c < 0) return;
      spent += c;
      costKnown = true;
    },
    exhausted: () => (costKnown && spent >= opts.budgetUsd) || tokens >= budgetTokens,
    get spentUsd() {
      return spent;
    },
    get spentTokens() {
      return tokens;
    },
    get costKnown() {
      return costKnown;
    },
    get warnings() {
      return warnings;
    },
    async generate<T>(req: { purpose: string; system: string; payload: unknown; schema: z.ZodType<T>; maxTokens?: number; reasoningEffort?: 'low' | 'medium' | 'high'; fast?: true }): Promise<T> {
      check();
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(req.purpose)) throw new Error(`Недопустимый purpose "${req.purpose}"`);
      const maxTokens = opts.model.max_output_tokens ?? req.maxTokens ?? 16000;
      const user = JSON.stringify(redact(req.payload, opts.secrets), null, 2);
      const hash = createHash('sha256').update(req.system + user).digest('hex');
      const cassetteDir = process.env.GREENPROOF_MODEL_CASSETTE;
      const file = cassetteDir ? join(cassetteDir, `${req.purpose}.json`) : undefined;
      if (mode && !file) throw new Error('GREENPROOF_MODEL_CASSETTE не задан для режима кассеты');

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
          maxTokens,
          schema: req.schema as z.ZodType<unknown>,
          structured: opts.model.structured,
          reasoningEffort: opts.model.reasoning_effort ?? req.reasoningEffort,
          price,
          headers: opts.model.headers,
          baseUrl,
          apiKeyEnv: opts.model.api_key_env,
          maxTokensParam,
          extraBody:
            req.fast && isOpenRouter(host) && !(opts.model.extra_body?.provider as { sort?: unknown } | undefined)?.sort
              ? { ...extraBody, provider: { ...(extraBody.provider as Record<string, unknown> | undefined), sort: 'throughput' } }
              : extraBody,
        });
        account(r.inputTokens, r.outputTokens, r.costUsd);
        if (opts.budgetUsdExplicit && !costKnown && warnings.length === 0) {
          warnings.push('Стоимость вызовов неизвестна: budget.model_usd не действует, работает только лимит токенов (задайте explore.model.price)');
        }
        if (r.stop === 'refusal') {
          throw new ModelRefusalError(`Модель отказалась отвечать${r.refusalCategory ? ` (${r.refusalCategory})` : ''}`);
        }
        if (r.stop === 'max_tokens') {
          throw new ModelOutputError(
            r.reasoningOnly
              ? `Ответ модели обрезан по лимиту токенов (${maxTokens}): весь лимит ушёл на рассуждения, ответа нет; попробуйте reasoning_effort: low или другую модель`
              : 'Ответ модели обрезан по лимиту токенов',
          );
        }
        if (r.text !== undefined) {
          if (r.text.trim() === '') {
            throw new ModelOutputError('Модель вернула пустой ответ (всё ушло в рассуждения?); попробуйте reasoning_effort: low или другую модель');
          }
          try {
            value = JSON.parse(r.text);
          } catch {
            try {
              value = JSON.parse(extractJson(r.text));
            } catch (e) {
              throw new ModelOutputError(`Ответ модели не JSON: ${(e as Error).message}`, { cause: e });
            }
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

      const logDir = process.env.GREENPROOF_MODEL_LOG;
      if (logDir) {
        // Debug log of every call (already redacted payload and the raw answer), one file per call.
        await mkdir(logDir, { recursive: true });
        await writeFile(join(logDir, `${Date.now()}-${req.purpose}.json`), JSON.stringify({ purpose: req.purpose, payload: JSON.parse(user), value }, null, 2) + '\n');
      }
      const parsed = req.schema.safeParse(value);
      if (!parsed.success) {
        throw new ModelOutputError(`Невалидный ответ модели: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
      }
      return parsed.data;
    },
  };
}
