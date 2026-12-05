import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { z } from 'zod';
import type { ExploreConfig } from './config.js';
import { redact } from './redact.js';

export type Transport = (body: {
  model: string;
  system: string;
  user: string;
  effort: string;
  maxTokens: number;
  schema: z.ZodType<unknown>;
}) => Promise<{
  value: unknown;
  inputTokens: number;
  outputTokens: number;
  stop: 'end_turn' | 'refusal' | 'max_tokens';
  refusalCategory?: string;
}>;

export interface ModelClient {
  generate<T>(req: { purpose: string; system: string; payload: unknown; schema: z.ZodType<T>; maxTokens?: number }): Promise<T>;
  readonly spentUsd: number;
}

export class ModelBudgetError extends Error {}
export class ModelRefusalError extends Error {}
export class ModelOutputError extends Error {}
export class ModelAuthError extends Error {}

/** Цена за 1M токенов: [вход, выход]. */
const PRICES: Record<string, [number, number]> = {
  'claude-opus-5-5': [4, 20],
  'claude-sonnet-5-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
};

const AUTH_MESSAGE = 'Нет доступа к модели: выполните `ant auth login` или задайте ANTHROPIC_API_KEY';

/** Транспорт по умолчанию: `@anthropic-ai/sdk`, бета серверного фолбэка при отказе. */
export const anthropicTransport: Transport = async (b) => {
  const client = new Anthropic();
  try {
    const res = await client.beta.messages.parse({
      model: b.model,
      max_tokens: b.maxTokens,
      system: b.system,
      messages: [{ role: 'user', content: b.user }],
      output_config: { format: zodOutputFormat(b.schema), effort: b.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    const stop = res.stop_reason === 'refusal' ? 'refusal' : res.stop_reason === 'max_tokens' ? 'max_tokens' : 'end_turn';
    return {
      value: res.parsed_output,
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
      stop,
      refusalCategory: res.stop_details?.category ?? undefined,
    };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      throw new ModelAuthError(AUTH_MESSAGE);
    }
    throw e;
  }
};

interface Cassette { promptHash: string; value: unknown; inputTokens: number; outputTokens: number }

export function createModelClient(opts: {
  model: ExploreConfig['model'];
  budgetUsd: number;
  secrets: string[];
  transport?: Transport;
}): ModelClient {
  const price = PRICES[opts.model.id];
  if (!price) {
    throw new Error(`нет цены для модели ${opts.model.id}, укажите одну из ${Object.keys(PRICES).join(', ')}`);
  }
  const transport = opts.transport ?? anthropicTransport;
  let spent = 0;

  return {
    get spentUsd() {
      return spent;
    },
    async generate<T>(req: { purpose: string; system: string; payload: unknown; schema: z.ZodType<T>; maxTokens?: number }): Promise<T> {
      if (spent >= opts.budgetUsd) {
        throw new ModelBudgetError(`Бюджет модели исчерпан: потрачено $${spent.toFixed(4)} из $${opts.budgetUsd}`);
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(req.purpose)) throw new Error(`Недопустимый purpose "${req.purpose}"`);
      const user = JSON.stringify(redact(req.payload, opts.secrets), null, 2);
      const hash = createHash('sha256').update(req.system + user).digest('hex');
      const mode = process.env.GREENPROOF_MODEL_MODE;
      const cassetteDir = process.env.GREENPROOF_MODEL_CASSETTE;
      const file = cassetteDir ? join(cassetteDir, `${req.purpose}.json`) : undefined;
      if ((mode === 'replay' || mode === 'record') && !file) {
        throw new Error('GREENPROOF_MODEL_CASSETTE не задан для режима кассеты');
      }

      let value: unknown;
      let inputTokens: number;
      let outputTokens: number;
      if (mode === 'replay') {
        let c: Cassette;
        try {
          c = JSON.parse(await readFile(file!, 'utf8')) as Cassette;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new ModelOutputError(`нет записи кассеты ${file}`);
          throw new ModelOutputError(`кассета ${file} повреждена: ${(e as Error).message}`);
        }
        if (c.promptHash !== hash) {
          process.stderr.write(`Предупреждение: запрос не совпадает с кассетой ${file} (promptHash), ответ взят из кассеты\n`);
        }
        ({ value, inputTokens, outputTokens } = c);
      } else {
        const r = await transport({
          model: opts.model.id,
          system: req.system,
          user,
          effort: opts.model.effort,
          maxTokens: req.maxTokens ?? 16000,
          schema: req.schema as z.ZodType<unknown>,
        });
        spent += (r.inputTokens * price[0] + r.outputTokens * price[1]) / 1_000_000;
        if (r.stop === 'refusal') {
          throw new ModelRefusalError(`Модель отказалась отвечать${r.refusalCategory ? ` (категория: ${r.refusalCategory})` : ''}`);
        }
        if (r.stop === 'max_tokens') throw new ModelOutputError('Ответ модели обрезан по max_tokens');
        ({ value, inputTokens, outputTokens } = r);
        if (mode === 'record') {
          await mkdir(cassetteDir!, { recursive: true });
          const c: Cassette = { promptHash: hash, value, inputTokens, outputTokens };
          await writeFile(file!, JSON.stringify(c, null, 2) + '\n');
        }
      }
      if (mode === 'replay') spent += (inputTokens * price[0] + outputTokens * price[1]) / 1_000_000;

      const parsed = req.schema.safeParse(value);
      if (!parsed.success) {
        throw new ModelOutputError(`Невалидный ответ модели: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
      }
      return parsed.data;
    },
  };
}
