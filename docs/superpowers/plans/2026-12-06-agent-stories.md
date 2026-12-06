# Истории через пошагового агента: план реализации (план 8)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** истории для оракула собирает пошаговый агент на живой странице (`runBrowseAgent` из `@sideform/browser-agent`), его действия записываются как воспроизводимые шаги, а проверка и повтор на CI по-прежнему идут без модели.

**Architecture:** Модель области (наш `ModelClient`) предлагает не шаги, а цели: пользовательские сценарии, проверяющие законы. Каждую цель исполняет `runBrowseAgent` в отдельном браузере с входом. Его `trace.repro` переводится в шаги нашего формата (с локаторами testid, label, placeholder, css и шагом `select`). Записанная история затем проигрывается обычным `playStory`, который снимает наблюдения для оракула. Старый путь «модель пишет шаги» остаётся как `explore.stories: model`.

**Tech Stack:** TypeScript, Playwright 1.65, `@sideform/browser-agent` v0.4.12 (MIT, `github:dan-rozhkov/browser-agent#v0.4.12`), AI SDK `ai` ^7 и `@ai-sdk/openai-compatible`, vitest, zod 4.

**Spec:** отдельной спеки нет. Решение принято владельцем 2026-12-06 по итогам четырёх ручных проверок e2e-bench (все промахи из-за историй «вслепую»: формы не сохраняются, combobox не выбирается, поля выдумываются). Обзор `@e2e-dev/web` и Sideform: в описании PR. Решения записаны ниже.

## Решения

1. **Цели, а не шаги.** `proposeGoals` возвращает `{ goal: string; laws: string[] }[]`. Цель — одно-два предложения на языке пользователя: что создать или изменить и где посмотреть результат. Агент не делает вывод о баге: проверку делает наш оракул на повторе.
2. **Запись отделена от проверки.** Агент ходит без нашего прокси и коллектора. Записанные шаги проигрываются `playStory` с нуля. Так каждая история заведомо воспроизводима, а наблюдения снимаются тем же путём, что и раньше. Цена — второй проход браузера на историю.
3. **Вход до агента.** Агент стартует уже вошедшим: `doLogin` на странице до `runBrowseAgent`. Пароли агент не вводит. Шаг `fill` с `secret` выбрасывает всю историю.
4. **Локаторы — из repro библиотеки.** Формат: `{ kind: 'testid'|'attr'|'role'|'placeholder'|'label'|'alt'|'text'|'title'|'css', ... }`, тип копируется в наш `observe.ts` (не импортируется: формат файлов историй — наш). Проигрыватель ищет ровно один видимый элемент. 0 или больше 1 — пропуск шага (`locator-not-found` / `locator-ambiguous`), без угадывания.
5. **Модель агента** — та же, что у области (`GREENPROOF_LLM_*` или `explore.model`), через `@ai-sdk/openai-compatible`. Токены и стоимость агента списываются с общего бюджета `ModelClient` (новый метод `charge`).
6. **Режим по умолчанию — `agent`.** `explore.stories: agent | model`. Если модель недоступна для агента (режим кассет `GREENPROOF_MODEL_MODE=replay` без внедрённой модели агента), используется `model` и пишется `degraded: agent-unavailable`.
7. **Пределы.** Целей в раунде не больше `min(4, остаток budget.stories)`. На цель: `maxRequests: 30`, `deadlineMs: 240_000`. Шагов в истории не больше 60. (Было 6 и 40; уменьшено после финального ревью ради скорости.)
8. **Опасное.** Промпт агента: тестовый стенд, создавай данные с уникальными метками, сохраняй формы, не выходи из системы, не удаляй аккаунт, не плати. `forbid` и платёжные хосты блокируются маршрутом контекста (как в `playStory`). Переход на чужой origin обрывает запись перед ним.

## Global Constraints

- Новые runtime-зависимости только в `packages/explore`: `@sideform/browser-agent` (v0.4.12; после финального ревью — собранный архив `vendor/sideform-browser-agent-0.4.12.tgz`, необязательная зависимость `file:`), `ai` (^7.0.150), `@ai-sdk/openai-compatible`. Других нет.
- Тексты для человека и комментарии — по-русски.
- Мало памяти: браузерные тесты называются `*.e2e.test.ts` (их гоняет только CI, PR #9; локальный `npm run test:fast` их исключает). Локально — `test:fast`-часть и тест правимого файла; полный набор — в CI на PR, мерж после зелёного CI. Без параллельных агентов и прогонов.
- Старые кассетные тесты не переписываются: хелперы тестов ставят `explore.stories: 'model'`.
- Секреты (`secrets`, пароль входа) не попадают ни в файлы историй, ни в запросы модели агента.

## Review Focus

1. **Строка всплывающего списка без `role=option` в DOM** (библиотека называет её `option` синтетически): повтор должен её нажать. Ожидание: для `role` = `option`, если `getByRole` дал 0, ищется видимый элемент с точным текстом внутри открытого listbox/popup; иначе пропуск. Тест в Task 2.
2. **Агент уходит на чужой origin или в выход из системы.** Ожидание: шаги до этого сохраняются, переход и всё после — нет. Тест в Task 3.
3. **Бюджет модели кончился посреди цели.** Ожидание: префикс записанных шагов сохраняется (если в нём есть действие), дальнейшие цели не запускаются, `degraded: model-budget`, `partial: true`. Тест в Task 5.
4. **Вариант списка появляется с задержкой** (асинхронная подгрузка 500 мс). Ожидание: повтор ждёт локатор до `locatorWait`. Тест в Task 2.
5. **Агент ввёл секрет** (поле пароля). Ожидание: история выброшена целиком, значение нигде не записано. Тест в Task 3.

---

### Task 1: Зависимости и модель агента с общим бюджетом

**Files:**
- Modify: `packages/explore/package.json`, `packages/explore/src/model.ts`
- Create: `packages/explore/src/agent-model.ts`, `packages/explore/test/agent-model.test.ts`

**Interfaces:**
- Produces:
  - `ModelClient.charge(usage: { inputTokens: number; outputTokens: number; costUsd?: number }): void` — прибавляет к `spentTokens`/`spentUsd` (стоимость: `costUsd`, иначе по `model.price`, иначе неизвестна), бросает `ModelBudgetError`, если бюджет превышен после прибавления. Кассетный клиент тестов и `createModelClient` оба реализуют.
  - `createAgentModel(opts: { model: ExploreConfig['model']; client: ModelClient; secrets: string[] }): LanguageModel` (AI SDK) — `createOpenAICompatible({ name: 'greenproof', baseURL, apiKey, headers })` + `wrapLanguageModel` с middleware: перед вызовом бросает `ModelBudgetError`, если бюджет уже исчерпан; после — `client.charge(usage)` (стоимость из `providerMetadata.openrouter.usage.cost`, если есть); маскирует `secrets` в тексте запроса. Бросает `ModelConfigError` без base_url/id/ключа.

- [ ] **Step 1:** `npm i -w packages/explore @sideform/browser-agent@github:dan-rozhkov/browser-agent#v0.4.12 ai@^7.0.150 @ai-sdk/openai-compatible` и `npm run build`: сборка и типы проходят.
- [ ] **Step 2: Тесты** `agent-model.test.ts` на `MockLanguageModelV3` из `ai/test` под middleware:
  - вызов с usage 100/50 → `client.spentTokens` вырос на 150;
  - бюджет 100 токенов, вызов с usage 150 → `ModelBudgetError`; следующий вызов не доходит до модели;
  - секрет `pw-secret-777` в промпте не доходит до модели (мок получает `***`);
  - без base_url → `ModelConfigError`.
- [ ] **Step 3:** Тесты → FAIL. **Step 4:** реализовать `charge` и `agent-model.ts`. **Step 5:** тесты и `packages/explore/test/model*.test.ts` → PASS.
- [ ] **Step 6: Commit** `feat(explore): модель агента на AI SDK с общим бюджетом`.

### Task 2: Шаги с локаторами, select и press в проигрывателе

**Files:**
- Modify: `packages/explore/src/observe.ts` (тип `Step`), `packages/explore/src/player.ts:190-225`, `packages/explore/src/oracle-report.ts:22` (схема шага), схема файла истории в `explore.ts` (`loadStories`)
- Create: `packages/explore/test/player-locators.e2e.test.ts`, `packages/explore/test/fixtures/locators.html`

**Interfaces:**
- Produces:
  ```ts
  export type Locator =
    | { kind: 'testid'; value: string } | { kind: 'attr'; name: 'data-test' | 'data-qa'; value: string }
    | { kind: 'role'; role: string; name?: string } | { kind: 'placeholder' | 'label' | 'alt' | 'text' | 'title' | 'css'; value: string };
  export type Step =
    | { kind: 'goto'; path: string }
    | { kind: 'click'; role: string; name: string } | { kind: 'click'; locator: Locator }
    | { kind: 'fill'; role: string; name: string; value: string } | { kind: 'fill'; locator: Locator; value: string }
    | { kind: 'select'; locator: Locator; value: string }
    | { kind: 'press'; key: string; locator?: Locator }
    | { kind: 'back' } | { kind: 'reload' } | { kind: 'wait'; ms: number };
  export function playwrightLocator(page: Page, l: Locator): PwLocator;
  ```
  `SkipReason` += `'locator-ambiguous'`. Шаги с `role/name` работают как раньше (`.first()`).
- Шаг с `locator`: `playwrightLocator` (`getByTestId`, `locator('[data-qa="…"]')`, `getByRole(role,{name, exact:true})`, `getByPlaceholder/Label/AltText/Text/Title` с `exact: true`, `locator(css)`), фильтр видимых, ждать до `locatorWait` появления; ровно один — действие; больше одного — `locator-ambiguous`. `select` → `selectOption(value)`. `press` → `locator.press(key)` или `page.keyboard.press(key)`. `forbid` по имени проверяется по доступному имени найденного элемента, как сейчас.
- Фоллбэк Review Focus 1: `role: 'option'` и `getByRole` дал 0 → видимый элемент с точным текстом `name` внутри `[role=listbox], [role=menu], .ts-dropdown, [aria-expanded=true] ~ *`; ровно один — нажать.

- [ ] **Step 1: Фикстура** `locators.html`: нативный `select`; самописный combobox (input `role=combobox`, при вводе через 500 мс появляется список `div.ts-dropdown` со строками-`div` без роли); модальный `dialog` с полем `label` «Duration» и кнопкой Save; две кнопки «Save» (одна в диалоге, одна скрытая); элементы с `data-testid`, `placeholder`, `data-qa`.
- [ ] **Step 2: Тесты** (`playStory` против фикстуры, как в существующих тестах проигрывателя):
  - `select` по label выбирает `value`, значение в наблюдении экрана;
  - combobox: `fill` по role → `click` по `{kind:'role', role:'option', name:'Website Relaunch'}` срабатывает через фоллбэк после задержки (Review Focus 1 и 4);
  - `click` по `css` `button` (две видимые) → `locator-ambiguous`, шаг пропущен;
  - `testid`, `placeholder`, `attr` находят элемент;
  - старая история с `role/name` проигрывается как прежде;
  - файл истории с `locator`-шагом проходит `loadStories`, с неизвестным `kind` локатора — отказ.
- [ ] **Step 3:** FAIL → реализация → PASS (`player-locators.e2e.test.ts`, `player*.test.ts`).
- [ ] **Step 4: Commit** `feat(explore): шаги с локаторами, select и press`.

### Task 3: Перевод repro-трассы в шаги

**Files:**
- Create: `packages/explore/src/repro.ts`, `packages/explore/test/repro.test.ts`

**Interfaces:**
- Consumes: `Step`, `Locator` (Task 2); `BrowseTrace` из `@sideform/browser-agent` (тип).
- Produces: `reproToSteps(trace: BrowseTrace, o: { origin: string; entry: string; forbid: ForbidRule[] }): { steps: Step[]; cut?: string } | { dropped: string }`.
- Правила: первым шагом всегда `goto entry`. `goto` того же origin → `goto path+search`; чужой origin → обрыв перед ним (`cut: 'foreign-origin'`). `click`/`fill`/`select`/`press` с `locator` → наши шаги; `fill` с `secret` → `{ dropped: 'secret' }`. `gap` → обрыв (`cut: gap`). `back`/`reload` → как есть; `forward`, `hover`, `viewport`, `expect` пропускаются. Шаг, чьё имя запрещено `forbid` или похоже на выход из системы (`/выйти|выход|logout|log out|sign out/i`), → обрыв перед ним. Не больше 60 шагов. Без единого click/fill/select после обрыва → `{ dropped: 'no-actions' }`.

- [ ] **Step 1: Тесты** на рукописных трассах: перевод всех op; чужой origin обрывает (Review Focus 2); `Sign out` обрывает; секрет выбрасывает историю, а значение не встречается в результате (Review Focus 5); `gap` обрывает; 70 действий → 60; только `goto` → `dropped: 'no-actions'`.
- [ ] **Step 2:** FAIL → реализация → PASS. **Step 3: Commit** `feat(explore): перевод repro-трассы агента в шаги истории`.

### Task 4: Цели вместо шагов

**Files:**
- Modify: `packages/explore/src/agent.ts`
- Test: `packages/explore/test/agent.test.ts`

**Interfaces:**
- Produces: `proposeGoals(laws: Law[], ctx: AreaContext, walk: WalkResult, model: ModelClient, area: string, limit: number, opts?: { screens?: Screen[]; round?: 1 | 2 }): Promise<{ goal: string; laws: string[] }[]>`, purpose `goals-<area>-<round>`, `GOALS_SYSTEM_PROMPT`. Payload: принятые законы, `hints`, `tests`, `source`, страницы обхода (пути и aria), `screens`. Отбрасывает цели с неизвестными законами и пустые; режет до `limit`.
- Промпт (смысл, текст пишет исполнитель по-русски): каждая цель — сценарий пользователя, который меняет данные (создать, изменить, удалить, повторить) и заканчивается на экране, где виден результат, проверяемый законами; предельные значения (дроби, ноль, длинный текст, повтор дважды); если есть `hints`, первая цель повторяет его; не выход, не удаление аккаунта, не оплата; цели короткие (до 300 символов), на языке интерфейса.

- [ ] **Step 1: Тесты** с поддельным `ModelClient`: payload содержит `hints`, `tests`, `source`; неизвестный закон отброшен; `limit` соблюдён; purpose `goals-case-1`.
- [ ] **Step 2:** FAIL → реализация → PASS. **Step 3: Commit** `feat(explore): цели для агента вместо шагов`.

### Task 5: Запись цели агентом и встраивание в explore

**Files:**
- Create: `packages/explore/src/recorder.ts`, `packages/explore/test/recorder.e2e.test.ts`, `packages/explore/test/explore-agent.e2e.test.ts`
- Modify: `packages/explore/src/explore.ts` (ветка историй и раунд 2), `packages/explore/src/config.ts` (`stories`), `packages/explore/test/explore-helpers.ts` (`stories: 'model'` по умолчанию в тестах), `docs/06-spec.md` и `docs/08-local.md` (абзац про режим историй)

**Interfaces:**
- Consumes: `createAgentModel` (Task 1), `Step` (Task 2), `reproToSteps` (Task 3), `proposeGoals` (Task 4); `doLogin`, `resolveStorageState`, `pathForbidden`, `PAYMENT_HOSTS` из player/walk.
- Produces:
  - `recordGoal(goal: string, o: { baseUrl: string; entry: string; login?; forbid; secrets; agentModel: LanguageModel; signal?: AbortSignal; insecureTls: boolean }): Promise<{ steps: Step[]; cut?: string } | { dropped: string }>` — `chromium.launch`, контекст с маршрутом-блокировкой (forbid, платёжные хосты), вход, `new BrowserController(new PlaywrightTarget(context))`, `runBrowseAgent(goal, { model, browser: controllerBridge(c), url: baseUrl+entry, maxRequests: 40, deadlineMs: 240_000, prompt: { sections: [AGENT_RULES] }, trace: { repro: true, capture: false, onTrace } })`, затем `reproToSteps`. `ModelBudgetError` из модели: вернуть префикс (если есть действие) и пробросить ошибку через поле `budget: true`.
  - `ExploreConfig['stories']: 'agent' | 'model'`, по умолчанию `'agent'`. `ExploreRunOptions.agentModel?: LanguageModel` (для тестов).
- В `runExplore` при `agent`: вместо `proposeStories` — `proposeGoals` → для каждой цели по очереди `recordGoal` → история `{ laws: goal.laws, steps }` через существующий `adopt` → `playAll` как сейчас. Прогресс: `Цель G1: <goal>`, `История S3: записана (N шагов)` или `Цель G2 не записана: <причина>`. Раунд 2 — то же с `screens`. Базовые истории (без модели) остаются как есть.

- [ ] **Step 1: Тест `recorder.e2e.test.ts`** на фикстуре Task 2 и скриптованной `MockLanguageModelV3` (как `examples/repro-export.ts` библиотеки): агент открывает диалог, выбирает вариант combobox, вводит «8.20», жмёт Save → `steps` содержат `select`/`click` по option и `click` Save; `playStory` по ним даёт в наблюдении созданную строку.
- [ ] **Step 2: Тест `explore-agent.e2e.test.ts`** на демо-корзине из `explore-helpers` (`start([...bugs])`): `stories: 'agent'`, кассетная модель области (законы, оракул, цели — новые кассеты в `test/fixtures/cassette/oracle-cart-agent/`), скриптованная модель агента «добавь яблоко дважды и удали» → отчёт содержит находку по багу двойного добавления; `stories.total` равно числу записанных целей. Второй тест: модель агента с бюджетом, исчерпанным на второй цели → `partial: true`, `degraded` содержит `model-budget`, первая история сыграна (Review Focus 3).
- [ ] **Step 3:** FAIL → реализация → PASS. Затем `npm run test:fast` (если ещё нет в ветке — юнит-тесты explore без браузерных файлов) → PASS; полный набор — в CI на PR.
- [ ] **Step 4: Commit** `feat(explore): истории записывает пошаговый агент (explore.stories: agent)`, PR, code-review, мерж после ревью.

### Task 6: Проверка на e2e-bench (вручную)

- [ ] Окно хоста bench согласовать с соседней сессией («окно твоё/свободно»).
- [ ] `attempt.ts` (scratchpad сессии) с CLI этой ветки: kimai-decimal-duration и firefly-running-balance, `buggy`, `blind`. Если промах — те же с `hinted`. После каждой — отчёт владельцу: цели, записанные истории, дошёл ли до бага по их оракулу, находки, время и стоимость.
- [ ] Итоги — в описание PR и в память статуса.
