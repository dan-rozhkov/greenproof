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
// Классификация строгая: по шагам истории находки до шага расхождения включительно, а не только по имени поля.
// Любая находка, не подошедшая ни под один баг, — кандидат в ложные. Синтетический `walk` шагов не имеет и баг не подтверждает.
const RACE_WINDOW_MS = 1000; // как в fixtures/demo-app/server.mjs: два добавления в окне гонки дублируют позицию
const isClick = (s, prefix) => s.kind === 'click' && typeof s.name === 'string' && s.name.startsWith(prefix);

const DISCOUNT = 10; // как в fixtures/demo-app/server.mjs: скидка на непустую корзину (цены: Яблоко 100, Груша 150)

/** Число из значения факта: число, массив (длина), строка вида '2', 'длина 2', '2 поз.'; иначе null. */
function toNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (Array.isArray(v)) return v.length;
  if (typeof v === 'string') {
    const m = /-?\d+(?:[.,]\d+)?/.exec(v);
    return m ? Number(m[0].replace(',', '.')) : null;
  }
  return null;
}

/** Подходит ли находка под посеянный баг по значениям фактов и шагам: массив номеров багов (пусто — кандидат в ложные). */
function classify(finding, steps) {
  const prefix = steps.slice(0, finding.step + 1);
  const facts = finding.facts ?? [];
  const screens = (name) => facts.filter((x) => x.kind === 'screen' && x.name === name);
  const removed = prefix.some((s) => isClick(s, 'Удалить'));
  const doubleAdd = prefix.some((s, i) => {
    if (!isClick(s, 'Добавить')) return false;
    for (let j = i + 1; j < prefix.length; j++) {
      const t = prefix[j];
      if (t.kind === 'wait' && t.ms >= RACE_WINDOW_MS) return false;
      if (t.kind === 'click' && t.name === s.name) return true;
    }
    return false;
  });
  const backAfterAction = prefix.some((s, i) => s.kind === 'back' && prefix.slice(0, i).some((t) => isClick(t, 'Добавить') || isClick(t, 'Удалить')));
  const out = [];
  // баг 1: итог на экране на скидку больше ожидаемого после удаления
  if (removed && screens('Итог').some((x) => { const e = toNum(x.expected); const a = toNum(x.actual); return e !== null && a !== null && a - e === DISCOUNT; })) out.push(1);
  // баг 2: двойное добавление в окне гонки и его следствия: любое числовое значение больше ожидаемого —
  // в сети ($.items, $.count, $.total) или на экране («Позиций», «Итог»; «Позиций» не считается, если было «назад»: там баг 3).
  // «Удалить …» в префиксе допустимо: после него корзина не пуста (остался дубль), итог больше.
  const backAny = prefix.some((s) => s.kind === 'back');
  // после удаления избыток итога ровно на скидку — баг 1 (скидка после удаления), а не следствие бага 2
  const isTotal = (x) => (x.kind === 'screen' && x.name === 'Итог') || (x.kind === 'net' && /^\$\.total/.test(String(x.json)));
  const more = (x) => {
    const e = toNum(x.expected);
    const a = toNum(x.actual);
    if (e === null || a === null || a <= e) return false;
    return !(removed && isTotal(x) && a - e === DISCOUNT);
  };
  const netKey = (x) => x.kind === 'net' && /^\$\.(items|count|total)/.test(String(x.json));
  const screenKey = (x) => x.kind === 'screen' && (x.name === 'Итог' || (x.name === 'Позиций' && !backAny));
  if (doubleAdd && facts.some((x) => (netKey(x) || screenKey(x)) && more(x))) out.push(2);
  // баг 3: счётчик на экране разошёлся после «назад», которое было после добавления или удаления
  if (backAfterAction && screens('Позиций').some((x) => String(x.actual).trim() !== String(x.expected).trim())) out.push(3);
  return out;
}
const BUG_NAMES = { 1: 'баг 1 (итог без скидки)', 2: 'баг 2 (двойное добавление)', 3: 'баг 3 (старый счётчик после назад)' };
const stepShort = (s) => (s.kind === 'goto' ? `goto ${s.path}` : s.kind === 'click' ? `click «${s.name}»` : s.kind === 'fill' ? `fill «${s.name}»` : s.kind === 'wait' ? `wait ${s.ms}` : s.kind);

async function loadSteps(suite, f) {
  if (f.story === 'walk') return [];
  try {
    return JSON.parse(await readFile(join(suite, 'greenproof/stories/cart', `${f.story}.json`), 'utf8')).steps ?? [];
  } catch {
    return [];
  }
}

const stats = [];

const CART_HINTS = [
  'У каждого товара в корзине не больше одной позиции: повторное «Добавить» того же товара новую позицию не создаёт.',
  'Скидка 10 на непустую корзину и 0 на пустую.',
  'Итог (total в GET /api/cart и статус «Итог» на экране) равен сумме цен позиций минус скидка, но не меньше 0.',
  'Статус «Позиций» равен числу позиций. «Удалить …» убирает позицию, итог и счётчик пересчитываются.',
].join('\n');

async function cartRun(n, baseEnv) {
  const t0 = Date.now();
  const w = await mkdtemp(join(tmpdir(), `gp-accept-cart-${n}-`));
  const app2 = await startDemoApp(0);
  try {
    const suite = join(w, 'suite');
    await cp(join(root, 'fixtures/suite-playwright'), suite, { recursive: true, filter: (src) => !SKIP.has(basename(src)) });
    await symlink(join(root, 'node_modules'), join(suite, 'node_modules'));
    // reset ходит в приложение по BASE_URL и лежит рядом с демо: путь в greenproof.yml копии прежний
    await cp(join(root, 'fixtures/demo-app'), join(w, 'demo-app'), { recursive: true });
    if (process.env.GREENPROOF_ACCEPT_HINTS !== '0') {
      // правила корзины, как их описала бы спека продукта (не описание багов): explore.areas.cart.hints копии набора
      const cfgFile = join(suite, 'greenproof.yml');
      const cfg = parseYaml(await readFile(cfgFile, 'utf8'));
      cfg.explore.areas.cart.hints = CART_HINTS;
      await writeFile(cfgFile, stringifyYaml(cfg));
    }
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
    const classified = [];
    for (const f of findings) {
      const steps = await loadSteps(suite, f);
      classified.push({ f, bugs: classify(f, steps), steps });
    }
    const found = [1, 2, 3].map((k) => [BUG_NAMES[k], classified.some((x) => x.bugs.includes(k))]);
    const extra = classified.filter((x) => x.bugs.length === 0);
    const seconds = Math.round((Date.now() - t0) / 1000);
    console.log(`\n--- корзина, прогон ${n} ---`);
    for (const x of classified) {
      const prefix = x.steps.slice(0, x.f.step + 1).map(stepShort).join(' > ') || '(нет шагов)';
      console.log(`  ${x.f.id} [${x.bugs.length ? x.bugs.map((k) => BUG_NAMES[k]).join(' + ') : 'КАНДИДАТ В ЛОЖНЫЕ'}] закон ${x.f.law}, история ${x.f.story}, шаг ${x.f.step}`);
      console.log(`    шаги: ${prefix}`);
      console.log(`    ${x.f.expected} -> ${x.f.actual}`);
    }
    for (const [name, ok] of found) console.log(`${name}: ${ok ? 'найден' : 'НЕ найден'}`);
    console.log(`находок в findings/cart.yml: ${findings.length}; ложных кандидатов: ${extra.length}`);
    console.log(`токены: ${tokensIn} вход / ${tokensOut} выход; стоимость: ${costKnown ? `$${usd.toFixed(4)}` : 'нет данных'}; ${seconds} с`);
    stats.push({ n, bugs: found.filter(([, ok]) => ok).length, false: extra.length, usd: costKnown ? usd : null, seconds });
    return { bugs: [1, 2, 3].filter((k) => classified.some((x) => x.bugs.includes(k))), false: extra.length };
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
      results.push(null);
      stats.push({ n, bugs: 0, false: 0, usd: null, seconds: 0, failed: true });
    }
  }
  console.log(`\n--- итоги модели ${env.GREENPROOF_LLM_MODEL} ---`);
  for (const x of stats) {
    console.log(`прогон ${x.n}: ${x.failed ? 'сбой' : `багов найдено ${x.bugs} из 3, ложных кандидатов ${x.false}, ${x.usd === null ? 'стоимость нет данных' : `$${x.usd.toFixed(4)}`}, ${x.seconds} с`}`);
  }
  const known = stats.filter((x) => x.usd !== null);
  console.log(`всего: багов ${stats.reduce((a, x) => a + x.bugs, 0)}, ложных кандидатов ${stats.reduce((a, x) => a + x.false, 0)}, стоимость ${known.length ? `$${known.reduce((a, x) => a + x.usd, 0).toFixed(4)}` : 'нет данных'}, ${stats.reduce((a, x) => a + x.seconds, 0)} с`);
  // мягкий критерий (решение по PR #5): каждый баг найден хотя бы в одном из трёх прогонов, ложных кандидатов не больше одного на прогон;
  // строгий «все 3 бага в каждом прогоне» печатается для сравнения
  const ok = results.filter(Boolean);
  const all = [1, 2, 3].filter((k) => ok.some((r) => r.bugs.includes(k)));
  console.log(`\nкорзина: все 3 бага в одном прогоне — ${ok.filter((r) => r.bugs.length === 3).length} из 3; баги, найденные хотя бы раз: ${all.join(', ') || 'нет'}`);
  const tooFalse = ok.filter((r) => r.false > 1).length;
  if (all.length < 3) throw new Error(`корзина: не каждый баг найден хотя бы в одном прогоне (найдены: ${all.join(', ') || 'нет'})`);
  if (tooFalse > 0) throw new Error(`корзина: больше одного ложного кандидата в ${tooFalse} прогонах`);
  code = 0;
} catch (e) {
  console.error(`accept:live: ${String(e.message).split(apiKey).join('***')}`);
} finally {
  await app.stop();
  await rm(work, { recursive: true, force: true });
}
process.exit(code);
