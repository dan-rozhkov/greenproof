import { z } from 'zod';

export type ForbidRule = { role: string; name: string } | { path: string; method?: string };
export type ExploreLogin =
  | { storage_state_command?: string; storage_state: string }
  | { form: { url: string; user: string; password: string } };

export interface ExploreConfig {
  areas: Record<string, { entry: string; hints?: string; source?: string[] }>;
  reset?: string;
  forbid: ForbidRule[];
  login?: ExploreLogin;
  budget: { model_usd: number; browser_minutes: number; stories: number };
  model: { id: string; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' };
}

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
    budget: z
      .object({
        model_usd: z.number().positive().default(5),
        browser_minutes: z.number().positive().default(30),
        stories: z.number().int().positive().default(120),
      })
      .strict()
      .default({ model_usd: 5, browser_minutes: 30, stories: 120 }),
    model: z
      .object({
        id: z.string().min(1).default('claude-opus-5-5'),
        effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
      })
      .strict()
      .default({ id: 'claude-opus-5-5', effort: 'high' }),
  })
  .strict();

/** Проверяет сырой блок `explore` из greenproof.yml (движок отдаёт его как есть). */
export function loadExploreConfig(raw: unknown): ExploreConfig {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const msg = res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new Error(`Некорректный блок explore: ${msg}`);
  }
  return res.data as ExploreConfig;
}
