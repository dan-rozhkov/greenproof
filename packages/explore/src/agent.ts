import { z } from 'zod';
import type { AreaContext } from './context.js';
import { activeLaws, isRelation, type Law, type RelationInput } from './laws.js';
import { ModelAuthError, ModelConfigError, ModelOutputError, type ModelClient } from './model.js';
import { TRUNCATED_MARK, truncateAria, type Observation, type Step } from './observe.js';
import { checkStory, compileOracle } from './oracle.js';
import type { Story } from './player.js';
import { inputFills } from './relation.js';
import type { PlayedRec } from './relations-draft.js';
import { maskSecretValues } from './redact.js';
import type { WalkResult } from './walk.js';

export const MAX_ORACLE_ATTEMPTS = 3;

/** Лимит ответа для оракула и историй: модели с рассуждениями пишут код в рассуждениях, и 16000 на это не хватает. */
export const AGENT_MAX_TOKENS = 48000;

export const ORACLE_SYSTEM_PROMPT = `Ты пишешь оракул области веб-приложения: программу-модель на TypeScript, которая из действий пользователя и прошлого состояния вычисляет, что должно быть на экране и в ответах сервера, и сверяет это с наблюдением.
Формат файла (один модуль, без import значений, без require, без fetch, без async, без eval и new Function):
  export default {
    initial(obs) { return <состояние> },            // модель из первого наблюдения
    apply(state, step, obs) { return <состояние> }, // как действие step меняет модель
    check(state, obs) { return <массив нарушений> }, // где реальность расходится с моделью; [] — расхождений нет
  };
Состояние, аргументы и результаты должны быть JSON-совместимыми (без Map, Set, классов, функций). Типы можно писать, но импортировать нечего: опиши их прямо в файле или используй any.
Наблюдение obs: { path, aria, net }. aria — снимок экрана Playwright ariaSnapshot (строки вида \`- status "Итог": "90"\`, вложенные элементы с отступом); net — ответы стенда за шаг: [{ method, path, status, json? }].
Шаг step: { kind: 'goto', path } | { kind: 'click', role, name } | { kind: 'fill', role, name, value } | { kind: 'click', locator } | { kind: 'fill', locator, value } | { kind: 'select', locator, value } | { kind: 'press', key, locator? } | { kind: 'back' } | { kind: 'reload' } | { kind: 'wait', ms }.
locator (шаги, записанные браузерным агентом): { kind: 'role', role, name? } | { kind: 'testid' | 'placeholder' | 'label' | 'alt' | 'text' | 'title' | 'css', value } | { kind: 'attr', name, value }. Имя элемента бери как step.name ?? step.locator?.name ?? step.locator?.value; у css-локатора имени нет. select.value — значение выбранного варианта.
Нарушение: { law, expected, actual, facts, evidence } — law это id закона (L1), expected и actual — короткие строки по-русски для человека, evidence — массив строк вроде ["GET /api/cart"].
facts — массив (не объект) мест расхождения, обычно из одного элемента; элемент: { kind: 'net', method, path, json, expected, actual } (json — путь вида $.total в теле ответа, expected и actual — значения) или { kind: 'screen', role, name, expected, actual } (роль и имя элемента из aria, строки).
Правила:
- Правило независимости: ожидание вычисляется из действий и прошлого состояния модели, а не копируется из ответа, который проверяется. Оракул, берущий «ожидаемое» из того же ответа сервера, всегда согласен с приложением и бесполезен. Если закон связывает два источника (например, итог и сумму позиций в одном ответе), сверяй именно их, а не значение с самим собой.
- Проверяй только то, что подтверждено наблюдением: если в obs нет нужного ответа или элемента, нарушения нет.
- Расхождение между моделью и записанным обходом не причина править модель: оно может быть настоящим багом. Правь код только при ошибке компиляции или исключении.
- Если передан current (прежний оракул) и falseAlarms (ложные тревоги с причиной от человека), исправь оракул так, чтобы такие расхождения не возникали, и сохрани остальные проверки.
- Если передан screens (экраны, которые появились во время историй, у каждого steps, которыми до него дошли), расширь модель так, чтобы действия, доступные на этих экранах (например, удаление позиции), моделировались верно, а прежние проверки из current остались. Если действие нельзя смоделировать надёжно, после него модель перестаёт проверять зависимые законы, а не гадает: помечай состояние как неизвестное (например, known: false) и пропускай проверки.
- Закон с kind 'relation' — связь «ввод → результат»: в нём input (страница и локатор поля), rule (как результат вычисляется из ввода) и output (где искать результат). Ожидание вычисляй из step.value шага fill/select, чей локатор равен input.locator, по rule и сверяй с местом output после сохранения (выдержки записанных историй — relations: шаги от заполнения до первого наблюдения после сохранения). Значения из обхода, recorded и examples не зашивай в код как ожидания: константы-«нормы» запрещены, ожидание всегда считается из ввода. Отношение проверяй только когда в истории есть шаг с этим локатором и наблюдение после сохранения; иначе нарушения нет. Если вычисленное по rule не совпало с экраном или ответом, это нарушение закона, а не повод править модель. У такого закона source и evidence указывают источник правила (spec, tests или hints): проверка следует этому источнику, а не твоим общим представлениям.
- Для каждого активного закона опиши проверку; id закона в нарушении должен совпадать с id закона.
Ответ — JSON по схеме: { source } с полным текстом файла.`;

export const STORIES_SYSTEM_PROMPT = `Ты предлагаешь истории — последовательности шагов пользователя, которыми проверяются законы области веб-приложения по оракулу.
Шаг: { kind: 'goto', path } | { kind: 'click', role, name } | { kind: 'fill', role, name, value } | { kind: 'back' } | { kind: 'reload' } | { kind: 'wait', ms }.
Правила:
- role и name бери из снимков walk.pages[].aria (например, button "Добавить яблоко") или, если передан screens, из screens[].aria. Экраны из screens появились только после действий: история, которая берёт оттуда элемент, сначала повторяет steps этого экрана (с goto) и только потом использует элемент. path начинается с /.
- wait.ms не больше 1000. «Дважды подряд» — два click подряд без wait или с wait 0..300.
- Придумывай не только «счастливый путь»: пустые и предельные значения, «отмени и повтори», «дважды подряд», «вернись назад (back) и проверь», «перезагрузи (reload) посреди».
- Если в снимках (walk.pages или screens) видны элементы, которыми можно отменить сделанное (удалить, убрать, очистить), используй их: удали добавленное и проверь итог и счётчики после удаления. Не выдумывай элементов, которых нет в снимках.
- Не нажимай «удалить аккаунт», оплату, выход из системы.
- Если в payload есть previous, прочитай previous.problem и предложи НОВЫЕ истории с действиями click/fill, не повторяя previous.stories.
- Каждая история ссылается на законы (laws) из списка, которые она проверяет. Начинай историю с goto на страницу области.
- Если у стенда нет сброса состояния, создавай свои данные с уникальными метками.
- Баги обычно прячутся там, где пользователь создаёт или меняет данные: заполни форму до конца и сохрани её (кнопка сохранения из снимка), потом открой список или страницу, где видно результат, и проверь его. Форма, закрытая без сохранения, ничего не проверяет.
- Если передан hints (сценарий от человека), первая история повторяет его целиком, с сохранением форм и теми же значениями; остальные — его вариации (другие предельные значения, повтор, reload, back).
Ответ — JSON по схеме.`;

const oracleSchema = z.object({ source: z.string().min(1) });

const stepSchema = z.object({
  kind: z.enum(['goto', 'click', 'fill', 'back', 'reload', 'wait']),
  path: z.string().optional(),
  role: z.string().optional(),
  name: z.string().optional(),
  value: z.string().optional(),
  ms: z.number().optional(),
});
const storiesSchema = z.object({
  stories: z.array(z.object({ laws: z.array(z.string()), steps: z.array(stepSchema) })),
});

const oneLine = (e: unknown): string => String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 400);

const lawView = (l: Law) =>
  isRelation(l)
    ? { id: l.id, text: l.text, endpoints: l.endpoints, observes: l.observes, kind: l.kind, input: l.input, rule: l.rule, output: l.output, examples: l.examples, source: l.source, evidence: l.evidence }
    : { id: l.id, text: l.text, endpoints: l.endpoints, observes: l.observes };

export const MAX_EXCERPTS_PER_LAW = 3;
/** Total aria budget of all excerpts (4 × MAX_SCREEN_ARIA_CHARS): beyond it observations keep path and net but lose aria. */
export const MAX_EXCERPTS_ARIA_CHARS = 16_000;

/**
 * Per relation law: the recorded slice from the first fill of the input to the first observation after the save, for the oracle to find `output`.
 * Stories listed in `law.stories` come first, then any other played story with the input (draft relations of past runs name old ids).
 */
export function relationExcerpts(laws: Law[], played: PlayedRec[]): { law: string; story: string; steps: Step[]; observations: Observation[] }[] {
  const out: { law: string; story: string; steps: Step[]; observations: Observation[] }[] = [];
  let ariaLeft = MAX_EXCERPTS_ARIA_CHARS;
  for (const law of laws) {
    if (!isRelation(law) || !law.input) continue;
    const listed = (p: PlayedRec): boolean => !!law.stories?.includes(p.story.id);
    const ordered = [...played.filter(listed), ...played.filter((p) => !listed(p))];
    let n = 0;
    for (const { story, recorded } of ordered) {
      if (n >= MAX_EXCERPTS_PER_LAW) break;
      const f = inputFills(law, recorded);
      if (!f) continue;
      const to = f.save + 1;
      out.push({
        law: law.id,
        story: story.id,
        steps: recorded.steps.slice(f.fills[0]!, to),
        observations: recorded.observations.slice(f.fills[0]!, to).map((o) => {
          const aria = o.aria.length <= MAX_SCREEN_ARIA_CHARS ? o.aria : o.aria.slice(0, MAX_SCREEN_ARIA_CHARS) + TRUNCATED_MARK;
          if (aria.length > ariaLeft) {
            ariaLeft = 0;
            return { ...o, aria: TRUNCATED_MARK };
          }
          ariaLeft -= aria.length;
          return { ...o, aria };
        }),
      });
      n++;
    }
  }
  return out;
}

/** Пишет оракул (шаг 3): до трёх попыток, только при ошибке компиляции или исключении на записанном обходе. */
export async function writeOracle(
  ctx: AreaContext,
  laws: Law[],
  recorded: Observation[],
  model: ModelClient,
  area: string,
  /** Прежний оракул и ложные тревоги, разобранные человеком (`reason`): модель правит оракул, правка видна диффом. */
  extra?: {
    current?: string;
    falseAlarms?: { law: string; expected: string; actual: string; reason?: string }[];
    /** Экраны, появившиеся после действий (второй раунд): оракул дополняется моделью действий на них. */
    screens?: Screen[];
    /** Префикс purpose (по умолчанию `oracle`); для обновления перед вторым раундом — `oracle2`. */
    purposePrefix?: string;
    /** Дополнительные записи (проигранные истории первого раунда): оракул, падающий на любой из них, — неудачная попытка. */
    validate?: { steps: Step[]; observations: Observation[] }[];
    /** Выдержки записей для законов-отношений (`relationExcerpts`). */
    relations?: ReturnType<typeof relationExcerpts>;
  },
): Promise<{ source: string; attempts: number; built: boolean }> {
  const accepted = activeLaws(laws);
  const steps: Step[] = recorded.map((o) => ({ kind: 'goto', path: o.path }));
  let previous: { source: string; error: string } | undefined;
  let source = '';
  for (let n = 1; n <= MAX_ORACLE_ATTEMPTS; n++) {
    let res: { source: string };
    try {
      res = await model.generate({
        purpose: `${extra?.purposePrefix ?? 'oracle'}-${area}-${n}`,
        system: ORACLE_SYSTEM_PROMPT,
        payload: {
          area,
          laws: accepted.map(lawView),
          tests: ctx.tests,
          hints: ctx.hints,
          openapi: ctx.openapi,
          ...(ctx.spec?.length ? { spec: ctx.spec } : {}),
          walk: ctx.walk,
          recorded,
          ...(extra?.current ? { current: extra.current } : {}),
          ...(extra?.screens?.length ? { screens: extra.screens } : {}),
          ...(extra?.relations?.length ? { relations: extra.relations } : {}),
          ...(extra?.falseAlarms?.length ? { falseAlarms: extra.falseAlarms } : {}),
          ...(previous ? { previous } : {}),
        },
        schema: oracleSchema,
        maxTokens: AGENT_MAX_TOKENS,
        // Oracle calls otherwise spend the whole token limit on reasoning; an explicit config value still wins.
        reasoningEffort: 'low',
      });
    } catch (e) {
      // обрезанный или негодный ответ — неудачная попытка, а не падение прогона; на последней ошибка выходит наружу
      if (!(e instanceof ModelOutputError) || n === MAX_ORACLE_ATTEMPTS) throw e;
      previous = { source: '', error: `${oneLine(e)}: ответ не получен, пиши оракул короче и без длинных рассуждений` };
      continue;
    }
    source = res.source;
    let error: string | undefined;
    try {
      const oracle = await compileOracle(source);
      // расхождение на обходе (violations) причиной правки не служит: важен только сбой самого оракула
      error = checkStory(oracle, steps, recorded).error;
      for (const [i, v] of (extra?.validate ?? []).entries()) {
        if (error !== undefined) break;
        const e = checkStory(oracle, v.steps, v.observations).error;
        if (e !== undefined) error = `на записи истории №${i + 1} оракул падает: ${oneLine(e)}`;
      }
    } catch (e) {
      error = oneLine(e);
    }
    if (error === undefined) return { source, attempts: n, built: true };
    previous = { source, error };
  }
  return { source, attempts: MAX_ORACLE_ATTEMPTS, built: false };
}

type RawStep = z.infer<typeof stepSchema>;

function toStep(s: RawStep): Step | null {
  switch (s.kind) {
    case 'goto':
      return typeof s.path === 'string' && /^\/(?!\/)/.test(s.path) ? { kind: 'goto', path: s.path } : null;
    case 'click':
      return s.role && s.name ? { kind: 'click', role: s.role, name: s.name } : null;
    case 'fill':
      return s.role && s.name && typeof s.value === 'string' ? { kind: 'fill', role: s.role, name: s.name, value: s.value } : null;
    case 'back':
      return { kind: 'back' };
    case 'reload':
      return { kind: 'reload' };
    case 'wait':
      return typeof s.ms === 'number' && Number.isFinite(s.ms) && s.ms >= 0 && s.ms <= 1000 ? { kind: 'wait', ms: s.ms } : null;
  }
}

/** Экран, который проигрыватель увидел, а обход нет; `steps` — как до него дойти (исполненный префикс истории). */
export interface Screen { path: string; aria: string; steps: Step[] }

export const MAX_SCREENS = 12;
export const MAX_SCREEN_ARIA_CHARS = 4000;
/** Из каждой истории берутся последние экраны: они глубже по состоянию. */
export const MAX_SCREENS_PER_STORY = 3;

/**
 * Новые экраны из проигранных историй (для второго раунда): aria, которой нет среди снимков обхода; дубли по тексту отброшены.
 * Снимки обхода приводятся к виду наблюдений проигрывателя (обрезка и маскирование секретов), иначе одинаковые страницы выглядят разными.
 * Из каждой истории берутся последние MAX_SCREENS_PER_STORY новых экранов, всего не больше MAX_SCREENS; порядок детерминирован.
 */
export function newScreens(
  walk: WalkResult,
  played: { story: Story; recorded: { steps: Step[]; observations: Observation[] } }[],
  secrets: string[] = [],
): Screen[] {
  const seen = new Set(walk.pages.map((p) => maskSecretValues(truncateAria(p.aria), secrets).trim()));
  const out: Screen[] = [];
  for (const { story, recorded } of played) {
    const fresh: Screen[] = [];
    for (let i = 0; i < recorded.observations.length; i++) {
      const obs = recorded.observations[i]!;
      const aria = obs.aria.trim();
      if (aria === '' || seen.has(aria)) continue;
      seen.add(aria);
      fresh.push({
        path: obs.path,
        aria: aria.length <= MAX_SCREEN_ARIA_CHARS ? aria : aria.slice(0, MAX_SCREEN_ARIA_CHARS) + TRUNCATED_MARK,
        steps: story.steps.slice(0, i + 1),
      });
    }
    out.push(...fresh.slice(-MAX_SCREENS_PER_STORY));
    if (out.length >= MAX_SCREENS) return out.slice(0, MAX_SCREENS);
  }
  return out;
}

/** Меньше стольких историй с действием (click/fill) — ответ слабый: модель просят повторить один раз. */
export const MIN_ACTION_STORIES = 3;
const WEAK_PROBLEM = `мало историй с действиями: нужно не меньше ${MIN_ACTION_STORIES} историй с click/fill`;

const hasAction = (s: Story): boolean => s.steps.some((x) => x.kind === 'click' || x.kind === 'fill' || x.kind === 'select');

/**
 * Просит у модели истории (шаг 5); невалидные и пустые отбрасываются, id `S1…` по порядку. Раунд 2 получает ещё `screens`.
 * `limit` = реальный бюджет историй + 1: лишняя история первого ответа даёт вызывающему признак переполнения (длина результата больше бюджета).
 * Реальный бюджет — `limit - 1`.
 * Если историй с действиями меньше min(MIN_ACTION_STORIES, бюджет), один раз повторяет запрос с `previous` и объединяет ответы (дубли по шагам отброшены).
 * Повтор не шлётся, если первый ответ уже превысил бюджет; объединённый список режется до бюджета, так что повтор переполнения не сигналит.
 * Сбой повтора не фатален: остаётся первый ответ, причина уходит в `onRetryError`; отмена и ошибка ключа выходят наружу.
 */
export async function proposeStories(
  laws: Law[],
  oracleSource: string,
  walk: WalkResult,
  model: ModelClient,
  area: string,
  limit: number,
  opts: { screens?: Screen[]; round?: 1 | 2; hints?: string; signal?: AbortSignal; onRetryError?: (e: unknown) => void } = {},
): Promise<Story[]> {
  const accepted = laws.filter((l) => l.status === 'accepted');
  const known = new Set(accepted.map((l) => l.id));
  const round = opts.round ?? 1;
  const base = { area, laws: accepted.map(lawView), oracle: oracleSource, walk, ...(opts.screens ? { screens: opts.screens } : {}), ...(opts.hints ? { hints: opts.hints } : {}), limit };
  const parse = (res: z.infer<typeof storiesSchema>): Omit<Story, 'id'>[] => {
    const out: Omit<Story, 'id'>[] = [];
    for (const raw of res.stories) {
      if (raw.steps.length === 0 || raw.laws.length === 0 || !raw.laws.every((l) => known.has(l))) continue;
      const steps = raw.steps.map(toStep);
      if (steps.some((s) => s === null)) continue;
      out.push({ laws: [...new Set(raw.laws)], steps: steps as Step[] });
    }
    return out;
  };
  const budget = Math.max(0, limit - 1);
  const number = (list: Omit<Story, 'id'>[], cap: number): Story[] => list.slice(0, cap).map((s, i) => ({ id: `S${i + 1}`, ...s }));

  const first = await model.generate({ purpose: `stories-${area}-${round}`, system: STORIES_SYSTEM_PROMPT, payload: base, schema: storiesSchema, maxTokens: AGENT_MAX_TOKENS });
  const got = parse(first);
  const firstOut = number(got, limit);
  if (firstOut.length > budget || firstOut.filter(hasAction).length >= Math.min(MIN_ACTION_STORIES, budget)) return firstOut;

  try {
    const retry = await model.generate({
      purpose: `stories-${area}-${round}-retry`,
      system: STORIES_SYSTEM_PROMPT,
      payload: { ...base, previous: { stories: first.stories, problem: WEAK_PROBLEM } },
      schema: storiesSchema,
      maxTokens: AGENT_MAX_TOKENS,
    });
    const merged = [...got];
    for (const s of parse(retry)) if (!merged.some((x) => JSON.stringify(x.steps) === JSON.stringify(s.steps))) merged.push(s);
    return number(merged, budget);
  } catch (e) {
    if (opts.signal?.aborted || (e instanceof ModelAuthError && !(e instanceof ModelConfigError))) throw e;
    opts.onRetryError?.(e);
    return firstOut;
  }
}

export const GOALS_SYSTEM_PROMPT = `Ты предлагаешь цели для живого браузерного агента: короткие сценарии обычного пользователя области веб-приложения. Агент выполнит каждую цель в браузере сам, а законы области проверят то, что он увидит.
Ответ: { "goals": [{ "goal": string, "laws": string[] }] }, laws — id принятых законов, которые цель проверяет.

Правила:
- Каждая цель — сценарий, который МЕНЯЕТ данные: создать, изменить, удалить или повторить действие. Закрыть форму, ничего не сохранив, или просто открыть страницу — не цель.
- Цель заканчивается на экране, где виден ожидаемый результат изменения и значения, которые проверяют законы (список, итог, карточка, счётчик). Прямо назови этот экран в конце цели.
- Бери предельные значения: дробные числа, ноль, очень длинный текст, одно и то же действие дважды подряд. Ошибки обычно прячутся там.
- Если в payload есть hints, первая цель повторяет его по смыслу.
- Если цель вводит значение в поле, у которого есть закон-отношение (kind 'relation'), назови в цели ожидаемый результат, выведенный из закона, hints или смысла поля (например, «в списке должно быть время 3:24»). Если передан probes, можно взять значения оттуда: это форматы ввода, которые стоит проверить.
- Не предлагай выход из аккаунта, удаление аккаунта, оплату и другие необратимые действия вне области.
- Цели короткие: до 300 символов каждая, на языке интерфейса приложения (по тексту aria страниц и тестов).
- Опирайся на законы, tests, source и страницы обхода (пути и aria); не выдумывай кнопки и страницы, которых там нет. Если есть screens, цели могут начинаться с этих экранов.
- Не больше limit целей.`;

const goalsSchema = z.object({
  goals: z.array(z.object({ goal: z.string(), laws: z.array(z.string()) })),
});

/** Просит у модели цели для браузерного агента вместо готовых шагов; цели с неизвестными законами и пустые отбрасываются, список режется до `limit`. */
export async function proposeGoals(
  laws: Law[],
  ctx: AreaContext,
  walk: WalkResult,
  model: ModelClient,
  area: string,
  limit: number,
  opts: { screens?: Screen[]; round?: 1 | 2; probes?: { law: string; input: RelationInput; values: string[] }[] } = {},
): Promise<{ goal: string; laws: string[] }[]> {
  const accepted = activeLaws(laws);
  const known = new Set(accepted.map((l) => l.id));
  const round = opts.round ?? 1;
  const payload = {
    area,
    laws: accepted.map(lawView),
    ...(ctx.hints ? { hints: ctx.hints } : {}),
    tests: ctx.tests,
    source: ctx.source,
    pages: walk.pages.map((p) => ({ path: p.path, aria: p.aria })),
    ...(opts.screens ? { screens: opts.screens } : {}),
    ...(opts.probes?.length ? { probes: opts.probes } : {}),
    limit,
  };
  const res = await model.generate({ purpose: `goals-${area}-${round}`, system: GOALS_SYSTEM_PROMPT, payload, schema: goalsSchema, maxTokens: AGENT_MAX_TOKENS });
  const out: { goal: string; laws: string[] }[] = [];
  for (const g of res.goals) {
    const goal = g.goal.trim();
    if (!goal || g.laws.length === 0 || !g.laws.every((l) => known.has(l))) continue;
    out.push({ goal, laws: [...new Set(g.laws)] });
  }
  return out.slice(0, limit);
}
