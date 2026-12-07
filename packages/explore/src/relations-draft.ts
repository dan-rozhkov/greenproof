import { z } from 'zod';
import { AGENT_MAX_TOKENS } from './agent.js';
import { quoteContext, type CodeEvidence } from './code-evidence.js';
import type { FileIndex } from './code-tools.js';
import type { AreaContext } from './context.js';
import type { Law, Probe } from './laws.js';
import { isRelation } from './laws.js';
import type { ModelClient } from './model.js';
import { truncateAria } from './observe.js';
import type { Locator, Observation, Step } from './observe.js';
import type { Story } from './player.js';
import { maskSecretValues } from './redact.js';
import { fieldKeywords, findSpecs } from './spec.js';
import { inputFills, locatorKey, MAX_PROBES_PER_LAW, MAX_RELATIONS, saveIndex } from './relation.js';

const responseSchema = z.object({
  relations: z.array(
    z.object({
      text: z.string().min(1),
      input: z.object({ story: z.string().min(1), step: z.number().int().min(0) }),
      rule: z.string().min(1),
      output: z.string().min(1),
      probes: z.array(z.object({ same: z.array(z.string()).optional(), values: z.array(z.string()).optional() })),
      examples: z.array(z.string()),
      expect: z.array(z.object({ value: z.string(), shown: z.string() })),
      source: z.string().min(1),
      evidence: z.string().min(1),
      conflicts: z.array(z.string()),
    }),
  ),
});

export const RELATIONS_SYSTEM_PROMPT = `Ты помогаешь описать законы-отношения области веб-приложения: как результат вычисляется из введённого значения. Ответ по-русски, JSON по схеме.
Правила:
- Закон-отношение — функция ввода: как результат получается из введённого значения поля (text — одно утверждение, rule — как вычислить результат, output — словами, где результат виден). Без чисел, увиденных на выходе, кроме examples.
- Вход задаётся ссылкой input: { story, step } на шаг fill или select из stories; локатор сам не переписывай. Предлагай не больше 6 отношений.
- Правило берётся только из спецификации приложения: spec (выдержки из тестов, документации, схем и переводов репозитория приложения), tests, source и hints. rule пересказывает то, что говорит источник, а не то, что ожидаешь ты. Отношение предлагай только для поля, о котором источник что-то говорит; общих знаний о предметной области как источника нет. Нет источника для поля — нет отношения. Код реализации — не источник: он и есть то, что проверяется, и может содержать баг.
- rule и examples выражают смысл, который задаёт источник, в точной арифметике, а не повторяют способ вычисления: без усечения, приведения к целому и ошибок плавающей точки, если источник прямо не требует округления. Пример: если тест задаёт "1.5" → 5400 секунд (десятичные часы), то 8.2 часа — это 8 ч 12 мин (29520 с), а 0.1 часа — 6 мин.
- source — имя файла источника из sources (или hints). evidence — дословная цитата (одна или несколько строк, без изменений) из этого источника, где сказано правило; цитата проверяется по тексту источника, пересказ отбрасывается.
- Если наблюдение после сохранения (after, agent.answer) противоречит источнику, это кандидат в баг, а не повод поменять правило: правило не подгоняется под наблюдение. Не записывай наблюдённое значение как норму.
- probes — значения для проверки ввода: группы same (один смысл в разных форматах, которые перечисляет источник; каждый перечисленный формат хотя бы раз, например запятая и точка у дробей) и values — значения, которых источник не пробовал: дроби, не представимые точно в двоичном виде (0.1, 0.2, 1.15, 8.2, 3.4), границы округления. Ноль и пустое значение не предлагай: у многих полей они значат «не задано» и меняют поведение формы, а не результат правила. Не больше 8 значений на закон.
- expect — для каждого значения из probes и каждого значения, введённого в это поле в stories (fills), текст, который должен появиться на экране результата после сохранения (output), в том формате, в каком такие значения показаны в after; считай по rule точно, без усечения и ошибок плавающей точки. Значение, которое по источнику недопустимо, не включай.
- examples — примеры для человека вида "2.5 → 2:30", не ожидания.
- code.facts — выдержки из тестов, документации, схем и переводов, найденные чтением исходников: источник — их file. code.suspicions с field, input и expected — кандидаты в отношения: input — в probes.values, expected — в expect, если факт из truth это подтверждает.
- laws — уже известные законы (с id, видом и статусом): существующие отношения любого статуса (принятые, черновые, отклонённые) не предлагай повторно и не перефразируй; поле, по которому уже есть черновое отношение, пропусти. Законы-факты, которым отношение противоречит, перечисли своими id в conflicts (они не отключаются, а показываются как «под вопросом»).
- Не обобщай свойства набора данных; без визуала, скорости и безопасности.`;

const MAX_PAYLOAD_STORIES = 12;

export interface PlayedRec { story: Story; recorded: { steps: Step[]; observations: Observation[] } }
type Draft = Omit<Law, 'id' | 'status'>;
type InputStep = Extract<Step, { kind: 'fill' | 'select' }>;

const isInput = (s: Step): s is InputStep => s.kind === 'fill' || s.kind === 'select';
const stepLocator = (s: InputStep): Locator => ('locator' in s ? s.locator : { kind: 'role', role: s.role, name: s.name });
const norm = (s: string): string => s.trim().toLowerCase();

/** Path of the page where the step at `i` happened: the observation before it. */
function pageBefore(rec: PlayedRec['recorded'], i: number): string {
  if (i > 0) return rec.observations[i - 1]?.path ?? rec.observations[0]?.path ?? '/';
  const goto = rec.steps.find((s) => s.kind === 'goto');
  return (goto?.kind === 'goto' ? goto.path : undefined) ?? rec.observations[0]?.path ?? '/';
}

function storyPayload(p: PlayedRec, secrets: string[]): { key: string; value: unknown } | undefined {
  const { steps, observations } = p.recorded;
  const first = steps.findIndex(isInput);
  if (first < 0) return undefined;
  const save = saveIndex(steps, observations, first);
  if (save === undefined) return undefined;
  const fills = steps.flatMap((s, i) =>
    isInput(s) && i < save ? [{ step: i, kind: s.kind, locator: stepLocator(s), value: s.value, path: pageBefore(p.recorded, i) }] : [],
  );
  const obs = observations[save]!;
  const value = maskSecretValues(
    {
      id: p.story.id,
      fills,
      save,
      after: {
        path: obs.path,
        aria: truncateAria(obs.aria),
        responses: obs.net.filter((n) => n.method.toUpperCase() !== 'GET' && n.json !== undefined),
      },
      ...(p.story.agent ? { agent: { answer: p.story.agent.answer, qa: p.story.agent.qa } } : {}),
    },
    secrets,
  );
  return { key: locatorKey(steps[first]!) ?? '', value };
}

/** At most MAX_PAYLOAD_STORIES stories: one per distinct input locator first, then the rest in order. */
function pickStories(all: { key: string; value: unknown }[]): unknown[] {
  const seen = new Set<string>();
  const firsts = new Set<number>();
  all.forEach((s, i) => {
    if (!seen.has(s.key)) {
      seen.add(s.key);
      firsts.add(i);
    }
  });
  const order = [...all.keys()].filter((i) => firsts.has(i)).concat([...all.keys()].filter((i) => !firsts.has(i)));
  return order.slice(0, MAX_PAYLOAD_STORIES).sort((a, b) => a - b).map((i) => all[i]!.value);
}

/** Keeps at most MAX_PROBES_PER_LAW values in group order; a `same` group cut below 2 values becomes `values`. */
/** A zero in any common number or time notation: 0, -0, 0.00, 0,0, 0:00, 00:00:00. */
export const isZero = (v: string): boolean => /^\s*[-+]?0+(?:[.,:]0+)*\s*$/.test(v);

function limitProbes(probes: Probe[]): Probe[] {
  let left = MAX_PROBES_PER_LAW;
  const out: Probe[] = [];
  const used = new Set<string>();
  const take = (xs: string[] | undefined): string[] => {
    const r: string[] = [];
    for (const x of xs ?? []) {
      if (r.length >= left) break;
      // The laws file schema rejects empty strings, so one blank value would fail the whole save.
      if (x.trim() === '' || used.has(x)) continue;
      // Zero often means "not set" (e.g. a running timer instead of a 0:00 entry): the rule says nothing about it.
      if (isZero(x)) continue;
      used.add(x);
      r.push(x);
    }
    left -= r.length;
    return r;
  };
  for (const p of probes) {
    const same = take(p.same);
    const values = take(p.values);
    if (same.length >= 2) out.push({ same }, ...(values.length ? [{ values }] : []));
    else if (same.length + values.length > 0) out.push({ values: [...same, ...values] });
  }
  return out;
}

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();
const MIN_EVIDENCE_CHARS = 12;
const MIN_EVIDENCE_TOKENS = 2;

/** A quote too short or too thin to count as evidence ("hours", "5") would match any source. */
function thinEvidence(evidence: string): boolean {
  const c = collapse(evidence);
  return c.length < MIN_EVIDENCE_CHARS || (c.match(/[\p{L}\p{N}]+/gu) ?? []).length < MIN_EVIDENCE_TOKENS;
}

/** Accessible name of the control whose placeholder is `value`: `- textbox "Hours":` followed by `- /placeholder: 0:00`. */
function nameByPlaceholder(aria: string, value: string): string | undefined {
  const lines = aria.split('\n');
  const at = lines.findIndex((l) => /^\s*-\s*\/placeholder:/.test(l) && l.slice(l.indexOf(':') + 1).trim().replace(/^"|"$/g, '') === value);
  if (at < 0) return undefined;
  const indent = (l: string): number => l.length - l.trimStart().length;
  const own = indent(lines[at]!);
  // only the parent control (the nearest line above with a smaller indentation) names the placeholder
  for (let i = at - 1; i >= 0; i--) {
    if (lines[i]!.trim() === '' || indent(lines[i]!) >= own) continue;
    return /^\s*-\s*[a-z]+\s+"([^"]+)"/.exec(lines[i]!)?.[1];
  }
  return undefined;
}

/** Input fields of the played stories: fills before the save, one per distinct locator, in story order. */
function inputFields(played: PlayedRec[]): { key: string; keywords: string[] }[] {
  const out = new Map<string, string[]>();
  for (const p of played) {
    const { steps, observations } = p.recorded;
    const first = steps.findIndex(isInput);
    if (first < 0) continue;
    const save = saveIndex(steps, observations, first);
    if (save === undefined) continue;
    steps.forEach((st, i) => {
      if (!isInput(st) || i >= save) return;
      const key = locatorKey(st);
      if (!key || out.has(key)) return;
      const loc = stepLocator(st);
      let keywords = fieldKeywords(loc);
      // a placeholder rarely names the field ("0:00"): take the control's accessible name from the page it was typed on
      if (loc.kind === 'placeholder') {
        const name = nameByPlaceholder(observations[i - 1]?.aria ?? observations[0]?.aria ?? '', loc.value);
        if (name) keywords = [...new Set([...keywords, ...fieldKeywords({ kind: 'role', role: 'textbox', name })])];
      }
      out.set(key, keywords);
    });
  }
  return [...out].map(([key, keywords]) => ({ key, keywords }));
}

/** Locator keys of the input fields of the played stories (what `draftRelations` would show the model). */
export const inputKeys = (played: PlayedRec[]): Set<string> => new Set(inputFields(played).map((f) => f.key));

/** Searches the app's repository for the fields and caches the excerpts on the context; searches again only for fields not covered yet. */
export async function loadSpec(ctx: AreaContext, fields: { key: string; keywords: string[] }[]): Promise<void> {
  if (!ctx.repoRoot) {
    ctx.spec ??= [];
    return;
  }
  // a spec set from outside (no recorded fields) is used as is
  if (ctx.spec !== undefined && !ctx.specFields) return;
  const have = new Map((ctx.specFields ?? []).map((f) => [f.key, f]));
  if (ctx.spec !== undefined && fields.every((f) => have.has(f.key))) return;
  for (const f of fields) have.set(f.key, f);
  const all = [...have.values()];
  const found = await findSpecs({
    root: ctx.repoRoot,
    fields: all,
    ...(ctx.specExclude ? { exclude: ctx.specExclude } : {}),
    ...(ctx.specStateFile ? { stateFile: ctx.specStateFile } : {}),
  });
  ctx.spec = found.excerpts;
  ctx.specFields = all;
  for (const t of found.truncated) if (!ctx.truncated.includes(t)) ctx.truncated.push(t);
}

/** Fields of the relation laws: their input locators plus the played fills. */
export function relationFields(laws: Law[], played: PlayedRec[]): { key: string; keywords: string[] }[] {
  const out = new Map(inputFields(played).map((f) => [f.key, f.keywords]));
  for (const l of laws) {
    if (!isRelation(l) || !l.input) continue;
    const key = locatorKey({ kind: 'fill', locator: l.input.locator, value: '' });
    if (key && !out.has(key)) out.set(key, fieldKeywords(l.input.locator));
  }
  return [...out].map(([key, keywords]) => ({ key, keywords }));
}

export async function draftRelations(
  ctx: AreaContext,
  laws: Law[],
  played: PlayedRec[],
  model: ModelClient,
  area: string,
  secrets: string[],
  code?: { evidence: CodeEvidence; index: FileIndex },
): Promise<{ drafts: Draft[]; dropped: { text: string; reason: string }[]; skipped?: 'no-spec' }> {
  // with the reader's evidence the spec search is skipped: the cited facts are the spec
  if (!code) await loadSpec(ctx, inputFields(played));
  // the text each named source can be quoted from
  const texts = new Map<string, string>();
  const addText = (file: string, text: string): void => void texts.set(file, `${texts.get(file) ?? ''}\n${text}`);
  if (code) {
    const byFile = new Map<string, string[]>();
    for (const f of code.evidence.facts) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f.quote]);
    for (const [file, quotes] of byFile) {
      for (const q of quotes) {
        const around = await quoteContext(code.index, file, q);
        if (around !== undefined) addText(file, around);
      }
    }
  } else {
    for (const e of ctx.spec ?? []) addText(e.file, e.text);
  }
  for (const t of ctx.tests) addText(t.file, t.text);
  // ctx.source (implementation files) is not a source of truth for relations: it is what the relation checks.
  if (ctx.hints) addText('hints', ctx.hints);
  if (ctx.openapi) addText('openapi', ctx.openapi);
  if (texts.size === 0) return { drafts: [], dropped: [], skipped: 'no-spec' };
  const stories = pickStories(played.flatMap((p) => {
    const s = storyPayload(p, secrets);
    return s === undefined ? [] : [s];
  }));
  const res = await model.generate({
    purpose: `relations-${area}`,
    system: RELATIONS_SYSTEM_PROMPT,
    payload: {
      area,
      sources: [...texts.keys()],
      laws: laws.filter((l) => l.status === 'accepted' || isRelation(l)).map((l) => ({
        id: l.id, kind: isRelation(l) ? 'relation' : 'fact', status: l.status, text: l.text, ...(l.rule ? { rule: l.rule } : {}),
      })),
      ...(code ? { code: { facts: code.evidence.facts, suspicions: code.evidence.suspicions.filter((x) => !x.unproven) } } : { spec: ctx.spec }),
      openapi: ctx.openapi,
      hints: ctx.hints,
      tests: ctx.tests,
      stories,
    },
    schema: responseSchema,
    maxTokens: AGENT_MAX_TOKENS,
  });

  const facts = new Set(laws.filter((l) => !isRelation(l) && l.status === 'accepted').map((l) => l.id));
  const known = new Set(laws.map((l) => norm(l.text)));
  const rules = new Set<string>();
  const ruleKey = (loc: string, rule: string): string => `${loc}\n${norm(rule)}`;
  // one draft relation per field at a time: a new draft for a field that already has a draft relation is a duplicate
  // (a rephrased rule would otherwise pile up as another active draft every run)
  const draftFields = new Set<string>();
  for (const l of laws) {
    const k = l.input && locatorKey({ kind: 'fill', locator: l.input.locator, value: '' });
    if (isRelation(l) && k && l.rule) rules.add(ruleKey(k, l.rule));
    if (isRelation(l) && k && l.status === 'draft') draftFields.add(k);
  }
  const drafts: Draft[] = [];
  const dropped: { text: string; reason: string }[] = [];

  for (const r of res.relations) {
    const drop = (reason: string): void => void dropped.push({ text: r.text, reason });
    const rec = played.find((p) => p.story.id === r.input.story);
    const step = rec?.recorded.steps[r.input.step];
    if (!rec || !step || !isInput(step)) {
      drop('input-not-observed');
      continue;
    }
    const sourceText = texts.get(r.source);
    if (sourceText === undefined) {
      drop('source-not-in-context');
      continue;
    }
    if (thinEvidence(r.evidence) || !collapse(sourceText).includes(collapse(r.evidence))) {
      drop('evidence-not-in-source');
      continue;
    }
    const locator = stepLocator(step);
    const tmp: Law = { id: '', text: r.text, status: 'draft', endpoints: [], observes: [], source: r.source, kind: 'relation', input: { page: '', locator } };
    // expected outputs: only for probe values and for values the stories typed into this field
    const allowed = new Set<string>();
    for (const p of r.probes) for (const v of [...(p.same ?? []), ...(p.values ?? [])]) allowed.add(v.trim());
    for (const p of played) {
      const f = inputFills(tmp, p.recorded);
      // the app saves the last fill before the save: earlier fills never reach the screen
      const last = f?.fills.at(-1);
      if (last !== undefined) allowed.add((p.recorded.steps[last] as InputStep).value.trim());
    }
    const expectTable = r.expect
      .map((e) => ({ value: e.value.trim(), shown: e.shown.trim() }))
      .filter((e) => e.value !== '' && e.shown !== '' && !isZero(e.value) && allowed.has(e.value));
    const shownOf = new Map(expectTable.map((e) => [e.value, e.shown]));
    const mismatch = r.probes.some((p) => new Set((p.same ?? []).flatMap((v) => shownOf.get(v.trim()) ?? [])).size > 1);
    if (mismatch) {
      drop('expect-mismatch');
      continue;
    }
    if (expectTable.length === 0) {
      drop('no-expect');
      continue;
    }
    const own = inputFills(tmp, rec.recorded);
    if (!own) {
      drop('no-save');
      continue;
    }
    const field = locatorKey(step)!;
    const key = ruleKey(field, r.rule);
    if (known.has(norm(r.text)) || rules.has(key) || draftFields.has(field)) {
      drop('duplicate');
      continue;
    }
    if (drafts.length >= MAX_RELATIONS) {
      drop('over-limit');
      continue;
    }
    known.add(norm(r.text));
    rules.add(key);
    draftFields.add(field);
    const probes = limitProbes(r.probes);
    drafts.push({
      text: r.text,
      kind: 'relation',
      endpoints: [],
      observes: [],
      source: r.source,
      evidence: r.evidence,
      input: { page: pageBefore(rec.recorded, r.input.step), locator },
      rule: r.rule,
      output: r.output,
      ...(probes.length ? { probes } : {}),
      ...(r.examples.length ? { examples: r.examples } : {}),
      expect: expectTable,
      stories: played.filter((p) => inputFills(tmp, p.recorded)).map((p) => p.story.id),
      ...(r.conflicts.some((c) => facts.has(c)) ? { conflicts: r.conflicts.filter((c) => facts.has(c)) } : {}),
    });
  }
  return { drafts, dropped };
}
