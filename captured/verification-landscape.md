# Соседи по слою проверки — дамп 2026-12-05

## Мутационное тестирование исходников
- Stryker (JS/TS), PIT/pitest (JVM), mutmut (Python), cargo-mutants (Rust),
  Infection (PHP), Mutineer (Ruby) — ломают **исходный код**, гоняют unit-тесты,
  считают mutation score = killed / total.
- **Sentry Engineering, 23.08.2024** (sentry.engineering/blog/js-mutation-testing-our-sdks):
  «The obvious problem was that we couldn't get MT to run in our integration and
  E2E tests. Stryker unfortunately doesn't support our testing framework of
  choice, Playwright.» — то есть дыра на уровне E2E признана публично.
- **agent-mutator** (github.com/flimble/agent-mutator, MIT): CLI «built for AI
  coding agents», Python/JS/TS/Rust, source-level, `mutator run file -t test`.
  Позиционирование совпадает с нашим («Tests that pass don't prove anything»),
  механика — нет: нужны исходники и тесты уровня unit.
- **flinch** (Go, MIT, релиз октябрь 2026): «No pull request merges while code
  the Contract covers can break unnoticed» — идея контракта и поломки, но для Go.

## E2E-мутация в академии
- **Mutta: a novel tool for E2E web mutation testing** — Leotta, Paparella, Ricca,
  Software Quality Journal 32:5–26 (2024), open access, опубликовано 17.04.2023.
  Пайплайн: вытащить исходники → Pitest генерирует мутанты → применить по одному
  → **переразвернуть** приложение → прогнать весь E2E-набор → сохранить
  результаты → откатить.
  Кейс: >15 000 мутантов, ~87 000 прогонов тестов на одно исследование.
  Вывод статьи: «no solutions are available for managing the mutation testing
  process for entire web applications, in the context of E2E web testing».
  Значит: техника доказана, продукта нет.

## Флейк и здоровье тестов
- **Trunk Flaky Tests**: детект из результатов CI, группировка, авто-карантин,
  дашборд «Flaky / Broken / PRs impacted», 60-дневное окно. Платный.
- **BuildPulse**: «same commit, different result» + порог частоты отказов (3% по
  умолчанию), карантин, coverage (LCOV/Cobertura) с порогами, **MCP-сервер для
  AI-ассистентов**. Платный.
- Общая черта обоих: выводят состояние **из истории прогонов**. Мы, наоборот,
  вызываем поломку сами и смотрим реакцию здесь и сейчас.

## Покрытие
- Codecov, BuildPulse coverage, diff-cover — проценты строк/ветвей и пороги.
- Аргумент против как метрики качества: 100% покрытия при нулевой силе теста —
  обычное дело.

## Артефакты-доказательства
- Currents (agent evidence), Jam (видео + консоль + сеть), Playwright trace.
  Показывают, что произошло в прогоне. Не отвечают, что тест способен поймать.

## Побочное наблюдение
- dev.to / Testsy (ноябрь 2026), сравнение пяти AI-тестеров на посаженном баге
  (кнопка экспорта отдаёт файл report.csv с HTML-страницей «500 Internal Server
  Error»): большинство инструментов проверило «файл скачался», а не «в файле
  данные». `e2e`, запущенный одной большой целью без промежуточных проверок,
  дал 7/13 — и автор честно пишет, что это неверное использование фреймворка.
  Это хороший публичный пример того, зачем нужен слой проверки качества
  проверок.
