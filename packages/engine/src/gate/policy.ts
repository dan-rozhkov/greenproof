import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { secretEnvName } from '../secrets.js';
import { verdictSchema, type Verdict } from '../report/model.js';

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** `/regex/flags` или обычная строка (точное совпадение). */
function compileEnvironment(src: string): (env: string) => boolean {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(src);
  if (m) {
    const re = new RegExp(m[1]!, m[2]);
    return (env) => {
      re.lastIndex = 0;
      return re.test(env);
    };
  }
  return (env) => env === src;
}

export function parseEnvironmentFilter(src: string | undefined): (env: string) => boolean {
  if (src === undefined) return () => true;
  return compileEnvironment(src);
}

export const gateSchema = z
  .object({
    stand: z.enum(['deployment', 'base_url']).default('deployment'),
    environment: z
      .string()
      .min(1)
      .refine((s) => {
        try {
          compileEnvironment(s);
          return true;
        } catch {
          return false;
        }
      }, 'некорректное регулярное выражение')
      .optional(),
    wait_minutes: z.number().positive().default(30),
    fail_on: z.array(verdictSchema).default(['harmful', 'catches_nothing']),
    min_strength: z.number().min(0).max(1).nullable().default(null),
    stand_auth: z
      .object({
        header: z.string().regex(HEADER_NAME, 'недопустимое имя HTTP-заголовка'),
        secret: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

export interface GatePolicy {
  stand: 'deployment' | 'base_url';
  environment?: string;
  wait_minutes: number;
  fail_on: Verdict[];
  min_strength: number | null;
  stand_auth?: { header: string; secret: string };
}

/** `null`, если блока `gate` нет. Остальные ключи файла игнорирует. */
export function parseGatePolicy(yamlText: string): GatePolicy | null {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (e) {
    throw new Error(`Некорректный gate: не удалось разобрать YAML (${(e as Error).message.split('\n')[0]})`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const block = (raw as Record<string, unknown>).gate;
  if (block === undefined) return null;
  const res = gateSchema.safeParse(block ?? {});
  if (!res.success) {
    const msg = res.error.issues.map((i) => `${['gate', ...i.path].join('.')}: ${i.message}`).join('; ');
    throw new Error(`Некорректный gate: ${msg}`);
  }
  const d = res.data;
  const out: GatePolicy = { stand: d.stand, wait_minutes: d.wait_minutes, fail_on: d.fail_on, min_strength: d.min_strength };
  if (d.environment !== undefined) out.environment = d.environment;
  if (d.stand_auth !== undefined) out.stand_auth = d.stand_auth;
  return out;
}

export function resolveStandAuth(
  policy: GatePolicy,
  env: NodeJS.ProcessEnv = process.env,
): { header: string; value: string } | undefined {
  if (!policy.stand_auth) return undefined;
  const value = env[secretEnvName(policy.stand_auth.secret)];
  if (value === undefined || value === '') throw new Error(`Не задан секрет "${policy.stand_auth.secret}" для gate.stand_auth`);
  return { header: policy.stand_auth.header, value };
}
