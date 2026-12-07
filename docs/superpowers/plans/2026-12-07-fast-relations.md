# Fast relations hunt Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut `explore` time on a relation-law hunt (kimai-decimal-duration) from ~20 to 8-10 minutes without losing the catch.

**Architecture:** Oracle calls ask for low reasoning; relation laws are checked by host code from an expected-output table instead of by the model-written oracle; the relations call and the round-2 oracle refresh run in the background while the browser works.

**Tech Stack:** TypeScript (Node 26, ESM), zod 4, vitest, Playwright; package `packages/explore`, CLI `apps/cli`, bench `bench/e2e-bench`.

**Spec:** docs/superpowers/specs/2026-12-07-fast-relations-design.md

## Global Constraints

- Commit messages, code comments and READMEs in English (AGENTS.md). User-facing progress/report strings stay Russian like the rest of `explore`.
- End commit messages with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run only the test files you touch while iterating: `npx vitest run --project unit <files>`. The full `packages/explore` unit project (~10-20 min, Playwright) runs once at the end (Task 6).
- Typecheck: `npx tsc -b` must pass after each task.
- Explicit `explore.model.reasoning_effort` / `GREENPROOF_LLM_REASONING_EFFORT` always wins over any default.
- No new runtime dependencies.

## Review Focus

1. A relation law from an older laws file without `expect` → no relation check, law blind (`no-expect`), no crash, no finding.
2. A probe value typed with different whitespace (`" 8.2"`) or the agent's own value (`"8.20"`) not in the table → no check, never a false violation.
3. A save that fails (no POST < 400 after the fill) → no relation check for that recording.
4. Expected text already on screen as often before the save as after (`0:00` timer) → violation only if the count did not grow; `1:30` seed row + new `1:30` row → no violation.
5. Round-2 oracle refresh still in flight when the browser budget ends or the run aborts → awaited or abandoned cleanly, no unhandled rejection.

---

### Task 1: Oracle calls default to low reasoning

**Files:**
- Modify: `packages/explore/src/model.ts` (`ModelClient.generate` request type at line 42 and the implementation near line 373-406)
- Modify: `packages/explore/src/agent.ts` (`writeOracle`, the `model.generate` call near line 146)
- Test: `packages/explore/test/model.test.ts`, `packages/explore/test/oracle.test.ts` (or wherever `writeOracle` is unit-tested with a fake transport/client; grep `writeOracle(` in `packages/explore/test`)

**Interfaces:**
- Produces: `generate<T>(req: { purpose; system; payload; schema; maxTokens?; reasoningEffort?: 'low' | 'medium' | 'high' })`. Transport receives `reasoningEffort: opts.model.reasoning_effort ?? req.reasoningEffort`.

- [ ] **Step 1: Failing tests**
  - `model.test.ts`: `it('request reasoningEffort is used only when the config sets none')` — fake transport records `reasoningEffort`; config without `reasoning_effort` + `generate({..., reasoningEffort: 'low'})` → `'low'`; config `reasoning_effort: 'high'` + same request → `'high'`; no request value, no config → `undefined`.
  - `it('writeOracle asks for low reasoning')` — fake `ModelClient` capturing the `generate` request: `req.reasoningEffort === 'low'` for both `oracle-*` and `oracle2-*` purposes.
- [ ] **Step 2: Run, expect FAIL.** `npx vitest run --project unit packages/explore/test/model.test.ts <oracle test file>`
- [ ] **Step 3: Implement.** Add the optional field; pass `reasoningEffort: 'low'` in `writeOracle`. Note the env value is already folded into `opts.model.reasoning_effort` by `config.ts`, so `opts.model.reasoning_effort ?? req.reasoningEffort` covers both. The cassette `promptHash` must not change (it hashes system+user only).
- [ ] **Step 4: Run, expect PASS; `npx tsc -b`.**
- [ ] **Step 5: Commit** `feat(explore): oracle calls ask for low reasoning unless the config sets it`

### Task 2: Elapsed time on progress lines; bench turns it on

**Files:**
- Modify: `apps/cli/src/cli.ts:602` (`onProgress`)
- Modify: `bench/e2e-bench/src/attempt.ts` (env of the explore child: add `GREENPROOF_PROGRESS_TIMES: '1'` for hunt runs, not for `--replay`; find where `env` for the child is built, `replayEnv` at line 75 is the replay one)
- Test: the CLI test that covers explore progress (grep `onProgress\|Оракул: модель области` in `apps/cli/test`), `bench/e2e-bench/test/attempt.test.ts`

**Interfaces:**
- Produces: `formatProgress(line: string, startedMs: number, nowMs: number): string` exported from a small CLI helper (same file or `apps/cli/src/progress.ts`) → `[+MM:SS] line` (minutes zero-padded to 2, grow past 99 freely).

- [ ] **Step 1: Failing tests:** `formatProgress('Цели', 0, 192_000) === '[+03:12] Цели'`; CLI with `GREENPROOF_PROGRESS_TIMES=1` prefixes, without it prints the line unchanged; bench attempt passes `GREENPROOF_PROGRESS_TIMES=1` to the hunt explore child.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** `startedMs` = time the explore command starts.
- [ ] **Step 4: Run, expect PASS; `npx tsc -b`.**
- [ ] **Step 5: Commit** `feat(cli): GREENPROOF_PROGRESS_TIMES prefixes explore progress with elapsed time; bench sets it`

### Task 3: Expected-output table on relation laws

**Files:**
- Modify: `packages/explore/src/laws.ts` (`Law.expect?: { value: string; shown: string }[]`, zod `expect: z.array(z.object({ value: str, shown: str }).strict()).optional()`; only allowed on `kind: 'relation'` — add to the existing relation `superRefine` branch: a fact law with `expect` is an issue)
- Modify: `packages/explore/src/relations-draft.ts` (response schema, prompt, validation, draft)
- Modify: `packages/explore/src/relation.ts` (`probeStories`: play only values that have an `expect` entry when `law.expect` is set)
- Test: `packages/explore/test/laws.test.ts`, `packages/explore/test/relations-draft.test.ts`, `packages/explore/test/relation.test.ts`

**Interfaces:**
- Produces: `Law.expect`; `expectedShown(law: Law, value: string): string | undefined` in `relation.ts` (exact match on `value.trim()` against entries' `value.trim()`).

- [ ] **Step 1: Failing tests**
  - laws: file with a relation carrying `expect: [{ value: '8.2', shown: '8:12' }]` round-trips; `expect` on a fact law is rejected; empty `shown` rejected.
  - relations-draft (fake model): response relation with `expect: [{value:'1.5',shown:'1:30'},{value:'1,5',shown:'1:30'},{value:'8.2',shown:'8:12'},{value:'8.20',shown:'8:12'},{value:'99',shown:'99:00'}]`, probes `[{same:['1.5','1,5']},{values:['8.2']}]`, story fill value `8.20` → draft `expect` keeps the first four, drops `99` (neither probe nor story value). Same group with different `shown` (`1.5→1:30`, `1,5→1:50`) → relation dropped with reason `expect-mismatch`. No usable entry → dropped `no-expect`.
  - relation: `probeStories` with `law.expect` set skips probe values without an entry; without `law.expect` behaves as before.
  - `expectedShown(law, ' 8.2 ')` → `'8:12'`; unknown → `undefined`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Response schema gains `expect: z.array(z.object({ value: z.string(), shown: z.string() }))`. Prompt (Russian, add one rule after the `probes` rule): `expect — для каждого значения из probes и каждого значения, введённого в это поле в stories (fills), текст, который должен появиться на экране результата после сохранения (output), в том формате, в каком такие значения показаны в after; считай по rule точно, без усечения и ошибок плавающей точки. Значение, которое по источнику недопустимо, не включай.` Validation order after `evidence`: filter entries to probe values ∪ story fill values of that field (trimmed), drop blanks; group mismatch → `expect-mismatch`; empty → `no-expect`. Store `expect` on the draft.
- [ ] **Step 4: Run, expect PASS; `npx tsc -b`.**
- [ ] **Step 5: Commit** `feat(explore): relation laws carry a table of expected outputs`

### Task 4: Relations checked by code; the model oracle sees facts only

**Files:**
- Create: `packages/explore/src/relation-check.ts`
- Modify: `packages/explore/src/oracle.ts` (`CompiledOracle`, `checkStories`)
- Modify: `packages/explore/src/agent.ts` (`ORACLE_SYSTEM_PROMPT`: delete the `kind 'relation'` rule; `writeOracle`: pass only non-relation laws; remove the `relations` option and `relationExcerpts` if nothing else uses it)
- Modify: `packages/explore/src/explore.ts` (`oracleFingerprint` over non-relation laws; drop `relationsHash`/`RELATIONS_PREFIX` use for refresh decisions; wrap every compiled oracle with `withRelations` — round 1 compile, `adoptOracle`, `runReplay` near line 1104; laws added mid-run (draft relations) must re-wrap `c.oracle`)
- Modify: `packages/explore/src/selfcheck.ts` only if needed (relation self-check already goes through `checkStories`)
- Test: `packages/explore/test/relation-check.test.ts` (new), `packages/explore/test/oracle.test.ts`, `packages/explore/test/selfcheck.test.ts`, affected explore tests

**Interfaces:**
- Consumes: `expectedShown` (Task 3), `inputFills` (`relation.ts`).
- Produces:
  - `relationViolations(law: Law, rec: { steps: Step[]; observations: Observation[] }): (Violation & { step: number })[]` (at most one violation; `step` = the save index).
  - `CompiledOracle { readonly script: string; readonly relations?: Law[] }`.
  - `withRelations(oracle: CompiledOracle, laws: Law[]): CompiledOracle` — keeps active relation laws with non-empty `expect`.
  - `checkStories` result per run = sandbox violations minus those whose `law` is a relation id of `oracle.relations`, plus `relationViolations` for each attached relation; a run with a sandbox `error` keeps its error and gets no relation violations? **No:** relation violations do not depend on the sandbox — add them even when the sandbox errored, keep the `error`.

- [ ] **Step 1: Failing tests (`relation-check.test.ts`)**, recordings built by hand (`fill` with `locator {kind:'placeholder', value:'0:00'}` value `8.2`, a `click` save whose observation has `net: [{method:'POST', path:'/en/timesheet/create', status: 302}]`), law `expect [{value:'8.2', shown:'8:12'}]`:
  - after-save aria has `gridcell "8:11"` and the before aria has no `8:12` → one violation `{ law, expected: '8:12', actual: '8:11', facts: [{kind:'screen', role:'gridcell', name:'8:11', expected:'8:12', actual:'8:11'}], evidence: ['POST /en/timesheet/create'], step: <save index> }`.
  - after-save aria shows `gridcell "8:12"` → no violation.
  - `18:12` or `8:120` on screen do not count as `8:12`.
  - before has `1:30` once, after has `1:30` twice (value `1.5`, shown `1:30`) → none; after has it once and a new `1:18` → violation with `actual: '1:18'`.
  - nothing grew → `actual: 'не видно на экране'`, fact role `text`.
  - value without table entry → none; no POST < 400 after the fill → none; law without `expect` → none.
  - `oracle.test.ts`: `checkStories(withRelations(oracle, [rel]), runs)` returns the code violation and drops a sandbox violation that names the relation id; a fact violation from the sandbox stays.
  - `selfcheck.test.ts`: relation with `expect` and a recording where the stored value shows correctly → sighted through input corruption (`1.5` corrupt value whose `1:30` is not on screen).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement `relation-check.ts`.** Token match: `(?<![\p{L}\p{N}:.,])<escaped shown>(?![\p{L}\p{N}:.,])` with `u` flag, counted over `obs.aria`. Shape of `shown`: escape, then replace each digit run with `\p{N}+`; grown tokens = shape matches whose count in the best after-observation exceeds their count in the best before-observation (best = observation with the highest count of `shown`; for the after side use the first observation from `save` on where any grown token exists, else the save observation), in order of first appearance, at most 5, joined `', '`. Role of the fact: the word after `- ` on the aria line holding the first grown token, else `text`. Evidence: `${method} ${path}` of the first POST/PUT/PATCH < 400 in the save observation.
- [ ] **Step 4: Wire `checkStories`, `withRelations`, oracle prompt and `writeOracle` facts-only, fingerprint facts-only, every `compileOracle` site in `explore.ts` wrapped.** Existing tests that asserted the oracle payload contains relations or `relations` excerpts change to assert it does not.
- [ ] **Step 5: Run touched tests + `packages/explore/test/explore-relations.e2e.test.ts`; expect PASS; `npx tsc -b`.**
- [ ] **Step 6: Commit** `feat(explore): relation laws are checked by code from the expected-output table, not by the model oracle`

### Task 5: Round 1 plays each recorded goal at once; relations drafted in the background

**Files:**
- Modify: `packages/explore/src/explore.ts` (`recordGoals` near line 261, round-1 block near 304-344, relations block 6a near 346-397)
- Test: `packages/explore/test/explore-relations.e2e.test.ts` or a new focused test using the existing injection points (`opts.play`, `opts.agentModel`, `opts.model` fakes — see `packages/explore/test/explore-helpers.ts`)

**Interfaces:**
- Consumes: `draftRelations` (unchanged signature), `hasInputSave`.
- Produces: `recordGoals(goals, onStory?: (story: Story) => Promise<void>)` — calls `onStory` right after each adopted story; round 1 passes a callback that `playAll([story])`s it and, once a played recording `hasInputSave` and no draft is in flight, starts `draftRelations(context, allLaws, playedRecs(), model, o.area, o.secrets)` as a promise (errors captured, not thrown until awaited).

- [ ] **Step 1: Failing tests** (fake agent recording 3 goals, fake model whose `relations-*` call resolves only after the 3rd goal was recorded — a deferred promise):
  - order of progress lines: `Цель G1`, `История S1: записана`, `История S1: N шагов`, `Отношения: модель предлагает`, `Цель G2`, …, then `Отношения: 1 (отброшено 0)` after the last goal — i.e. the relations call is issued before G2 is recorded.
  - relations call fails (`ModelOutputError`) → `degraded` has `relations`, round 1 still complete.
  - a later goal brings an input field the first call did not see → a second `relations-*` call after round 1; no second call when all fields were seen.
  - model mode (`stories: model`) keeps today's order (relations after `playAll(round1)`).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Budget/abort rules stay as in the current block 6a (skip if `model-budget`, `model.exhausted()`, aborted; `isFatalModelError` rethrows). The merge code of block 6a becomes a function `applyDrafts(result)` used after awaiting. Baseline stories (`adoptBaseline`) still play after the goals.
- [ ] **Step 4: Run, expect PASS; `npx tsc -b`.**
- [ ] **Step 5: Commit** `perf(explore): play each recorded goal at once and draft relations while the agent records the rest`

### Task 6: Round-2 oracle refresh only for new screens, in the background; round-2 goals skip probed relations

**Files:**
- Modify: `packages/explore/src/explore.ts` (block 6b near 399-551)
- Test: `packages/explore/test/explore-round2.test.ts` (update the cases that expect round 2 to be skipped after a failed/rejected refresh), relation tests

**Interfaces:**
- Produces: refresh is a promise started before probes when `screens.length > 0` and the oracle file was not already refreshed for these screens (`currentScreens === hash` keeps today's skip). Probes, round-2 goals and their recording run with the current oracle; after round 2 plays, the promise is awaited; built and not losing fact sight on the walk → `saveOracle` + `adoptOracle(withRelations(next, laws))`; otherwise `degraded: oracle-round2` with today's progress text minus the "второй раунд историй пропущен" clause.
- Round-2 goals: `proposeGoals` receives `laws` without relation laws that have at least one played probe story (`played.some(p => p.story.probe?.law === law.id)`).

- [ ] **Step 1: Failing tests / updated expectations**
  - refresh fails (`ModelOutputError`) → `degraded` has `oracle-round2`, round-2 goals are still requested and played.
  - refresh rejected (fewer sighted on walk) → old oracle kept, round 2 still played.
  - refresh succeeds → round-1 and round-2 findings recomputed with the new oracle (existing test `обновлённый оракул используется в раунде 2 …` keeps passing).
  - only relations, no new screens → no `oracle2-*` call at all.
  - the `goals-*-2` payload has no relation law whose probes were played.
  - `browser_minutes` exhausted while the refresh is in flight → run ends `browser-budget`, the refresh promise is awaited (or its rejection swallowed) before return — no unhandled rejection (vitest fails on those).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Keep `refreshedOk` semantics for probes: probes no longer need a refreshed oracle (relations are code-checked), so probes run whenever relations are sighted on played recordings.
- [ ] **Step 4: Run touched tests; then the full suite once: `npx vitest run --project unit packages/explore` and `npx vitest run --project unit apps/cli bench`; `npx tsc -b`.**
- [ ] **Step 5: Commit** `perf(explore): round-2 oracle refresh runs in the background and only for new screens`

### Task 7: Oracle calls ask OpenRouter for the fastest provider

**Files:**
- Modify: `packages/explore/src/model.ts` (`ModelClient.generate` request type; the transport body; empty-content handling near the `finish_reason` checks)
- Modify: `packages/explore/src/agent.ts` (`writeOracle`: pass `fast: true`)
- Test: `packages/explore/test/model.test.ts`, `packages/explore/test/agent.test.ts`

**Interfaces:**
- Produces: `generate<T>(req: { ...; reasoningEffort?; fast?: true })`. Transport body gets `extraBody` with `provider: { ...extraBody.provider, sort: 'throughput' }` when `req.fast` and the base URL host is OpenRouter (`isOpenRouter(hostOf(baseUrl))`) and `opts.model.extra_body?.provider?.sort` is unset. Otherwise the body is unchanged.

- [ ] **Step 1: Failing tests** (fake transport capturing `extraBody`): OpenRouter + `fast` → `extraBody.provider` is `{ require_parameters: true, sort: 'throughput' }`; OpenRouter + `fast` + config `extra_body: { provider: { sort: 'price' } }` → `sort: 'price'`; non-OpenRouter base URL + `fast` → no `provider` key added; no `fast` → unchanged. `writeOracle` passes `fast: true`. A transport answer with `stop: 'end_turn'` and `text: ''` gives a `ModelOutputError` whose message contains `пустой ответ`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Empty content: in `generate`, before `JSON.parse`, `text.trim() === ''` → `ModelOutputError('Модель вернула пустой ответ (всё ушло в рассуждения?); попробуйте reasoning_effort: low или другую модель')`.
- [ ] **Step 4: Run, expect PASS; `npx tsc -b`.**
- [ ] **Step 5: Commit** `perf(explore): oracle calls ask OpenRouter for the fastest provider; an empty answer is reported as such`

### Task 8: Bench measurement (lead session, not a subagent)

- [ ] Ask `greenproof-31` via SendMessage «бенч свободен?», wait for the answer.
- [ ] `set -a; . ~/.greenproof-live/openrouter.env; set +a`; `GREENPROOF_LLM_MODEL=deepseek/deepseek-v4.1-flash`, judge a different model; run `npm run bench -- run --mode hunt --level hinted --ids kimai-decimal-duration --variants buggy --repeats 1`, then `--variants clean`; `npm run bench -- judge`.
- [ ] Tell `greenproof-31` the bench is free; `docker ps -a --filter name=e2e-` is empty.
- [ ] Compare with the baseline (19.7 min explore, $0.265, caught): `durationMs`, `spentUsd`, judge verdict, false findings on clean, per-stage times from `[+MM:SS]` lines. If above 10 min, record where the time went and decide on approach C (spec).
