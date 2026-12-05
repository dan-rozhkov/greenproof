import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { corruptionRuleSchema, type CorruptionRule } from './corruptions/schema.js';

export interface GreenproofConfig {
  app: { base_url: string; base_url_env: string };
  run: { install?: string; command: string; single?: string; junit?: string; timeout_minutes: number; args?: Record<string, string> };
  env: Record<string, string>;
  corruptions?: CorruptionRule[];
  budget: { max_corruptions_per_area: number; max_tests_per_corruption: number; browser_minutes: number; workers: number };
  proxy: { mode: 'base_url' | 'system' | 'both' };
  webhook?: string;
}

const secretRef = z.object({ secret: z.string().min(1) }).strict();

const schema = z.object({
  app: z.object({ base_url: z.string().min(1), base_url_env: z.string().default('BASE_URL') }),
  run: z.object({
    install: z.string().optional(),
    command: z.string().min(1),
    single: z.string().optional(),
    junit: z.string().optional(),
    timeout_minutes: z.number().positive().default(20),
    args: z.record(z.string(), z.string()).optional(),
  }),
  env: z.record(z.string(), z.union([z.string(), secretRef])).default({}),
  corruptions: z.array(corruptionRuleSchema).optional(),
  budget: z
    .object({
      max_corruptions_per_area: z.number().int().positive().default(8),
      max_tests_per_corruption: z.number().int().positive().default(10),
      browser_minutes: z.number().positive().default(60),
      workers: z.number().int().positive().default(1),
    })
    .default({ max_corruptions_per_area: 8, max_tests_per_corruption: 10, browser_minutes: 60, workers: 1 }),
  proxy: z.object({ mode: z.enum(['base_url', 'system', 'both']).default('both') }).default({ mode: 'both' }),
  webhook: z.string().optional(),
});

export function secretEnvName(name: string): string {
  return `GREENPROOF_SECRET_${name.toUpperCase().replace(/-/g, '_')}`;
}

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

export async function loadConfig(dir: string): Promise<GreenproofConfig> {
  const raw: unknown = parseYaml(await readFirst(dir));
  const res = schema.safeParse(raw);
  if (!res.success) {
    const msg = res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new Error(`Некорректный greenproof.yml: ${msg}`);
  }
  const c = res.data;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.env)) {
    if (typeof v === 'string') {
      env[k] = v;
      continue;
    }
    const val = process.env[secretEnvName(v.secret)];
    if (val === undefined) throw new Error(`Не задан секрет "${v.secret}" (переменная ${secretEnvName(v.secret)}) для env.${k}`);
    env[k] = val;
  }
  const base_url = c.app.base_url.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = process.env[name];
    if (v === undefined) throw new Error(`app.base_url: не задана переменная окружения ${name}`);
    return v;
  });
  const out: GreenproofConfig = { ...c, app: { ...c.app, base_url }, env };
  return out;
}
