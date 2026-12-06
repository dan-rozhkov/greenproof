# Truth for relation laws comes from the app's own specs and tests

Date: 2026-12-07. Owner's decision: explore takes "what is right" from the specs and tests of the user's application, not from the model's general knowledge. Supersedes the plan 9 rule "truth without hints = domain knowledge" (docs/superpowers/specs/2026-12-06-relation-laws-design.md).

## Why

Plan 9 check on e2e-bench, case kimai-decimal-duration (buggy, qwen/qwen4-35b-a3b, 1 repeat): the relation was built on the right field with 8 probes, but the model wrote the rule "an entered number is not treated as decimal hours", so no decimal probe was played and the bug (8.20 must give 8:12) was missed. Blind: 7 false findings from a `domain` relation about the activity name. The judge: 0/2.

Kimai's own repository at the buggy release 2.63.0 already states the truth: `tests/Utils/DurationTest.php` expects `'1.5' → 5400` and `'1,5' → 5400` seconds in decimal format. The tests pass on the buggy release (1.5 is exact in binary), but a relation built from that test, with probes like `8.2` and `0.1`, catches the truncation. That is the product story: the user's tests say what a field means, greenproof checks the values the tests did not try.

Today explore reads only `*.spec|test.(ts|js|mjs)` files and loads them in alphabetical order until 120k characters. It sees nothing in a PHP, Python or Go repository, and in a big repository it loads unrelated files. The bench runs explore in an empty work folder, so the model sees no repository at all.

## Design

### 1. `explore.repo`

Optional path (absolute, or relative to the folder of `greenproof.yml`), default `.`. The root of the app's own repository where specs and tests are searched. The bench sets it to a clone of the app at the release under test.

### 2. Spec search (`packages/explore/src/spec.ts`)

`findSpecs({ root, fields, budgetChars })` returns `SpecExcerpt[]` = `{ file, kind: 'test' | 'doc' | 'schema' | 'i18n' | 'code', fields: string[], text }`. Language-agnostic, no model.

- Keywords per field from the input locator: role name / label, `name`/`id` attribute, placeholder; split on non-letters and camelCase, lowercased, length ≥ 3, stop words dropped (form, edit, input, field, name, select, textbox, combobox, button, create, new, save, value, type, the, and, ...). A field with no keyword is skipped.
- File list: walk `root`, skip `node_modules`, `vendor`, `.git`, `dist`, `build`, `var`, `cache`, `.cache`, `coverage`, `public/build`, the secret globs of `context.ts`, binary files, files over 1 MB, minified files (a line over 1000 characters in the first 8 KB).
- Kind: `test` (a path segment `test`, `tests`, `spec`, `__tests__`, or a basename like `*Test.*`, `*_test.*`, `test_*.*`, `*.spec.*`, `*.test.*`), `schema` (openapi/swagger/json-schema/`*.graphql`), `doc` (`*.md`, `*.rst`, `*.adoc`, `docs/`), `i18n` (`translations/`, `locales/`, `i18n/`, `*.xlf`, `*.po`), else `code`.
- Score per file and field: basename contains a keyword +10, other path part +3, content hits (whole word, case-insensitive) up to +10, kind bonus test +6, schema +4, doc +3, i18n +1, code 0. Files with no path and no content hit are out.
- Per field the 3 best files, at least one `test` file among them if any test file matched. Excerpt: hit lines ±6 lines, merged, ≤ 3000 characters per file (the start of a data provider / table is kept whole when it fits). One file used by several fields appears once with all field names. Total ≤ 24 000 characters (fields in story order; what does not fit goes to `truncated`).

### 3. Relations use only spec truth

`draftRelations` (after round 1) builds the field list from the fills before save in the played stories, calls `findSpecs`, and stores the result in `context.spec` (the round-2 oracle sees it too). Payload gets `spec`; `sources` = spec files + test/source files + `hints`; `domain` is no longer allowed.

Response schema gains `evidence: string`: a verbatim quote (one or more lines) from the named source that states the rule. Validation: the quote, with whitespace collapsed, must occur in that source's text (spec excerpt, test or source file, or hints); otherwise the relation is dropped with `evidence-not-in-source`. The law keeps `evidence` (laws file schema, optional field) so a human sees why.

Prompt: the rule says what the source says, not what the model expects; a relation is proposed only for a field the source covers; probes are values in the formats the source lists (each listed format at least once, e.g. comma and dot decimals) plus values the source did not try: not exact in binary (0.1, 0.2, 1.15, 8.2, 3.4), rounding boundaries, zero; an observation that contradicts the source is a bug candidate, never a reason to bend the rule.

### 4. Oracle

`writeOracle` payload gains `spec` (round-2 refresh): the check of a relation follows the cited source.

### 5. Bench

`cases.yml` gets an optional `repo: { url, refs: { buggy, clean, decoy } }` per case (the app's public repository and the release tag of each variant; for Kimai 2.63.0 / 2.64.0 / 2.64.0, from the image tags the case boots). Before an attempt the harness makes a shallow clone `git clone --depth 1 --branch <ref>` into `.cache/apps/<app>-<ref>` (once) and writes its absolute path into `explore.repo` at both levels: the app's repository is what a real user has, it is not a hint. Not in git (`.cache/`).

Not allowed as truth at `blind`: any file of the e2e-bench repository (their tests, bug text, oracles). The harness never points `explore.repo` into the e2e-bench clone.

## Decisions taken without the owner (cost of a mistake)

- **`domain` dropped for relations.** An app without tests/docs gets no relation laws. Cost: lost recall on such apps; the failed run showed `domain` gives both the missed bug and 7 false findings, so it is removed, not kept as a fallback. Easy to bring back behind a flag.
- **Fact laws are not changed** in this stage: they already need a source from the context, and the failure was in relations. `context.spec` is not added to fact drafting yet.
- **Clean variant reads 2.64.0**, the release with the fix, which may carry a regression test for the bug. That is fair: it is the user's repository at the commit under test, and the clean variant measures false findings, not recall.
- **Keyword search, not embeddings or a model call.** Cheap, deterministic, testable. Cost: a field whose label shares no word with the code (e.g. translated labels) finds nothing; the `name` attribute usually carries the code word (`timesheet_edit_form[duration]`).

## Success criterion (stage 1)

kimai-decimal-duration buggy: the bug is caught by the judge on at least one level (blind or hinted) with qwen/qwen4-35b-a3b and with deepseek/deepseek-v4.1-flash; then clean and decoy of the same case: at most 1 false finding each. If caught, propose the 8 dev cases run (failure criterion in docs/09-bench.md).

## Added during the live check

- **Implementation code is never the truth** (d7e34cb). The first live run (qwen, hinted) cited the buggy `src/Utils/Duration.php` and wrote `8.20 → 8:11` as the rule. Spec search now returns tests, docs, schemas and translations only; relations get no area source files; the prompt asks for the meaning the source states in exact arithmetic.
- **No zero probes** (763ec9a). On Kimai a zero duration saves a running entry, not a `0:00` one, and the relation expected `0:00`: a false finding. Cost: the zero boundary is no longer probed.
- `GREENPROOF_MODEL_LOG=<dir>` writes every model call (redacted payload and answer) for debugging.

## Results (kimai-decimal-duration, hinted, 1 repeat, judge qwen/qwen4-35b-a3b)

| hunter | variant | caught / false | time | cost |
|---|---|---|---|---|
| deepseek/deepseek-v4.1-flash | buggy | caught (8.20 → 8:11, expected 8:12, from tests/Utils/DurationTest.php); 1 extra finding on probe `0`, fixed in 763ec9a | 20m37s | $0.26 |
| deepseek/deepseek-v4.1-flash | clean | 0 findings (relations built, 8 probes played) | 16m05s | $0.14 |
| deepseek/deepseek-v4.1-flash | decoy | 0 findings (8 probes played) | 19m04s | $0.18 |
| qwen/qwen4-35b-a3b | buggy | not caught: run 1 cited the implementation; run 2 (after d7e34cb) proposed no relation, cause not logged | 14m / 11m | $0.08 / $0.05 |

Owner's decision 2026-12-07: deepseek/deepseek-v4.1-flash becomes the default explore model; qwen/qwen4-35b-a3b judges the bench. Blind level and the qwen miss are open.
