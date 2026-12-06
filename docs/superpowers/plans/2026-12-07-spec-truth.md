# Plan: truth for relation laws from the app's specs and tests

Spec: docs/superpowers/specs/2026-12-07-spec-truth-design.md. Branch `feat/spec-truth` (from local `try/p9-bench` = feat/relation-laws + main + feat/e2e-bench + db37069 + ad7a9fc), worktree `~/prj/greenproof-wt-spec`.

Rules: English commits, code comments and READMEs (AGENTS.md). Existing Russian comments and prompts stay as they are; new prompt text may follow the surrounding language of that prompt. TDD. Run only the touched test files while working; `npx tsc -b` (or the repo's typecheck script) before each commit.

## Task 1. `explore.repo` and spec search

Files: `packages/explore/src/config.ts`, new `packages/explore/src/spec.ts`, new `packages/explore/test/spec.test.ts`, test fixture repo under `packages/explore/test/fixtures/spec-repo/` (a small PHP-like and Python-like layout: a `tests/Utils/DurationTest.php` with a data provider, `src/Utils/Duration.php`, `docs/duration.md`, `vendor/x/DurationTest.php` that must be skipped, `translations/messages.en.xlf`, an unrelated `tests/Utils/ColorTest.php`, a minified `public/app.min.js` mentioning duration).

- `ExploreConfig.repo?: string` (schema `z.string().min(1).optional()`), resolution to an absolute path happens where explore knows the project dir (Task 2).
- `fieldKeywords(locator: Locator): string[]` and `findSpecs({ root, fields: { key: string; keywords: string[] }[], budgetChars?: number }): Promise<{ excerpts: SpecExcerpt[]; truncated: string[] }>` exactly as in the spec, section 2. Export the constants (per-file 3000, total 24000, top 3 per field).
- Tests: keyword split (`timesheet_edit_form[duration]` → `timesheet`, `duration`; role name `Duration` → `duration`; camelCase), skip dirs and minified files, test file ranked first, at least one test file per field, excerpt contains the data provider lines, budget and truncation notes, one file shared by two fields appears once.

## Task 2. Relations from specs only

Files: `relations-draft.ts`, `context.ts` (`AreaContext.spec?: SpecExcerpt[]`), `laws.ts` (optional `evidence` on a law), `agent.ts` (`writeOracle` payload `spec: ctx.spec` when present), `explore.ts` (wire `repo`, call `findSpecs` before `draftRelations`; report notes from `truncated`), tests `relations-draft.test.ts`, `explore.test.ts`, `explore-relations.e2e.test.ts` (+ its fixture: give the demo app a spec/test file that states the rule, since `domain` is gone), `laws.test.ts`.

- `draftRelations(ctx, laws, played, model, area, secrets)`: fields = input locators of fills before save in played stories (dedupe by `locatorKey`); if `ctx.spec` is undefined, compute it with `findSpecs` (root = ctx repo root, pass it in via a new ctx field `repoRoot` or a parameter) and store it on `ctx`. Payload: `spec`. Allowed sources: spec files, test and source files, `hints`; not `domain`.
- Schema gains `evidence: z.string().min(1)`. Drop with `evidence-not-in-source` when the whitespace-collapsed, case-sensitive quote is not a substring of the whitespace-collapsed text of the named source (spec excerpt text / test / source file text / hints). Stored on the law as `evidence`.
- Prompt as in spec section 3 (replace the `domain` rule; keep the rest). Probes must include each input format the source lists and values the source did not try (non-exact binary decimals, rounding boundaries, zero).
- No spec excerpts and no tests/sources/hints → skip the model call for relations (progress line "Отношения: нет спецификаций и тестов для полей" or English equivalent consistent with nearby lines).

## Task 3. Bench: app repository per variant (done by the controller)

Files: `bench/e2e-bench/cases.yml` (`repo` for kimai cases), `src/source.ts` (manifest schema), new clone helper (shallow clone into `.cache/apps/<app>-<ref>`), `src/workdir.ts` (`explore.repo`), `src/attempt.ts`, tests, README.

## Task 4. Live check

`kimai-decimal-duration` buggy, hinted then blind, qwen then deepseek-v4.1-flash (judge: the other model), 1 repeat each; then clean and decoy for the level/model that caught the bug. One bench run at a time; check no `e2e-*` containers are left.
