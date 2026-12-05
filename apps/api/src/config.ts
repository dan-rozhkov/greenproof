import { z } from 'zod';

const Env = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().min(0).max(65535).default(3001),
  PUBLIC_URL: z.string().url().optional(),
  GREENPROOF_MASTER_KEY: z.string().refine(
    (k) => /^[A-Za-z0-9+/]{43}=$/.test(k) && Buffer.from(k, 'base64').length === 32,
    'нужны ровно 32 байта в base64 (например, openssl rand -base64 32)',
  ).optional(),
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_PRIVATE_KEY: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  GITHUB_API_URL: z.string().url().default('https://api.github.com'),
  GREENPROOF_WORKER_TOKEN: z.string().min(16, 'не короче 16 символов').optional(),
  GREENPROOF_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  NODE_ENV: z.string().optional(),
}).refine((e) => e.NODE_ENV !== 'production' || e.PUBLIC_URL !== undefined, { path: ['PUBLIC_URL'], message: 'обязателен при NODE_ENV=production (ссылки на отчёты строятся от него)' });

export interface ServiceConfig {
  databaseUrl: string;
  port: number;
  publicUrl?: string;
  masterKey?: string;
  githubAppId?: string;
  /** PEM или base64 от PEM. */
  githubPrivateKey?: string;
  githubWebhookSecret?: string;
  githubApiUrl: string;
  retentionDays: number;
  /** Токен воркеров (/v1/worker/*); без него эти маршруты отвечают 503. */
  workerToken?: string;
}

/** Пустая строка в env считается незаданной значением. */
export function loadConfig(env: Record<string, string | undefined> = process.env): ServiceConfig {
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const r = Env.safeParse(clean);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Неверная конфигурация сервиса: ${msg}`);
  }
  const e = r.data;
  const cfg: ServiceConfig = { databaseUrl: e.DATABASE_URL, port: e.PORT, githubApiUrl: e.GITHUB_API_URL, retentionDays: e.GREENPROOF_RETENTION_DAYS };
  if (e.PUBLIC_URL !== undefined) cfg.publicUrl = e.PUBLIC_URL;
  if (e.GREENPROOF_MASTER_KEY !== undefined) cfg.masterKey = e.GREENPROOF_MASTER_KEY;
  if (e.GITHUB_APP_ID !== undefined) cfg.githubAppId = e.GITHUB_APP_ID;
  if (e.GITHUB_PRIVATE_KEY !== undefined) cfg.githubPrivateKey = e.GITHUB_PRIVATE_KEY;
  if (e.GITHUB_WEBHOOK_SECRET !== undefined) cfg.githubWebhookSecret = e.GITHUB_WEBHOOK_SECRET;
  if (e.GREENPROOF_WORKER_TOKEN !== undefined) cfg.workerToken = e.GREENPROOF_WORKER_TOKEN;
  return cfg;
}
