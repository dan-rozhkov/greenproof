# 07. Эксплуатация: сервис, воркер, GitHub App, GitHub Action

Документ про то, как запустить и проверить то, что построено в плане
`docs/superpowers/plans/2026-12-05-hosted-github.md`. Деплой на хостинг и
публикация образов и пакета сюда не входят: хостинг ещё не выбран.

## Состав

| Часть | Что делает | Запуск |
|---|---|---|
| API (`apps/api`) | приём отчётов (`POST /v1/reports`), webhook GitHub, очередь прогонов, страница отчёта `/r/<runId>/<shareToken>`, настройки репозиториев | `npm run build && npm start -w @greenproof/api` |
| Воркер (`apps/worker`) | берёт прогон из очереди по HTTP, клонирует репозиторий, запускает раннер в изолированном контейнере, отдаёт отчёт | `npm start -w @greenproof/worker` |
| Egress-прокси | отдельный контейнер на прогон, единственный выход раннера в сеть | поднимает воркер |
| GitHub Action (`action.yml`) | модель B: CLI запускается в CI клиента и сам загружает отчёт | `uses: <owner>/greenproof@<ref>` |

Модель A (hosted): push в репозиторий, на который поставлено GitHub App,
создаёт прогон; воркер выполняет его у нас. Модель B: клиент запускает CLI у
себя с `--upload`. Обе модели кладут отчёт в одну таблицу `runs`
(`source = hosted | agent`).

## Требования

- Node.js 24 или новее (раннер собран на образе с Node 26).
- **PostgreSQL 15 или новее.** Миграция использует `UNIQUE NULLS NOT DISTINCT`;
  на 14 и старше она не применится. В `docker-compose.dev.yml` и в тестах
  закреплён `postgres:16-alpine`.
- Docker на машине воркера. Образы раннера и egress собираются при первом
  запуске; сборке нужна сеть для `npm ci`.
- Миграции применяются автоматически при старте API и команды `admin`.

## Переменные окружения API

| Переменная | Обязательна | По умолчанию | Смысл |
|---|---|---|---|
| `DATABASE_URL` | да | | строка подключения к Postgres |
| `PORT` | нет | `3001` | порт API |
| `PUBLIC_URL` | **да при `NODE_ENV=production`** | | внешний адрес API, от него строятся ссылки на отчёт |
| `NODE_ENV` | нет | | `production` включает проверку `PUBLIC_URL` |
| `GREENPROOF_MASTER_KEY` | для секретов | | ровно 32 байта в base64: `openssl rand -base64 32`. Без него API не принимает секреты репозиториев (`secrets_unavailable`) |
| `GREENPROOF_WORKER_TOKEN` | для воркеров | | не короче 16 символов. Без него маршруты `/v1/worker/*` отвечают 503 |
| `GITHUB_APP_ID` | для модели A | | id GitHub App |
| `GITHUB_PRIVATE_KEY` | для модели A | | приватный ключ App: PEM или base64 от PEM |
| `GITHUB_WEBHOOK_SECRET` | для модели A | | секрет подписи webhook |
| `GITHUB_API_URL` | нет | `https://api.github.com` | для GitHub Enterprise или фейкового сервера в тестах |
| `GREENPROOF_RETENTION_DAYS` | нет | `30` | срок хранения отчётов и логов |

Пустая строка в env считается незаданной. Неверная конфигурация завершает
процесс с понятным текстом.

## Переменные окружения воркера

Источник: `apps/worker/src/config.ts`.

| Переменная | Обязательна | По умолчанию | Смысл |
|---|---|---|---|
| `GREENPROOF_API_URL` | да | | адрес API, http(s) |
| `GREENPROOF_WORKER_TOKEN` | да | | тот же, что у API |
| `GREENPROOF_WORKER_ID` | нет | `<hostname>-<pid>-<rand>` | уникален на процесс; по нему при старте убираются контейнеры и сети от упавшего воркера. Чтобы уборка находила остатки после падения, задайте стабильный id |
| `GREENPROOF_RUNNER_IMAGE` | нет | `greenproof-runner:dev` | образ раннера |
| `GREENPROOF_EGRESS_IMAGE` | нет | `greenproof-egress:dev` | образ egress-прокси |
| `GREENPROOF_BUILD_CONTEXT` | нет | корень репозитория | контекст сборки образов, если их нет локально |
| `GREENPROOF_GIT_BASE_URL` | нет | `https://github.com` | база git-клона |
| `GREENPROOF_RUN_TIMEOUT_SEC` | нет | `1800` | жёсткий таймаут контейнера, код ошибки `timeout` |
| `GREENPROOF_EGRESS_ALLOW_PRIVATE` | нет | пусто | CIDR внутренних адресов, куда egress разрешено ходить (см. модель угроз) |
| `GREENPROOF_HOST_GATEWAY` | нет | выкл. | `1`: добавить egress-контейнеру `host.docker.internal` (на Linux, если стенд на той же машине) |
| `GREENPROOF_DOCKER_BIN` | нет | `docker` | путь к docker |
| `GREENPROOF_WORKER_TMPDIR` | нет | `os.tmpdir()` | каталог клонов и временных файлов |

Постоянные значения: heartbeat раз в 30 с, аренда прогона 120 с, пауза при
пустой очереди 5 с. Первый SIGTERM: воркер дорабатывает текущий прогон и
выходит; второй: убивает контейнер, убирает за собой и выходит без отчёта.

Egress-контейнер получает от воркера: `EGRESS_ALLOW` (список разрешённых
хостов), `EGRESS_TRUSTED` (адрес нашего API, освобождённый от блокировки
внутренних адресов), `EGRESS_ALLOW_PRIVATE` и `PORT` (по умолчанию 3128).

## Как поднять локально

```bash
docker compose -f docker-compose.dev.yml up -d          # Postgres 16
export DATABASE_URL=postgres://greenproof:greenproof@127.0.0.1:5432/greenproof
npm ci && npm run build
npm run admin -w @greenproof/api -- create-tenant "Acme"   # печатает токен API один раз
npm start -w @greenproof/api
```

Токен API имеет вид `gp_<32 hex>`; в БД хранится только SHA-256, повторно
токен не показывается. Потеряли токен: создайте нового арендатора (команды
перевыпуска пока нет).

## Админ-команды

```bash
npm run admin -w @greenproof/api -- create-tenant <name>
npm run admin -w @greenproof/api -- link-installation <installationId> <tenantId>
```

- `create-tenant` создаёт арендатора и печатает его токен API.
- `link-installation` привязывает установку GitHub App к арендатору. До этого
  события такой установки пишутся с исходом `unlinked`, прогоны не создаются.
  Команда привязывает уже известные репозитории установки и сливает их со
  строками, заведёнными вручную через `PUT /v1/repos/...`.

## Настройки репозитория (API арендатора)

Заголовок `Authorization: Bearer gp_...`.

- `PUT /v1/repos/<owner>/<name>` с телом `{ base_url, variables, egress_allow }`:
  поля, не переданные в запросе, не меняются; `base_url: null` сбрасывает адрес.
- `PUT /v1/repos/<owner>/<name>/secrets/<NAME>` с `{ value }`: секрет.
  Воркер инжектирует его как `GREENPROOF_SECRET_<NAME>`; движок маскирует
  значение в отчёте и логах. `DELETE` удаляет.
- `GET /v1/repos/<owner>/<name>`: настройки и имена секретов (значения не
  возвращаются).

Без `base_url` прогон не начинается: код `stand_unavailable`, текст предлагает
модель B. **Прогон идёт против того, что указано в `base_url`, различия между
prod и stage нет: направляйте его на preview-стенд.**

## GitHub App

### Права и события

| Что | Значение |
|---|---|
| Repository permissions | `Contents: Read`, `Metadata: Read`, `Checks: Write`, `Pull requests: Read`, `Deployments: Read` |
| Subscribe to events | `Push`, `Installation`, `Installation repositories`, `Pull request`, `Deployment status` |
| Webhook URL | `<PUBLIC_URL>/github/webhook` |
| Webhook secret | то же значение, что `GITHUB_WEBHOOK_SECRET` |

Устанавливайте App на выбранные репозитории (Only select repositories).
Запись в код не запрашивается. `Checks: Write`, `Pull requests: Read`,
`Deployments: Read` и события `Pull request`, `Deployment status` нужны гейту
на PR (раздел «Гейт на PR» ниже). Без них гейт молчит (в логе и в исходе
доставки `gate_permissions_missing`), а прогоны по push работают как раньше.

**Как обновить права у существующих установок.** Права и события App задаются
в настройках App (Settings → Developer settings → GitHub Apps → ваш App →
Permissions & events): добавьте три права и два события и сохраните. GitHub не
применяет новые права молча: у каждой установки (организации или пользователя)
появится запрос «Review request», пока владелец не нажмёт «Accept new
permissions» на странице установки (`Settings → Applications → Installed
GitHub Apps → greenproof`). До этого `POST /check-runs` отвечает 403, а гейт
пишет `gate_permissions_missing`. После принятия прав повторите доставку
webhook (раздел «Повторная доставка webhook») или сделайте новый push в PR.

### Создание

Вручную: GitHub, Settings, Developer settings, GitHub Apps, New GitHub App;
заполните таблицу выше, сгенерируйте приватный ключ (`.pem`), запишите App ID.

Через manifest flow: отправьте POST-форму на
`https://github.com/settings/apps/new` с параметром `manifest`:

```json
{
  "name": "greenproof",
  "url": "<PUBLIC_URL>",
  "hook_attributes": { "url": "<PUBLIC_URL>/github/webhook" },
  "redirect_url": "<PUBLIC_URL>",
  "public": false,
  "default_permissions": { "contents": "read", "checks": "write", "metadata": "read" },
  "default_events": ["push", "installation", "installation_repositories"]
}
```

GitHub вернёт временный `code`; обмен на ключи:
`POST https://api.github.com/app-manifests/<code>/conversions` (ответ
содержит `id`, `pem`, `webhook_secret`). Эти значения кладите сразу в
хранилище секретов окружения, не в репозиторий.

### Дальше

1. Задайте `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`,
   перезапустите API.
2. Установите App на репозиторий. Событие `installation` создаст запись;
   пока она не привязана, API отвечает 200 с исходом `unlinked`.
3. `admin link-installation <installationId> <tenantId>`.
4. Задайте `base_url` репозитория (см. выше).
5. Сделайте push в ветку, где есть `greenproof.yml` (или `vgate.yml`).
   Push в ветку без конфига прогона не создаёт: событие пишется в лог с причиной.

Удаление и приостановка установки (`deleted`, `suspend`) отмечаются в БД;
прогон по снятой установке завершается кодом `github_access_revoked` и
текстом «Доступ к репозиторию отозван: ... Переустановите приложение».
Недоступный подмодуль даёт `submodule_access_denied` с путём подмодуля.

### Повторная доставка webhook

GitHub сам не повторяет доставки, поэтому это делаем мы. Тело доставки
(`X-GitHub-Delivery`) сохраняется; при временной ошибке (БД, GitHub API) API
отвечает 202, а `reprocessPendingDeliveries` в sweeper (раз в 30 с)
обрабатывает накопившиеся доставки заново. Дубль того же `X-GitHub-Delivery`
второй прогон не создаёт. Payload доставок стирается retention-ом вместе с
отчётами.

## Гейт на PR

Проверка `greenproof / test strength` в PR оценивает только тесты, которые
изменил PR, против его preview-деплоя. Включается блоком `gate` в
`greenproof.yml`; без блока всё работает как раньше.

```yaml
gate:
  stand: deployment          # deployment | base_url
  environment: /preview/i    # необязательно: фильтр по имени окружения деплоя
  wait_minutes: 30           # сколько ждать деплой
  fail_on: [harmful, catches_nothing]   # вердикты, дающие failure
  min_strength: null         # необязательно: 0..1 на каждый новый тест
  stand_auth:                # необязательно: защищённый preview
    header: x-vercel-protection-bypass
    secret: vercel-bypass    # секрет репозитория (PUT /v1/repos/.../secrets)
```

- **Политика читается из базового коммита PR**: автор PR не может ослабить гейт
  в том же PR. Нет блока в базе, но он есть в head — гейт для этого PR не
  включается (заработает после мержа). Остальное (`run`, `app`) берётся из head.
- **Ход проверки.** `pull_request` (`opened`, `synchronize`, `reopened`,
  `ready_for_review`) создаёт check run и ожидание; `deployment_status` со
  `state: success` для head-коммита (окружение подходит под `environment`)
  ставит прогон с `base_url = environment_url`. С `stand: base_url` прогон
  ставится сразу, стенд — `base_url` репозитория. Новый коммит в PR отменяет
  прежние проверки («устарело: есть новый коммит»); нет деплоя за
  `wait_minutes` — `neutral`.
- **Что не вина автора PR — `neutral` с причиной**: нет деплоя, стенд не
  отвечает, бюджет, инфраструктурный сбой прогона, не сопоставились тесты, PR
  из форка (не запускается в контейнере), слишком большой PR (≥ 3000 файлов).
  Исключение: при `partial` подтверждённое нарушение — `failure`.
- **Решают только новые тесты**: заголовок после последнего `›` не встречается
  в тексте того же файла в базе. Старые тесты показаны в сводке с пометкой
  «был до PR».
- **Ссылка на отчёт** (`details_url`) ставится только для приватных
  репозиториев; в публичном остаётся сводка в проверке.
- **Push-прогоны** при включённом гейте создаются только для ветки по умолчанию
  (исход `gate_pr_only` для остальных веток).

**Защищённый preview (`stand_auth`).** У Vercel защита preview включена по
умолчанию. Задайте секрет репозитория (например `vercel-bypass`, значение —
Protection Bypass for Automation) и `gate.stand_auth`: заголовок добавляется ко
всем запросам к хостам приложения (зонд и прокси движка; при нескольких адресах — `app.origins` или loopback — на каждый из них). На сторонние хосты и в
редиректы на другой хост он не уходит; значение маскируется как любой секрет и
не попадает в отчёт, сводку проверки и журнал. Если стенд отвечает страницей
входа, проверка получает `neutral` с подсказкой про `stand_auth`.

**Без App (модель B).** `greenproof run --gate --base-ref origin/main` в CI
клиента считает то же решение: файлы PR берутся из
`git diff --name-only <ref>...HEAD`, тексты базы — из `git show <ref>:<path>`,
политика — из конфига базы (нет блока — из head, нет нигде — умолчания). Код
выхода `5` — `failure`; `neutral` и `success` — `0`. Вместо `--base-ref`
можно задать `--target-files <файлы>`: базы нет, все тесты этих файлов
считаются новыми. Action: `gate: true` (нужен `actions/checkout` с
`fetch-depth: 0`), база — вход `base-ref` или `origin/$GITHUB_BASE_REF`.

```yaml
on: pull_request
jobs:
  greenproof:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: <owner>/greenproof@<ref>
        with:
          gate: 'true'
          base-url: https://<preview>
          api-url: https://<адрес сервиса>
          token: ${{ secrets.GREENPROOF_TOKEN }}
```

Коды выхода CLI: `0` успех, `1` внутренняя ошибка, `2` конфигурация или стенд,
`3` выгрузка отчёта, `4` законы ждут проверки, `5` гейт: `failure`,
`130`/`143` сигналы.

## Проверка локально через туннель

Чтобы GitHub дошёл до API на вашей машине, без деплоя:

```bash
cloudflared tunnel --url http://localhost:3001
```

Команда печатает адрес вида `https://<random>.trycloudflare.com`. Задайте его
как `PUBLIC_URL` и укажите `<адрес>/github/webhook` в настройках App (адрес
меняется при каждом запуске туннеля: обновляйте его в App). Воркер ходит к API
по локальному `GREENPROOF_API_URL=http://127.0.0.1:3001`. Если стенд поднят на
этой же машине, воркеру нужны `GREENPROOF_HOST_GATEWAY=1` (Linux) и
`GREENPROOF_EGRESS_ALLOW_PRIVATE` с подсетью, в которую резолвится
`host.docker.internal`. Доставки и их повтор видны в настройках App, вкладка
Advanced.

Проверено вручную на реальном GitHub: установка App, `link-installation`,
push, чтение `greenproof.yml` по токену установки, прогон в контейнере с
итоговым статусом `done` за около минуты.

## Модель B: GitHub Action

```yaml
# .github/workflows/greenproof.yml у клиента
on: { push: { branches: [main] } }
jobs:
  greenproof:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # ... поднимите preview-стенд ...
      - id: gp
        uses: <owner>/greenproof@<ref>
        with:
          base-url: http://127.0.0.1:3000
          api-url: https://<адрес сервиса>
          token: ${{ secrets.GREENPROOF_TOKEN }}
      - run: echo "Отчёт ${{ steps.gp.outputs.report-url }}"
```

Входы: `base-url`, `api-url`, `token` (обязательны), `catalog` (YAML со своим
списком поломок), `working-directory` (каталог с `greenproof.yml`), `out`
(каталог отчёта внутри рабочего каталога job, по умолчанию `greenproof-report`),
`gate` и `base-ref` (режим гейта, см. «Гейт на PR»).
Выходы: `report-url` и `report-dir`. Токен берите только из `secrets.*`; он
маскируется (`::add-mask::`) и передаётся CLI только через переменную
окружения `GREENPROOF_TOKEN`.

Отчёт лежит в каталоге в рабочей копии, поэтому его можно сохранить как
артефакт job:

```yaml
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: greenproof-report
          path: ${{ steps.gp.outputs.report-dir }}
```

**Ссылка на отчёт.** Любой, у кого есть ссылка `/r/<runId>/<shareToken>`,
видит отчёт без входа. Ссылку печатает сам CLI («Ссылка на отчёт: ...») и
отдаёт выход `report-url`, поэтому в публичном репозитории она видна всем в
логах job. Для приватных отчётов запускайте action только в приватных
репозиториях.

**Node.** Action не меняет Node клиента и не пишет в `PATH` и `GITHUB_PATH`.
Если в `PATH` есть Node 24 или новее, используется он; иначе action
скачивает Node 24 (с проверкой SHA-256) в `$RUNNER_TEMP/greenproof-node` и
вызывает его по абсолютному пути. Автоустановка есть для Linux и macOS
(x64, arm64).

Пакет `@greenproof/cli` не опубликован, а репозиторий приватный, поэтому
action собирает CLI из своего каталога (`npm ci` для воркспейсов engine и
cli и `tsc -b` в `$GITHUB_ACTION_PATH`) и запускает `greenproof run
--upload`. Это добавляет к job около минуты. После публикации пакета шаг
сборки заменяется на `npx --yes @greenproof/cli@<версия>`.

`report-url` берётся из строки CLI «Ссылка на отчёт: <url>». Код выхода CLI
сохраняется: `3` означает, что отчёт построен, но не загружен (он остаётся в
`report-dir`).

Упаковка: оба пакета (`@greenproof/cli`, `@greenproof/engine`) собираются в
`dist` и имеют поле `files` (`bin` и `dist` у cli, `dist` у engine), но пока
помечены `"private": true`, и `npm publish` заблокирован. Перед публикацией
уберите `private`. Тест `apps/cli/test/packaging.test.ts` проверяет, что в
tarball-ах нет `test/` и `src/`, а установка из них даёт рабочий
`greenproof --help` (без доступа к реестру npm этот шаг пропускается).

## Модель угроз: как реализовано

Код клиента и его тесты считаются недоверенными.

**Токен установки GitHub.** Живёт только на время прогона. Его выдаёт API по
запросу воркера (`POST /v1/worker/runs/:id/token`, `Cache-Control: no-store`,
только для текущей попытки). Клонирует воркер на хосте:
`git -c http.extraheader="AUTHORIZATION: basic <base64(x-access-token:TOKEN)>"`;
токена нет ни в URL, ни в `.git/config`. В контейнер монтируется каталог
клона только на чтение, токен туда не попадает. Вывод клона и весь журнал
маскируются (токен и значения секретов от 4 символов) до обрезки, в БД лог
попадает уже замаскированным.

**Токены API.** `gp_<32 hex>`, в БД SHA-256, показываются один раз. Токен
воркера отдельный (`GREENPROOF_WORKER_TOKEN`), с `/v1/worker/*` работает
только он. Heartbeat и finish требуют номер попытки: воркер, у которого
аренду перехватили, не может записать результат.

**Секреты.** AES-256-GCM в Postgres, ключ `GREENPROOF_MASTER_KEY`, интерфейс
`SecretStore`. Раннер получает их как `GREENPROOF_SECRET_*` (значения с
переводом строки идут не через argv), движок маскирует их в отчёте.

**Контейнер раннера.** Без доступа к хосту: нет `docker.sock`, не
privileged, `--cap-drop ALL`, `--security-opt no-new-privileges`, не root
(`pwuser`), лимиты `--cpus 2 --memory 4g --pids-limit 1024`, `/tmp` в tmpfs,
постоянного диска нет. Отдельная сеть `--internal` на прогон
(`gp-<runId>-a<попытка>`); выход наружу только через egress-контейнер.
Жёсткий таймаут `GREENPROOF_RUN_TIMEOUT_SEC`, затем `docker kill`. После
прогона контейнеры и сети удаляются; при старте воркер убирает остатки
своего id.

**Egress.** Раннер ходит только через прокси со списком хостов: стенд
(`base_url`), наш API, реестры пакетов (`registry.npmjs.org`,
`registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`), CDN браузеров
Playwright (`cdn.playwright.dev`, `playwright.download.prss.microsoft.com`) и
`objects.githubusercontent.com`. Клиент добавляет хосты через `egress.allow`
репозитория: без IP-адресов, `*.` только в начале и не над общим суффиксом
вроде `*.com`. Запись без порта открывает 80 и 443, `host:port` открывает
один порт. Отказ: ответ 403 с заголовком `x-greenproof-egress: denied` и
строка в логе.

**Внутренние адреса.** Прокси сам резолвит DNS и отказывает, если хост
указывает на внутренний адрес (loopback, RFC1918, ULA, link-local, CGNAT,
метаданные облака, зарезервированные диапазоны, IPv4 внутри IPv6), и
соединяется с уже проверенным IP (защита от DNS-rebinding). Исключение:
адрес нашего API (`EGRESS_TRUSTED`). Стенд на приватной сети, в том числе на
машине воркера, разрешает только оператор:
`GREENPROOF_EGRESS_ALLOW_PRIVATE=10.0.0.0/8,172.17.0.0/16`.

**Отчёты.** Загруженный отчёт проходит `ReportSchema`; больше 20 МБ даёт 413,
невалидный 400, ничего не сохраняется. Страница `/r/<runId>/<shareToken>`
отдаётся с `Content-Security-Policy: default-src 'none'; style-src
'unsafe-inline'`; `shareToken` это 32 байта base64url.

**Проверка стенда.** Если на порту `base_url` отвечает чужая программа,
отчёт получился бы правдоподобным, но ложным. В `greenproof.yml` можно задать
`app.expect: { path: /api/health, status: 200, contains: "ok" }`. Общая
функция `checkStand` в движке вызывается и CLI, и воркером (через CLI в
контейнере): несовпадение даёт код `stand_mismatch` с описанием того, что
ответил стенд, и прогон не начинается. Без `app.expect` проверяется только
достижимость; если после baseline у всех тестов пустой `visited` по хосту
стенда или все тесты красные, отчёт получает пометку
`degraded: stand-suspect` («Похоже, на <url> отвечает не то приложение»), а
лог прогона предупреждение.

**Потеря воркера.** Прогон берётся в аренду (`lease_until`); просроченный
возвращается в очередь, захватывается не больше двух раз, затем получает
`failed` с кодом `worker_lost`.

**Что не закрыто.** Клиентский набор может напечатать в лог данные, которых
нет среди секретов: лог маскирует только известные значения. `base_url` с
логином и паролем виден в `ps` внутри контейнера. Клон монтируется вместе с
каталогом `.git` (токена там нет, но есть URL remote). Права каталога клона
для не-root пользователя контейнера на Linux не прогонялись (проверено на
Docker Desktop, macOS). Проверка «на стенде нужное приложение» описана ниже и зависит от того, что
клиент задаст `app.expect`; без него остаётся только эвристика.

## Временные решения и как их поменять

Открытые вопросы спеки закрыты обратимыми умолчаниями.

| Решение | Сейчас | Как поменять |
|---|---|---|
| Секреты | AES-256-GCM в Postgres, мастер-ключ в `GREENPROOF_MASTER_KEY`, за интерфейсом `SecretStore` (`apps/api/src/secrets.ts`) | написать реализацию `SecretStore` для Vault или KMS и передать в `buildServer`; существующие секреты перенести (расшифровать старым ключом, записать в новое хранилище). Смена мастер-ключа без перешифровки делает старые секреты нечитаемыми: прогон завершится `secrets_unavailable` |
| Срок хранения | 30 дней, затем отчёт и лог стираются, строка прогона остаётся со статусом `expired` | `GREENPROOF_RETENTION_DAYS` |
| Prod и stage | не различаем: прогон идёт против `base_url` | добавить признак окружения в настройки репозитория; до этого предупреждение живёт в документации |
| Egress | константа `DEFAULT_EGRESS_ALLOW` в `apps/worker/src/egress/proxy.ts` плюс `egress.allow` репозитория | правка константы или настроек репозитория |
| Модель 2 (стенд поднимаем мы) | нет | вне этого плана |
| Таймаут прогона | `GREENPROOF_RUN_TIMEOUT_SEC` = 1800 вместо формулы `timeout_minutes × 3 + 10` | env воркера |
| Миграция `001_init.sql` | правилась на месте, пока схема нигде не применялась | БД, созданную старой версией, пересоздать |
