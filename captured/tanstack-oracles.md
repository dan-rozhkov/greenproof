# TanStack Oracles — дамп 2026-12-05

## Метаданные
- Релиз-пост: https://tanstack.com/blog/introducing-tanstack-oracles — 2026-12-03, Kyle Mathews.
- Доки: https://tanstack.com/oracles/latest/docs
- Репозиторий: github.com/TanStack/oracles — **99 звёзд, создан 2026-11-02**
- npm `@tanstack/oracles` — **latest 0.0.1**

## Цитаты

> «...a framework that helps developers define how software should behave and
> tests real implementations against those requirements. It helps coding agents
> find bugs, compare implementations with independent models, and improve the
> checks as you learn more about your code.»

> «I've now tested Oracles on more than 100 repositories—including many of the
> most-downloaded packages on npm—and it found bugs in every one.»

> «Oracles runs the same sequence against the real TanStack DB query and compares
> the results after each batch. In Oracles, a sequence of actions like this is
> called a _history_.»

> «During a review, another agent spotted a problem in one of my TanStack DB
> oracles.» — отсюда механизм проверки оракула порчей.

## Из доков (overview)

- «Define how your software should behave, then check real implementations
  against those requirements.»
- «Choose a simple independent model for the behavior: a constraint, a reference
  calculation or a small simulation. Test whether the oracle notices
  deliberately introduced faults.»
- «Optional narrated recording of the same flow; the prompt remains available as
  text.» — то есть у них уже есть запись прохождения как побочный артефакт.
- «The strongest current integration is JavaScript/TypeScript: framework, gap
  check, lint rules and agent skills. Oracles can already be used elsewhere;
  porting the full toolkit to other languages is a top priority.»

## Как заводится (промпт из блога)

```
Show me what oracle testing with @tanstack/oracles can find in this repository.

Download https://raw.githubusercontent.com/TanStack/oracles/main/packages/oracles/skills/oracles-explore/SKILL.md

Read it in full and follow it to explore this repository with Oracles.
```

## Что это не даёт
- Нет веб-приложения под запись: это библиотека + агентские скиллы, не сервис.
- Нет отчёта для менеджера, нет паспорта теста.
- Нет работы с уже написанными e2e-тестами.
