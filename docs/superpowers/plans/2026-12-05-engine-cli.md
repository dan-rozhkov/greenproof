# Движок чувствительности + CLI — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Локальный движок и CLI `greenproof run`, которые на любом наборе с junit прогоняют baseline, ломают приложение через прокси по каталогу поломок и выдают отчёт (JSON + HTML).

**Architecture:** npm-workspaces монорепо. `packages/engine` — чистые модули (конфиг, junit, каталог поломок, прокси, раннер, конвейер, отчёт), `apps/cli` — тонкая обёртка на commander. Прокси на `mockttp` работает в двух режимах сразу: как обратный прокси для `BASE_URL` (способ 1) и как HTTP(S)-прокси с MITM и своим CA (способ 2). Атрибуция трафика к тесту — через изоляцию: в каждый момент через экземпляр прокси идёт ровно один тест. Хостед-сервис и GitHub App — следующий план, он переиспользует этот движок.

**Tech Stack:** Node ≥ 24, TypeScript 7 strict (NodeNext), Vitest, commander, zod, yaml, fast-xml-parser, mockttp, @playwright/test (фикстуры и e2e движка).

**Spec:** `docs/06-spec.md` (шаги 1–7 «Порядка работ»); сигналы и вердикты — `docs/03-signals.md` §5 и «Сводный вердикт».

## Global Constraints

- Файл контракта: `greenproof.yml` в корне набора; `vgate.yml` принимается как устаревшее имя (спека писалась до переименования).
- Результат набора читается только из junit XML. Нет junit → весь набор считается одним тестом, отчёт помечает `degraded: "no-junit"`.
- Правила поломок матчатся по методу и пути, никогда по телу.
- Каталог по умолчанию — 6–8 правил; не больше `8` поломок на область.
- Не выдавать ноль за результат: если трафик не шёл через прокси — `sensitivity: "unavailable"` с причиной.
- Отчёт детерминирован: два прогона дают одинаковый JSON, кроме полей `startedAt`, `finishedAt`, `durationMs` (все времена лежат только в них и в `timing`-блоках).
- Секреты из `env: secret:*` не попадают ни в отчёт, ни в логи (маскировка `***`).
- Пороги вердикта: `strong` при чувствительности ≥ 0.7; «поймал случайно» = 0.5 балла.
- Тексты отчёта для человека — по-русски; ключи JSON — английские.
- Нет сетевых вызовов наружу из тестов движка: всё против локального демо-приложения.

## Review Focus

1. Тест с пробелами, кавычками, `›` или regex-символами в имени — команда одиночного прогона должна найти ровно этот тест (экранирование в `{grep}`), иначе серия гоняет не то. Тест: `renderSingleCommand` с именем `a (b) › "c" [d]`.
2. Приложение отвечает не-JSON (HTML, gzip, chunked) на правило `json_path` — поломка помечается неприменимой к этому ответу, прокси не падает и не рвёт соединение. Тест в Task 3.
3. Команда набора зависает или превышает `timeout_minutes` — процесс и всё его дерево убиваются, попытка получает `indeterminate` с причиной `timeout`, прогон идёт дальше. Тест в Task 4.
4. Два теста с одинаковым именем в разных файлах — id теста включает файл, матрица их не склеивает. Тест в Task 2.
5. Порт прокси занят / прокси не поднялся — отчёт с `sensitivity: unavailable`, а не исключение без отчёта. Тест в Task 7.

---

## Файловая структура

```
package.json                    workspaces, скрипты test/typecheck/build
tsconfig.base.json
vitest.config.ts
packages/engine/
  package.json  tsconfig.json
  src/index.ts                  публичные экспорты
  src/config.ts                 схема greenproof.yml (zod), загрузка, секреты
  src/junit.ts                  парсер junit → TestCase[]
  src/ids.ts                    стабильный id теста, нормализация путей
  src/corruptions/schema.ts     схема правила, каталог по умолчанию
  src/corruptions/match.ts      матчинг метод+путь (glob)
  src/corruptions/apply.ts      применение action к ответу
  src/corruptions/derive.ts     каталог из наблюдённого трафика
  src/proxy/proxy.ts            mockttp: reverse + forward, журнал, активная поломка
  src/proxy/ca.ts               генерация CA во временный каталог
  src/runner/exec.ts            запуск команды с таймаутом, kill дерева
  src/runner/env.ts             окружение для способа 1 и 2
  src/runner/single.ts          шаблон команды одиночного прогона
  src/pipeline/baseline.ts      шаг 1 + трассировка URL по тестам
  src/pipeline/targeting.ts     шаг 2
  src/pipeline/series.ts        шаги 3–4 (серия + confirm)
  src/pipeline/attribution.ts   caught / accidental / missed / indeterminate
  src/pipeline/budget.ts        учёт бюджета
  src/pipeline/run.ts           оркестрация всего прогона
  src/report/model.ts           типы отчёта (zod-схема JSON)
  src/report/verdict.ts         вердикты по тестам и сводка
  src/report/html.ts            одна HTML-страница из JSON
  test/*.test.ts
apps/cli/
  package.json  tsconfig.json
  src/cli.ts                    greenproof run | report
fixtures/demo-app/server.mjs    демо-приложение (node:http)
fixtures/suite-playwright/      набор Playwright с greenproof.yml
fixtures/suite-node/            набор на node:test + fetch (второй фреймворк, способ 2)
```

## Ключевые типы (общие для всех задач)

```ts
// ids.ts
export type TestId = string; // `${file}::${name}`, file — относительный POSIX-путь или classname
export interface TestCase { id: TestId; file: string; name: string; status: 'passed'|'failed'|'skipped'; durationMs: number; failureMessage?: string }

// corruptions/schema.ts
export interface CorruptionRule { id: string; area?: string; match: { method: string; path: string }; action: Action }
export type Action =
  | { fail: number } | { body: string } | { json_path: string; value: unknown }
  | { delay_ms: number } | { strip_header: string } | { redirect: string };
export const CATALOG_VERSION: string; // '2026-12-05.1'

// proxy/proxy.ts
export interface RequestLogEntry { method: string; host: string; path: string; status: number; corruptedBy?: string; contentType?: string }
export interface GreenproofProxy {
  port: number; caCertPath: string;
  setActive(rule: CorruptionRule | null): void;      // одна поломка за раз
  takeLog(): RequestLogEntry[];                       // вернуть и очистить журнал
  stop(): Promise<void>;
}
export function startProxy(opts: { upstream: string; port?: number; caDir: string }): Promise<GreenproofProxy>;

// runner/exec.ts
export interface ExecResult { exitCode: number | null; timedOut: boolean; durationMs: number; output: string }
export function execCommand(cmd: string, opts: { cwd: string; env: Record<string,string>; timeoutMs: number; secrets: string[] }): Promise<ExecResult>;

// pipeline/attribution.ts
export type AttemptStatus = 'caught' | 'accidental' | 'missed' | 'indeterminate' | 'not_applicable';
```

---

### Task 1: Каркас монорепо, конфиг и junit

**Files:**
- Create: `package.json`, `tsconfig.base.json`, `vitest.config.ts`, `.gitignore`, `packages/engine/{package.json,tsconfig.json}`, `packages/engine/src/{index.ts,config.ts,junit.ts,ids.ts}`
- Test: `packages/engine/test/config.test.ts`, `packages/engine/test/junit.test.ts`, `packages/engine/test/fixtures/junit/*.xml`

**Interfaces:**
- Produces: `loadConfig(dir: string): Promise<GreenproofConfig>`; `parseJunit(xml: string, opts?: { root?: string }): TestCase[]`; `testId(file: string, name: string): TestId`; тип `GreenproofConfig`:
  `{ app: { base_url: string; base_url_env: string /* default 'BASE_URL' */ }, run: { install?: string; command: string; single?: string; junit?: string; timeout_minutes: number /* default 20 */; args?: Record<string,string> }, env: Record<string,string|{secret:string}>, corruptions?: CorruptionRule[], budget: { max_corruptions_per_area: number /*8*/; max_tests_per_corruption: number /*10*/; browser_minutes: number /*60*/; workers: number /*1*/ }, proxy: { mode: 'base_url'|'system'|'both' /*'both'*/ }, webhook?: string }`.
- `base_url` поддерживает `${ENV_NAME}`-подстановку из process.env. `env` значения `secret:<name>` резолвятся из `process.env[GREENPROOF_SECRET_<NAME upper, -→_>]`; отсутствие секрета — ошибка с именем секрета, без значения.

- [ ] Step 1: тесты конфига: `loads greenproof.yml with defaults` (timeout 20, budget 8/10/60/1, mode both, base_url_env BASE_URL); `accepts legacy vgate.yml`; `prefers greenproof.yml when both exist`; `rejects missing run.command with readable path in error`; `resolves secret:db-url from GREENPROOF_SECRET_DB_URL`; `missing secret error names the secret`.
- [ ] Step 2: тесты junit на трёх реальных образцах (положить в `test/fixtures/junit/`: вывод Playwright `--reporter=junit`, вывод `node --test --test-reporter=junit`, вывод Cypress mocha-junit): статусы passed/failed/skipped, `failureMessage` из `<failure message>` или текста, `durationMs` из `time` (секунды → мс, округлено), файл берётся из атрибута `file`, иначе `classname`, иначе имя `testsuite`. Тест `same name in two files yields two ids` (Review Focus 4). Вложенные `testsuite` поддерживаются.
- [ ] Step 3: убедиться, что падают; реализовать; `npx vitest run packages/engine` — PASS; `npx tsc -b` — без ошибок.
- [ ] Step 4: Commit `feat(engine): каркас, конфиг greenproof.yml и парсер junit`.

### Task 2: Демо-приложение и два фикстурных набора

**Files:**
- Create: `fixtures/demo-app/server.mjs`, `fixtures/suite-playwright/{package.json,playwright.config.ts,greenproof.yml,tests/*.spec.ts}`, `fixtures/suite-node/{package.json,greenproof.yml,tests/*.test.mjs}`
- Test: `packages/engine/test/fixtures-smoke.test.ts`

**Interfaces:**
- Produces: `startDemoApp(port = 0): Promise<{ url: string; stop(): Promise<void> }>` экспортом из `fixtures/demo-app/server.mjs`; запуск `node fixtures/demo-app/server.mjs --port N`.
- Демо-приложение: `GET /login` (форма), `POST /api/login` (ставит cookie `session`), `GET /dashboard` (HTML; без cookie → 302 `/login`; страница через fetch тянет `/api/plan` и показывает `<h1 data-testid="plan">Pro</h1>` или текст ошибки `Не удалось загрузить план`), `GET /api/plan` → `{"plan":"pro","seats":5}` (требует `authorization: Bearer demo` или cookie), `GET /api/health` → `{"ok":true}`, `GET /broken` → 500.
- Playwright-набор (читает `process.env.BASE_URL`, использует `use.proxy` из `GREENPROOF_PROXY`, если задан, и `ignoreHTTPSErrors`), тесты с осмысленными именами:
  - `dashboard.spec.ts › shows pro plan` — логин, `expect(getByTestId('plan')).toHaveText('Pro')` → ловит поломки plan.
  - `dashboard.spec.ts › url only` — переходит на `/dashboard` после логина, единственная проверка `expect(page.url()).toContain('/')` → «ничего не ловит» (критерий приёмки).
  - `slow.spec.ts › waits for plan with short timeout` — ждёт `plan` с `timeout: 2000`, падает только по таймауту → эталон «поймал случайно».
  - `broken.spec.ts › expects broken page ok` — открывает `/broken`, ждёт 200 → «вредный».
  - `greenproof.yml`: `command: npx playwright test --reporter=junit`, `junit: reports/junit.xml` (через `PLAYWRIGHT_JUNIT_OUTPUT_NAME`), `single: npx playwright test {file} -g {grep} --reporter=junit`, `workers: 1` в конфиге Playwright.
- node-набор: `node --test --test-reporter=junit --test-reporter-destination=reports/junit.xml tests/`; тесты ходят `fetch` в `http://demo.local/...`-подобный абсолютный адрес из `APP_ORIGIN`, т.е. работают только через системный прокси (`NODE_USE_ENV_PROXY=1`); один тест проверяет `plan === 'pro'`, второй только `res.ok`.
- [ ] Step 1: smoke-тест `fixtures-smoke.test.ts`: поднимает демо-приложение на порту 0, проверяет `/api/plan` с токеном → `pro`, без токена → 401, `/dashboard` без cookie → 302.
- [ ] Step 2: реализовать; `npm install` в фикстурах через workspaces (добавить `fixtures/*` в workspaces); `BASE_URL=<url> npx playwright test` в `fixtures/suite-playwright` → ровно 3 зелёных и 1 красный (`expects broken page ok`).
- [ ] Step 3: Commit `test: демо-приложение и фикстурные наборы Playwright и node:test`.

### Task 3: Каталог поломок и прокси

**Files:**
- Create: `packages/engine/src/corruptions/{schema.ts,match.ts,apply.ts,derive.ts}`, `packages/engine/src/proxy/{proxy.ts,ca.ts}`
- Test: `packages/engine/test/corruptions.test.ts`, `packages/engine/test/proxy.test.ts`

**Interfaces:**
- Consumes: `startDemoApp` (Task 2), `CorruptionRule` (типы выше).
- Produces: `matchRule(rule, req: {method: string; path: string}): boolean`; `applyAction(action, res: {status; headers; body: Buffer}) : {status; headers; body} | 'not_applicable'`; `DEFAULT_TEMPLATES` и `deriveCatalog(log: RequestLogEntry[], opts: {maxPerArea: number}): CorruptionRule[]`; `startProxy(...)` (см. типы).
- Glob пути: `*` — один сегмент, `**` — любое число сегментов; query отбрасывается; метод `*` — любой. Нормализация для области: сегменты из цифр/uuid → `:id`; `area` = первые два сегмента пути (`/api/plan`).
- `derive`: из журнала baseline берёт уникальные (method, нормализованный path); для JSON-ответов `/api/**` — `api-500`, `api-empty` (`{}`), `api-403`, `api-slow` (`delay_ms: 30000`), `drop-auth` (`strip_header: authorization`, один на весь каталог, `path: /api/**`); для `text/html` GET, кроме `/` и `/login` — `redirect-wrong` (`redirect: /login`). Id правила: `<template>:<METHOD> <path>`. Сортировка по id; лимит `maxPerArea` на область.
- Прокси: `mockttp` `getLocal({ https: { keyPath, certPath } })`, CA генерируется `mockttp.generateCACertificate()` в `caDir` (`ca.pem`, `ca.key`). Прямой запрос (Host — сам прокси) форвардится на `upstream`; проксированный — passthrough на исходный хост. Активное правило применяется в `beforeRequest`/`beforeResponse`: `fail`/`redirect`/`body` — подмена ответа, `delay_ms` — задержка до ответа, `strip_header` — удаление заголовка запроса, `json_path` — правка JSON тела (поддержать `$.a.b` и `$.a[0]`); не-JSON → ответ без изменений и `corruptedBy` не ставится (Review Focus 2). Журнал пишет каждую пару запрос/ответ, `corruptedBy` = id правила, если оно сработало.
- [ ] Step 1: unit-тесты `corruptions.test.ts`: матчинг (`/api/**` vs `/api/plan/1`, `*` не пересекает `/`, query игнорируется, метод `*`), каждое из 6 действий, `json_path` на не-JSON → `not_applicable`, `derive` на синтетическом журнале даёт детерминированный отсортированный список и соблюдает `maxPerArea`.
- [ ] Step 2: интеграционные `proxy.test.ts` против демо-приложения: reverse-режим отдаёт `/api/plan` и пишет журнал; `setActive(api-500)` → 500 и `corruptedBy`; forward-режим через `undici.ProxyAgent` с CA на `https`-цель (поднять демо-приложение за `https.createServer` с самоподписанным сертификатом или проверить на http-цели через forward) — запрос виден в журнале; `json_path` на HTML не ломает ответ; `takeLog` очищает журнал.
- [ ] Step 3: реализовать, тесты PASS, `tsc -b` чисто.
- [ ] Step 4: Commit `feat(engine): каталог поломок и прокси с журналом`.

### Task 4: Запуск команд и окружение

**Files:**
- Create: `packages/engine/src/runner/{exec.ts,env.ts,single.ts}`
- Test: `packages/engine/test/runner.test.ts`

**Interfaces:**
- Produces: `execCommand` (см. типы); `buildEnv(cfg: GreenproofConfig, proxy: {port: number; caCertPath: string}, secrets: Record<string,string>): Record<string,string>`; `renderSingleCommand(template: string, t: TestCase): string`; `defaultSingleTemplate(command: string): string | undefined`.
- `execCommand`: `spawn` с `shell: true`, `detached: true`; по таймауту — `process.kill(-pid, 'SIGTERM')`, через 5 с `SIGKILL`; `output` — stdout+stderr, обрезанный до последних 200 КБ, все значения из `secrets` заменены на `***`.
- `buildEnv`: способ 1 — `${base_url_env}=http://127.0.0.1:<port>`, `GREENPROOF_BASE_URL` то же; способ 2 — `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, `https_proxy` = `http://127.0.0.1:<port>`, `NO_PROXY=''`, `NODE_USE_ENV_PROXY=1`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` = `caCertPath`, `GREENPROOF_PROXY` = адрес прокси, `GREENPROOF_UPSTREAM` = исходный `base_url`. `mode` решает, какие группы ставятся. Плюс `cfg.env` с резолвленными секретами.
- Плейсхолдеры: `{file}` — файл в одинарных кавычках shell-экранированный; `{name}` — имя, shell-экранированное; `{grep}` — `^` + regex-экранированное имя + `$`, затем shell-экранированное. Для Playwright имя в junit содержит путь описаний через ` › `; `{grep}` экранирует его целиком. `defaultSingleTemplate`: команда содержит `playwright test` → `<command> {file} -g {grep}`; `node --test` → `<command> --test-name-pattern {grep}`; иначе `undefined` (тогда серия гоняет весь набор — пометка в отчёте `degraded: "no-single"`).
- [ ] Step 1: тесты: таймаут убивает `sh -c 'sleep 100 & sleep 100'` целиком (через 1 с, `timedOut: true`, дочерний `sleep` не жив — проверка `ps`); маскировка секрета в выводе; `buildEnv` по режимам; `renderSingleCommand` с именем `a (b) › "c" [d]` (Review Focus 1) — проверить, что `sh -c 'printf %s ' + rendered` возвращает исходную строку для `{name}` и что `new RegExp(grep)` матчит имя целиком.
- [ ] Step 2: реализовать, PASS, `tsc -b`.
- [ ] Step 3: Commit `feat(engine): запуск команд, окружение прокси, шаблон одиночного прогона`.

### Task 5: Конвейер: baseline, targeting, серия, атрибуция, бюджет

**Files:**
- Create: `packages/engine/src/pipeline/{baseline.ts,targeting.ts,series.ts,attribution.ts,budget.ts,run.ts}`
- Test: `packages/engine/test/attribution.test.ts`, `packages/engine/test/pipeline.e2e.test.ts`

**Interfaces:**
- Consumes: Task 1–4.
- Produces: `runSensitivity(opts: { dir: string; config: GreenproofConfig; workDir: string; now?: () => Date }): Promise<Report>` (тип `Report` — Task 6, здесь заводится в `report/model.ts` минимально и расширяется в Task 6); `classifyAttempt(input: { failed: boolean; timedOut: boolean; failureMessage?: string; corruptedHits: number; rule: CorruptionRule; cleanRerunFailed?: boolean }): AttemptStatus`.
- Алгоритм (спека «Алгоритм прогона»):
  1. `install` (если задан) один раз; затем полный прогон `command` через прокси без поломки → junit → список тестов и baseline-статусы. Красные → вердикт `harmful`, в серию не идут. Нет junit → один тест `suite::(whole suite)`, `degraded: 'no-junit'`.
  2. Трассировка: для каждого зелёного теста одиночный прогон без поломки (по `single`), `takeLog()` → `visited` (нормализованные `METHOD path`). Тест, упавший в одиночку, — `indeterminate` с причиной `fails-in-isolation`, в серию не идёт. Если журнал пуст у всех тестов → `sensitivity: unavailable`, причина `no-traffic-through-proxy`; у отдельного теста — `unavailable` только для него.
  3. Каталог: `config.corruptions` или `deriveCatalog(объединённый журнал)`. Targeting: пара (правило × тест), если какой-то `visited` теста матчится правилом. Для каждого правила не больше `max_tests_per_corruption` тестов (по порядку id).
  4. Серия: для пары `setActive(rule)` → одиночный прогон → `setActive(null)`. Хиты правила в журнале = `corruptedHits`. Упал → confirm: одиночный прогон на чистом; чистый красный → `indeterminate`.
  5. `classifyAttempt`: `corruptedHits === 0` → `not_applicable`; не упал → `missed`; `cleanRerunFailed` → `indeterminate`; `timedOut` (раннер) или сообщение матчит `/timeout|timed out|exceeded|ETIMEDOUT/i` при отсутствии в сообщении признаков поломки → `accidental`; иначе `caught`. Признаки поломки: статус из `fail`, путь из `match.path` без `*`, значение из `json_path`/`redirect`. Для `delay_ms` таймаут — ожидаемая реакция, но всё равно `accidental` с причиной `timeout`, кроме случая, когда в сообщении есть признак поломки.
  6. Бюджет: счётчик минут по `durationMs` всех прогонов кроме baseline; перед каждой попыткой проверка, что остаток ≥ медианной длительности одиночного прогона; иначе оставшиеся пары — `skipped_budget`, отчёт `partial: true`. Пары исполняются в порядке (rule.id, test.id); при `workers > 1` — пул, каждый воркер со своим экземпляром прокси.
  7. Любое исключение подготовки прокси → отчёт с `sensitivity: unavailable`, причина `proxy-failed: <message>` (Review Focus 5).
- [ ] Step 1: `attribution.test.ts` — таблица случаев на каждую ветку `classifyAttempt`, включая «таймаут без признаков» → accidental и «сообщение содержит `500`» → caught.
- [ ] Step 2: `pipeline.e2e.test.ts` (таймаут теста 10 мин): поднимает демо-приложение, гоняет `runSensitivity` на `fixtures/suite-playwright` с явным каталогом из 3 правил (`api-500-plan`, `plan-downgraded`, `redirect-wrong` на `/dashboard`) и ожидает: `expects broken page ok` → `harmful`; `shows pro plan` поймал `api-500-plan` и `plan-downgraded` как `caught`; `url only` поймал 0 из применимых; `waits for plan with short timeout` на `api-500-plan` → `accidental` (или `caught`, если сообщение содержит текст ошибки — тогда в фикстуре поменять так, чтобы падение было чистым таймаутом). Второй тест того же файла: тот же прогон на `fixtures/suite-node` в режиме `system` — у теста `plan === 'pro'` есть `caught`.
- [ ] Step 3: реализовать, PASS, `tsc -b`.
- [ ] Step 4: Commit `feat(engine): конвейер baseline → targeting → серия → атрибуция с бюджетом`.

### Task 6: Отчёт: модель, вердикты, HTML, детерминизм

**Files:**
- Create/modify: `packages/engine/src/report/{model.ts,verdict.ts,html.ts}`
- Test: `packages/engine/test/report.test.ts`, дописать в `pipeline.e2e.test.ts` проверку повторяемости

**Interfaces:**
- Produces: `ReportSchema` (zod) и тип `Report`:
  `{ schemaVersion: 1, catalogVersion, startedAt, finishedAt, durationMs, config: { command, mode, base_url (без секретов) }, degraded: string[], partial: boolean, sensitivity: { status: 'available'|'unavailable', reason?: string }, signals: { name, status: 'not_in_v1' }[] /* стабильность, утверждения, адресность, полнота, экономика */, tests: TestReport[], corruptions: { id, rule, caughtBy: TestId[], accidentalBy: TestId[] }[], attempts: { testId, corruptionId, status, reason?, durationMs, evidence: { requests: RequestLogEntry[], failureMessage?: string, output?: string } }[], summary: { tests, harmful, catchesNothing, uncaughtCorruptions: string[] } }`
  `TestReport = { id, file, name, baseline: 'passed'|'failed'|'skipped', verdict: 'strong'|'partial'|'catches_nothing'|'harmful'|'indeterminate'|'unavailable'|'not_targeted', score: { caught: number, accidental: number, applicable: number, value: number|null }, visited: string[], reason?: string }`
  `buildVerdicts(attempts, tests): TestReport[]`; `renderHtml(report: Report): string`; `writeReport(dir, report): Promise<{json: string; html: string}>` → `report.json`, `index.html`.
- Вердикт: baseline failed → `harmful`; `applicable === 0` → `not_targeted`; `value = (caught + 0.5*accidental)/applicable`; `value ≥ 0.7` → `strong`; `value === 0` → `catches_nothing`; иначе `partial`. `applicable` = попытки со статусом caught/accidental/missed.
- Детерминизм: массивы сортируются по id; `durationMs` попыток и `output` вынесены так, чтобы функция `stripVolatile(report)` (экспорт) удаляла `startedAt/finishedAt/durationMs` на всех уровнях и `evidence.output`.
- HTML: одна страница без внешних ресурсов. Сводка сверху («N тестов из M ничего не ловят», «поломки, которые не поймал никто», плашки `проверено частично` и `чувствительность недоступна: <причина>`), затем список тестов в формате `поймал 3 из 4`, `не поймал: …`, `случайно: …`, затем матрица тест × поломка (цвета: поймал / случайно / промолчал / не применимо / неопределённо), затем по каждому падению — запросы прокси и текст ошибки в `<details>`. Заголовки остальных пяти сигналов с пометкой «в V1 не считается». Всё экранируется.
- [ ] Step 1: тесты вердиктов на табличных данных; `renderHtml` экранирует `<script>` в имени теста; `unavailable` → в HTML текст «чувствительность недоступна», а не «0%»; e2e: два `runSensitivity` подряд → `stripVolatile` равны (`toEqual`).
- [ ] Step 2: реализовать, PASS.
- [ ] Step 3: Commit `feat(engine): отчёт JSON + HTML, вердикты, повторяемость`.

### Task 7: CLI `greenproof`

**Files:**
- Create: `apps/cli/{package.json,tsconfig.json}`, `apps/cli/src/cli.ts`, `README` раздел «Запуск локально»
- Test: `apps/cli/test/cli.e2e.test.ts`

**Interfaces:**
- Consumes: `loadConfig`, `runSensitivity`, `writeReport`.
- Produces: бинарь `greenproof` с командами:
  - `greenproof run [dir] --out <dir=greenproof-report> --base-url <url> --mode <base_url|system|both> --json`: грузит конфиг, `--base-url` перекрывает `app.base_url`; перед стартом проверяет доступность `base_url` (`GET`, любой HTTP-ответ = доступен, 10 с); недоступен → код 2 и сообщение «Стенд недоступен: <url>. Укажите доступный base_url или запустите агента в CI (модель B)», прогон не начинается (критерий приёмки). Печатает сводку и путь к `index.html`. Код выхода: 0 — отчёт создан; 2 — ошибка конфигурации/стенда; 1 — внутренняя ошибка.
  - `greenproof report <report.json> --out <dir>`: перерисовать HTML из JSON.
- [ ] Step 1: e2e-тест: `run` на `fixtures/suite-playwright` с демо-приложением создаёт `report.json`, валидный по `ReportSchema`, и `index.html`; `run` с `--base-url http://127.0.0.1:1` → exit 2 и текст про модель B; занятый порт прокси через `GREENPROOF_PROXY_PORT` → отчёт с `sensitivity.status === 'unavailable'` (Review Focus 5).
- [ ] Step 2: реализовать, PASS; `npm run build` собирает `apps/cli/dist/cli.js`.
- [ ] Step 3: Commit `feat(cli): greenproof run и report`.

## Следующие планы (не в этом)

Порядок фиксированный: каждый следующий опирается на предыдущий.

**План 2. Хостед-сервис и GitHub App.** Хостед-сервис (Fastify + pg, прогоны в эфемерных контейнерах, отчёт по ссылке, `GET /runs/{id}/report.json`), GitHub App (токен установки на прогон через `http.extraheader`, webhook на push, понятная ошибка при снятой установке), агент в CI (Docker-образ + GitHub Action, отправка отчёта в API), модель угроз контейнера. Шаг 8 спеки и оставшиеся критерии приёмки.

**План 3. Законы и карта покрытия.** Агент читает код, доки и тесты области, формулирует 5–15 законов в `greenproof/laws/<area>.yml` (id, текст, область, связанные эндпоинты). Человек правит YAML — это контракт. Карта «закон → тесты» строится по журналу прокси из baseline (тест ходит в эндпоинты закона) и по поломкам, привязанным к закону. Сигнал 4 «полнота» в отчёте перестаёт быть `not_in_v1`. Модель нужна только для черновика законов; карта и гейт — без неё.

**План 4. Режим «Оракул»: баги, для которых теста нет.** Всё своё, без `@tanstack/oracles`: у клиента его может не быть, и пакет 0.0.1 в рантайм не идёт. Опирается на прокси, журнал и каталог поломок из этого плана и на законы из плана 3.
- Оракул — детерминированная функция «ожидаемое состояние» на закон: по журналу запросов и наблюдённым ответам/DOM считает, что должно быть, и сравнивает с фактом. Без вызова модели, чтобы работать в CI бесплатно.
- Генератор историй — LLM порождает последовательности действий по законам и границам (happy path, «отмени и повтори», «дважды подряд», «вернись и проверь»); исполняет их наш Playwright-раннер через тот же прокси.
- Шум динамики (таймстемпы, порядок, классы) — расхождение засчитывается только если повторяется в нескольких прогонах.
- Проверка самого оракула порчей: прокси искажает наблюдение по каталогу, оракул обязан заметить. Не заметил → оракул помечается слепым, его находки не показываются.
- Найденный баг → правило поломки в каталоге → `runSensitivity` против набора клиента: видно, поймает ли набор этот баг. Это замыкает цикл из `docs/02-concept.md`.
- Выход: баг = история, ожидание, факт, ссылка на закон, готовое воспроизведение.
- Перед детальным планом — отдельный брейншторм. Открытые вопросы: какая модель и бюджет токенов на область; на чём пишется оракул (TS-модуль в репо клиента или декларативный YAML); как истории действуют в UI (свой агент или семантика `act / assert` из `e2e`); истории меняют состояние стенда — только preview, сброс данных между историями.

## Итог исполнения (2026-12-05)

Все 7 задач выполнены, каждая прошла code-review; финальное ревью ветки — две волны правок. 161 тест, typecheck и build зелёные.

**Отклонения от плана, принятые по ходу:**
- Атрибуция «по делу» (заменила правило из Task 5): падение под поломкой при `hits > 0` и зелёном повторе на чистом — `caught`, если есть признак поломки в заголовке ошибки, несошедшееся утверждение с реальным `Received`, или любая не-таймаутная ошибка; `accidental` — таймауты (в т.ч. утверждение, истёкшее на «element(s) not found»). Код-фрейм и стек из текста ошибки не учитываются. Контроль от посторонних падений — повтор на чистом приложении.
- `{grep}` якорится по суффиксу с допуском тегов Playwright; лишние совпадения снимаются тем, что статус берётся из junit именно целевого теста.
- `workers > 1` прижат к 1 (`degraded: workers-clamped`): общий путь junit. Параллельность — отдельными контейнерами в плане 2.
- Раннер не наследует окружение сервиса: только PATH, HOME, LANG и подобные + окружение набора.
- Раннер только POSIX.
- Playwright-фикстура проверяет способ 1 (`BASE_URL`); способ 2 (системный прокси) проверен на node:test. Браузер через системный прокси не проверен.
- Добавлено сверх плана: `--catalog`, `--insecure-tls` / `app.insecure_tls`, корректная остановка по Ctrl-C.

**Отложено в план 2 (обязательно до хостед-сервиса):**
- Реестр активных процессов в `exec.ts` глобальный на процесс: два `runSensitivity` в одном процессе убьют друг друга при прерывании. Сделать реестр на прогон, прежде чем гонять несколько прогонов в одном процессе.
- Сигнал во время `writeReport` даёт код 130 при полном отчёте.
- TLS-ошибки вида `EPROTO` дают общее «Стенд недоступен» без подсказки про `--insecure-tls`.
- Браузер (Playwright) через системный прокси со своим CA — проверить в хостед-плане.
