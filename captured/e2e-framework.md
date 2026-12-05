# e2e (e2e-inc) — дамп 2026-12-05

## Метаданные
- Сайт/доки: https://e2e.com , https://e2e.com/docs
- Репозиторий: github.com/e2e-inc/e2e — **14 796 звёзд, создан 2026-07-22, 1 722 коммита**
- npm `e2e` — **latest 0.26.1**, nightly `0.27.0-nightly-20261205030542`
- Лицензия Apache-2.0. Запуск: `npx e2e init`, требует Node 24.8+ (или 22.22.3+)
- Автор: Oskar Kwasniewski, TesterArmy (YC P26). Платформа TesterArmy
  закрывается **15.01.2027**, команда перешла на e2e.

## Три вида шагов

| Шаг | API | Модель? |
|---|---|---|
| Goal | `agent.act('...')` | да, пока не сыграно из кэша |
| Assertion | `agent.assert`, `agent.waitFor`, `agent.extract` | **всегда да** |
| Locator | `screen.getByRole(...)`, `expect(...)` | нет |

Движки: web — Playwright (Chromium/Firefox/WebKit), mobile — `agent-device`
(iOS-симулятор, Android-эмулятор). Модели: AI Gateway, OpenRouter, локальный
сервер, подписки ChatGPT / GitHub Copilot / SuperGrok. Секреты подставляются по
имени и вырезаются из входа модели.

## Replay-кэш (ключевая механика)

- Запись `agent.act` сохраняется, если **после** шага прошла настоящая проверка:
  `expect(locator)`, `agent.assert`, `waitFor`, `toHaveURL`.
  Не считается проверкой: `expect(value).toBe(...)`, `expect.poll`,
  `agent.extract`, ещё один `act`.
- Итог прогона: `Cache  4 replayed · 1 handed off · 1 missed · 1 not saved`.
- `step.cache.write`: `saved` / `kept` / `unconfirmed` / `evicted` /
  `no-change` / `not-written`.
- Мисс происходит при: переименовании теста, `describe`, таргета, файла; смене
  текста инструкции или обычного параметра; смене агента/контекста; смене
  движка, `projectId`, `app.identity`. Смена модели и апгрейд движка кэш **не**
  инвалидируют.
- Динамические значения — через `unique()`; для preview-URL, меняющихся каждый
  деплой, — `app.identity`.
- CI по умолчанию `read-only`. `--strict-cache`: шаг либо играется, либо падает
  `REPLAY_STALE` / `REPLAY_MISSING`, модель не вызывается. Тест, состоящий
  только из `agent.act` + `expect`, в CI не требует ключа модели.

## CI под Vercel

Из https://e2e.com/examples/vercel-previews: GitHub Action на
`vercel.deployment.ready`, ставит pending status `e2e - preview`, гоняет
`npx e2e run --reporter list,junit` с `APP_URL`, постит один комментарий в PR
через `@e2e-dev/github`, грузит `.e2e/report.json`, `.e2e/junit.xml`,
`.e2e/results`, ставит commit status.

## Vercel сам

- https://vercel.com/docs/ci/guides/end-to-end-tests — гайд «Playwright в Vercel
  CI»: `turbo.json` → `e2e:ci`, `ci:oidc:deployments`, `ci:cpus:8`,
  официальный образ `mcr.microsoft.com/playwright`.
- https://vercel.com/blog/agent-evals (16.11.2026) — «agentic testing pyramid»:
  детерминированные (0 LLM), one-turn evals (1), E2E evals (2+).
  Метрики: success rate, pass@k, pass^k; шаги, время, стоимость на успешных.
- `vercel/eve` держит свой e2e-набор (fixture-owned `eve eval`), это внутренняя
  инфраструктура, а не публичный фреймворк.

**Своего e2e-фреймворка Vercel не выпускал.**
