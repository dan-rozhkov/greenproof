# План 2. Хостед-сервис, GitHub App, агент в CI

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Отчёт по ссылке из двух источников: из прогона у нас в эфемерном контейнере (модель A, запуск по push через GitHub App) и из CI клиента (модель B, `greenproof run --upload`).

**Architecture:** Новый `apps/api` (Fastify + zod + pg) хранит арендаторов, токены, установки GitHub App, прогоны и отчёты (JSON в `jsonb`, HTML рендерится движком на лету). Очередь — таблица `runs` с `FOR UPDATE SKIP LOCKED`, без Redis. `apps/worker` забирает прогон, клонирует репозиторий на хосте токеном установки через `http.extraheader`, запускает контейнер раннера в изолированной сети, где единственный выход наружу — наш egress-прокси со списком разрешённых хостов. Внутри контейнера работает тот же `greenproof run`, что и у клиента в CI.

**Tech Stack:** Node ≥ 24, TypeScript 7 strict, Fastify, zod, `pg`, Vitest, Docker CLI (через `execFile`, без SDK), node:crypto (JWT RS256, AES-256-GCM, HMAC-SHA256).

**Spec:** `docs/06-spec.md` — разделы «Две конфигурации», «Доступ к репозиторию: GitHub App», «Репозиторий — это не то же самое, что стенд», «Мы исполняем чужой код», «Модель данных», критерии приёмки про GitHub App, токен, снятую установку, отсутствие стенда; шаг 8 «Порядка работ». Отложенное из плана 1 — конец `docs/superpowers/plans/2026-12-05-engine-cli.md`.

## Global Constraints

- Токен установки живёт только на время прогона и **не встречается** ни в логах, ни в `.git/config`, ни в артефактах, ни в контейнере раннера: клон делает воркер на хосте, `git -c http.extraheader="AUTHORIZATION: basic <base64(x-access-token:TOKEN)>"`, в контейнер монтируется уже клонированный каталог без `.git/config` с токеном.
- Права App: `contents: read`, `metadata: read`; позже `checks: write`, `pull_requests: read`. Установка на выбранные репозитории.
- Снятая установка → прогон падает с кодом `github_access_revoked` и текстом «Доступ к репозиторию отозван: приложение greenproof удалено или не имеет доступа к <owner/repo>. Переустановите приложение.» — не «что-то пошло не так».
- Подмодуль без доступа → код `submodule_access_denied`, текст с путём подмодуля.
- Прогон без доступного `base_url` не начинается: код `stand_unavailable`, текст предлагает модель B.
- Контейнер раннера: без доступа к хосту (без docker.sock, не privileged, `--cap-drop ALL`, `--security-opt no-new-privileges`), отдельная сеть на прогон, без постоянного диска, лимиты `--cpus 2 --memory 4g --pids-limit 1024`, жёсткий таймаут `run.timeout_minutes × 3 + 10` минут.
- Egress из контейнера: только хост(ы) стенда, реестры пакетов, CDN браузеров Playwright, наш API. Список — константа + `egress.allow` репозитория.
- Секреты инжектятся в момент прогона как `GREENPROOF_SECRET_*` и маскируются движком; в БД — только шифротекст.
- Токены API хранятся как SHA-256, показываются один раз; формат `gp_<32 hex>`.
- Ссылка на отчёт: `/r/<runId>/<shareToken>`, `shareToken` — 32 байта base64url.
- JSON-ключи английские, тексты для человека русские. Тесты офлайн: GitHub — фейковый сервер в тестах, БД — Postgres в Docker.

## Решения, принятые без владельца (временные, меняются конфигом)

Открытые вопросы спеки закрыты обратимыми умолчаниями:

1. **Секреты** — AES-256-GCM в Postgres, мастер-ключ из `GREENPROOF_MASTER_KEY` (32 байта base64). За интерфейсом `SecretStore`, чтобы заменить на Vault/KMS.
2. **Хранение артефактов** — 30 дней (`GREENPROOF_RETENTION_DAYS`), потом отчёт и логи удаляются, строка прогона остаётся со статусом `expired`.
3. **Прод-стенд** — не различаем: прогон идёт против того, что задано в конфиге. В README и ответе API — предупреждение «запускайте против preview».
4. **Egress** — список выше; клиент расширяет `egress.allow` в настройках репозитория.
5. **Модель 2 (стенд поднимаем мы)** — нет.

## Review Focus

1. Push в ветку, где нет `greenproof.yml`, — прогон не создаётся (событие пишется в лог с причиной), а не падает с 500. Тест в Task 5.
2. Повторная доставка одного webhook (`X-GitHub-Delivery` тот же) — второй прогон не создаётся. Тест в Task 5.
3. Воркер упал посреди прогона — прогон не висит в `running` вечно: аренда с `lease_until`, просроченная возвращается в очередь не больше 2 раз, дальше `failed` с кодом `worker_lost`. Тест в Task 6.
4. Отчёт, загруженный агентом, не проходит `ReportSchema` или больше 20 МБ — 400/413 с понятной причиной, ничего не сохраняется. Тест в Task 3.
5. Токен установки в выводе `git clone` (ошибка аутентификации печатает URL/заголовок) — вывод клона маскируется тем же `mask`, и тест ищет токен во всех сохранённых строках прогона. Тест в Task 7.

---

## Файловая структура

```
apps/api/
  src/server.ts            buildServer(deps) → Fastify
  src/main.ts              запуск из env
  src/config.ts            env → ServiceConfig (zod)
  src/db/{pool.ts,migrate.ts}  migrations/*.sql
  src/auth.ts              токены API: выпуск, проверка, preHandler
  src/routes/reports.ts    POST /v1/reports, GET /v1/runs/:id, /report.json, /r/:id/:token
  src/routes/repos.ts      настройки репозитория: base_url, переменные, секреты, egress
  src/routes/github.ts     POST /github/webhook
  src/github/{app.ts,webhook.ts}  JWT, токены установки, contents API, подпись
  src/secrets.ts           SecretStore (AES-256-GCM)
  src/runs.ts              очередь: enqueue, claim, heartbeat, finish, requeueExpired
  src/retention.ts         очистка
  test/…
apps/worker/
  src/main.ts              цикл: claim → execute → finish
  src/execute.ts           один прогон целиком
  src/clone.ts             клон с extraheader, подмодули, маскировка
  src/docker.ts            сеть, контейнеры, лимиты (execFile docker)
  src/egress/proxy.ts      CONNECT/HTTP-прокси со списком хостов
  test/…
docker/runner.Dockerfile   образ раннера: Playwright + greenproof CLI
docker/egress.Dockerfile   образ egress-прокси
docker-compose.dev.yml     postgres для разработки и тестов
action.yml                 GitHub Action (модель B)
```

## Ключевые типы

```ts
// apps/api/src/runs.ts
export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'expired';
export type RunSource = 'hosted' | 'agent';
export interface RunRow { id: string; tenantId: string; repoId: string | null; source: RunSource; commitSha: string | null; ref: string | null; status: RunStatus; errorCode: string | null; errorMessage: string | null; shareToken: string; attempts: number; leaseUntil: Date | null; createdAt: Date; finishedAt: Date | null }
export interface RunQueue {
  enqueue(input: { tenantId: string; repoId: string; commitSha: string; ref: string; deliveryId?: string }): Promise<RunRow | null>; // null = дубль доставки
  claim(workerId: string, leaseMs: number): Promise<RunRow | null>;
  heartbeat(runId: string, leaseMs: number): Promise<void>;
  finish(runId: string, r: { report: unknown } | { errorCode: string; errorMessage: string }): Promise<void>;
  requeueExpired(maxAttempts: number): Promise<number>;
}
// apps/api/src/github/app.ts
export interface GitHubClient {
  installationToken(installationId: number): Promise<{ token: string; expiresAt: string }>;
  getFile(token: string, repo: string, path: string, ref: string): Promise<string | null>; // null = 404
}
export class GitHubAccessError extends Error { code: 'github_access_revoked' | 'submodule_access_denied' }
// apps/api/src/secrets.ts
export interface SecretStore { put(repoId: string, name: string, value: string): Promise<void>; getAll(repoId: string): Promise<Record<string, string>>; delete(repoId: string, name: string): Promise<void> }
```

Воркер ходит в БД напрямую через пакет `apps/api` (экспорт `RunQueue`, `SecretStore`, `GitHubClient`), не через HTTP: меньше кода, одна правда о схеме.

---

### Task 1: Каркас API, БД, миграции, токены

**Files:** `apps/api/{package.json,tsconfig.json,tsconfig.test.json}`, `src/{server.ts,main.ts,config.ts,auth.ts}`, `src/db/{pool.ts,migrate.ts}`, `src/db/migrations/001_init.sql`, `docker-compose.dev.yml`, `vitest` globalSetup для БД, тесты `test/auth.test.ts`, `test/migrate.test.ts`.

**Interfaces:**
- Produces: `buildServer(deps: { db: Pool; config: ServiceConfig; github?: GitHubClient; secrets?: SecretStore }): FastifyInstance`; `migrate(db)` (идемпотентно, таблица `schema_migrations`); `issueToken(db, tenantId): Promise<string>`; `requireToken` preHandler → `request.tenantId`; `GET /healthz` → `{ok:true}`.
- Схема `001_init.sql`: `tenants(id uuid pk, name, created_at)`, `api_tokens(id, tenant_id, token_sha256 unique, created_at, revoked_at)`, `installations(id bigint pk, tenant_id, account_login, suspended_at, deleted_at)`, `repos(id uuid pk, tenant_id, installation_id, full_name unique, base_url, variables jsonb default '{}', egress_allow text[] default '{}')`, `repo_secrets(repo_id, name, ciphertext bytea, iv bytea, tag bytea, pk(repo_id,name))`, `runs(…поля RunRow…, report jsonb, log text, delivery_id text unique)`, `webhook_deliveries(id text pk, event, received_at, outcome)`.
- `ServiceConfig` из env: `DATABASE_URL`, `PORT` (3001), `PUBLIC_URL`, `GREENPROOF_MASTER_KEY`, `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY` (PEM или base64), `GITHUB_WEBHOOK_SECRET`, `GITHUB_API_URL` (default `https://api.github.com`), `GREENPROOF_RETENTION_DAYS` (30). GitHub-поля опциональны (без них webhook отвечает 503).
- Тестовая БД: globalSetup поднимает `postgres:16-alpine` через `docker run -d -p 0:5432` если нет `GREENPROOF_TEST_DATABASE_URL`, каждый тестовый файл — своя схема/БД.
- CLI для админа: `npm run -w @greenproof/api admin -- create-tenant <name>` печатает tenantId и токен.
- [ ] Тесты: миграции идемпотентны; токен проверяется, отозванный — 401, неверный формат — 401 без запроса к БД; в БД нет открытого токена.
- [ ] Реализация, `npx vitest run apps/api`, typecheck, build. Commit `feat(api): каркас, миграции, токены API`.

### Task 2: Хранилище секретов и настройки репозитория

**Files:** `src/secrets.ts`, `src/routes/repos.ts`, тесты.
**Interfaces:** `createSecretStore(db, masterKey: Buffer): SecretStore`; маршруты под `requireToken`, только для репозиториев своего арендатора:
`PUT /v1/repos/:owner/:name` `{ base_url?, variables?, egress_allow? }`; `PUT /v1/repos/:owner/:name/secrets/:secret` `{ value }` → 204 (значение никогда не возвращается); `GET /v1/repos/:owner/:name` → настройки + имена секретов; `DELETE …/secrets/:secret`.
- [ ] Тесты: шифротекст ≠ открытый текст; другой мастер-ключ → ошибка расшифровки, а не мусор; чужой арендатор → 404; значения секретов нет ни в одном ответе API; имя секрета `^[a-z0-9][a-z0-9-_.]{0,63}$`.
- [ ] Commit `feat(api): секреты AES-GCM и настройки репозитория`.

### Task 3: Модель B — загрузка отчёта и страница по ссылке

**Files:** `src/routes/reports.ts`, правка `apps/cli/src/cli.ts` (`--upload`), тесты API и CLI.
**Interfaces:**
- `POST /v1/reports` (токен) `{ report, repo?: 'owner/name', commitSha?, ref? }` → `201 { runId, url }`; валидирует `ReportSchema` движка; лимит тела 20 МБ; создаёт `runs` с `source='agent'`, `status='done'`.
- `GET /v1/runs/:id` (токен своего арендатора) → статус, ошибка, `url`; `GET /v1/runs/:id/report.json` → отчёт; `GET /r/:id/:shareToken` → HTML движка (`renderHtml`), заголовки `content-security-policy: default-src 'none'; style-src 'unsafe-inline'`, `x-robots-tag: noindex`, `referrer-policy: no-referrer`; неверный токен → 404.
- CLI: `greenproof run --upload` берёт `GREENPROOF_API_URL`, `GREENPROOF_TOKEN`, `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_REF` из env; после записи отчёта загружает его и печатает «Отчёт: <url>»; ошибка загрузки → отчёт локально остаётся, код выхода 3, текст с причиной.
- [ ] Тесты: невалидный отчёт → 400 с путями ошибок, ничего не сохранено; 21 МБ → 413; ссылка отдаёт HTML с CSP; чужой арендатор не видит `/v1/runs/:id`; e2e CLI `--upload` против поднятого `buildServer` на порту 0.
- [ ] Commit `feat(api,cli): модель B — загрузка отчёта и страница по ссылке`.

### Task 4: Клиент GitHub App

**Files:** `src/github/app.ts`, `src/github/webhook.ts`, `test/github/fake-github.ts` (фейковый сервер на node:http), тесты.
**Interfaces:** `createGitHubClient({ appId, privateKeyPem, apiUrl, now? }): GitHubClient`; `appJwt()` — RS256, `iat = now-60`, `exp = now+540`, `iss = appId`; `installationToken` — `POST /app/installations/{id}/access_tokens`, кэш до `expiresAt − 5 мин`; 404/401/403 → `GitHubAccessError('github_access_revoked')`; `getFile` — `GET /repos/{repo}/contents/{path}?ref=` с `Accept: application/vnd.github.raw`; 404 → `null`, 401/403 → `GitHubAccessError`. `verifyWebhook(secret, rawBody: Buffer, signatureHeader): boolean` — HMAC-SHA256, `timingSafeEqual`.
- [ ] Тесты против фейкового сервера: JWT проверяется публичным ключом и имеет верные claims; кэш токена; отозванная установка → `github_access_revoked` с русским текстом из Global Constraints; подпись: верная, неверная, отсутствующая, другой длины.
- [ ] Commit `feat(api): клиент GitHub App и проверка подписи webhook`.

### Task 5: Webhook → прогон

**Files:** `src/routes/github.ts`, `src/runs.ts` (`enqueue`), тесты.
**Interfaces:** `POST /github/webhook` (сырой body для подписи, `addContentTypeParser` с `parseAs: 'buffer'`):
- неверная подпись → 401; нет GitHub-конфига → 503;
- `installation` `created` → `installations` + `repos` по `repositories`; привязка к арендатору: `tenant_id` = арендатор с `account_login` из настроек (V1: `installations.tenant_id` назначает админ-команда `link-installation <installationId> <tenantId>`; до привязки события пишутся, прогоны не создаются, outcome `unlinked`);
- `installation` `deleted`/`suspend` → `deleted_at`/`suspended_at`; `installation_repositories` added/removed → `repos`;
- `push` → если установка привязана, активна и репозиторий известен: `getFile(token, repo, 'greenproof.yml', after)`, затем `vgate.yml`; нет файла → outcome `no_config`, 202; есть → `enqueue` с `deliveryId = X-GitHub-Delivery`; удаление ветки (`deleted: true`) — игнор;
- каждая доставка пишется в `webhook_deliveries` с outcome; повтор той же доставки → 200, outcome `duplicate`, прогон не создаётся (Review Focus 1, 2).
- [ ] Тесты на каждую ветку с фейковым GitHub; два репозитория одной установки получают прогоны по своим push (критерий приёмки).
- [ ] Commit `feat(api): webhook GitHub App создаёт прогоны`.

### Task 6: Очередь с арендой

**Files:** `src/runs.ts` (`claim`, `heartbeat`, `finish`, `requeueExpired`), `src/retention.ts`, тесты.
**Interfaces:** `claim` — `UPDATE runs SET status='running', lease_until=now()+…, attempts=attempts+1 WHERE id = (SELECT id FROM runs WHERE status='queued' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`; `requeueExpired(2)` — `running` с истёкшей арендой: `attempts < 2` → `queued`, иначе `failed`/`worker_lost` (Review Focus 3); `finish` пишет отчёт или ошибку, `finished_at`; `runRetention(db, days)` — `report=null, log=null, status='expired'` у старше `days`.
- [ ] Тесты: два параллельных `claim` не берут один прогон; просроченная аренда возвращается, третья — `worker_lost`; retention не трогает свежие.
- [ ] Commit `feat(api): очередь прогонов с арендой и хранение 30 дней`.

### Task 7: Клон без утечки токена

**Files:** `apps/worker/{package.json,tsconfig*.json}`, `src/clone.ts`, тесты с локальным git-сервером (`git http-backend` через node:http CGI или `git daemon` не подходит — нужен HTTP basic; использовать node:http + `git http-backend` с проверкой заголовка Authorization).
**Interfaces:** `cloneRepo({ repo: string; sha: string; token: string; dest: string; gitBaseUrl?: string }): Promise<{ log: string }>` — `git -c http.extraheader=… clone --no-tags --filter=blob:none <url> dest`, `checkout sha`, `git -c http.extraheader=… submodule update --init --recursive`, `git lfs pull` если есть `.gitattributes` с `filter=lfs` и установлен git-lfs; весь вывод через `mask(…, [token, base64-заголовок])`; ошибка 401/403 подмодуля → `GitHubAccessError('submodule_access_denied')` с путём.
- [ ] Тесты: после клона `grep -r <token>` по `dest` (включая `.git`) пуст; `.git/config` без `extraheader`; сломанный токен → `github_access_revoked`, в тексте ошибки нет токена; подмодуль без доступа → `submodule_access_denied` (Review Focus 5).
- [ ] Commit `feat(worker): клон токеном установки без следов в репозитории`.

### Task 8: Egress-прокси и образ раннера

**Files:** `apps/worker/src/egress/proxy.ts`, `docker/egress.Dockerfile`, `docker/runner.Dockerfile`, правка `packages/engine/src/proxy/proxy.ts` (upstream-прокси из `GREENPROOF_EGRESS_PROXY` через mockttp `proxyConfig`), тесты.
**Interfaces:** `startEgressProxy({ port, allow: string[] }): Promise<{ port; stop() }>` — HTTP CONNECT и абсолютные HTTP-запросы; хост вне списка → 403 и строка в лог «egress запрещён: <host>»; шаблоны `*.npmjs.org`. Список по умолчанию: `registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`, `cdn.playwright.dev`, `playwright.download.prss.microsoft.com`, `objects.githubusercontent.com` + хост `base_url` + хост API + `egress_allow` репозитория.
- `runner.Dockerfile`: `FROM mcr.microsoft.com/playwright:<актуальный тег на момент сборки>`; копирует собранные `packages/engine` и `apps/cli`, `ENTRYPOINT ["greenproof"]`; пользователь не root.
- [ ] Тесты: прокси пускает разрешённый хост, режет остальные (и по CONNECT, и по HTTP); движок с `GREENPROOF_EGRESS_PROXY` ходит к upstream через него; `docker build` обоих образов проходит (тест помечен `docker`, пропускается без демона).
- [ ] Commit `feat(worker): egress-прокси и образ раннера`.

### Task 9: Воркер: прогон в контейнере

**Files:** `apps/worker/src/{docker.ts,execute.ts,main.ts}`, e2e-тест.
**Interfaces:** `executeRun(run: RunRow, deps: { queue; github; secrets; db; config }): Promise<void>`:
1. проверка стенда (как в CLI) до клона → `stand_unavailable`;
2. токен установки → клон во временный каталог (Task 7) → токен отбрасывается;
3. `docker network create --internal gp-<runId>`; egress-контейнер в этой сети и в bridge; раннер только во внутренней;
4. `docker run --rm --network gp-<runId> --cap-drop ALL --security-opt no-new-privileges --cpus 2 --memory 4g --pids-limit 1024 --tmpfs /tmp -v <clone>:/work/src:ro -e GREENPROOF_EGRESS_PROXY=… -e GREENPROOF_SECRET_*=… runner run /work/src --out /work/out --json` — набор копируется из ro-тома в tmpfs внутри контейнера (раннеру нужна запись); отчёт берётся из stdout (`--json`);
5. heartbeat каждые 30 с; жёсткий таймаут — `docker kill`;
6. `finish` с отчётом или ошибкой; удаление сети, контейнеров и каталога клона в `finally`.
- Ошибки — коды из Global Constraints, лог прогона (маскированный) — в `runs.log`.
- [ ] e2e (метка `docker`): фейковый GitHub + локальный git-сервер с `fixtures/suite-node` + демо-приложение на хосте (стенд доступен контейнеру через egress по `host.docker.internal`) → прогон `done`, отчёт проходит `ReportSchema`, токен не встречается в `runs.log`, `runs.report`, логах воркера; после прогона нет контейнеров и сетей `gp-*`.
- [ ] Тест снятой установки: фейковый GitHub отдаёт 404 на токен → `failed`, `github_access_revoked`, текст из Global Constraints.
- [ ] Commit `feat(worker): прогон в изолированном контейнере`.

### Task 10: GitHub Action (модель B) и документация

**Files:** `action.yml`, `docs/07-operations.md`, README.
**Interfaces:** composite action: входы `base-url`, `api-url` (default — публичный адрес сервиса, пока пусто → обязателен), `token` (секрет), `catalog`, `working-directory`; шаги: `actions/setup-node`, `npx --yes @greenproof/cli@<версия>` — пока пакет не опубликован, action ставит CLI из этого репозитория (`npm ci && npm run build` в `$GITHUB_ACTION_PATH`) и запускает `greenproof run --upload`; выход `report-url`.
- `docs/07-operations.md`: переменные окружения API и воркера, как создать GitHub App (права, события `installation`, `installation_repositories`, `push`, URL webhook), админ-команды, модель угроз как реализована, временные решения из этого плана и как их поменять.
- [ ] Тест: `action.yml` валиден (yaml + обязательные поля); скрипт шага запускается локально через `act`-подобную симуляцию не нужен — проверка e2e модели B уже в Task 3.
- [ ] Commit `feat: GitHub Action для модели B и эксплуатационная документация`.

## Не в этом плане

Деплой сервиса и публикация образов/пакета (нужен выбор хостинга и согласие владельца), PR-комментарии и checks, Cypress-фикстура, GitLab/Bitbucket, модель 2, UI кроме страницы отчёта.

## Добавлено по ходу

- **Проверка, что на `base_url` отвечает ожидаемое приложение** (находка соседней сессии, 2026-12-05). Сейчас проверка стенда принимает любой HTTP-ответ: если на порту живёт чужая программа, выходит правдоподобный, но ложный отчёт. Делаем: необязательный блок `app.expect: { path: /api/health, status: 200, contains: "ok" }` в `greenproof.yml`; общая функция `checkStand(cfg)` в движке, её зовут CLI и воркер (Task 9). Без `app.expect` — эвристика: если после baseline у всех тестов пустой `visited` по хосту стенда или все тесты красные, отчёт получает пометку `degraded: stand-suspect` и текст «Похоже, на <url> отвечает не то приложение». Несовпадение `expect` → код `stand_mismatch`, прогон не начинается. Делается отдельной задачей после Task 3, тест — демо-приложение против «чужого» сервера на том же порту.
