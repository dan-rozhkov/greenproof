import { z } from 'zod';

export interface CorruptionRule {
  id: string;
  area?: string;
  match: { method: string; path: string };
  action: Action;
}
export type Action =
  | { fail: number }
  | { body: string }
  | { json_path: string; value: unknown }
  | { delay_ms: number }
  | { strip_header: string }
  | { redirect: string };

export const CATALOG_VERSION = '2026-12-05.1';

const unionAction = z.union([
  z.object({ fail: z.number().int().min(100).max(599) }).strict(),
  z.object({ body: z.string() }).strict(),
  z
    .object({ json_path: z.string(), value: z.unknown() })
    .strict()
    .refine((o) => 'value' in o, { message: 'value обязателен для json_path', path: ['value'] }),
  z.object({ delay_ms: z.number().int().nonnegative() }).strict(),
  z.object({ strip_header: z.string() }).strict(),
  z.object({ redirect: z.string() }).strict(),
]);

export const actionSchema: z.ZodType<Action> = z
  .unknown()
  .superRefine((v, ctx) => {
    if (v && typeof v === 'object' && 'json_path' in v && !('value' in v)) {
      ctx.addIssue({ code: 'custom', message: 'value обязателен для json_path', path: ['value'] });
    }
  })
  .pipe(unionAction) as z.ZodType<Action>;

export const corruptionRuleSchema: z.ZodType<CorruptionRule> = z.object({
  id: z.string().min(1),
  area: z.string().optional(),
  match: z.object({ method: z.string().min(1), path: z.string().min(1) }),
  action: actionSchema,
});

export interface DefaultTemplate {
  /** Имя шаблона; id правила = `<name>:<METHOD> <path>`. */
  name: string;
  action: Action;
  /** Один раз на весь каталог, а не на каждый путь. */
  global?: boolean;
}

export const DEFAULT_TEMPLATES: readonly DefaultTemplate[] = [
  { name: 'api-500', action: { fail: 500 } },
  { name: 'api-empty', action: { body: '{}' } },
  { name: 'api-403', action: { fail: 403 } },
  { name: 'api-slow', action: { delay_ms: 30000 } },
  { name: 'drop-auth', action: { strip_header: 'authorization' }, global: true },
  { name: 'redirect-wrong', action: { redirect: '/login' } },
];
