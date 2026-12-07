# greenproof

**Status: frozen on 2026-12-07.** The bug-hunting mode did not find real bugs without hints on the e2e-bench measurement (the code reader alone suspected the real bug in 1 of 8 cases). Results, reasons and the one untested idea are in `docs/10-freeze.md`.

**Статус: работают движок, CLI, законы области, гейт PR и локальный режим (`docs/08-local.md`); хостед-сервис и публикация в npm — в планах.**

Сервис, который берёт любой e2e-набор — чей угодно, на любом фреймворке — и
выдаёт **отчёт о доверии**: что эти тесты на самом деле доказывают, чего не
доказывают и где баги, для которых тестов нет.

Сервис **не пишет тесты** и **не заменяет раннер**. Он измеряет то, что уже
есть.

## Важно: это не «сервис мутационного тестирования»

Мутация — самый громкий, но и самый дорогой из сигналов, и продавать от него
нельзя: клиенту нужно не «mutation score», а ответ на вопрос «могу я верить
своему набору». Поэтому продукт — не одна метрика, а **шесть независимых
сигналов**, которые собираются в профиль. Дешёвые идут первыми, дорогие —
по запросу.

| # | Сигнал | Вопрос | Цена |
|---|---|---|---|
| 1 | Стабильность (pass^k) | пройдёт ли 10 раз подряд | низкая |
| 2 | Качество утверждений | проверяет ли тест что-то, кроме самого себя | низкая |
| 3 | Адресность (diff → тесты) | покрыт ли тем, что изменилось | низкая |
| 4 | Полнота по законам | какие требования не проверяет никто | средняя |
| 5 | Чувствительность (поломки) | упадёт ли тест, если сломать фичу | высокая |
| 6 | Экономика и детерминизм | сколько стоит доверие в минутах и токенах | низкая |

Плюс отдельный режим **«Исследование»** — поиск багов, для которых теста нет
(оракулы и сгенерированные истории). Это про приложение, а не про набор.

Подробно каждый сигнал — в `docs/03-signals.md`.

## Почему не внутри Qure

Потому что moat «мы пишем тесты в стиле вашей команды» больше не существует:
агенты пишут сносные тесты бесплатно, в любом редакторе и любом фреймворке.
Строить новый продукт на этом фундаменте — значит наследовать слабость.

Отсюда разворот: если писать тесты может кто угодно, платят за
**доказательство, что тесты что-то доказывают**. Это не фича внутри
инструмента авторинга, а отдельный слой поверх Playwright, Cypress, `e2e`,
WebdriverIO — включая наборы, написанные руками пять лет назад.

## Что важно знать до чтения

- **TanStack Oracles — 3 дня от роду.** Репозиторий создан 2026-11-02, npm
  `@tanstack/oracles` версии **0.0.1**, 99 звёзд, релиз-пост 2026-12-03.
  Источник метода, не зависимость.
- **e2e — зрелее, но не 1.0.** 14 796 звёзд, npm `e2e@0.26.1` + nightly,
  Apache-2.0. Их платформа TesterArmy закрывается 15.01.2027.
- **«Vercel e2e-фреймворк» — такой штуки нет.** Есть гайд «Playwright в Vercel
  CI», доктрина про agentic testing pyramid, внутренний набор в `vercel/eve`,
  и интеграция чужого `e2e` с Vercel previews.
- **E2E-мутация существует только в академии**: Mutta (Software Quality
  Journal, 2024) мутирует код и переразворачивает приложение — 15 тыс. мутантов
  и 87 тыс. прогонов на кейс. Техника доказана, продукта нет.

## Документы

| Файл | Про что |
|---|---|
| `docs/01-what-they-are.md` | механика Oracles и e2e, что берём, что нет |
| `docs/02-concept.md` | три входа: Аудит, Гейт, Исследование; что видит человек |
| `docs/03-signals.md` | шесть сигналов: формулы, каталог поломок, пороги, где врёт |
| `docs/04-product.md` | покупатель, moat, соседи по каждому сигналу, цена, GTM |
| `docs/05-build-and-risks.md` | архитектура, порядок работ, риски, решения |
| `docs/06-spec.md` | спека на разработку V1: что строить, контракты, критерии приёмки |
| `docs/07-operations.md` | эксплуатация: env, GitHub App, воркер, GitHub Action, модель угроз |
| `docs/08-local.md` | локальный режим: init, check, run против localhost |
| `captured/` | дампы страниц с датой и URL |

## Ядро в одну строку

> Зелёный тест — это утверждение, а не доказательство. Мы продаём разницу
> между ними: профиль доверия к набору из шести независимых сигналов.

## Запуск локально

```bash
npm install
npm run build
npm run greenproof -- run fixtures/suite-playwright --base-url http://127.0.0.1:3000
```

Стенд должен быть уже запущен: перед стартом CLI делает `GET` на `base_url`
и при отсутствии ответа завершается с кодом 2. Полезные флаги: `--out <dir>`
(по умолчанию `greenproof-report`), `--mode base_url|system|both`,
`--catalog <file.yml>` (свой список поломок вместо `corruptions` из конфига),
`--json` (JSON в stdout), `--keep-work`. Порт прокси можно задать через
`GREENPROOF_PROXY_PORT`.

Стенд по HTTPS с самоподписанным или внутренним сертификатом: `--insecure-tls`
(или `app.insecure_tls: true` в `greenproof.yml`) отключает проверку сертификата
стенда и в зондировании, и в прокси. По Ctrl-C (SIGINT) и SIGTERM greenproof
убивает запущенные команды набора, удаляет рабочий каталог и выходит с кодом 130 и 143. Исключение — интерактивный локальный прогон (терминал или loopback `base_url`): первый Ctrl-C дожидается текущей проверки, пишет частичный отчёт и выходит с 130; второй убивает команды без отчёта; третий выходит сразу. Полная таблица кодов выхода — в `docs/08-local.md`.

Отчёт: `greenproof-report/index.html` и `greenproof-report/report.json`.
Перерисовать HTML из JSON: `npm run greenproof -- report greenproof-report/report.json --out <dir>`.

Коды выхода: `0` — отчёт создан (в том числе с «чувствительность недоступна»);
`2` — ошибка конфигурации или стенд недоступен; `3` — отчёт построен, но не
загружен (`--upload`); `1` — внутренняя ошибка.

## Законы области

`greenproof explore <область>` предлагает «законы» области приложения, даёт их
принять и строит карту: какие законы ловят тесты набора (`--laws-only`).
Без этого флага после принятых законов команда пишет оракул области, гоняет
истории по приложению и ищет баги; см. раздел «Оракул» ниже.

Один раз на машине нужен браузер для обхода: `npx playwright install chromium`
(если его нет, команда завершится с кодом 2 и этой подсказкой).

```yaml
# greenproof.yml
explore:
  areas:
    dashboard:
      entry: /dashboard            # обязательно; hints и source — по желанию
  login:                           # либо form: { url, user, password }
    storage_state_command: node scripts/login-state.mjs
    storage_state: playwright/.auth/user.json
  budget: { model_usd: 5, model_tokens: 300000 }
  model:                           # см. «Модель» ниже
    base_url: https://openrouter.ai/api/v1
    id: deepseek/deepseek-v4.1-flash
```

```bash
npm run greenproof -- explore dashboard fixtures/suite-playwright --base-url http://127.0.0.1:3000
```

Флаги: `--out <dir>` (по умолчанию `greenproof-report`), `--base-url`,
`--insecure-tls`, `--laws-only`, `--replay`, `--fail-on new|any`, `--json` (в stdout только JSON отчёта; приглашения и сообщения идут в stderr).

**Модель.** Подходит любой провайдер с OpenAI-совместимым API (`/chat/completions`).
Модели по умолчанию нет: без `explore.model.id` и `explore.model.base_url`
(или `GREENPROOF_LLM_MODEL` и `GREENPROOF_LLM_BASE_URL`) генерация черновика
завершается кодом 2. Если принятые законы уже есть, модель не нужна.
Поля `explore.model`:

| Поле | Смысл |
|---|---|
| `base_url` | адрес API, по умолчанию `GREENPROOF_LLM_BASE_URL` |
| `id` | идентификатор модели, по умолчанию `GREENPROOF_LLM_MODEL` |
| `api_key_env` | имя переменной с ключом, по умолчанию `GREENPROOF_LLM_API_KEY` |
| `structured` | `json_schema` (по умолчанию), `json_object` или `prompt` — как просить JSON; по умолчанию `GREENPROOF_LLM_STRUCTURED` |
| `reasoning_effort` | `low`, `medium`, `high` — если модель поддерживает; по умолчанию `GREENPROOF_LLM_REASONING_EFFORT` |
| `max_output_tokens` | максимум токенов ответа для всех вызовов; по умолчанию `GREENPROOF_LLM_MAX_OUTPUT_TOKENS` |
| `price` | `{ input, output }`, $ за 1M токенов; нужен, чтобы считать расходы в $ |
| `headers` | дополнительные HTTP-заголовки |

Лимит ответа: законы просят 16000 токенов, оракул и истории — 48000 (модели с рассуждениями
тратят много на мысли). Если провайдер отклоняет такой запрос (400, например у gpt-4o предел 16384),
задайте `max_output_tokens` (или `GREENPROOF_LLM_MAX_OUTPUT_TOKENS`): он заменяет оба значения для всех вызовов.

Бюджет: `budget.model_usd` ($5) действует, когда стоимость известна (задан `price`
или провайдер её сообщает); `budget.model_tokens` (300000) — лимит токенов всегда.
Исчерпан бюджет — отчёт получает `partial: true`, файл законов не меняется.

### Code reader (`explore.code`)

Before the walk, `explore` starts a read-only code reader in the background (an agent on
`@earendil-works/pi-agent-core` with ls, find, grep and read over the repository). It returns
cited facts from the app's tests, docs, schemas and translations, and suspicions (an input and
the expected visible output); the relations call uses the facts, round-2 goals reproduce the
suspicions. The live app still decides what is a bug.

```yaml
explore:
  code:
    reader: agent        # agent | off (default agent)
    max_minutes: 8       # time limit of the reader
    max_tool_calls: 250  # tool-call limit
    wait_seconds: 240    # how long the relations call waits for the reader
    max_usd: 0.30        # the reader's own USD cap
    max_tokens: 5000000  # the reader's own token cap (input, cache and output)
```

The reader's USD joins the shared spend (`budget.model_usd`); its tokens never count toward
`budget.model_tokens`. `GREENPROOF_CODE_MODEL` (optional) sets a separate model id for the
reader; base URL and key are those of the area model. `--replay` and cassettes
(`GREENPROOF_MODEL_MODE=replay` or `record`) never run it. The packages
`@earendil-works/pi-agent-core` and `@earendil-works/pi-ai` are optional (without them the reader
is off); they pull in the model providers' SDKs.

OpenRouter:

```yaml
explore:
  model:
    base_url: https://openrouter.ai/api/v1
    id: deepseek/deepseek-v4.1-flash
    api_key_env: OPENROUTER_API_KEY
    headers: { HTTP-Referer: https://example.com, X-Title: greenproof }
```

Локальная Ollama:

```yaml
explore:
  model:
    base_url: http://127.0.0.1:11434/v1
    id: qwen3:32b
    structured: json_object
    api_key_env: OLLAMA_API_KEY   # любое непустое значение, Ollama ключ не проверяет
```

**Как принять закон.** Первый запуск обходит область, зовёт модель и пишет
черновик в `greenproof/laws/<область>.yml` (рядом с `greenproof.yml`), все
законы со `status: draft`. Откройте файл, поправьте текст, удалите лишнее,
поставьте `status: accepted` (или `rejected`, чтобы закон не предлагался снова)
и запустите команду ещё раз. В терминале (stdin и stderr — TTY) команда сама
ждёт Enter после правки, если черновик только что написан или принятых законов
нет. Без TTY (CI) она сохраняет черновик и выходит с кодом 4.
Принятые и отклонённые законы агент не меняет. Повторный запуск с принятыми
законами не вызывает модель и не требует ключа. В карту идут только принятые
законы, оставшиеся черновики пропускаются.

**Карта.** Для каждого `observes.net` принятого закона строятся поломки
(значение `null` и сдвиг значения), набор прогоняется с ними. Статусы:
`пойман` — тест упал на поломке закона; `пойман случайно` — упал, но без
признаков проверки; `тронут, не пойман` — тесты ходят к эндпоинтам закона, но
поломку не заметили; `тронут, проверить нельзя без оракула` — поломку
построить нельзя; `дыра` — ни один тест не ходит к эндпоинтам закона;
`неизвестно` — чувствительность недоступна; `не определено` — прогон неполный.
Отчёт: `greenproof-report/explore/<область>/index.html` и `report.json`.

**Коды выхода:** `0` — отчёт создан (в том числе частичный при исчерпанном
бюджете модели); `1` — внутренняя ошибка, отказ или невалидный ответ модели
(файл законов не меняется); `2` — конфиг, нет области, стенд, вход, браузер,
сломанный файл законов, модель не настроена или нет ключа; `4` — законы ждут
проверки, принятых нет; `5` — только с `--fail-on`, есть баги; `130`/`143` — Ctrl-C/SIGTERM.

**Что уходит в модель.** При генерации черновика, оракула и историй: файлы тестов,
`hints`, `openapi`, файлы из `areas.<x>.source`, снимки экрана (ariaSnapshot) и
JSON-ответы обхода, уже принятые и отклонённые тексты законов. **Не уходят:**
значения `secret:*` и `GREENPROOF_SECRET_*` (в любой форме: сырой, URL- и
base64-кодированный), данные входа и `storageState`, cookies, файлы `.auth/`,
`.env*`, `*.pem`, `*.key`, значения полей JSON с ключами вроде
`pass|token|secret|auth|cookie|session|api-key` (заменяются на `***`).
Проверка на живой модели вручную: `OPENROUTER_API_KEY=... npm run accept:live`
(поднимает демо, пишет черновик по копии набора, печатает законы и сводку; модель
перекрывается `GREENPROOF_LLM_*`, кассета — `GREENPROOF_MODEL_CASSETTE`).

## Запуск в CI клиента (GitHub Action)

```yaml
- id: gp
  uses: <owner>/greenproof@<ref>
  with:
    base-url: http://127.0.0.1:3000     # preview-стенд, не прод
    api-url: https://<адрес сервиса>
    token: ${{ secrets.GREENPROOF_TOKEN }}
- run: echo "${{ steps.gp.outputs.report-url }}"
```

Гейт на PR: `greenproof run --gate --base-ref origin/main` (или `gate: true` в action)
оценивает только тесты, изменённые PR; код выхода `5` — новые тесты ничего не ловят
(`neutral` и `success` — `0`). Хостед-вариант — проверка `greenproof / test strength` в PR.

Env сервиса и воркера, создание GitHub App, админ-команды и модель угроз:
`docs/07-operations.md`.

## Оракул

**Только тестовый стенд.** Проигрыватель нажимает кнопки и вводит данные в живое
приложение. Не запускайте на проде. Шаги из `explore.forbid` и встроенный список
(«удалить аккаунт», платёжные домены) не исполняются; добавьте `explore.reset`,
чтобы стенд сбрасывался перед каждой историей (без него отчёт получает пометку
`no-reset`: истории могли влиять друг на друга).

```bash
greenproof explore cart --base-url https://preview.example.com        # законы -> оракул -> истории -> баги
greenproof explore cart --replay --fail-on new                        # CI: без модели и ключа
```

Что происходит без `--laws-only`: модель пишет оракул области (программа-модель на
TypeScript; исполняется только в дочернем процессе `node --permission` без единого
`--allow-*` (модель разрешений Node запрещает файлы, сеть, дочерние процессы, воркеры
и аддоны), с пустым окружением (секреты не видны), временным cwd, жёстким таймаутом с
убийством процесса и `vm`-контекстом без объектов хоста, без `eval` и `import()`;
1 с на вызов; нужен Node с `--permission` (24+). Граница — процесс и разрешения Node,
не `vm`. Не гарантируется: защита от нагрузки на процессор и память в пределах таймаута,
ограничения сигналов дочернего процесса задаются обнулением `process.kill`, а не ОС), оракул проверяется на порче наблюдений, модель предлагает истории
(шаги по ролям и именам элементов), проигрыватель исполняет их через прокси движка,
оракул сверяет каждый шаг. Вердикт «баг» выносит код, не модель: расхождение должно
повториться 2 раза из 2 с чистого стенда (`reset`), по закону со «зрячим» оракулом
(оракул, берущий ожидание из того же ответа сервера, не замечает согласованной порчи
и считается слепым: его находки не показываются). Для бага говорится, поймал бы его
набор клиента: «ловит тестом X», «не ловит» или «проверить нельзя» (например, баг
виден только на экране, не в сети).

Файлы в репозитории клиента (рядом с `greenproof.yml`):

| Файл | Что это |
|---|---|
| `greenproof/laws/<область>.yml` | законы; принимает человек |
| `greenproof/oracles/<область>.ts` | оракул; пишет модель, правку видно диффом |
| `greenproof/stories/<область>/<id>.json` | корпус историй (до `budget.stories`, остаются те, что покрывают больше законов) |
| `greenproof/findings/<область>.yml` | находки первого прогона |

Статусы находки: `new` — новая, проверьте; `confirmed` — подтверждена вами;
`false_alarm` — ложная тревога (поставьте и одну строку `reason`): в `--replay`
больше не показывается, а следующий `explore` отдаёт причину модели и правит оракул;
`fixed` — расхождения больше нет (проставляет `--replay`). Ручные `status` и `reason`
повторный запуск не затирает.

`--replay` берёт сохранённый оракул и весь корпус историй, модель и ключ не нужны,
нужен только стенд. Итог по находкам: известные, починенные (`fixed`), регрессии (нет в
файле). Два прогона подряд дают одинаковый JSON без времён. `--fail-on new` завершает
команду кодом `5`, если в основном списке есть находки `new` или `confirmed`;
`--fail-on any` — любые, кроме `false_alarm` и `fixed`. Без флага баги кода выхода не меняют.

Отчёт: `greenproof-report/explore/<область>/oracle.html` и `oracle-report.json`.
Исчерпан бюджет (`budget.stories`, `browser_minutes`, `model_tokens`, `model_usd`) —
отчёт частичный (`partial: true`), а не обрыв. Проверка на живой модели вручную:
`OPENROUTER_API_KEY=... npm run accept:live` (в конце три прогона по демо-корзине с тремя
посеянными багами; печатает токены, стоимость, найденные и подозрительные находки).
Модель по умолчанию — `deepseek/deepseek-v4.1-flash` (перекрывается `GREENPROOF_LLM_MODEL`); правила корзины
передаются в `hints` области (`GREENPROOF_ACCEPT_HINTS=0` — без них). Приёмка проходит, если каждый
баг найден хотя бы в одном из трёх прогонов и ложных кандидатов не больше одного на прогон.
`GREENPROOF_ACCEPT_KEEP=1` оставляет каталоги прогонов для разбора.
