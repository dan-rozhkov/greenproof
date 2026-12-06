import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { gateSchema, type GatePolicy } from './gate/policy.js';
import { secretEnvName } from './secrets.js';
import { isLoopbackUrl } from './local.js';
import { corruptionRuleSchema, uniqueCorruptionIds, type CorruptionRule } from './corruptions/schema.js';

/** Конфигурация или окружение набора не годятся для прогона (CLI: код выхода 2). */
export class ConfigError extends Error {}

export interface StandExpect { path: string; status?: number; contains?: string }

export interface GreenproofConfig {
  app: { base_url: string; base_url_env: string; insecure_tls: boolean; expect?: StandExpect; origins: 'auto' | string[] };
  run: { install?: string; command: string; single?: string; junit?: string; timeout_minutes: number; reset?: string; reset_timeout_sec: number; inherit_env: boolean; retry_baseline_failures: boolean; args?: Record<string, string> };
  env: Record<string, string>;
  corruptions?: CorruptionRule[];
  budget: { max_corruptions_per_area: number; max_tests_per_corruption: number; browser_minutes: number; workers: number };
  proxy: { mode: 'base_url' | 'system' | 'both' | 'browser' };
  webhook?: string;
  /** Сырой блок explore: схему и значения по умолчанию задаёт пакет @greenproof/explore. */
  explore?: unknown;
  gate?: GatePolicy;
}

const scalar = z.union([z.string(), z.number(), z.boolean()]).transform(String);
const secretRef = z.object({ secret: z.string().min(1) }).strict();

const schema = z.object({
  app: z.object({
    base_url: z.string().min(1),
    base_url_env: z.string().default('BASE_URL'),
    insecure_tls: z.boolean().default(false),
    origins: z.union([z.literal('auto'), z.array(z.string().min(1))]).optional(),
    expect: z.object({
      path: z.string().regex(/^\/(?!\/)[^\s#]*$/, 'должен быть путём вида /api/health (начинается с /, без схемы, хоста и #)'),
      status: z.number().int().min(100).max(599).optional(),
      contains: z.string().min(1).optional(),
    }).strict().optional(),
  }).strict(),
  run: z.object({
    install: z.string().optional(),
    command: z.string().min(1),
    single: z.string().optional(),
    junit: z.string().optional(),
    timeout_minutes: z.number().positive().default(20),
    reset: z.string().min(1).optional(),
    reset_timeout_sec: z.number().positive().default(120),
    inherit_env: z.boolean().optional(),
    retry_baseline_failures: z.boolean().optional(),
    args: z.record(z.string(), scalar).optional(),
  }).strict(),
  env: z.record(z.string(), z.union([scalar, secretRef])).default({}),
  corruptions: z.array(corruptionRuleSchema).superRefine(uniqueCorruptionIds).optional(),
  budget: z
    .object({
      max_corruptions_per_area: z.number().int().positive().default(8),
      max_tests_per_corruption: z.number().int().positive().default(10),
      browser_minutes: z.number().positive().default(60),
      workers: z.number().int().positive().default(1),
    })
    .strict()
    .default({ max_corruptions_per_area: 8, max_tests_per_corruption: 10, browser_minutes: 60, workers: 1 }),
  proxy: z.object({ mode: z.enum(['base_url', 'system', 'both', 'browser']).optional() }).strict().default({}),
  webhook: z.string().optional(),
  explore: z.unknown().optional(),
  gate: gateSchema.optional(),
}).strict();

function substituteUrl(field: string, template: string): string {
  const vars: string[] = [];
  const value = template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = process.env[name];
    if (v === undefined) throw new Error(`${field}: не задана переменная окружения ${name}`);
    vars.push(name);
    return v;
  });
  const via = vars.length ? ` (после подстановки ${vars.join(', ')})` : '';
  if (value.trim() === '') throw new Error(`${field}: пустое значение${via}`);
  try {
    new URL(value);
  } catch {
    throw new Error(`${field}: не похоже на URL${via}`);
  }
  return value;
}

export { secretEnvName };

async function readFirst(dir: string): Promise<string> {
  for (const f of ['greenproof.yml', 'vgate.yml']) {
    try {
      return await readFile(join(dir, f), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  throw new Error(`Не найден greenproof.yml (или устаревший vgate.yml) в ${dir}`);
}

export async function loadConfig(dir: string, overrides: { base_url?: string } = {}): Promise<GreenproofConfig> {
  const raw: unknown = parseYaml(await readFirst(dir));
  const res = schema.safeParse(raw);
  if (!res.success) {
    const msg = res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new Error(`Некорректный greenproof.yml: ${msg}`);
  }
  const c = res.data;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.env)) {
    const ref = typeof v === 'string' ? /^secret:(.+)$/.exec(v)?.[1]?.trim() : v.secret;
    if (ref === undefined) {
      env[k] = v as string;
      continue;
    }
    const val = process.env[secretEnvName(ref)];
    if (val === undefined) throw new Error(`Не задан секрет "${ref}" (переменная ${secretEnvName(ref)}) для env.${k}`);
    env[k] = val;
  }
  if (c.run.junit !== undefined) {
    const root = resolve(dir);
    const p = resolve(root, c.run.junit);
    if (p !== root && !p.startsWith(root + sep)) throw new Error('run.junit должен лежать внутри набора');
  }
  const base_url = substituteUrl('app.base_url', overrides.base_url ?? c.app.base_url);
  const webhook = c.webhook === undefined ? undefined : substituteUrl('webhook', c.webhook);
  const origins = (Array.isArray(c.app.origins) ? c.app.origins : []).map((o, i) => {
    const v = substituteUrl(`app.origins[${i}]`, o);
    if (!/^https?:$/.test(new URL(v).protocol)) throw new Error(`app.origins[${i}]: не похоже на URL (нужен http или https)`);
    return v;
  });
  const out: GreenproofConfig = {
    ...c,
    run: { ...c.run, inherit_env: c.run.inherit_env ?? isLoopbackUrl(base_url), retry_baseline_failures: c.run.retry_baseline_failures ?? isLoopbackUrl(base_url) },
    app: { ...c.app, base_url, origins: c.app.origins === 'auto' ? 'auto' : c.app.origins !== undefined ? origins : isLoopbackUrl(base_url) ? 'auto' : [] },
    env,
    proxy: { mode: c.proxy.mode ?? (isLoopbackUrl(base_url) && c.run.command.includes('playwright') ? 'browser' : 'both') },
  };
  if (webhook !== undefined) out.webhook = webhook;
  return out;
}
