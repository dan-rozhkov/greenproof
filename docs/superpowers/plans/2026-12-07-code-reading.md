# Code reader (pi) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `explore` reads the app's source in the background with a read-only pi agent and feeds cited facts and suspicions to the relations call and round-2 goals.

**Architecture:** Pure file index + four read-only tools (`code-tools.ts`), evidence types/validation/cache (`code-evidence.ts`), the pi agent loop (`code-reader.ts`, optional deps loaded dynamically), a runner with cache (`code-run.ts`) started by the CLI before the walk and awaited with a deadline inside `runExplore`.

**Tech Stack:** TypeScript (ESM, Node), zod, vitest, `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` 1.8.0 (optional dependencies).

**Spec:** `docs/superpowers/specs/2026-12-07-code-reading-design.md`

## Global Constraints

- Code, comments, commit messages, README/docs in English; progress lines and user-facing CLI text in Russian (as the rest of explore).
- pi packages: `optionalDependencies` of `packages/explore`, exact version `1.8.0`; imported only with dynamic `import()` inside `code-reader.ts`; `ERR_MODULE_NOT_FOUND` → reader off (`isMissingModule` pattern of `explore.ts`).
- Use `pi-agent-core`'s `Agent` only; never `pi-coding-agent`, never pi built-in tools, no session/settings/auth files, no context files.
- Tools never spawn processes, write files or open the network; they only see files of the index.
- Implementation files (`kindOf` = `code`) are never accepted as truth for a fact.
- Defaults: `code.reader: agent`, `max_minutes: 8`, `max_tool_calls: 250`, `wait_seconds: 240`; caps 40 facts, 8 suspicions; index max 20 000 files, file ≤ 1 MB; `read` ≤ 400 lines / 30 000 chars; `grep`/`find` ≤ 200 results, grep line ≤ 300 chars; context stub for tool results older than the last 40 tool calls; quote context ±6 lines.
- Reasoning: `explore.model.reasoning_effort`, else `low`. `GREENPROOF_CODE_MODEL` overrides the model id only.
- The reader never rejects and never fails `explore`; failures → degraded `code-reading`.
- `GREENPROOF_MODEL_MODE=replay` without an injected reader → reader off. `--replay` never runs or reads the reader.
- Cache file: `greenproof/code/<area>.json`.

## Review Focus

1. A symlink inside the repo pointing outside it, or a path with `..` → "not available", counted in `blocked` (Task 1 test).
2. A repository over 20 000 files or a single 900 KB file → index capped with a note; `read` returns at most 400 lines with a "more: from=…" hint (Task 1 test).
3. The model ends without `submit`, or calls `submit` with arguments that fail the schema → schema errors go back to the model as a tool error; no `submit` after one steer → `no-answer` (Task 3 test).
4. `explore` reaches the end (or Ctrl-C) while the reader still runs → the reader is aborted, outcome `late`/aborted, no unhandled rejection, the process exits (Task 6 test).
5. A quote that differs from the file only by whitespace/CRLF matches; a quote from a secret file or an implementation file never does (Task 2 test).

---

### Task 1: File index and read-only tools

**Files:**
- Modify: `packages/explore/src/spec.ts` (export the helpers, no behaviour change)
- Create: `packages/explore/src/code-tools.ts`
- Test: `packages/explore/test/code-tools.test.ts`

**Interfaces:**
- Produces (spec.ts exports): `listRepoFiles(root: string, exclude: Set<string>, stateFile: string | undefined, max: number): Promise<{ files: string[]; capped: boolean }>` (today's `listFiles`), `specKindOf(file: string): SpecExcerpt['kind']` (today's `kindOf`), `maskSecretLines(text: string): string` (today's `maskSecrets`), `looksMinified(text: string): boolean`.
- Produces (code-tools.ts):
  - `interface FileIndex { root: string; files: string[]; capped: boolean; has(rel: string): boolean; resolve(path: string): string | undefined }` — `resolve` turns a model path (relative or absolute) into an index-relative path, or `undefined` when it is not in the index (outside root, `..`, `.git`, symlink out, skipped).
  - `buildFileIndex(o: { root: string; exclude?: string[]; stateFile?: string; maxFiles?: number }): Promise<FileIndex>` — `listRepoFiles` + drops binaries (NUL in first 8 KB), files > 1 MB, minified files; `root` is `realpath`ed; a file whose realpath leaves the root is dropped.
  - `interface ToolReply { text: string; blocked?: boolean }`
  - `makeCodeTools(index: FileIndex, secrets: string[]): { ls(a: { path?: string }): Promise<ToolReply>; find(a: { pattern: string }): Promise<ToolReply>; grep(a: { pattern: string; path?: string; ignoreCase?: boolean }): Promise<ToolReply>; read(a: { path: string; from?: number; to?: number }): Promise<ToolReply> }` — every text goes through `maskSecretLines` then `maskSecretValues(…, secrets)`.

- [ ] **Step 1: Write failing tests** in `code-tools.test.ts` with a temp repo (`mkdtemp`) containing `src/Utils/Duration.php`, `tests/Utils/DurationTest.php`, `.env` (`API_KEY=abc`), `config/secrets.yml`, `.git/config`, `node_modules/x/index.js`, a binary file, a symlink `link -> /etc`, a 1.2 MB file:
  - `buildFileIndex` lists the two PHP files and not `.env`, `config/secrets.yml`, `.git/config`, `node_modules/…`, the binary, the symlink target or the big file.
  - `read({ path: 'tests/Utils/DurationTest.php' })` returns numbered lines (`12: …`); `read` with `from: 3, to: 4` returns exactly lines 3–4.
  - `read({ path: '../outside.txt' })`, `read({ path: '/etc/hosts' })`, `read({ path: 'link/hosts' })`, `read({ path: '.env' })` → `blocked: true`, text `not available`.
  - `grep({ pattern: 'parseDecimal' })` → `src/Utils/Duration.php:<n>: …`; invalid regex `'('` is searched literally; 250 matching lines → exactly 200 lines plus `… more matches`.
  - `find({ pattern: '**/*Test.php' })` and `find({ pattern: 'Duration' })` both return the test file.
  - `ls({})` lists `src/ (1)`, `tests/ (1)`.
  - A line `password = hunter2` in a test file comes back as `<masked>`; a value from `secrets` comes back as `***`.
  - Review Focus 2: index built with `maxFiles: 3` over 5 files → `capped: true`; a 900 KB file of 20 000 lines → `read` returns 400 lines and ends with `more: from=401`.

- [ ] **Step 2: Run** `npx vitest run --project unit packages/explore/test/code-tools.test.ts` — FAIL (module missing).

- [ ] **Step 3: Export the four helpers from `spec.ts`** (rename only; `findSpecs` keeps using them) **and implement `code-tools.ts`.** Glob in `find`: use `matchGlob` from `@greenproof/engine` when the pattern has `*`, else case-insensitive substring.

- [ ] **Step 4: Run** the new test and `packages/explore/test/spec.test.ts` — PASS.

- [ ] **Step 5: Commit** `feat(explore): file index and read-only code tools for the code reader`.

### Task 2: Evidence types, validation, cache

**Files:**
- Create: `packages/explore/src/code-evidence.ts`
- Test: `packages/explore/test/code-evidence.test.ts`

**Interfaces:**
- Consumes: `FileIndex` (Task 1), `specKindOf`.
- Produces:
  - `CodeEvidence` exactly as in spec §4, plus `suspicions[].unproven?: true`.
  - `submitSchema` (zod) for the raw `submit` arguments: facts `{ about, says, file, line, quote, kind }`, suspicions `{ title, where, field?, input?, expected?, truth: string[] (fact ids as given by the model, e.g. "F2"), steps, confidence }`; facts get ids `F1…` in submitted order before validation, the model refers to them by that order (`F<n>`).
  - `type Dropped = { item: string; reason: 'not-in-file' | 'implementation' | 'unknown-file' | 'cap' }`
  - `validateEvidence(raw: z.infer<typeof submitSchema>, index: FileIndex): Promise<{ evidence: CodeEvidence; dropped: Dropped[] }>`
  - `quoteContext(index: FileIndex, file: string, quote: string, lines?: number /* 6 */): Promise<string | undefined>` — the quote's lines ±6 from the file (Task 4 uses it).
  - `CODE_PROMPT_VERSION = 1`
  - `codeCacheKey(o: { modelId: string; entry: string; hints?: string; index: FileIndex }): Promise<string>` — sha256 over prompt version, model id, entry, hints, and `git rev-parse HEAD` + `git status --porcelain` run in `index.root` (`execFile`, 5 s timeout); not a git work tree → paths+sizes+mtimes of the index.
  - `codeCachePath(dir: string, area: string): string` → `join(dir, 'greenproof', 'code', `${area}.json`)` (validates `area` with `AREA_NAME_RE` like `lawsPath`)
  - `loadCodeCache(dir, area, key): Promise<{ evidence: CodeEvidence; dropped: Dropped[] } | undefined>`; `saveCodeCache(dir, area, key, v: { evidence: CodeEvidence; dropped: Dropped[] }): Promise<void>` (file `{ key, evidence, dropped, at }`, schema-checked on load; corrupt → `undefined`).

- [ ] **Step 1: Write failing tests** (temp repo as in Task 1):
  - fact quoting `tests/Utils/DurationTest.php` verbatim → kept with `kind: 'test'`; same quote with `\r\n` line ends and doubled spaces in the file → kept (Review Focus 5).
  - fact quoting `src/Utils/Duration.php` → dropped `implementation`; quote not in file → `not-in-file`; file `.env` or `nope.txt` → `unknown-file` (Review Focus 5).
  - suspicion with `truth: ['F1']` where F1 is kept → kept without `unproven`; `truth: ['F2']` where F2 dropped → kept with `unproven: true`.
  - 45 facts → 40 kept, 5 `cap`; 10 suspicions → 8 kept, highest `confidence` first, rest `cap`.
  - `quoteContext` returns the quote's lines with 6 before and after (clamped at file ends).
  - `codeCacheKey` changes when a tracked file changes in a `git init`ed temp repo, and when an untracked file is added; equal for two calls with no change; `loadCodeCache` returns `undefined` for another key and for a corrupt file; round trip works.

- [ ] **Step 2: Run** `npx vitest run --project unit packages/explore/test/code-evidence.test.ts` — FAIL.

- [ ] **Step 3: Implement `code-evidence.ts`.** Quote match: collapse all whitespace runs to one space and trim on both quote and file text, then `includes`.

- [ ] **Step 4: Run** — PASS.

- [ ] **Step 5: Commit** `feat(explore): code evidence validation and cache`.

### Task 3: The pi reader

**Files:**
- Modify: `packages/explore/package.json` (`optionalDependencies`: `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`, `1.8.0` exact); root `package-lock.json` via `npm install`.
- Modify: `packages/explore/src/config.ts` (`code` block)
- Create: `packages/explore/src/code-reader.ts`
- Test: `packages/explore/test/code-reader.test.ts`, `packages/explore/test/config.test.ts`

**Interfaces:**
- Consumes: `buildFileIndex`, `makeCodeTools` (Task 1); `submitSchema`, `validateEvidence`, `CodeEvidence`, `Dropped` (Task 2); `ModelClient.charge`, `ModelBudgetError`, `readModelEnv`, `checkModelEnv` (`model.ts`); `maskSecretValues`.
- Produces:
  - `ExploreConfig.code: { reader: 'agent' | 'off'; max_minutes: number; max_tool_calls: number; wait_seconds: number }` (zod `.strict()`, `.prefault({})`, defaults from Global Constraints).
  - `type CodeOutcomeKind = 'done' | 'cached' | 'off' | 'failed' | 'timeout' | 'budget' | 'no-answer' | 'late' | 'aborted'`
  - `interface CodeOutcome { outcome: CodeOutcomeKind; evidence?: CodeEvidence; dropped: Dropped[]; seconds: number; toolCalls: number; blocked: number; costUsd: number; error?: string }`
  - `interface ReadCodeOptions { index: FileIndex; area: string; entry: string; hints?: string; model: ExploreConfig['model']; client: ModelClient; secrets: string[]; maxMinutes: number; maxToolCalls: number; signal?: AbortSignal; onProgress?: (line: string) => void; /** tests: replaces the provider stream (pi-agent-core `streamFn`) */ streamFn?: unknown }`
  - `readCode(o: ReadCodeOptions): Promise<CodeOutcome>` — never rejects.
  - `CODE_READER_SYSTEM_PROMPT` (English; content per spec §4 last paragraph, plus: tools are read-only, finish only with `submit`, quotes verbatim, truth only from tests/docs/schemas/translations, implementation is the map).

- [ ] **Step 1: Write failing config tests** in `config.test.ts`: no `code` block → `{ reader: 'agent', max_minutes: 8, max_tool_calls: 250, wait_seconds: 240 }`; `code: { reader: 'off' }` keeps the other defaults; `code: { reader: 'x' }` and an unknown key are errors.

- [ ] **Step 2: Write failing reader tests** in `code-reader.test.ts`, temp repo from Task 1, a fake `streamFn` that replays scripted assistant messages (tool calls / text) and records the requests it got:
  - script `grep` → `read` → `submit(valid)` → outcome `done`, `toolCalls: 3`, `evidence.facts.length` as submitted minus dropped, `client.charge` called once per assistant message with `inputTokens = input + cacheRead + cacheWrite`.
  - `read({ path: '/etc/hosts' })` in the script → tool result `not available`, `blocked: 1`.
  - Review Focus 3: `submit` with `facts: 'x'` → the next request carries a tool error naming the schema problem; script then submits valid → `done`. Script that ends with plain text twice → exactly one steering user message containing `submit` was sent, outcome `no-answer`.
  - `maxToolCalls: 2` with a script of 3 tool calls → outcome `failed`, `error` mentions the tool-call limit; `maxMinutes: 0.001` with a slow fake → `timeout`; a `client` whose `charge` throws `ModelBudgetError` → `budget`; aborting `signal` mid-run → `aborted`.
  - `secrets: ['s3cr3t']` with `hints` containing it → no recorded request contains `s3cr3t`.
  - The 41st and older tool results in the recorded context are replaced by a one-line stub (`[old tool result: read tests/… lines 1-400]`).

- [ ] **Step 3: Run** both test files — FAIL.

- [ ] **Step 4: Add the optional deps** (`npm install` at the root updates the lock file) **and implement `config.ts` `code` and `code-reader.ts`.** Model: build a pi-ai `Model` for the `openai-completions` API from `readModelEnv(o.model)` (`baseUrl`, `modelId` with `GREENPROOF_CODE_MODEL` override, `headers`, key via `getApiKey`), `reasoning: true`, thinking level from `reasoning_effort ?? 'low'`, cost from `model.price` when set; OpenRouter base URL → extra body `usage: { include: true }` and cost from `usage.cost`. Read `node_modules/@earendil-works/pi-ai/README.md` for the custom OpenAI-compatible model shape and `streamSimple`. Tools: wrap `makeCodeTools` as `AgentTool`s with JSON-schema parameters; `submit` validates with `submitSchema` and returns `terminate: true` on success. Limits via `beforeToolCall` (tool-call count) and an `AbortController` timer. Context stub via `transformContext`. Secrets: the first user message and every tool result pass through `maskSecretValues`.

- [ ] **Step 5: Run** both test files — PASS. Run `npx tsc -b` — clean.

- [ ] **Step 6: Commit** `feat(explore): read-only code reader on pi-agent-core` (include `package.json`, lock file).

### Task 4: Relations use the reader's evidence

**Files:**
- Modify: `packages/explore/src/relations-draft.ts`
- Test: `packages/explore/test/relations-draft.test.ts`

**Interfaces:**
- Consumes: `CodeEvidence`, `quoteContext` (Task 2), `FileIndex` (Task 1).
- Produces: `draftRelations(ctx, laws, played, model, area, secrets, code?: { evidence: CodeEvidence; index: FileIndex })` — unchanged return type.

- [ ] **Step 1: Write failing tests** (fake `ModelClient` recording the payload, as existing tests in this file do):
  - with `code`: `findSpecs` is not called (spy via a repo root that would match: assert `ctx.spec` stays `undefined`), payload has `code: { facts, suspicions }` (suspicions with `unproven` excluded), `sources` contains each fact's `file`; a relation whose `evidence` quotes a line within ±6 lines of a fact's quote is kept; one quoting a line 20 lines away is dropped `evidence-not-in-source`.
  - without `code`: payload has no `code` key and today's behaviour holds (existing tests unchanged).

- [ ] **Step 2: Run** `npx vitest run --project unit packages/explore/test/relations-draft.test.ts` — FAIL.

- [ ] **Step 3: Implement.** With `code`: texts map gets `quoteContext(...)` per fact file (several facts of one file concatenated), plus tests/hints/openapi as today; skip `loadSpec`. Add to `RELATIONS_SYSTEM_PROMPT` one rule: "code.facts — выдержки из тестов, документации, схем и переводов, найденные чтением исходников: источник — их file. code.suspicions с field, input и expected — кандидаты в отношения: input — в probes.values, expected — в expect, если факт из truth это подтверждает."

- [ ] **Step 4: Run** — PASS.

- [ ] **Step 5: Commit** `feat(explore): relations draft from the code reader's cited facts`.

### Task 5: Round-2 goals from suspicions

**Files:**
- Modify: `packages/explore/src/agent.ts` (`proposeGoals`, `GOALS_SYSTEM_PROMPT`)
- Test: `packages/explore/test/agent.test.ts`

**Interfaces:**
- Consumes: `CodeEvidence['suspicions']` (Task 2).
- Produces: `proposeGoals(..., opts: { ...; suspicions?: CodeEvidence['suspicions'] })`; payload key `suspicions` (each `{ id, title, field?, input?, expected?, steps }`) only when non-empty.

- [ ] **Step 1: Write failing test:** round 2 with 2 suspicions → payload `suspicions` has both with exactly those keys; without → no key.

- [ ] **Step 2: Run** `npx vitest run --project unit packages/explore/test/agent.test.ts` — FAIL.

- [ ] **Step 3: Implement**; add to `GOALS_SYSTEM_PROMPT`: "Если передан suspicions (подозрения из чтения исходников): каждое подозрение со steps — отдельная цель, воспроизводящая его; цель заканчивается на экране, где был бы виден expected; такие цели идут первыми."

- [ ] **Step 4: Run** — PASS.

- [ ] **Step 5: Commit** `feat(explore): round-2 goals reproduce code-reader suspicions`.

### Task 6: Wiring: runner, runExplore, CLI, report, docs

**Files:**
- Create: `packages/explore/src/code-run.ts`
- Modify: `packages/explore/src/explore.ts`, `packages/explore/src/oracle-report.ts` (degraded `code-reading`, `DEGRADED_RU`, optional `code` section), `packages/explore/src/index.ts` (exports), `apps/cli/src/cli.ts`, `docs/08-local.md` (the `explore.code` block)
- Test: `packages/explore/test/code-run.test.ts`, `packages/explore/test/explore-code.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `startCodeReading(o: { dir: string; area: string; areaCfg: { entry: string; hints?: string }; cfg: ExploreConfig; client: ModelClient; secrets: string[]; exclude: string[]; stateFile?: string; signal?: AbortSignal; onProgress?: (l: string) => void; read?: (o: ReadCodeOptions) => Promise<CodeOutcome> }): { result: Promise<CodeOutcome>; index: Promise<FileIndex | undefined>; abort(): void }` — `reader: off` or `GREENPROOF_MODEL_MODE=replay` without `read` → `off`; empty index → `off` with progress `Код: репозиторий пуст, чтение пропущено`; cache hit → `cached`; else `readCode` (or `read`), then `saveCodeCache` on `done`. Never rejects.
  - `ExploreRunOptions.code?: ReturnType<typeof startCodeReading>`; `ExploreRunOptions.readCode?: (o: ReadCodeOptions) => Promise<CodeOutcome>` (tests).
  - `awaitWithin<T>(p: Promise<T>, ms: number): Promise<T | 'late'>`.
  - `OracleReport.code?: { outcome: CodeOutcomeKind; seconds: number; toolCalls: number; blocked: number; costUsd: number; facts: number; suspicions: number; dropped: number }`.

- [ ] **Step 1: Write failing `code-run.test.ts`:** off by config; off in replay mode without `read`; empty repo → off; injected `read` returning `done` → saved to `greenproof/code/<area>.json`, second call with the same repo → `cached` and `read` not called; `read` rejecting → outcome `failed` (no rejection escapes).

- [ ] **Step 2: Write failing `explore-code.test.ts`** using the fakes of `explore-relations-overlap.e2e.test.ts` (fake `play`, scripted model) with injected `readCode`:
  - reader resolves fast with 1 fact + 1 suspicion → relations payload has `code`, round-2 goals payload has `suspicions`, report `code.outcome: 'done'`, progress has `Код: фактов 1, подозрений 1`.
  - reader never resolves and `wait_seconds: 0.05` → relations payload has no `code` (fallback), progress `Код: не дождались, отношения по поиску спецификаций`, report `code.outcome: 'late'`, no `code-reading` degraded, the run ends and the reader's `abort` was called (Review Focus 4).
  - reader resolves `failed` → degraded contains `code-reading`, findings unaffected.
  - Ctrl-C (abort `signal`) during the run → reader aborted, no unhandled rejection (`process.on('unhandledRejection')` spy stays silent) (Review Focus 4).

- [ ] **Step 3: Run** both tests — FAIL.

- [ ] **Step 4: Implement.** `runExplore`: if `o.code` absent and `cfg.code.reader === 'agent'`, call `startCodeReading` at the start (exclude = `context.specExclude`, stateFile = `context.specStateFile`); `startRelations` awaits `awaitWithin(code.result, wait_seconds*1000)` counted from that moment, passes `{ evidence, index }` when `done`/`cached`; round 2 awaits the rest of the same deadline before `proposeGoals` and passes `suspicions`; at the end of the run (and in `finally`) call `code.abort()`; fill `report.code` and degraded. CLI: right after `loadExploreConfig` and before `walkArea`, when not `--replay`, call `startCodeReading` with the shared `modelClient()` and `ac.signal`, pass it into `runExplore` as `code`; on the laws-only path or exit before `runExplore`, call `abort()`. Docs: add the `code` block and one paragraph to `docs/08-local.md`.

- [ ] **Step 5: Run** both tests, then `npx vitest run --project unit packages/explore/test/explore-round2.test.ts packages/explore/test/relations-draft.test.ts apps/cli/test` and `npx tsc -b` — PASS/clean.

- [ ] **Step 6: Full explore unit project once:** `npx vitest run --project unit packages/explore` — all pass (the known flaky replay test of issue #19 may be retried once).

- [ ] **Step 7: Commit** `feat(explore): start the code reader before the walk and feed relations and round 2`.
