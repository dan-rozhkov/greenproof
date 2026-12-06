# Законы-отношения: план реализации (план 9)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** баг «ввод сохраняется или показывается не так» находится, даже если он уже виден в обходе: законы-отношения «ввод → результат» пишутся по сыгранным историям, граничные значения проигрываются подменой значения в записанной истории, законы-снимки отсеиваются.

**Architecture:** После проигрывания раунда 1 новый шаг `draftRelations` (один вызов модели) пишет законы вида `relation` по шагам `fill`/`select` и наблюдениям после сохранения. Черновые отношения сразу входят в оракул раунда 2 как временные. Для каждого отношения строятся истории-пробы: копия исходной истории с подменённым значением поля, проигрываются без модели. Самопроверка получает порчу ввода. Находки по черновым отношениям помечены `provisional`.

**Tech Stack:** TypeScript, zod 4, vitest, Playwright 1.65 (только e2e), `@sideform/browser-agent` v0.4.12 (из плана 8).

**Spec:** `docs/superpowers/specs/2026-12-06-relation-laws-design.md` (читать вместе с планом; «спека п. N» — раздел «Дизайн», пункт N).

## Global Constraints

- **Код начинать только после мержа плана 8 (`feat/agent-stories`) в `main`.** Ветка исполнения — `feat/relation-laws` от `main` после мержа; спека и этот план — в ветке `docs/relation-laws`, влить её первой.
- Мало памяти: браузерные тесты — только `*.e2e.test.ts`; локально гонять `npx vitest run --project unit <файл>` для правимого файла и `npm run typecheck`; полный набор — в CI на PR. Перед любым браузерным, живым прогоном или bench спросить сессии greenproof-fb / greenproof-be «окно твоё?». Без параллельных агентов.
- Данные bench (тексты случаев, подсказки, значения, результаты) в git, тесты, фикстуры и документы не кладём — только id случаев и итоговые числа (найдено/прогонов). Примеры в тестах — только из demo-app.
- Тексты для человека, промпты и комментарии — по-русски.
- Лимиты (спека): не больше 6 отношений за прогон, не больше 8 значений проб на закон, не больше 16 историй-проб за прогон; ответ агента в истории — до 2000 символов.
- Повтор в CI (`--replay`) остаётся без модели и только по принятым законам.
- Существующие файлы законов, историй и находок остаются читаемыми: все новые поля необязательные.

## Review Focus

1. **Повторный `explore` по файлу законов с черновыми отношениями прошлого прогона.** Ожидание: они участвуют как временные с начала прогона; шаг отношений их не дублирует; принятые и отклонённые не предлагаются. Тесты в Task 4 (`дубликаты отношений`) и Task 9 (`черновые отношения прошлого прогона`).
2. **`mergeDraft` фактов затирает черновые отношения** (повторный черновик законов). Ожидание: заменяются только черновики фактов. Тест в Task 1.
3. **Поле заполнено, но сохранения нет** (форма закрыта или сохранение дало 4xx/5xx). Ожидание: отношение по такому полю отбрасывается `no-save`, проба не строится, по такой записи закон не зрячий. Тесты в Task 3 и Task 4.
4. **Стенд без `reset` и поле с уникальным значением.** Ожидание: свободный текст в прочих полях пробы получает суффикс ` p<n>`, числа и даты не трогаются. Тест в Task 3.
5. **`select` во входе отношения.** Ожидание: проба подставляет только вариант, который был в списке в наблюдении (строки `- option "<имя>"`); иначе проба пропускается. Тест в Task 3.

---

## Файлы

| Файл | Ответственность |
|---|---|
| `packages/explore/src/laws.ts` | схема: вид `relation`, поля отношения, `unseen` у наблюдения; `mergeDraft` по видам; `activeLaws` |
| `packages/explore/src/draft.ts` | черновик фактов: `examples`, отсев `snapshot-literal`, `unseen` для не-обходных источников |
| `packages/explore/src/relation.ts` (новый) | чистые помощники: ключ локатора, сохранение, истории-пробы, порча ввода |
| `packages/explore/src/relations-draft.ts` (новый) | шаг отношений: промпт, payload, проверка ответа |
| `packages/explore/src/selfcheck.ts` | самопроверка отношений порчей ввода |
| `packages/explore/src/agent.ts`, `recorder.ts`, `player.ts` | промпты оракула, целей и агента; выдержки для оракула; `answer` агента; поля `probe`, `agent` у `Story` |
| `packages/explore/src/findings.ts`, `oracle-report.ts`, `report.ts` | `provisional`, скрытие по отклонённому закону, пометка конфликтов |
| `packages/explore/src/explore.ts` | конвейер: шаг отношений, оракул раунда 2, пробы, временные законы, повтор |
| `fixtures/demo-app/server.mjs` | страница `/hours` с багом округления (баг 4) |

---

### Task 1: Схема закона `relation`

**Files:** Modify `packages/explore/src/laws.ts`; Test `packages/explore/test/laws.test.ts`

**Interfaces — Produces:**
```ts
export interface Probe { same?: string[]; values?: string[] }        // ровно одно из двух
export interface RelationInput { page: string; locator: Locator }     // Locator из observe.ts
export type Observe = { net: string; json: string } | { screen: { role: string; name: string }; unseen?: true };
export interface Law { /* прежние поля */ kind?: 'relation'; input?: RelationInput; rule?: string; output?: string;
  probes?: Probe[]; examples?: string[]; stories?: string[]; conflicts?: string[] }
export const isRelation: (l: Law) => boolean;
export function activeLaws(laws: Law[]): Law[];                       // accepted + (draft && relation)
export function mergeDraft(existing: LawsFile | null, area: string, drafts: Omit<Law,'id'|'status'>[], kind?: 'fact' | 'relation'): LawsFile;
```

- [ ] **Step 1: Тесты** в `laws.test.ts`:
  - `relation: сохраняется и читается` — `saveLaws` → `loadLaws` закона с `kind: 'relation'`, `input: { page: '/hours', locator: { kind: 'label', value: 'Hours' } }`, `rule`, `output`, `probes: [{ same: ['3.40','3:24'] }, { values: ['0','1.15'] }]`, `stories: ['S1']` → `toEqual` исходному.
  - `relation без input / rule / output — ошибка` (текст ошибки содержит имя поля).
  - `probe с same и values сразу — ошибка`; `same из одного значения — ошибка`.
  - `examples допустимы у факта`; `screen.unseen сохраняется`.
  - `mergeDraft фактов не трогает черновые отношения`: L1 (draft, факт), L2 (draft, relation) + новые черновики фактов → L2 на месте, L1 заменён, новые id после 2. И симметричный тест для `kind = 'relation'`.
  - `activeLaws`: из [accepted факт, draft факт, draft relation, rejected relation] → первый и третий.
- [ ] **Step 2:** `npx vitest run --project unit packages/explore/test/laws.test.ts` — FAIL.
- [ ] **Step 3: Реализация.** Zod: `kind: z.literal('relation').optional()`; в `superRefine` для `relation` обязательны `input`, непустые `rule` и `output`; `probes` — union `{ same: string[] (min 2) }.strict()` | `{ values: string[] (min 1) }.strict()`; zod-схема локатора повторяет тип `Locator` из `observe.ts`. `mergeDraft(…, kind = 'fact')` заменяет только черновики своего вида; дубли по тексту среди принятых/отклонённых отбрасываются, как сейчас.
- [ ] **Step 4:** PASS; `npm run typecheck` без ошибок.
- [ ] **Step 5: Commit** `feat(explore): законы вида relation в схеме законов`.

### Task 2: Отсев законов-снимков в черновике фактов

**Files:** Modify `packages/explore/src/draft.ts`; Test `packages/explore/test/draft.test.ts`

**Interfaces — Produces:** `export function snapshotLiterals(text: string, walkText: string, otherText: string): string[]` — литералы из `text`, которые есть в `walkText` и нет в `otherText`; причина отброса `'snapshot-literal'`; ответ модели получает поле `examples: string[]`, оно переносится в черновик.

- [ ] **Step 1: Тесты** (значения — из demo-app):
  - `число из обхода — снимок`: `('4139 с показываются как 1:08', '{"seconds":4139} cell "1:08"', '')` → `['4139','1:08']`.
  - `число из подсказки не снимок`: то же, `otherText` содержит `1:08` → `['4139']`.
  - `одиночная цифра не литерал`: `('флаг равен 1', '1', '')` → `[]`.
  - `даты`: `('порядок 3/2/2025, 3/1/2025', '3/2/2025 3/1/2025', '')` → два литерала.
  - `draftLaws: закон из обхода с литералом отброшен snapshot-literal` (мок модели, как в файле).
  - `draftLaws: литерал в examples не отбрасывает закон`.
  - `draftLaws: закон из hints с невиданным screen хранит его как unseen`; тот же закон с `source: 'walk:/x'` → `screen-not-observed`, как раньше.
  - `SYSTEM_PROMPT` содержит `examples` и `исправленном приложении`.
- [ ] **Step 2:** `npx vitest run --project unit packages/explore/test/draft.test.ts` — FAIL.
- [ ] **Step 3: Реализация.** Литералы: `/\d{1,4}[./-]\d{1,2}[./-]\d{2,4}|\d{1,3}:\d{2}|\d+(?:[.,]\d+)?/g`, берутся совпадения с ≥ 2 цифрами. `walkText` = `JSON.stringify(walk.responses)` + aria страниц; `otherText` = `JSON.stringify({ hints, tests, openapi, source })` контекста. Отсев — только для `source` вида `walk:*`; `unseen` — для любого другого источника. Промпт — правила спеки п. 2.
- [ ] **Step 4:** PASS; typecheck.
- [ ] **Step 5: Commit** `feat(explore): черновик законов отсеивает снимки наблюдённых значений`.

### Task 3: Помощники отношений: сохранение, пробы, порча ввода

**Files:** Create `packages/explore/src/relation.ts`; Modify `packages/explore/src/player.ts` (тип `Story`); Test `packages/explore/test/relation.test.ts`

**Interfaces:**
- Consumes: `Law`, `isRelation` (Task 1); `Step`, `Observation`, `Locator`.
- Produces:
```ts
// player.ts
export interface Story { id; laws; steps; finding?; probe?: { law: string; of: string; value: string }; agent?: { answer: string; qa?: unknown } }
// relation.ts
export const MAX_RELATIONS = 6, MAX_PROBES_PER_LAW = 8, MAX_PROBES_PER_RUN = 16;
export function locatorKey(step: Step): string | undefined;   // fill/select/click; {role,name} → {kind:'role',role,name}; ключи по порядку
export function saveIndex(steps: Step[], obs: Observation[], from: number): number | undefined; // первый i > from: POST/PUT/PATCH со status < 400
export function inputFills(law: Law, rec: { steps: Step[]; observations: Observation[] }): { fills: number[]; save: number } | undefined;
export function probeStories(law: Law, sources: { story: Story; recorded: { steps: Step[]; observations: Observation[] } }[],
  o: { reset: boolean; nextId: () => string; max: number }): Story[];
export function inputCorruptions(law: Law, rec: { steps: Step[]; observations: Observation[] }): Step[][]; // до 3 вариантов
```

- [ ] **Step 1: Тесты** (записи собраны вручную: страница `/hours`, поле `{ kind:'label', value:'Hours' }`):
  - `locatorKey: role/name и locator role дают один ключ`.
  - `saveIndex: POST 201 — сохранение; POST 422 — нет; GET — нет`.
  - `inputFills: только до первого сохранения` — fill 3.40, Save (POST 201), fill 3:24, Save → `{ fills: [1], save: 2 }`; `без сохранения — undefined`.
  - `probeStories: подмена значения` — `probes: [{ same: ['3.40','3:24'] }, { values: ['1.15'] }]`, исходное `3.40` → две истории (`3:24`, `1.15`); `probe = { law, of: 'S1', value }`, `laws = [law.id]`, прочие шаги равны исходным; хвост после первого сохранения не меняется.
  - `probeStories: без reset — суффикс` — fill `gp-1 задача` → `gp-1 задача p1`; `2026-12-06` и `42` не меняются; с `reset: true` суффикса нет.
  - `probeStories: select — только вариант из списка` — aria до выбора содержит `- option "A"`, `- option "B"`; probes `['B','C']` → одна история.
  - `probeStories: лимиты max и MAX_PROBES_PER_LAW`.
  - `inputCorruptions: значение другой группы` — исходное `3.40` из группы `same`, есть `values: ['1.15']` → вариант с `1.15`; без проб — сдвиг первого числа (`3.40` → `4.40`).
- [ ] **Step 2:** `npx vitest run --project unit packages/explore/test/relation.test.ts` — FAIL.
- [ ] **Step 3: Реализация** по сигнатурам. Суффикс ` p<n>` (n — номер пробы в прогоне, с 1) — к значениям `fill` с буквами (`/\p{L}/u`), кроме входного поля. Варианты `select` — из aria наблюдения перед шагом выбора.
- [ ] **Step 4:** PASS; typecheck.
- [ ] **Step 5: Commit** `feat(explore): пробы и порча ввода для законов-отношений`.

### Task 4: Шаг отношений `draftRelations`

**Files:** Create `packages/explore/src/relations-draft.ts`; Test `packages/explore/test/relations-draft.test.ts`

**Interfaces:**
- Consumes: `AreaContext`, `ModelClient`, Task 1, `inputFills`, `locatorKey`, `MAX_RELATIONS` (Task 3), `truncateAria`, `maskSecretValues`, `AGENT_MAX_TOKENS`.
- Produces:
```ts
export const RELATIONS_SYSTEM_PROMPT: string;
export interface PlayedRec { story: Story; recorded: { steps: Step[]; observations: Observation[] } }
export async function draftRelations(ctx: AreaContext, laws: Law[], played: PlayedRec[], model: ModelClient, area: string, secrets: string[]):
  Promise<{ drafts: Omit<Law, 'id' | 'status'>[]; dropped: { text: string; reason: string }[] }>;
```
Ответ модели: `{ relations: [{ text, input: { story, step }, rule, output, probes: { same?, values? }[], examples, source, conflicts }] }`.

- [ ] **Step 1: Тесты** (мок `ModelClient` по образцу `draft.test.ts`):
  - `вход копируется из шага` — `input: { story: 'S1', step: 1 }` → `input.page` = путь наблюдения перед шагом, `input.locator` = локатор шага, `kind: 'relation'`, `stories` = все сыгранные истории, где `inputFills` нашёл это поле.
  - `шаг не fill/select или нет истории — input-not-observed`; `поле без сохранения — no-save`.
  - `источник domain допустим, неизвестный — source-not-in-context`.
  - `больше MAX_RELATIONS — over-limit`; `значения проб сверх 8 обрезаются` (по порядку групп).
  - `дубликаты отношений` — текст существующего закона или тот же `locatorKey` + `rule` → `duplicate`.
  - `conflicts только из id существующих фактов`.
  - `payload`: у истории есть `fills` (локатор, значение, путь), `save`, `after` (усечённая aria после сохранения и JSON ответов шага сохранения), `agent.answer` с замаскированным секретом; истории без заполнения с сохранением в payload не попадают.
  - `промпт` содержит `функция ввода`, `domain`, `не подгоняется`, `0.1`.
- [ ] **Step 2:** FAIL (`npx vitest run --project unit packages/explore/test/relations-draft.test.ts`).
- [ ] **Step 3: Реализация.** Промпт — спека п. 3. `purpose: relations-<area>`. Payload: `area`, `laws` (с видом и статусом, кроме отклонённых фактов), `hints`, `tests`, `openapi`, `source`, `stories`.
- [ ] **Step 4:** PASS; typecheck.
- [ ] **Step 5: Commit** `feat(explore): шаг законов-отношений по сыгранным историям`.

### Task 5: Самопроверка отношений

**Files:** Modify `packages/explore/src/selfcheck.ts`; Create `packages/explore/test/fixtures/oracles/hours-honest.ts`, `hours-ignores-input.ts`; Test `packages/explore/test/selfcheck.test.ts`

**Interfaces:**
- Consumes: `isRelation`, `inputCorruptions`.
- Produces: `BlindReason` += `'no-input-story'`; сигнатура `selfCheck` прежняя; для отношения порча — варианты шагов из `inputCorruptions` при тех же наблюдениях; зрячий, если есть новое нарушение закона (`isNew`).

- [ ] **Step 1: Фикстуры.** `hours-honest.ts`: запоминает значение `fill` поля `Hours`; после шага с `POST /api/hours` ожидает в aria `- cell "<ч:мм>"` по правилу «десятичные часы → round(d·60) минут, ч:мм как есть»; нарушение `L1`. `hours-ignores-input.ts`: ожидание из ответа `POST /api/hours` (`$.seconds`) — тавтология.
- [ ] **Step 2: Тесты:** `отношение: честный оракул зрячий`; `оракул без опоры на ввод слепой` (`no-consistent-detected`); `история без поля — no-input-story`; `unseen-наблюдение не делает факт зрячим на обходе`; `смешанный набор: факт корзины и отношение — вердикты независимы`.
- [ ] **Step 3:** FAIL (`npx vitest run --project unit packages/explore/test/selfcheck.test.ts`).
- [ ] **Step 4: Реализация.** Отношения отделяются от фактов; для каждого — `inputCorruptions`; пусто → `no-input-story`; прогоны добавляются в пакет фазы 1.
- [ ] **Step 5:** PASS; typecheck. **Step 6: Commit** `feat(explore): самопроверка законов-отношений порчей ввода`.

### Task 6: Оракул и агент: промпты, выдержки, ответ агента

**Files:** Modify `packages/explore/src/agent.ts`, `recorder.ts`, `explore.ts` (только `saveStory`/`loadStories`/`recordGoals`); Test `packages/explore/test/agent.test.ts`, `packages/explore/test/relation.test.ts`

**Interfaces — Produces:**
```ts
// agent.ts
export function relationExcerpts(laws: Law[], played: PlayedRec[]): { law: string; story: string; steps: Step[]; observations: Observation[] }[];
writeOracle(..., extra: { /* прежнее */; relations?: ReturnType<typeof relationExcerpts> })
proposeGoals(..., opts: { screens?; round?; probes?: { law: string; input: RelationInput; values: string[] }[] })
// recorder.ts
export function agentNote(answer: string, qa: unknown, secrets: string[]): { answer: string; qa?: unknown };   // ≤ 2000 символов, маскирование
// RecordResult с шагами += agent?: { answer: string; qa?: unknown }
```

- [ ] **Step 1: Тесты:** `lawView отношения` (есть `kind`, `input`, `rule`, `output`, `examples`, нет `probes`); `ORACLE_SYSTEM_PROMPT` содержит `relation`, `step.value`, `не зашивай`; `writeOracle передаёт relations в payload`; `relationExcerpts: срез от заполнения до наблюдения после сохранения`; `GOALS_SYSTEM_PROMPT` содержит `ожидаемый результат`, `proposeGoals` кладёт `probes` в payload; `AGENT_RULES` содержит `не исправляй` и `заполни форму и сохрани`; `agentNote: обрезка и маскирование`; `история с agent и probe: saveStory → loadStories`.
- [ ] **Step 2:** FAIL (`npx vitest run --project unit packages/explore/test/agent.test.ts packages/explore/test/relation.test.ts`).
- [ ] **Step 3: Реализация.** Промпт оракула — спека п. 6; агент и цели — спека п. 5. `recordGoal` хранит `agentNote(result.answer, result.qa, known)`. QA-режим (`qa: true`) включать, только если по исходникам библиотеки (`~/prj/pen-editor-app/browser-agent`) `trace.repro` в нём не меняется; иначе только `answer`; решение — в сообщении коммита.
- [ ] **Step 4:** PASS; typecheck. **Step 5: Commit** `feat(explore): оракул и агент знают законы-отношения; агент не чинит расхождение`.

### Task 7: Отчёт и находки: временные законы

**Files:** Modify `packages/explore/src/findings.ts`, `oracle-report.ts`, `report.ts`; Test `packages/explore/test/findings.test.ts`, `oracle-report.test.ts`

**Interfaces — Produces:** `Finding.provisional?: true`; `export function visibleFindings(findings: Finding[], laws: Law[]): Finding[]` — без находок отклонённых законов, у принятых `provisional` снят; HTML: метка `закон не принят` у находки, `противоречит L<n> (источник …)` у факта из `conflicts`.

- [ ] **Step 1: Тесты:** `provisional сохраняется в файле находок`; `visibleFindings: отклонённый закон скрывает`; `принятый снимает provisional`; `HTML: метка «закон не принят»`; `HTML: пометка конфликта`.
- [ ] **Step 2:** FAIL. **Step 3:** реализация. **Step 4:** PASS; typecheck.
- [ ] **Step 5: Commit** `feat(explore): находки по непринятым законам-отношениям помечены`.

### Task 8: Demo-приложение: баг 4 «часы»

**Files:** Modify `fixtures/demo-app/server.mjs` (и `scripts/reset.mjs`, если нужно); Test `packages/explore/test/demo-hours.test.ts` (HTTP, без браузера)

**Interfaces — Produces:** `GET /hours` — таблица (`cell` описания и `cell` времени `ч:мм`) и форма: поле с подписью `Hours` (placeholder `0:00`), поле `Description`, кнопка `Save`; `POST /api/hours { hours, description }` → `201 { id, seconds, description }`; `GET /api/hours` → список. Разбор: `ч:мм`, десятичные с точкой или запятой, целые. Баг (без `4` в `DEMO_FIXED`): `seconds = Math.floor(h * 3600)`, минуты `Math.floor(seconds / 60)`; исправлено: `Math.round(h * 60) * 60`. Начальные данные: одна запись, сохранённая багованным путём из `1.15` (в обходе — `1:08`). `POST /api/test/reset` возвращает начальное состояние.

- [ ] **Step 1: Тесты:** `баг: 1.15 → 4139 с, показ 1:08`; `исправлено: 1.15 → 4140 с, 1:09`; `исправлено: 3:24 и 3.40 одинаковы`; `reset возвращает начальную запись`.
- [ ] **Step 2:** FAIL. **Step 3:** реализация. **Step 4:** PASS (`npx vitest run --project unit packages/explore/test/demo-hours.test.ts`), `demo-cart.test.ts` тоже PASS.
- [ ] **Step 5: Commit** `test(demo): страница часов с багом округления`.

### Task 9: Конвейер `explore`

**Files:** Modify `packages/explore/src/explore.ts`; Test `packages/explore/test/explore-relations.e2e.test.ts`

**Поведение (спека п. 3, 4, 7):**
1. `const laws = activeLaws(o.laws)`; `provisional` — id черновых отношений; отпечаток оракула — по `laws`.
2. После `playAll(round1)`, если бюджет модели не исчерпан и есть заполнение с сохранением: `draftRelations(context, o.laws, played, model, o.area, o.secrets)` → `mergeDraft(…, 'relation')` → `saveLaws(lawsPath(o.dir, o.area), …)`; новые законы — в `laws` и `provisional`; прогресс `Отношения: N (отброшено M)`. Сбой шага — `degraded: relations`, прогон продолжается.
3. Обновление оракула раунда 2 — если `screens.length > 0` **или** появились новые отношения; в `writeOracle` идут `relations: relationExcerpts(laws, played)`. Отказ «зрячих меньше» считается только по фактам на обходе.
4. `adoptOracle`: `sighted` = зрячие факты на обходе ∪ отношения, зрячие хотя бы по одной сыгранной записи (`selfCheck(next, [rel], rec)`). Без этого `playAndCheck` отфильтрует нарушения отношений.
5. Пробы: после принятия оракула — `probeStories` для каждого зрячего отношения с общим пределом `MAX_PROBES_PER_RUN` и остатком `limit`; `adopt` + `playAll`. Затем цели раунда 2 с `probes` отношений, для которых проб не получилось.
6. `toFinding` ставит `provisional: true` для законов из `provisional`.
7. `--replay`: истории без единого закона из `acceptedLaws(o.laws)` пропускаются.

- [ ] **Step 1: e2e-тест** (demo-app, мок модели и скрипт агента по образцу `explore-agent.e2e.test.ts` / `agent-script.ts`; агент вводит `3:24` в `Hours`, сохраняет, заканчивает на `/hours`):
  - `баг: отношение находит 1.15` — модель отношений даёт отношение с `probes: [{ values: ['1.15'] }]`; в отчёте находка по нему с `provisional: true`, история находки — проба `1.15`; в `laws/<area>.yml` отношение со статусом `draft`.
  - `исправлено (DEMO_FIXED=4): находок нет`.
  - `черновые отношения прошлого прогона` — второй прогон в том же каталоге: отношение участвует с начала, не дублируется.
  - `replay пропускает истории-пробы непринятого закона`.
- [ ] **Step 2:** спросить окно у greenproof-fb / greenproof-be; `npx vitest run --project unit packages/explore/test/explore-relations.e2e.test.ts` — FAIL.
- [ ] **Step 3:** реализация пунктов 1–7.
- [ ] **Step 4:** e2e — PASS; с окном — один раз `npx vitest run --project unit packages/explore`; typecheck.
- [ ] **Step 5: Commit** `feat(explore): законы-отношения и пробы в конвейере explore`; push; PR в `main` (решения без владельца — из спеки); code-review; мерж после зелёного CI.

### Task 10: Живая проверка и bench

**Files:** без изменений кода; итоги — в описании PR и памяти проекта; данные bench — только локально.

- [ ] **Step 1:** живой прогон на demo-app с `qwen/qwen4-35b-a3b`, без hints: баг 4 найден; на `DEMO_FIXED=4` находок нет. Ключ OpenRouter — по правилу памяти проекта (читать в момент запуска, не печатать).
- [ ] **Step 2:** с окном от greenproof-fb — bench `kimai-decimal-duration` buggy/clean × blind/hinted × 3 прогона скриптом попыток greenproof-fb. Критерий: buggy blind — хотя бы 1 из 3, hinted — 3 из 3; clean — не больше 1 ложной находки на прогон. Плюс 2 других случая с вводом как контроль ложных находок.
- [ ] **Step 3:** итоговые числа — в описание PR и память проекта; при провале критерия — записка владельцу с разбором, без правок кода в этом плане.
