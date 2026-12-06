# Локальный режим — план реализации (план 6)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `npx greenproof init → check → run` на машине разработчика против его localhost (фронт и API на разных портах) даёт честный отчёт, не меняя origin, cookie и CORS приложения.

**Architecture:** Прокси учится считать приложением несколько хостов (`app.origins`, `auto` = все loopback). Новый режим прокси `browser` передаёт прокси в браузер Playwright через сгенерированную обёртку конфига, не подменяя `BASE_URL`. Поверх движка — `run.reset`, повтор упавших в baseline, мягкая остановка по Ctrl-C с частичным отчётом; в CLI — команды `init` и `check` в отдельных файлах, `--changed`, оценка времени и автооткрытие отчёта.

**Tech Stack:** TypeScript 7, Node ≥ 22, zod 4, mockttp, commander, vitest, Playwright (фикстуры).

**Spec:** `docs/superpowers/specs/2026-12-06-local-mode-design.md`

**Порядок с планом 4:** PR #5 (оракул) меняет `apps/cli/src/cli.ts` и `packages/engine/src/index.ts`. Начинать исполнение после мержа PR #5 в `main` и rebase этой ветки; новые команды CLI держать в своих файлах (`init.ts`, `check.ts`, `local.ts`), в `cli.ts` — только регистрация.

## Global Constraints

- Тексты для человека — по-русски, как во всём CLI; комментарии в коде — по-русски.
- Новых runtime-зависимостей нет (всё на `node:*`, `zod`, `yaml`, `mockttp`, `undici`, `commander`).
- `init` создаёт только `greenproof.yml` и `.greenproof/`; единственное касание чужого файла — строка `.greenproof/` в существующем `.gitignore`. `playwright.config.*` клиента не редактируется.
- Поведение для не-loopback `base_url` (хостед-раннер, модель B, гейт) не меняется: `origins` по умолчанию `[]`, режим по умолчанию `both`, `retry_baseline_failures` по умолчанию `false`.
- `schemaVersion` отчёта остаётся `1`; в схему только добавления (необязательные поля, новые значения перечислений).
- Коды выхода: 0, 1 внутренняя, 2 конфиг/стенд/`reset` на baseline, 3 загрузка, 4 законы ждут, 5 гейт, **6 — `check`: трафик мимо прокси**, 130/143 сигнал (130 и после частичного отчёта).
- Loopback-хосты: `localhost`, `127.0.0.1`, `[::1]`, `::1`, `0.0.0.0` (константа `LOCAL_HOSTS` уже есть в `proxy.ts`).
- `npm publish` не выполняется.

## Review Focus

1. **Относительные пути в конфиге Playwright клиента** (`testDir`, `outputDir`, `globalSetup`, `storageState`, `webServer.cwd`) при запуске через `.greenproof/playwright.config.ts` — ожидание: всё разрешается как от исходного конфига. Тест в Task 3.
2. **У клиента `webServer` в конфиге Playwright** (сам поднимает dev-сервер) — ожидание: обёртка его сохраняет, `check` и `run` работают; запросы `webServer`-зонда к `url` не ломаются поломками. Тест в Task 3.
3. **Приложение на `https://localhost` с самоподписанным сертификатом** — ожидание: через прокси работает с `--insecure-tls`, браузер доверяет нашему CA через `ignoreHTTPSErrors`. Тест в Task 1.
4. **Ctrl-C во время трассировки (до серии)** — ожидание: частичный отчёт, нетрассированные тесты `indeterminate / stopped_by_user`, код 130. Тест в Task 6.
5. **`--changed` вне git-репозитория или без `origin/HEAD`, `main`, `master`** — ожидание: понятная ошибка, код 2, без трассировки стека. Тест в Task 7.

---

### Task 1: Несколько хостов приложения (`app.origins`)

**Files:**
- Create: `packages/engine/src/local.ts`
- Modify: `packages/engine/src/config.ts`, `packages/engine/src/proxy/proxy.ts`, `packages/engine/src/corruptions/schema.ts`, `packages/engine/src/corruptions/match.ts`, `packages/engine/src/corruptions/derive.ts`, `packages/engine/src/pipeline/targeting.ts`, `packages/engine/src/pipeline/run.ts`, `packages/engine/src/report/model.ts`, `packages/engine/src/index.ts`
- Test: `packages/engine/test/local.test.ts`, `packages/engine/test/proxy.test.ts`, `packages/engine/test/corruptions.test.ts`, `packages/engine/test/targeting.test.ts`, `packages/engine/test/config.test.ts`

**Interfaces:**
- Produces:
  - `local.ts`: `isLoopbackHost(hostname: string): boolean`, `isLoopbackUrl(url: string): boolean`, `hostKey(u: URL): string` (`hostname:port`, порт по умолчанию 80/443, нижний регистр — та же нормализация, что `norm` в `proxy.ts`; перенести её сюда).
  - `GreenproofConfig.app.origins: 'auto' | string[]` (после `loadConfig` всегда задан: явное значение или `'auto'` при loopback `base_url`, иначе `[]`). Каждый элемент списка — URL http(s), проверяется как `base_url`.
  - `startProxy({ …, appOrigins?: string[], loopbackIsApp?: boolean })`: запрос к `hostKey` из `appOrigins` или (при `loopbackIsApp`) к loopback-хосту на любом порту, кроме порта прокси, — не `thirdParty`. Абсолютные запросы к таким хостам идут как есть (без перезаписи на upstream); `stand_auth` добавляется и к ним.
  - `CorruptionRule.match.host?: string` (`hostname:port`); `matchRule(rule, { method, path, host?: string })`: правило с `host` совпадает только при равном `host`; без `host` — с любым хостом приложения.
  - Формат `visited`/`rawVisited`: `METHOD path` для хоста `base_url`, `METHOD host:port path` для прочих хостов приложения; `targetPairs` разбирает оба.
  - `deriveCatalog(log, { maxPerArea, primaryHost: string })`: для хоста ≠ `primaryHost` правило получает `match.host`, id `${name}:${METHOD} ${host}${path}`, и любой JSON-ответ считается API (не только `/api/**`); для `primaryHost` id и правила как сейчас.
  - `Report.app_origins_seen?: string[]` — отсортированные `hostKey` хостов приложения из журнала трассировки; `degraded` получает значение `'loopback-third-party'`.
  - `Report.local?: boolean` — `true`, если `base_url` loopback (шапка локального прогона в CLI и HTML).
  - WebSocket (HMR dev-сервера) к хостам приложения проходит через прокси без поломок: если mockttp не пропускает upgrade, добавить `forAnyWebSocket().thenPassThrough()`.

- [ ] **Step 1: Write the failing tests**
  - `local.test.ts`: `isLoopbackHost` → true для пяти хостов из Global Constraints, false для `example.com`, `10.0.0.1`.
  - `config.test.ts`: `base_url: http://localhost:3000` без `origins` → `origins === 'auto'`; `base_url: https://stage.example.com` → `[]`; `origins: [ftp://x]` → ошибка «app.origins[0]: не похоже на URL».
  - `proxy.test.ts` «второй хост приложения»: два локальных сервера A (upstream) и B; через прокси с `appOrigins: [B]` абсолютный `GET B/plan` под правилом `{ match: { method: 'GET', path: '/plan', host: hostKey(B) }, action: { fail: 500 } }` → 500 и `corruptedBy`; запись журнала без `thirdParty`. Без `appOrigins` → 200, `thirdParty: true`.
  - `proxy.test.ts` «loopbackIsApp»: тот же запрос с `loopbackIsApp: true` → поломка применена; запрос к самому порту прокси по-прежнему уходит на upstream.
  - `proxy.test.ts` «WebSocket»: локальный ws-эхо-сервер на loopback, клиент через прокси (`loopbackIsApp: true`) отправляет и получает сообщение.
  - `proxy.test.ts` «https upstream самоподписанный» (Review Focus 3): upstream на https с самоподписанным сертификатом, `insecureUpstream: true`, `loopbackIsApp: true` → 200 через прокси.
  - `corruptions.test.ts`: `matchRule` с `host` — совпадение и несовпадение; `deriveCatalog` на журнале с JSON `GET localhost:8080 /plan` и `primaryHost: 'localhost:3000'` → есть `api-500:GET localhost:8080/plan` с `match.host === 'localhost:8080'`.
  - `targeting.test.ts`: тест с `visited: ['GET localhost:8080 /plan']` получает пару с правилом `host: 'localhost:8080'` и не получает с `host: 'localhost:9999'`.
  - `corruptions.test.ts` или `report.test.ts`: старый каталог без `host` разбирается и совпадает как раньше (регрессия).

- [ ] **Step 2: Run them, expect FAIL**

Run: `npx vitest run packages/engine/test/{local,config,proxy,corruptions,targeting}.test.ts`
Expected: FAIL (нет `local.ts`, нет `origins`, нет `host` в правилах).

- [ ] **Step 3: Implement** по Interfaces. В `run.ts`: передать в `startProxy` `appOrigins` (список) и `loopbackIsApp` (`origins === 'auto'`), `primaryHost = hostKey(new URL(base_url))` в `deriveCatalog`; заполнить `app_origins_seen`; если в журнале трассировки есть `thirdParty`-записи к loopback-хостам — `degraded.add('loopback-third-party')`.

- [ ] **Step 4: Run tests, expect PASS**; затем `npm run typecheck` и `npx vitest run packages/engine` — всё зелёное.

- [ ] **Step 5: Commit** — `feat(engine): несколько хостов приложения, app.origins`

---

### Task 2: Фикстура «два порта»

**Files:**
- Create: `fixtures/demo-split/server.mjs`, `fixtures/suite-split/{package.json,playwright.config.ts,tests/plan.spec.ts,greenproof.yml}`
- Test: `packages/engine/test/fixtures-smoke.test.ts` (дополнить)

**Interfaces:**
- Produces: `startSplitDemo(): Promise<{ front: string; api: string; stop(): Promise<void> }>` в `fixtures/demo-split/server.mjs` — фронт на свободном порту отдаёт `/` (вход) и `/dashboard`, который делает `fetch(API + '/plan', { credentials: 'include' })`; API на другом порту: `POST /login` ставит cookie `session=demo; SameSite=Lax`, `GET /plan` требует cookie и отдаёт `{ plan: 'pro' }`; CORS: `Access-Control-Allow-Origin` = **только** origin фронта, `Allow-Credentials: true`. Порт фронта задаётся `FRONT_PORT`, API — `API_PORT` (для жёсткого `baseURL`).
- `fixtures/suite-split/playwright.config.ts`: `use.baseURL: 'http://localhost:' + process.env.FRONT_PORT` записан литералом шаблона, **без** `process.env.BASE_URL`; `testDir: './tests'`; есть `globalSetup: './tests/setup.ts'` (пустой, проверяет разрешение пути).
- `tests/plan.spec.ts`: два теста — «показывает план» (ждёт `Pro`) и «только url» (`expect(page.url())` — заведомо ничего не ловит).

- [ ] **Step 1:** тест в `fixtures-smoke.test.ts`: поднять `startSplitDemo`, прогнать `npx playwright test` фикстуры напрямую (без greenproof) → оба теста зелёные. Это доказывает, что фикстура рабочая сама по себе.
- [ ] **Step 2:** Run: `npx vitest run packages/engine/test/fixtures-smoke.test.ts` → FAIL (нет фикстуры).
- [ ] **Step 3:** написать фикстуру.
- [ ] **Step 4:** тот же запуск → PASS.
- [ ] **Step 5: Commit** — `test: фикстура фронт и API на разных портах`

---

### Task 3: Режим `browser` и обёртка конфига Playwright

**Files:**
- Create: `packages/engine/src/runner/playwright-wrap.ts`
- Modify: `packages/engine/src/config.ts`, `packages/engine/src/runner/env.ts`, `packages/engine/src/pipeline/single-run.ts`, `packages/engine/src/pipeline/run.ts`, `packages/engine/src/report/model.ts`, `apps/api/src/…` (схема приёма, если `UploadReportSchema` там переопределена)
- Test: `packages/engine/test/playwright-wrap.test.ts`, `packages/engine/test/pipeline.e2e.test.ts`

**Interfaces:**
- Consumes: Task 1 (`origins`, `isLoopbackUrl`), Task 2 (фикстура).
- Produces:
  - `proxy.mode: 'base_url' | 'system' | 'both' | 'browser'`. В схеме `mode` необязателен; `loadConfig` решает: явный — как задан; иначе `browser`, если `isLoopbackUrl(base_url)` и `run.command` содержит `playwright`; иначе `both`. `ReportSchema.config.mode` включает `'browser'`; `UploadReportSchema.config.mode` — `z.string()` (старый сервис не должен падать на новом режиме).
  - `buildEnv` для `browser`: всё из `system` (`HTTP_PROXY`…, CA, `NODE_USE_ENV_PROXY`, `GREENPROOF_PROXY`), `base_url_env` = исходный `base_url`.
  - `rewritePlaywrightCommand(cmd: string, wrapperRel: string): { command: string; userConfig?: string }` — если в команде `--config X`/`-c X`/`--config=X`, заменить на обёртку и вернуть `X`; иначе дописать ` --config <wrapperRel>` после `playwright test`; `userConfig` по умолчанию — первый существующий из `playwright.config.{ts,mts,js,mjs,cts,cjs}`.
  - `writePlaywrightWrapper(dir: string, userConfig: string): Promise<string>` — пишет `.greenproof/playwright.config.ts`, возвращает относительный путь. Обёртка импортирует конфиг клиента, в `use` и в `use` каждого `projects[]` ставит `proxy: { server: process.env.GREENPROOF_PROXY!, bypass: '<-loopback>' }` и `ignoreHTTPSErrors: true`; относительные `testDir`, `outputDir`, `globalSetup`, `globalTeardown`, `snapshotPathTemplate`, `webServer.cwd` (и у `projects[]`) переписывает в абсолютные от каталога конфига клиента; `testDir` по умолчанию — каталог конфига клиента. Если у клиента свой `use.proxy` — перекрывает и пишет предупреждение в stderr один раз.
  - `runCommand` в режиме `browser` перед выполнением вызывает `writePlaywrightWrapper` (один раз на прогон — кэш в `RunCtx.wrapper?: string`) и выполняет переписанную команду; то же для `single`.

- [ ] **Step 1: Write the failing tests**
  - `playwright-wrap.test.ts`: `rewritePlaywrightCommand` — четыре формы (`npx playwright test`, `… -c e2e/pw.config.ts`, `… --config=pw.ts`, `… test {file} -g {grep}`) → ожидаемые строки.
  - `playwright-wrap.test.ts` (Review Focus 1, 2): временный каталог с конфигом `{ testDir: './e2e', globalSetup: './setup.ts', webServer: { command: 'node srv.mjs', url: 'http://localhost:4567', cwd: './app' } }` → `npx playwright test --list -c .greenproof/playwright.config.ts` находит тест из `e2e/`, `globalSetup` исполняется, `webServer` поднимается из `app/`.
  - `config.test.ts`: localhost + `npx playwright test` без `proxy` → `browser`; localhost + `npx cypress run` → `both`; явный `mode: base_url` сохраняется.
  - `pipeline.e2e.test.ts` «два порта, browser»: `runSensitivity` на `suite-split` против `startSplitDemo` → у теста «показывает план» `baseline: 'passed'` (origin, cookie и CORS целы), вердикт `strong` или `partial` (поймана хотя бы одна поломка API на втором порту); у «только url» — `catches_nothing`; `app_origins_seen` содержит оба хоста; `config.mode === 'browser'`.
  - `pipeline.e2e.test.ts` «два порта, base_url, origins: []»: `degraded` содержит `loopback-third-party` (если запросы к API вообще дошли до прокси) **или** тест «показывает план» `harmful` из-за CORS — тест фиксирует фактическое поведение и что вердикт не `strong`.
- [ ] **Step 2:** Run: `npx vitest run packages/engine/test/playwright-wrap.test.ts packages/engine/test/config.test.ts` и `npx vitest run packages/engine/test/pipeline.e2e.test.ts -t "два порта"` → FAIL.
- [ ] **Step 3: Implement** по Interfaces.
- [ ] **Step 4:** те же команды → PASS; `npm run typecheck`; весь `pipeline.e2e` зелёный (известный нестабильный «Playwright: base_url» — перезапустить отдельно, если упал под нагрузкой).
- [ ] **Step 5: Commit** — `feat(engine): режим browser — прокси в браузер Playwright через обёртку конфига`

---

### Task 4: `run.reset`

**Files:**
- Modify: `packages/engine/src/config.ts`, `packages/engine/src/pipeline/single-run.ts`, `packages/engine/src/pipeline/run.ts`, `packages/engine/src/pipeline/series.ts`, `packages/explore/src/config.ts`
- Test: `packages/engine/test/run-control.test.ts`, `packages/explore/test/…config…`

**Interfaces:**
- Produces:
  - `run.reset?: string`, `run.reset_timeout_sec: number` (по умолчанию 120).
  - `class ResetFailedError extends Error` (экспорт из `single-run.ts`); `runCommand` перед каждым выполнением запускает `reset` (cwd набора, то же окружение `buildEnv`, одна попытка); падение или таймаут → `ResetFailedError`.
  - Baseline: `ResetFailedError` → `unavailable('reset-failed')`. Трассировка: тест → `indeterminate`, `reason: 'reset-failed'`. Серия: попытка → `status: 'indeterminate'`, `reason: 'reset-failed'`. Время `reset` идёт в бюджет.
  - CLI (`cli.ts`, одна строка): `report.sensitivity.reason === 'reset-failed'` → сообщение «Команда run.reset упала…» и код 2 (отчёт всё равно записан).
  - `explore.reset` не задан → берёт `run.reset`.

- [ ] **Step 1:** тесты в `run-control.test.ts`: `reset: 'echo x >> calls.txt'` → после `runSensitivity` на наборе из двух тестов число строк = число запусков набора/тестов (baseline + трассировка + попытки, сверить с `report.attempts.length + tests + 1`); `reset: 'exit 1'` → `sensitivity.reason === 'reset-failed'`; `reset` падает только на N-м вызове (счётчик в файле) → соответствующая попытка `indeterminate / reset-failed`, остальные посчитаны; `reset: 'sleep 5'` при `reset_timeout_sec: 1` → `reset-failed`. Тест explore-конфига: без `explore.reset` берётся `run.reset`.
- [ ] **Step 2:** `npx vitest run packages/engine/test/run-control.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** → PASS; `npm run typecheck`.
- [ ] **Step 5: Commit** — `feat(engine): run.reset перед каждым запуском набора`

---

### Task 5: Повтор упавших в baseline

**Files:**
- Modify: `packages/engine/src/config.ts`, `packages/engine/src/pipeline/run.ts`
- Test: `packages/engine/test/run-control.test.ts`

**Interfaces:**
- Produces: `run.retry_baseline_failures: boolean` (после `loadConfig` всегда задан: явное значение, иначе `isLoopbackUrl(base_url)`). Упавший в baseline тест при `true` один раз гоняется через `single`: прошёл → `baseline: 'passed'`, без вердикта, `reason: 'passed-on-retry'` (сохраняется в отчёте), дальше как обычный зелёный; упал или `absent` → `harmful / fails-in-baseline` как сейчас. Без `single`-команды повтор пропускается. Время повтора — в бюджет.

- [ ] **Step 1:** тесты: команда-скрипт, где тест `t1` падает при первом вызове (файл-флаг) и проходит дальше → `t1.baseline === 'passed'`, `t1.reason === 'passed-on-retry'`; при `retry_baseline_failures: false` → `harmful`; тест, падающий всегда → `harmful`.
- [ ] **Step 2:** → FAIL. **Step 3:** implement. **Step 4:** → PASS.
- [ ] **Step 5: Commit** — `feat(engine): повтор упавших в baseline на локальном стенде`

---

### Task 6: Мягкая остановка, оценка времени, частичный отчёт

**Files:**
- Modify: `packages/engine/src/pipeline/run.ts`, `packages/engine/src/pipeline/series.ts`, `packages/engine/src/report/model.ts`, `apps/cli/src/cli.ts`
- Create: `apps/cli/src/local.ts`
- Test: `packages/engine/test/run-control.test.ts`, `apps/cli/test/local.e2e.test.ts`

**Interfaces:**
- Produces:
  - `RunOptions.stop?: AbortSignal` — мягкая остановка: текущий запуск доигрывает; в трассировке оставшиеся тесты → `indeterminate / stopped_by_user`; в серии оставшиеся пары → `skipped_budget`; `report.partial = true`, `report.partial_reason = 'stopped_by_user'`. Бюджетная частичность ставит `partial_reason = 'budget'`. `Report.partial_reason?: 'budget' | 'stopped_by_user'`.
  - `RunOptions.onEstimate?: (e: { pairs: number; perPairMs: number; totalMs: number }) => Promise<void>` — вызывается после построения пар, до серии; `perPairMs` — средняя длительность одиночного прогона из трассировки; `totalMs` ограничен остатком бюджета.
  - `local.ts`: `installStopHandlers(): { stop: AbortSignal; hard: AbortSignal; dispose(): void }` — первый SIGINT/SIGTERM → `stop` + сообщение в stderr «Останавливаюсь после текущей проверки, пишу частичный отчёт. Ещё раз Ctrl-C — выйти сразу»; второй → `hard` (поведение как сейчас). До окончания baseline первый сигнал сразу `hard` (в `runSensitivity` — `stop` до конца baseline трактуется как `signal`). `confirmEstimate(e, { yes: boolean }): Promise<void>` — печатает «Оценка: N проверок, ~M мин»; на TTY при `totalMs > 10 мин` и без `--yes` ждёт Enter (как `waitEnter`).
  - `run --yes`; после частичного по `stopped_by_user` отчёта — код 130.

- [ ] **Step 1:** тесты движка: `stop` прерван во время серии (abort из `onEstimate` или после первой попытки через хук) → отчёт есть, `partial_reason: 'stopped_by_user'`, остаток `skipped_budget`; `stop` во время трассировки (Review Focus 4) → нетрассированные тесты `indeterminate / stopped_by_user`; бюджет кончился → `partial_reason: 'budget'`. CLI e2e (`local.e2e.test.ts`): `greenproof run` на `suite-split`, SIGINT после строки «Оценка» → в `--out` есть `report.json` с `partial_reason`, код 130; два SIGINT подряд → отчёта нет, код 130.
- [ ] **Step 2:** → FAIL. **Step 3:** implement. **Step 4:** → PASS; `npm run typecheck`.
- [ ] **Step 5: Commit** — `feat: мягкая остановка с частичным отчётом и оценка времени`

---

### Task 7: `run --changed`, `--no-open`, локальная сводка

**Files:**
- Modify: `apps/cli/src/local.ts`, `apps/cli/src/cli.ts`
- Test: `apps/cli/test/local.e2e.test.ts`

**Interfaces:**
- Consumes: `gitBase(dir, ref)` из `cli.ts` (перенести в `local.ts` или экспортировать).
- Produces:
  - `defaultBaseRef(dir: string): Promise<string>` — `origin/HEAD` → `main` → `master` (первый существующий коммит); нет git или ни одной ветки → `UserError` «--changed: не найдена основная ветка (origin/HEAD, main, master). Укажите --base-ref» (код 2, Review Focus 5).
  - `changedTestFiles(dir: string, base: string): Promise<string[]>` — `git diff --name-only <base>...HEAD` ∪ `git diff --name-only HEAD` ∪ `git ls-files --others --exclude-standard`.
  - `run --changed` = `targetFiles = changedTestFiles(...)`; с `--gate` — база для гейта та же. Пусто → «Изменённых тестов нет» и код 0.
  - `openReport(path: string): void` — `open` / `xdg-open` / `cmd /c start`, только если `stdout.isTTY`, нет `--no-open`, нет `--json`, нет `CI`.
  - `localSummaryLines(r: Report): string[]` — строки к сводке: «N тестов упали в baseline и прошли при повторе — вероятно, холодный dev-сервер»; при `loopback-third-party` — «тесты ходят на <хосты>, но они не в app.origins — поломки туда не идут»; если > 50% зелёных тестов с `no-traffic-through-proxy` — первой строкой «Большая часть трафика прошла мимо прокси — запустите greenproof check»; последняя — «Дальше: …» (есть `catches_nothing` → «откройте отчёт: N тестов ничего не ловят»; иначе → `greenproof explore`). Шапка для loopback: «Локальный прогон, dev-сервер <base_url>; адреса приложения: <app_origins_seen>».

- [ ] **Step 1:** тесты: `defaultBaseRef` на временных репозиториях (с `main`, только `master`, без веток, не git) — ожидаемые значения и текст ошибки; `changedTestFiles` видит изменённый, новый неотслеживаемый и закоммиченный в ветке файл; `localSummaryLines` на трёх собранных вручную отчётах — ожидаемые строки; `run --changed` на временной копии `suite-split` с одним изменённым spec → в отчёте у теста из другого файла `not_targeted`.
- [ ] **Step 2:** → FAIL. **Step 3:** implement. **Step 4:** → PASS.
- [ ] **Step 5: Commit** — `feat(cli): run --changed, автооткрытие отчёта, локальная сводка`

---

### Task 8: `greenproof check`

**Files:**
- Create: `packages/engine/src/pipeline/probe.ts`, `apps/cli/src/check.ts`
- Modify: `packages/engine/src/index.ts`, `apps/cli/src/cli.ts` (регистрация)
- Test: `packages/engine/test/probe.test.ts`, `apps/cli/test/local.e2e.test.ts`

**Interfaces:**
- Consumes: Task 1, Task 3, Task 4 (`reset` перед запуском).
- Produces:
  - `runProbe(opts: { dir: string; config: GreenproofConfig; workDir: string; test?: string; signal?: AbortSignal }): Promise<ProbeResult>`;
    `ProbeResult = { command: string; test?: { id: string; status: 'passed' | 'failed' | 'absent'; durationMs: number }; hosts: Array<{ host: string; requests: number; json: number; app: boolean }>; rules: number; paths: number; testsTotal?: number }`.
    Для Playwright: список — `playwright test --list --reporter=json` через обёртку, выбран первый тест по `id` или файл `--test`; иначе — весь `run.command` (и в результат `test` не попадает). Поломки не применяются; `rules`/`paths` — из `deriveCatalog` по журналу.
  - `check.ts`: `runCheck(dir: string, o: { test?: string; json?: boolean; baseUrl?: string }): Promise<number>` — печатает блок как в дизайне (стенд, тест, разбивка трафика с пометками «сюда пойдут поломки» / «сторонний, не трогаем», число правил, оценка «~N мин (T тестов × до K поломок)» по `testsTotal × min(rules, max_corruptions_per_area) × durationMs`), возвращает код: 0; 2 — конфиг или стенд (тот же разбор, что в `run`); 6 — запросов к хостам приложения 0, с причиной: режим не `browser` при Playwright, тест не прошёл, хост не loopback и не в `origins`.
  - CLI: `greenproof check [dir] [--test <file>] [--base-url <url>] [--json]`.

- [ ] **Step 1:** `probe.test.ts` на `suite-split` + `startSplitDemo`: `hosts` содержит фронт и API с `app: true`, у API `json > 0`, `rules > 0`. CLI e2e: `greenproof check` → код 0, в выводе оба хоста и «сюда пойдут поломки»; с `--mode`-эквивалентом через конфиг `proxy.mode: base_url` и `origins: []` → код 6 и строка «трафик прошёл мимо greenproof»; стенд выключен → код 2.
- [ ] **Step 2:** → FAIL. **Step 3:** implement. **Step 4:** → PASS.
- [ ] **Step 5: Commit** — `feat(cli): greenproof check — трафик, хосты и оценка до прогона`

---

### Task 9: `greenproof init`

**Files:**
- Create: `apps/cli/src/init.ts`
- Modify: `apps/cli/src/cli.ts` (регистрация)
- Test: `apps/cli/test/init.test.ts`, `apps/cli/test/local.e2e.test.ts`

**Interfaces:**
- Consumes: Task 8 (`runCheck`).
- Produces:
  - `detectProject(dir: string, o?: { probePorts?: number[] }): Promise<Detected>`;
    `Detected = { framework: 'playwright' | 'cypress' | 'unknown'; userConfig?: string; baseUrl?: string; baseUrlSource: 'playwright-config' | 'cypress-config' | 'env-file' | 'probe' | 'none' }`.
    Фреймворк — по `dependencies`/`devDependencies` `package.json` и наличию конфига. Адрес: **разбор текста** конфига (код клиента при `init` не исполняем): `baseURL:`/`baseUrl:` со строковым литералом или `process.env.X ?? '…'`/`|| '…'` (берём литерал); затем `.env`, `.env.local`, `.env.development` (`BASE_URL`, `PLAYWRIGHT_BASE_URL`, `CYPRESS_BASE_URL`); затем зонд `probePorts` (по умолчанию `[3000, 5173, 8080, 4200, 8000]`, `GET /` на `localhost`, таймаут 500 мс, первый ответивший).
  - `renderConfig(d: Detected): string` — YAML с комментариями. Playwright: `app.base_url`, `proxy.mode: browser`, `run.command: npx playwright test --config .greenproof/playwright.config.ts --reporter=junit` с `PLAYWRIGHT_JUNIT_OUTPUT_NAME=.greenproof/junit.xml`, `run.single` с `{file} -g {grep}`, `run.junit: .greenproof/junit.xml`, закомментированные `run.reset` и `app.origins`. Cypress: `base_url_env: CYPRESS_BASE_URL`, `proxy.mode: base_url`, junit через `--reporter junit --reporter-options mochaFile=.greenproof/junit.xml`, комментарий-предупреждение про второй порт API. Unknown: шаблон с `run.command: <ваша команда>` и комментарием про junit.
  - `runInit(dir: string, o: { force?: boolean; yes?: boolean }): Promise<number>` — есть `greenproof.yml` без `--force` → сообщение и код 2; адрес не найден: на TTY спросить, без TTY — записать `http://localhost:3000` и сказать об этом; создать `.greenproof/`; дописать `.greenproof/` в существующий `.gitignore`, если строки нет, и сообщить; напечатать, какие файлы созданы; затем `runCheck` и вернуть его код.
  - CLI: `greenproof init [dir] [--force] [--yes]`.

- [ ] **Step 1:** `init.test.ts` на каталогах-образцах во временной папке: Playwright с `baseURL: 'http://localhost:5173'`; Playwright с `baseURL: process.env.BASE_URL ?? 'http://localhost:4000'`; без адреса в конфиге, но с `.env` `BASE_URL=http://localhost:7000`; без всего и с локальным сервером на свободном порту, переданном в `probePorts` → `baseUrlSource: 'probe'`; Cypress с `baseUrl`; пустой `package.json` → `unknown`. `renderConfig` для каждого → `loadConfig` разбирает результат без ошибок. Существующий `greenproof.yml` → код 2 и файл не изменён; `.gitignore` без строки → строка добавлена ровно один раз при двух запусках с `--force`; `playwright.config.ts` побайтно не изменён.
- [ ] **Step 2:** → FAIL. **Step 3:** implement.
- [ ] **Step 4:** → PASS; CLI e2e: копия `suite-split` без `greenproof.yml`, `greenproof init --yes` с поднятым `startSplitDemo` → код 0, затем `greenproof run --yes --no-open` → отчёт, где «показывает план» не `harmful`.
- [ ] **Step 5: Commit** — `feat(cli): greenproof init`

---

### Task 10: Пакет и документация

**Files:**
- Modify: `apps/cli/test/packaging.test.ts`, `README.md`, `docs/07-operations.md` (или Create: `docs/08-local.md`), `docs/superpowers/specs/2026-12-06-local-mode-design.md` (статус)
- Test: `apps/cli/test/packaging.test.ts`

**Interfaces:**
- Produces: ничего для кода. Пакеты остаются тремя (`@greenproof/cli`, `engine`, `explore`); публикация и имя — решение владельца (дизайн, «Открытое»).

- [ ] **Step 1:** в `packaging.test.ts`: установить три tarball во временный каталог (`npm i <tgz…>`), затем `npx greenproof --help` содержит `init` и `check`; `npx greenproof check <копия suite-split>` при поднятом `startSplitDemo` → код 0.
- [ ] **Step 2:** → FAIL (нет команд в старой сборке) или PASS после Task 9 — убедиться, что тест реально запускает бинарь из tarball, а не из workspace.
- [ ] **Step 3:** документация: `docs/08-local.md` — быстрый старт (`init` → `check` → `run`, `--changed`, `run.reset`, `app.origins`, ограничения Cypress и прочих фреймворков, коды выхода); в README — строка статуса вместо «Кода нет» и ссылка на `08-local.md`; в дизайне статус «реализован».
- [ ] **Step 4:** `npm run build && npm run typecheck && npm test` — всё зелёное.
- [ ] **Step 5: Commit** — `docs: локальный режим; упаковка проверяет init и check`
