# Faster explore when hunting with relation laws

Date: 2026-12-07. Owner's decision: 20 minutes of `explore` to find one bug like kimai-decimal-duration is too expensive; make it faster. Builds on `feat/spec-truth` (docs/superpowers/specs/2026-12-07-spec-truth-design.md).

## Goal and success criterion

Same case (e2e-bench kimai-decimal-duration, `buggy`, `hinted`, deepseek/deepseek-v4.1-flash): the bug is still caught by the judge, `explore` takes at most 8-10 minutes (app boot not counted) and costs no more than before. On `clean`: at most 1 false finding.

Non-goals: new kinds of laws, changes to fact-law drafting, the bench scoring. Anti-goal: a faster run that misses the bug, or one that turns `clean` noisy.

## Where the time goes (measured)

Baseline run on `feat/spec-truth` (fbdbacb), from the model-call log (`GREENPROOF_MODEL_LOG`, file time = end of call) and the report (`durationMs` 1 183 059 = 19.7 min, $0.265, 2.97 M tokens):

| Stage | Time |
|---|---|
| oracle, round 1 (attempt 1 cut, attempt 2 ok) | 5.1 min |
| goals | 0.2 min |
| agent records 4 goals + replays them + relations call | 5.9 min |
| oracle, round 2 (attempt 1 cut, attempt 2 ok) | 4.1 min |
| probes (8 stories) + goals round 2 | 0.7 min |
| agent round 2 (3 goals) + replays + repeat/suite of 2 candidates | 3.7 min |

Why the oracle needs a second attempt: the first attempt returns no answer at all. All 48 000 output tokens go into reasoning (`Ответ модели обрезан по лимиту токенов (48000): весь лимит ушёл на рассуждения`). The retry only adds "write shorter" to the payload and happens to fit.

Offline replays of the same logged payloads (scratch scripts, not committed):

| Call | provider default reasoning | `reasoning_effort: low` | reasoning off |
|---|---|---|---|
| oracle, deepseek | 227 s, **no answer** | 58-86 s, ok; sighted on walk 2 (original 3), 0 walk violations | 5-18 s, ok; sighted 2, 1 false walk violation |
| oracle, qwen/qwen4-35b-a3b | 191 s, ok; sighted 1, false walk violations | 111 s, ok; sighted 2, 0 walk violations | not tried |
| relations, deepseek | 27 s | 41 s | 4 s, worse rules |
| one agent step, deepseek | 0.5-1.3 s | 0.4-0.9 s | 0.5-0.6 s |

So: (1) the oracle call is the single largest waste and `low` fixes it for both models without losing quality; (2) agent time is browser time (page loads, login, settle, replays), not model time, so it only shrinks by doing fewer or overlapping steps.

## Approaches considered

- **A. Only tune reasoning** (oracle at `low`). Cheap, saves about 7 min, gets to about 12-13 min. Not enough alone.
- **B. A + relations out of the model oracle + overlap model calls with browser work.** Relations are checked by code from a table of expected outputs the relations call returns; the oracle never rewrites for relations; the relations call and the round-2 oracle run in the background while the agent and the probes use the browser. Estimated 8-10 min. **Chosen.**
- **C. B + write oracle round 1 while the agent records round 1.** Another ~1 min, but goals need the sighted laws and every played story needs the oracle: the round-1 flow would have to defer all checks. Deferred until B is measured.
- **D. Cut the agent (fewer goals, fewer steps).** Saves minutes, but round-1 and round-2 goals are also how fact bugs in the other 22 cases are found. Only the narrow part is taken: round-2 goals stop re-testing fields whose probes already ran.

## Design

### 1. Oracle calls default to `reasoning_effort: low`

`writeOracle` (both rounds) asks the model client for `reasoning_effort: low` when neither `explore.model.reasoning_effort` nor `GREENPROOF_LLM_REASONING_EFFORT` is set. An explicit setting wins. Other calls keep the provider default (they are short and did not truncate). `ModelClient.generate` gets an optional per-request `reasoningEffort` used only when the config has none.

### 2. Progress lines with elapsed time

With `GREENPROOF_PROGRESS_TIMES=1` the CLI prefixes each `explore` progress line with the elapsed time since start, `[+03:12]`. The bench sets it, so `out/logs/explore.log` shows where each attempt spends its time. Off by default: no change to normal CLI output.

### 3. Relations are checked by code, not by the model oracle

**Expected-output table.** The relations call returns, per relation, `expect: [{ value, shown }]`: for every probe value and every value typed into that field in the given stories, the text that must be visible after saving (in the display format the stories show after save), computed from the rule in exact arithmetic. Validation: every value of one `same` probe group has the same `shown`; entries for values not in probes or stories are dropped; a relation with no usable entry is dropped (`no-expect`). The law keeps `expect` (laws file schema: optional `expect: [{ value: string, shown: string }]` on relations). Probe values without an `expect` entry are not played.

**Check** (`relationViolations(law, rec)`, host code, no model, no sandbox): for a recording with a fill of `law.input.locator` before a save (`inputFills`): `v` = the filled value; no `expect` entry for `v` (trimmed, exact) → no check. `before` = the highest count of `shown` as a whole token (not touching digits, letters, `:`, `.`, `,`) over the observations before the first fill; `after` = the highest count over the observations from the save to the end. Violation when `after <= before`: `expected` = `shown`, `actual` = the tokens of the same shape (digits replaced by `\d+`) whose count grew after the save, joined (or "не видно на экране" when none), `facts` = one `screen` fact with the role of the aria line where the first grown token sits (else `text`), `evidence` = the save request (`POST /path`).

**Where it runs.** `CompiledOracle` gets optional `relations: Law[]`; `checkStories` appends relation violations of each run to what the sandboxed oracle returned, and drops any violation the model oracle reports for a relation law id. Every caller (play, self-check, final self-check, repeat, suite check, `--replay`) gets relation checks without change. `withRelations(oracle, laws)` attaches the active relations with `expect`; it is applied wherever `c.oracle` is set.

**The model oracle no longer sees relations.** `writeOracle` gets fact laws only; the `relations` excerpts parameter and the "kind 'relation'" rule of the oracle prompt go away. Self-check of relations stays as it is (input corruptions over played recordings through `checkStories`), now served by the code check.

### 4. Relations drafted early, in the background

In agent mode round 1 records and plays one goal at a time (record → adopt → play), instead of recording all goals and then playing them. As soon as a played story has an input followed by a save, `draftRelations` starts in the background over the stories played so far, while the agent records the next goals. After round 1 the result is awaited and merged as today. If round-1 stories brought input fields that the first call did not see, one more relations call runs for them (existing one-draft-per-field dedupe prevents duplicates).

### 5. Round-2 oracle only for new screens, in the background

The round-2 refresh happens only when there are new screens (relations no longer trigger it). It starts in the background; probes and round-2 goals/recording run meanwhile with the round-1 oracle. At the end it is awaited; if it is built and does not lose fact sight on the walk, it is adopted with `adoptOracle`, which re-checks the walk and every played recording (round 2 included) without replay. A failed refresh no longer skips round 2: round 2 simply keeps the round-1 oracle (degraded `oracle-round2` as today).

### 6. Round-2 goals skip probed relations

Relations whose probe stories were played are left out of the round-2 goals payload; only relations without probes are passed (`probes` field, as today).

### 7. Oracle calls ask OpenRouter for the fastest provider (added after the interim bench run)

Interim run after parts 1-4 (13m34s, $0.14, caught): oracle round 1 still took 3:06, because its first attempt failed with `Ответ модели не JSON: Unexpected end of JSON input`; round 2 took 3:24. Replaying the logged round-1 payload at `low` (3 calls with default routing, 3 with `provider.sort: "throughput"`):

| Routing | Provider | Time | Result |
|---|---|---|---|
| default | Relace | 64 s | empty content, `finish_reason: stop` (all tokens were reasoning): the "not JSON" failure |
| default | DeepInfra | 67 s | ok |
| default | Parasail | 124 s | ok |
| throughput | Crusoe | 23 s, 31 s, 33 s | ok |

So time and the failed attempts depend on which provider OpenRouter picks. `ModelClient.generate` gets an optional per-request `fast?: true`; with an OpenRouter base URL it merges `provider.sort: "throughput"` into the request body, unless `explore.model.extra_body.provider.sort` is set. Other providers ignore it. Only `writeOracle` passes it. An empty answer with `finish_reason: stop` is reported like a reasoning-only cut (`весь лимит ушёл на рассуждения`-style message: `пустой ответ`), so the retry note is right.

Decision without the owner: the fast provider costs about twice per token (Crusoe $0.21/$0.88 per M vs DeepInfra $0.11/$0.34 for deepseek-v4.1-flash), about +$0.01-0.02 per run for two oracle calls. The agent's many calls keep the default (price-weighted) routing. Cost of a mistake: a few cents per run; an explicit `provider.sort` in `extra_body` turns it off.

## Decisions taken without the owner (cost of a mistake)

- **Oracle at `low` by default.** Measured equal or better on both models for this case. Cost: on some other app a harder oracle may need more reasoning and lose sighted laws; the user can set `reasoning_effort` explicitly.
- **Expected outputs as a model-computed table, not model-written code.** No new sandbox surface, trivially stored and replayed in CI. Cost: values outside the table (e.g. typed by the agent in round 2) are not checked; a model arithmetic mistake gives a false finding with a visible expected/actual pair (findings of draft relations are provisional).
- **Presence check instead of a located output.** The result must appear somewhere on the screens after save more often than before. Cost: misses when the expected text already shows as often elsewhere (e.g. a timer `0:00`), never a false alarm from that; a list that drops the oldest row on save could push out an older row with the same text so the count does not grow (false alarm); rare in test stands with short lists, and the finding still goes through repeat and is provisional.
- **Round 2 runs even when the oracle refresh fails.** Before, a failed refresh skipped round 2. Cost: round-2 stories are checked by the round-1 oracle, which does not model new screens; facts it cannot model are not checked (it does not know those steps), so the risk is missed bugs, not false ones.
- **No overlap of oracle round 1 with the agent (approach C)** until B is measured.

## Verification

1. Unit tests for each part (table validation, `relationViolations`, `checkStories` merge, reasoning default, progress times, flow order with fakes).
2. Full `explore` unit project once before the final commit.
3. Bench, one at a time, after `greenproof-31` says the bench is free: kimai-decimal-duration `buggy` `hinted` deepseek, then `clean` `hinted` deepseek; judge with a different model. Report time (`durationMs`), cost, caught or not, false findings on `clean`, compared with the baseline above.
