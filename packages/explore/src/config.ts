import { z } from 'zod';

export type ForbidRule = { role: string; name: string } | { path: string; method?: string };
export type ExploreLogin =
  | { storage_state_command?: string; storage_state: string }
  | { form: { url: string; user: string; password: string } };

export interface ExploreConfig {
  areas: Record<string, { entry: string; hints?: string; source?: string[] }>;
  reset?: string;
  /** Root of the app's own repository where specs and tests are searched; absolute or relative to the greenproof.yml folder. Default: the project dir. */
  repo?: string;
  forbid: ForbidRule[];
  login?: ExploreLogin;
  budget: { model_usd: number; model_tokens: number; browser_minutes: number; stories: number };
  /** Кто пишет истории: пошаговый агент на живой странице (`agent`, по умолчанию) или модель области шагами (`model`). */
  stories: 'agent' | 'model';
  model: {
    /** Адрес OpenAI-совместимого API; по умолчанию GREENPROOF_LLM_BASE_URL. */
    base_url?: string;
    /** Идентификатор модели; по умолчанию GREENPROOF_LLM_MODEL. */
    id?: string;
    api_key_env: string;
    structured: 'json_schema' | 'json_object' | 'prompt';
    reasoning_effort?: 'low' | 'medium' | 'high';
    /** $ за 1M токенов. */
    price?: { input: number; output: number };
    headers?: Record<string, string>;
    /** Доп. поля тела запроса; перекрывают умолчания для известных провайдеров (OpenRouter). */
    extra_body?: Record<string, unknown>;
    /** Имя поля лимита ответа; по умолчанию max_completion_tokens для api.openai.com, иначе max_tokens. */
    max_tokens_param?: 'max_completion_tokens' | 'max_tokens';
    /** Максимум токенов ответа для всех вызовов модели; перекрывает и умолчание 16000, и 48000 оракула/историй. По умолчанию GREENPROOF_LLM_MAX_OUTPUT_TOKENS. */
    max_output_tokens?: number;
  };
  /** Code reader settings. Optional in the type; the loader always fills the defaults (`CODE_DEFAULTS`). */
  code?: {
    reader: 'agent' | 'off';
    max_minutes: number;
    max_tool_calls: number;
    wait_seconds: number;
    /** The reader's own USD cap; its spend is also added to the shared spent USD. */
    max_usd: number;
    /** The reader's own token cap (input + cache + output); its tokens never count toward `budget.model_tokens`. */
    max_tokens: number;
  };
  /** `budget.model_usd` явно задан в конфиге (иначе действует умолчание). */
  model_usd_explicit: boolean;
}

/** Defaults of `explore.code`; consumers use them when `ExploreConfig.code` is absent (hand-built configs). */
export const CODE_DEFAULTS = { reader: 'agent', max_minutes: 8, max_tool_calls: 250, wait_seconds: 240, max_usd: 0.3, max_tokens: 5_000_000 } as const;

export const AREA_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const area = z
  .object({
    entry: z.string().regex(/^\/(?!\/)[^\s#]*$/, 'должен быть путём вида /billing (начинается с /, без схемы и хоста)'),
    hints: z.string().min(1).optional(),
    source: z.array(z.string().min(1)).optional(),
  })
  .strict();

const forbid = z.union([
  z.object({ role: z.string().min(1), name: z.string().min(1) }).strict(),
  z.object({ path: z.string().min(1), method: z.string().min(1).optional() }).strict(),
]);

const login = z.union([
  z.object({ storage_state_command: z.string().min(1).optional(), storage_state: z.string().min(1) }).strict(),
  z
    .object({ form: z.object({ url: z.string().min(1), user: z.string().min(1), password: z.string().min(1) }).strict() })
    .strict(),
]);

const schema = z
  .object({
    areas: z.record(z.string().regex(AREA_NAME_RE, 'имя области: латиница, цифры, _ и -, начинается с буквы или цифры'), area).refine((a) => Object.keys(a).length > 0, 'нужна хотя бы одна область'),
    reset: z.string().min(1).optional(),
    repo: z.string().min(1).optional(),
    forbid: z
      .array(forbid)
      .superRefine((rules, ctx) => {
        rules.forEach((r, i) => {
          if (!('name' in r)) return;
          const m = /^\/(.+)\/([a-z]*)$/.exec(r.name);
          if (!m) return;
          try {
            new RegExp(m[1]!, m[2]);
          } catch (e) {
            ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `некорректное регулярное выражение: ${(e as Error).message}` });
          }
        });
      })
      .default([]),
    login: login.optional(),
    stories: z.enum(['agent', 'model']).default('agent'),
    budget: z
      .object({
        model_usd: z.number().positive().default(5),
        model_tokens: z.number().int().positive().default(300000),
        browser_minutes: z.number().positive().default(30),
        stories: z.number().int().positive().default(120),
      })
      .strict()
      .default({ model_usd: 5, model_tokens: 300000, browser_minutes: 30, stories: 120 }),
    code: z
      .object({
        reader: z.enum(['agent', 'off']).default(CODE_DEFAULTS.reader),
        max_minutes: z.number().positive().default(CODE_DEFAULTS.max_minutes),
        max_tool_calls: z.number().int().positive().default(CODE_DEFAULTS.max_tool_calls),
        wait_seconds: z.number().nonnegative().default(CODE_DEFAULTS.wait_seconds),
        max_usd: z.number().positive().default(CODE_DEFAULTS.max_usd),
        max_tokens: z.number().int().positive().default(CODE_DEFAULTS.max_tokens),
      })
      .strict()
      .prefault({}),
    model: z
      .object({
        base_url: z.string().url().optional(),
        id: z.string().min(1).optional(),
        api_key_env: z.string().min(1).default('GREENPROOF_LLM_API_KEY'),
        structured: z.enum(['json_schema', 'json_object', 'prompt']).optional(),
        reasoning_effort: z.enum(['low', 'medium', 'high']).optional(),
        price: z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() }).strict().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        extra_body: z.record(z.string(), z.unknown()).optional(),
        max_tokens_param: z.enum(['max_completion_tokens', 'max_tokens']).optional(),
        max_output_tokens: z.number().int().positive().optional(),
      })
      .strict()
      .transform((m, ctx) => {
        const env = m.reasoning_effort ? undefined : process.env.GREENPROOF_LLM_REASONING_EFFORT || undefined;
        if (env !== undefined && env !== 'low' && env !== 'medium' && env !== 'high') {
          ctx.addIssue({ code: 'custom', message: `GREENPROOF_LLM_REASONING_EFFORT: ожидается low, medium или high, получено "${env}"` });
          return z.NEVER;
        }
        const envStructured = m.structured ? undefined : process.env.GREENPROOF_LLM_STRUCTURED || undefined;
        if (envStructured !== undefined && envStructured !== 'json_schema' && envStructured !== 'json_object' && envStructured !== 'prompt') {
          ctx.addIssue({ code: 'custom', message: `GREENPROOF_LLM_STRUCTURED: ожидается json_schema, json_object или prompt, получено "${envStructured}"` });
          return z.NEVER;
        }
        let maxOut = m.max_output_tokens;
        const envMax = maxOut !== undefined ? undefined : process.env.GREENPROOF_LLM_MAX_OUTPUT_TOKENS || undefined;
        if (envMax !== undefined) {
          const n = Number(envMax);
          if (!/^\d+$/.test(envMax) || !Number.isSafeInteger(n) || n <= 0) {
            ctx.addIssue({ code: 'custom', message: `GREENPROOF_LLM_MAX_OUTPUT_TOKENS: ожидается положительное целое, получено "${envMax}"` });
            return z.NEVER;
          }
          maxOut = n;
        }
        return {
          ...m,
          max_output_tokens: maxOut,
          base_url: m.base_url ?? (process.env.GREENPROOF_LLM_BASE_URL || undefined),
          id: m.id ?? (process.env.GREENPROOF_LLM_MODEL || undefined),
          reasoning_effort: m.reasoning_effort ?? env,
          structured: m.structured ?? envStructured ?? 'json_schema',
        };
      })
      .prefault({}),
  })
  .strict();

/** Проверяет сырой блок `explore` из greenproof.yml (движок отдаёт его как есть). */
/** `defaults.reset` — run.reset из конфига движка: берётся, если explore.reset не задан. */
export function loadExploreConfig(raw: unknown, defaults: { reset?: string | undefined } = {}): ExploreConfig {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const msg = res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new Error(`Некорректный блок explore: ${msg}`);
  }
  const rawBudget = (raw as { budget?: { model_usd?: unknown } } | undefined)?.budget;
  const reset = res.data.reset ?? defaults.reset;
  return { ...res.data, ...(reset !== undefined ? { reset } : {}), model_usd_explicit: rawBudget?.model_usd !== undefined } as ExploreConfig;
}
