# Explore reads the app's source first (code reader on pi)

Date: 2026-12-07. Owner's decisions: "without the source there is no way: read the source first, then everything else"; build the reader on a ready agent harness, pi (`@earendil-works/pi-*`, MIT); the reader runs **in parallel** with the browser part of `explore`. Builds on spec-truth (docs/superpowers/specs/2026-12-07-spec-truth-design.md) and fast relations (docs/superpowers/specs/2026-12-07-fast-relations-design.md).

## Why

- Bench, blind, deepseek, after PR #18 (5 of 24 attempts before the owner stopped the run): firefly buggy not caught; mealie buggy 1 finding (not judged). The plan 9 / spec-truth line catches kimai only with a hint.
- Spike (scratchpad, not committed), kimai 2.63.0 source, deepseek-v4.1-flash at `low`, pi coding agent with read/grep/find/ls:
  - run 1: 171 s, 93 tool calls, $0.04, bug described exactly, **but** the agent left the repository and read the fixed 2.64.0 clone next to it and greenproof's bench folders. pi's built-in tools read anything the process can read.
  - run 2 (isolated copy, path guard): 353 s, 179 tool calls, $0.12. It opened `src/Utils/Duration.php` and `tests/Utils/DurationTest.php` within 20 s, missed the float truncation, and returned 4 other low-confidence suspicions (clearing the end time keeps the duration, daily total ignores running entries, ...).
  - Only `openrouter.ai` was contacted (66/132 requests). pi analytics is opt-in and off; session sharing exists only as interactive `/share` and `/bug`.
- Conclusion: reading code finds *where* to look in minutes and for cents; a single free-form pass does not reliably find a subtle bug. So code reading feeds the existing truth-and-proof machinery (relations with an expected-output table, the browser agent, repeat on a clean stand) instead of replacing it.

## Goal and non-goals

Goal: a code reader that, for one area, returns **cited facts** (what the app's tests/docs/schemas/translations say about the area's fields and behaviour) and **suspicions** (concrete input → expected visible output, with the cited truth), and two consumers of it: the relations call and round-2 goals. The browser still decides: a finding exists only when the live app shows it.

Non-goals in this stage: fact-law drafting (`draftLaws`) does not read the reader's output; the model oracle is unchanged; `--replay` and CI never run the reader; no bench run (owner: "без прогонов").

## Design

### 1. Where it runs (timeline)

```
explore command start
├─ code reader (pi)  ─────────────────────────────────────┐ (background, settles, never rejects)
├─ walk → [draft laws → human gate] → oracle round 1 → round 1 stories
│                                      relations call ◄────┤ waits for the reader up to code.wait_seconds
│                                      round-2 goals  ◄────┘ suspicions become goals
└─ probes, round 2, repeat, suite (unchanged)
```

- The CLI starts the reader right after the config is loaded (before the walk), so it overlaps the walk, law drafting, the human gate on a first run, oracle round 1 and round 1. It passes the pending result to `runExplore` (`ExploreRunOptions.code?: Promise<CodeOutcome>`). `runExplore` starts the reader itself when none is passed and `explore.code.reader` is `agent`.
- **Relations call** (background, after the first input+save story): awaits the reader for at most `code.wait_seconds` (default 240) counted from the moment the relations call wants it. Reader done → its evidence is used. Not done, no facts, or no fact quotable from its file → the call runs on today's `findSpecs` excerpts (fallback) and the reader result is used only by round 2 (one more relations call for the fields it covers is **not** made in this stage).
- **Round-2 goals**: suspicions are passed to `proposeGoals` (round 2) as `suspicions`; by then the reader has settled or is abandoned (round 2 awaits it with what is left of the same wait, then goes on without it). In agent mode suspicions alone open round 2 even with no new screens and no unprobed relations; suspicions that reach no round-2 goal print `Код: подозрения не проверены (второго раунда нет)`.
- A reader that fails, times out or runs out of budget never fails `explore`: the report gets degraded `code-reading` and a progress line says why.

### 2. Harness: pi agent core with greenproof's own tools

Dependencies (optional, like `@sideform/browser-agent`): `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`, pinned exact (1.8.0). Loaded with dynamic `import()` only by the reader; `run`, `check`, `explore --replay` never load them. Not installed → reader off, progress line, degraded `code-reading`.

We use the `Agent` loop of `pi-agent-core`, **not** `pi-coding-agent`: no built-in tools, no session files, no settings/auth files in the home folder, no context files (`AGENTS.md` of the user's repo is not loaded as instructions), no extensions, skills or prompt templates. 107 MB installed vs 164 MB, and nothing to switch off.

Model: an OpenAI-completions provider of `pi-ai` built from `explore.model` (`base_url`, key from `api_key_env`, `id`, `headers`; `GREENPROOF_CODE_MODEL` overrides the id only, as `GREENPROOF_AGENT_MODEL` does for the agent). Reasoning: `explore.model.reasoning_effort`, else `low` (measured fine in the spike). OpenRouter: `usage.include` so the cost is known. Secrets (`o.secrets`) are masked in every request, as in `createAgentModel`.

Budget (ruling 5): the reader has its own caps, `code.max_usd` (default 0.30) and `code.max_tokens` (default 5,000,000; tokens = input + cacheRead + cacheWrite + output); hitting one aborts the reader (outcome `budget`). After every assistant message its USD cost is added to the shared `ModelClient` with `chargeUsd(costUsd)`, which never throws; its tokens never count toward the shared `model_tokens`, so the reader cannot exhaust the budget of `draftLaws`, the oracle or the stories. A shared budget already spent at start skips the reader (outcome `budget`). Other caps: `code.max_minutes` (default 8), `code.max_tool_calls` (default 250). Context growth: `transformContext` replaces tool results older than the last 40 tool calls with a one-line stub (path + line range), so long runs stay bounded without compaction calls.

### 3. Tools (read-only, by construction)

Four tools implemented in greenproof (`packages/explore/src/code-tools.ts`), over a **file index** built once from the repository root (`explore.repo`, default the project dir) with the same rules as `spec.ts` `listFiles`: skip dirs (`node_modules`, `vendor`, `.git`, build/cache dirs, `.greenproof`, `greenproof/`), skip lock/map files, skip `isSecretFile` paths (credential globs, secret-looking names, the login storage_state file), skip greenproof's own output (`specExclude`), binary files, files over 1 MB. Max 20 000 files (`truncated` note when capped).

- `ls { path? }`: entries of a folder of the index (dirs with file counts).
- `find { pattern }`: index paths matching a glob or a substring; max 200.
- `grep { pattern, path?, ignoreCase? }`: JS regex (invalid → literal) over index files under `path`; max 200 matching lines, each `file:line: text` cut at 300 characters.
- `read { path, from?, to? }`: lines of one index file, max 400 lines / 30 000 characters per call, numbered.

A path that is not in the index (outside the root, `..`, a symlink out, `.git`, a secret file) is answered "not available" and counted in `blocked`. Every returned line goes through the secret-line mask of `spec.ts` (`password|secret|token|api_key = ...` → `<masked>`) and `maskSecretValues`. No tool runs a process, writes a file or opens the network.

Plus `submit { facts, suspicions }`: the only way to finish (§4); its arguments are validated, a valid call ends the run (`terminate`). An answer without `submit` gets one steering message ("call submit"); still nothing → outcome `no-answer`.

### 4. Output: evidence pack

```ts
interface CodeEvidence {
  facts: {            // what the app's own specification says
    id: string;       // F1, F2, ...
    about: string;    // field or behaviour, words of the UI where possible
    says: string;     // the rule in plain words
    file: string;     // repo-relative
    line: number;
    quote: string;    // verbatim, 1-8 lines
    kind: 'test' | 'doc' | 'schema' | 'i18n';
  }[];
  suspicions: {
    id: string;       // C1, ...
    title: string;
    where: string;    // path:line of the implementation (may be code)
    field?: string;   // the UI input it concerns, label words
    input?: string;   // a concrete value to type
    expected?: string;// visible output that is right for that input
    truth: string[];  // ids of facts that make it right
    steps: string;    // how a user reproduces it, in UI words
    confidence: number;
  }[];
}
```

Validation by host code (no model), after `submit`:
- A fact is kept only if `file` is in the index, its kind (by `spec.ts` `kindOf`) is not `code`, and `quote` (whitespace collapsed) occurs in that file. Dropped facts are listed with a reason (`not-in-file`, `implementation`, `unknown-file`).
- A suspicion is kept if its `truth` names at least one kept fact; otherwise it is kept only as a goal hint (`unproven: true`): it may steer a round-2 goal but never becomes a relation probe. The implementation is never the truth (spec-truth rule), but it is the map.
- Caps: 40 facts, 8 suspicions, best confidence first.

The prompt (English, in `code-reader.ts`) asks for: the area's routes, forms, fields and the data transformations behind them (parsers, formatters, rounding, totals, ordering, limits); for each field, the tests/docs that state its meaning; edge values the tests do not try; suspicions only with a concrete input and expected output derived from a cited fact in exact arithmetic.

### 5. Consumers

- **Relations call** (`draftRelations`): payload `code: { facts, suspicions }` when the reader is done. `sources` gets each fact's `file`; the evidence text for a file is the fact's quote plus ±6 lines read from the repo (so the relation's `evidence` quote validation works unchanged). Prompt: suspicions with `field`/`input`/`expected` are relation candidates: their input goes into `probes.values` and their expected output into `expect`, if the cited fact supports it. With the reader's evidence present `findSpecs` is not called. `domain` stays forbidden.
- **Round-2 goals** (`proposeGoals`, round 2): `suspicions` (kept and unproven, max 8) in the payload; prompt: each suspicion with steps becomes a goal that reproduces it and ends on the screen where `expected` would show; suspicions go before other goals within `MAX_GOALS_PER_ROUND`.
- **Round-1 goals are not changed** (the reader is usually not done yet; waiting would make it sequential).

### 6. Cache

`greenproof/code/<area>.json`: `{ key, evidence, dropped, at }`. `key` = sha256 of (ruling 7): reader prompt version, model id (`GREENPROOF_CODE_MODEL` wins), base URL, reasoning effort (explicit or `low`), area entry and hints, `git rev-parse HEAD` when the root is in git, and the hash of the index's paths+sizes+mtimes. No `git status`: greenproof's own writes (laws, findings) would change it on every run, and the index hash already sees every edit of an indexed file. Same key → no reader run, outcome `cached`. The file is written next to laws and oracle (committed by the user like them). `--replay` never reads it.

### 7. Config

```yaml
explore:
  code:
    reader: agent        # agent | off (default agent)
    max_minutes: 8
    max_tool_calls: 250
    wait_seconds: 240
    max_usd: 0.30        # the reader's own USD cap (also added to the shared spend)
    max_tokens: 5000000  # the reader's own token cap (never counts toward model_tokens)
```

Missing repo (empty index) → reader off with a progress line, no degraded flag. `GREENPROOF_MODEL_MODE=replay` or `record` (cassettes) without an injected reader → off. `GREENPROOF_CODE_MODEL` replaces the model id for the reader only.

### 8. Report and progress

Report section `code: { outcome: 'done' | 'cached' | 'off' | 'failed' | 'timeout' | 'budget' | 'no-answer' | 'late', seconds, toolCalls, blocked, costUsd, tokens, facts, suspicions, dropped }` (`late` = not done by the wait, result kept for cache/round 2 when it arrives). Progress: `Код: чтение исходников (фон)`, `Код: фактов N, подозрений M (T с, $X)`, `Код: не дождались, отношения по поиску спецификаций`, warnings for failures. Degraded `code-reading` on failed/timeout/budget/no-answer/missing module.

### 9. Testing

- `code-tools`: index rules (skips, secrets, symlink out, `.git`), path escape answers, caps, masking.
- Evidence validation: quote match, kind rule, suspicion with/without kept facts, caps.
- Reader wiring with a fake `streamFn` (pi-agent-core accepts it): tool calls executed, `submit` ends the run, no `submit` → steer → `no-answer`, budget abort, max tool calls, time limit, usage charged.
- Cache key and reuse.
- `runExplore` flow with an injected reader: relations payload carries `code` when ready, falls back to `findSpecs` after the wait, round-2 goals get `suspicions`, failures only degrade.
- No live model in unit tests; existing cassettes stay valid (reader off in replay mode).

## Decisions taken without the owner (cost of a mistake)

- **pi-agent-core + own tools instead of pi-coding-agent.** The coding agent's read/grep/find/ls read any file the process can (shown by the spike) and bring sessions, settings, context files and extensions we would have to switch off one by one. Cost: we maintain four small tools; we lose pi's ripgrep speed (JS grep over ≤ 20 000 files is fine for one area).
- **The reader feeds relations and round-2 goals only**, not fact-law drafting or the model oracle. Fact laws are drafted before the human gate and the oracle is rewritten only when laws change; touching them would change what a human reviews. Cost: fact bugs get only better-aimed goals, not new laws, in this stage.
- **Wait 240 s, then fall back to `findSpecs`.** The relations call starts a few minutes into the run; the reader took 3-6 minutes in the spike. Cost: on a slow reader the first relations call misses its evidence; round 2 still uses the suspicions.
- **Implementation code is the map, never the truth.** Facts must quote tests/docs/schemas/translations; suspicions without such a fact only steer goals. Cost: an app with no tests/docs gets no relation from the reader (as today).
- **Cache in `greenproof/code/<area>.json`.** Saves 3-6 minutes and ~$0.05-0.15 per run on an unchanged repo. Cost: a stale cache if the repo state hash misses a change (every indexed file's size and mtime are in the key).
- **No bench run in this stage** (owner). The success criterion below is checked later.

## Success criterion (checked in a later bench run)

kimai-decimal-duration buggy, **blind**, deepseek-v4.1-flash: caught by the judge in at least 1 of 3 repeats; clean and decoy: at most 1 false finding per run on average. Then the 8 dev cases (needs `repo` for each case in `bench/e2e-bench/cases.yml`, today only kimai).
