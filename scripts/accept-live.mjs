#!/usr/bin/env node
// Ручная приёмка на живой модели (не в CI): `npm run accept:live`.
// Поднимает демо-приложение, копирует набор без законов, зовёт `greenproof explore` в режиме record.
// Модель по умолчанию — OpenRouter; всё перекрывается переменными GREENPROOF_LLM_*.
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { startDemoApp } from '../fixtures/demo-app/server.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const SKIP = new Set(['node_modules', 'greenproof', 'reports', 'test-results', '.auth']);

const apiKey = process.env.GREENPROOF_LLM_API_KEY || process.env.OPENROUTER_API_KEY;
if (!apiKey) {
  console.error('accept:live: задайте GREENPROOF_LLM_API_KEY (или OPENROUTER_API_KEY)');
  process.exit(2);
}

const work = await mkdtemp(join(tmpdir(), 'gp-accept-live-'));
const app = await startDemoApp(0);
let code = 1;
try {
  const suite = join(work, 'suite');
  await cp(join(root, 'fixtures/suite-playwright'), suite, { recursive: true, filter: (src) => !SKIP.has(basename(src)) });
  await symlink(join(root, 'node_modules'), join(suite, 'node_modules'));
  const cassette = process.env.GREENPROOF_MODEL_CASSETTE || join(work, 'cassette');
  const out = join(work, 'out');
  const env = {
    ...process.env,
    GREENPROOF_LLM_BASE_URL: process.env.GREENPROOF_LLM_BASE_URL || 'https://openrouter.ai/api/v1',
    GREENPROOF_LLM_MODEL: process.env.GREENPROOF_LLM_MODEL || 'deepseek/deepseek-v4.1-flash',
    GREENPROOF_LLM_API_KEY: apiKey,
    GREENPROOF_MODEL_MODE: 'record',
    GREENPROOF_MODEL_CASSETTE: cassette,
  };
  // ключ идёт только через окружение и нигде не печатается
  const res = await new Promise((resolve) => {
    const p = spawn('node', [join(root, 'apps/cli/bin/greenproof.js'), 'explore', 'dashboard', suite, '--base-url', app.url, '--out', out], {
      env,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    p.on('exit', (c) => resolve(c ?? 1));
  });
  if (res !== 4) throw new Error(`ожидался код 4 (черновики ждут проверки), получен ${res}`);

  const file = join(suite, 'greenproof/laws/dashboard.yml');
  const text = await readFile(file, 'utf8');
  const laws = parseYaml(text).laws ?? [];
  console.log(`\n--- ${file} ---\n${text}`);
  const noSource = laws.filter((l) => !l.source);
  let tokens = 'нет данных';
  let cost = 'нет данных';
  let called = false;
  for (const f of await readdir(cassette).catch(() => [])) {
    if (!f.endsWith('.json')) continue;
    const c = JSON.parse(await readFile(join(cassette, f), 'utf8'));
    called = true;
    tokens = `${c.inputTokens} вход / ${c.outputTokens} выход`;
    if (typeof c.costUsd === 'number') cost = `$${c.costUsd}`;
  }
  console.log('--- сводка ---');
  console.log(`законов: ${laws.length}`);
  console.log(`у всех есть source: ${noSource.length === 0 ? 'да' : `нет (${noSource.map((l) => l.id).join(', ')})`}`);
  console.log('отброшенные законы и наблюдения: см. строку «Отброшено» в выводе команды выше');
  console.log(`токены: ${tokens}; стоимость: ${cost}`);
  console.log(`кассета: ${cassette}`);
  if (!called) throw new Error('модель не была вызвана (кассета не записана)');
  if (laws.length === 0) throw new Error('черновик пуст: законов 0');
  code = 0;
} catch (e) {
  console.error(`accept:live: ${String(e.message).split(apiKey).join('***')}`);
} finally {
  await app.stop();
  await rm(work, { recursive: true, force: true });
}
process.exit(code);
