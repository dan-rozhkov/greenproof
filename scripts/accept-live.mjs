#!/usr/bin/env node
// Ручная приёмка на живой модели (не в CI): `npm run accept:live`.
// Поднимает демо-приложение, копирует набор без законов, зовёт `greenproof explore` в режиме record.
// Модель по умолчанию — OpenRouter; всё перекрывается переменными GREENPROOF_LLM_*.
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { writeFile } from 'node:fs/promises';
import { startDemoApp } from '../fixtures/demo-app/server.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const SKIP = new Set(['node_modules', 'greenproof', 'reports', 'test-results', '.auth']);

const apiKey = process.env.GREENPROOF_LLM_API_KEY || process.env.OPENROUTER_API_KEY;
if (!apiKey) {
  console.error('accept:live: задайте GREENPROOF_LLM_API_KEY (или OPENROUTER_API_KEY)');
  process.exit(2);
}

const cli = join(root, 'apps/cli/bin/greenproof.js');
const run = (args, env) =>
  new Promise((resolve) => {
    const p = spawn('node', [cli, ...args], { env, stdio: ['ignore', 'inherit', 'inherit'] });
    p.on('exit', (c) => resolve(c ?? 1));
  });

// Корзина с тремя посеянными багами: законы от модели принимаются автоматически, затем оракул и истории (record).
// Баг 1 — экран «Итог», баг 2 — ответ GET /api/cart $.items, баг 3 — экран «Позиций». Любая другая находка — кандидат в ложные.
const SEEDED = [
  ['баг 1 (итог без скидки)', (f) => f.facts.some((x) => x.kind === 'screen' && x.name === 'Итог')],
  ['баг 2 (двойное добавление)', (f) => f.facts.some((x) => x.kind === 'net' && x.json.startsWith('$.items'))],
  ['баг 3 (старый счётчик после назад)', (f) => f.facts.some((x) => x.kind === 'screen' && x.name === 'Позиций')],
];

async function cartRun(n, baseEnv) {
  const w = await mkdtemp(join(tmpdir(), `gp-accept-cart-${n}-`));
  const app2 = await startDemoApp(0);
  try {
    const suite = join(w, 'suite');
    await cp(join(root, 'fixtures/suite-playwright'), suite, { recursive: true, filter: (src) => !SKIP.has(basename(src)) });
    await symlink(join(root, 'node_modules'), join(suite, 'node_modules'));
    // reset ходит в приложение по BASE_URL и лежит рядом с демо: путь в greenproof.yml копии прежний
    await cp(join(root, 'fixtures/demo-app'), join(w, 'demo-app'), { recursive: true });
    const cassette = join(w, 'cassette');
    const out = join(w, 'out');
    const env = { ...baseEnv, GREENPROOF_MODEL_MODE: 'record', GREENPROOF_MODEL_CASSETTE: cassette };
    const args = ['explore', 'cart', suite, '--base-url', app2.url, '--out', out];
    const first = await run(args, env);
    if (first !== 4) throw new Error(`корзина: ожидался код 4 после законов, получен ${first}`);
    const lawsFile = join(suite, 'greenproof/laws/cart.yml');
    const doc = parseYaml(await readFile(lawsFile, 'utf8'));
    for (const l of doc.laws) l.status = 'accepted';
    await writeFile(lawsFile, stringifyYaml(doc));
    const second = await run(args, env);
    if (second !== 0) throw new Error(`корзина: explore завершился с кодом ${second}`);
    const findings = parseYaml(await readFile(join(suite, 'greenproof/findings/cart.yml'), 'utf8')).findings ?? [];
    let tokensIn = 0;
    let tokensOut = 0;
    let usd = 0;
    let costKnown = false;
    for (const f of await readdir(cassette)) {
      const c = JSON.parse(await readFile(join(cassette, f), 'utf8'));
      tokensIn += c.inputTokens;
      tokensOut += c.outputTokens;
      if (typeof c.costUsd === 'number') {
        usd += c.costUsd;
        costKnown = true;
      }
    }
    const found = SEEDED.map(([name, test]) => [name, findings.some(test)]);
    const extra = findings.filter((f) => !SEEDED.some(([, test]) => test(f)));
    console.log(`\n--- корзина, прогон ${n} ---`);
    for (const [name, ok] of found) console.log(`${name}: ${ok ? 'найден' : 'НЕ найден'}`);
    console.log(`находок в findings/cart.yml: ${findings.length}; не похожих на посеянные (кандидаты в ложные): ${extra.length}`);
    for (const f of extra) console.log(`  ${f.id} закон ${f.law}: ${f.expected} -> ${f.actual}`);
    console.log(`токены: ${tokensIn} вход / ${tokensOut} выход; стоимость: ${costKnown ? `$${usd.toFixed(4)}` : 'нет данных'}`);
    return found.every(([, ok]) => ok);
  } finally {
    await app2.stop();
    // GREENPROOF_ACCEPT_KEEP=1 оставляет каталоги прогонов для разбора (оракул, отчёт, кассета)
    if (process.env.GREENPROOF_ACCEPT_KEEP) console.log(`каталог прогона ${n}: ${w}`);
    else await rm(w, { recursive: true, force: true });
  }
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

  // критерий готовности: все три бага в трёх прогонах подряд
  const results = [];
  for (let n = 1; n <= 3; n++) {
    // сбой одного прогона не отменяет остальные: для сравнения моделей нужны все три
    try {
      results.push(await cartRun(n, env));
    } catch (e) {
      console.error(`\n--- корзина, прогон ${n} ---\nсбой: ${String(e.message).split(apiKey).join('***')}`);
      results.push(false);
    }
  }
  console.log(`\nкорзина: все 3 бага найдены в ${results.filter(Boolean).length} из 3 прогонов`);
  if (!results.every(Boolean)) throw new Error('корзина: не все баги найдены в каждом прогоне');
  code = 0;
} catch (e) {
  console.error(`accept:live: ${String(e.message).split(apiKey).join('***')}`);
} finally {
  await app.stop();
  await rm(work, { recursive: true, force: true });
}
process.exit(code);
