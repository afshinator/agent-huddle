# Why copied measurements keep becoming wrong

Research date: 2026-11-28. Source checkout: `7dfb1a0b7f6e532ccd034cc34bf8888626daf464`.
Scope: agent-huddle's instructions, tests, ticket bodies, publication/checking paths, and read-only inspection of claim-check. This is a recommendation, not an implemented change.

## Recommendation

Stop storing mutable measurements as current facts in maintained prose. Store the scoped command or symbol/search instead. Keep captured output only as explicitly historical evidence, tied to the checkout revision, command and observation time. Keep numeric requirements and regression expectations when the number defines correctness rather than describes a changing tree.

Enforce that distinction with a shared, narrowly scoped Markdown check in agent-huddle, used by its doc tests and ticket preflight, and runnable against a draft before `gh issue create/edit`. Update the existing author/reviewer prompts to require that check and distinguish recorded assertions from the rest of the ticket. Do not add another promise to an instructions file and call the problem solved.

A checker can reject known copied-measurement forms and unversioned positional prose. It cannot prove arbitrary natural-language numbers correct. Ambiguous cases remain review work, and publication through direct `gh` commands can bypass a local checker.

## Verified causes and required dispositions

### The broad rule exists, but the automated checks cover something narrower

`AGENTS.md`, the bullet starting **Numbers: state the derivation, not the value**, already requires derivation commands and restricts retained measurements to dated findings with commands. There is no missing general rule.

`test/doc-pointers.test.ts`, test **no prompt states a measurement a reader cannot re-derive**, scans Markdown only under `rooms/templates`. Its `banned` expressions recognize selected phrases for hits, tests, assertions, rows and files. It does not read GitHub issues or generally scan docs. The prompt located by this command contains measured claims/time/tool-call prose outside those patterns:

```sh
rg -n '24 claims|0.15 s|25 minutes' rooms/templates/ticket-resolver1-claims/prompts/lead.md
```

Observed output at the research revision:

```text
74:   sentence both agents re-derive 24 claims the block settled in 0.15 s — run 007 spent 25 minutes and
```

The pointer test **every file:line reference in decisions.md and STATUS.md resolves** checks file existence and whether the final line exceeds the file's length. It does not check whether that line still contains the cited implementation. An unrelated line insertion can invalidate the meaning while leaving the test green.

Disposition: keep these inexpensive checks, but describe their limits accurately. Extend measurement checking through a shared implementation instead of adding a second independently maintained pattern list. Use symbol/search references in maintained prose; retain position checks only where position itself matters or the reference is pinned to historical content.

### Evidence snapshots and current instructions are being mixed

Claim-check's `docs/proof-rules.md`, **Procedure**, requires the actual command and verbatim stdout to be pasted into a ticket. Its **Ticket shape** also requires the source commit, which is essential context. The current bodies of tickets 86 and 87 instead say “Measured today” and carry copied line-number output without identifying the evidence revision.

Re-read the source bodies with:

```sh
gh issue view 86 --repo afshinator/agent-huddle --json body --jq .body
gh issue view 87 --repo afshinator/agent-huddle --json body --jq .body
```

Ticket 87's prose and updated records even name different positions for the same old statement. This command reads the actual published ticket, not a local draft:

```sh
gh issue view 87 --json body --jq .body |
  rg -n 'coordinator.ts:332|:179-182|"line": 334|"line": 787'
```

Observed excerpts:

```evidence
revision: 7dfb1a0
observed: 2026-11-28
command: gh issue view 87 --json body --jq .body | rg -n 'coordinator.ts:332|:179-182|"line": 334|"line": 787'
output:
14:src/coordinator.ts:332:            if (!this.chat.end(agent.id)) this.printAgentText(agent.handle, r.lastText);
38:In: `src/chat-stream.ts`, `src/coordinator.ts` (`:332`, `:179-182`, `:784`), `src/store.ts` (`onAppend` and its
58:  { "id": "r4-3-the-coordinator-prints-the-fallback", "phase": "before", "kind": "line-is", "file": "src/coordinator.ts", "line": 334, "text": "            if (!this.chat.end(agent.id)) this.printAgentText(agent.handle, r.lastText);" },
59:  { "id": "r4-4-and-the-append-hook-repeats-the-rule", "phase": "before", "kind": "line-is", "file": "src/coordinator.ts", "line": 787, "text": "    if (msg.kind === \"agent\") return;" },
```

The evidence supports a duplication failure: the same fact is stored in prose output, scope prose and structured records, and updating the records did not update the other copies. Whether particular prompts caused an earlier erroneous answer is an inference, not something these files alone establish.

Disposition: current-state instructions name the derivation, not its latest answer. Historical proof is labelled with revision and time and is not reused as a live premise. Do not continually re-anchor closed tickets' historical observations to new code.

### A passing block does not certify the prose or the choice of measurement

The executable `claim-check` shell entry runs `bin/claim.mjs`. Its `derive` implementation agrees with `bin/claim.ts`: `count` counts matching lines; `site-list` returns `file:line` entries; `flip` changes the expectation rather than the source/query.

Disposable fixtures were run through that actual shell executable. Fixture setup:

```text
probes/measurement-research/target.ts:
// MEASURE_TOKEN MEASURE_TOKEN
```

Records selected the explicit file. A `count` expected one matching line, a `site-list` expected the file at line one, and another `count` deliberately searched for `MISSPELLED_MEASURE_TOKEN` with expected zero. Commands:

```sh
CC=/Users/afshin/Documents/dev/_system/tools/claim-check/bin/claim-check
rg -o MEASURE_TOKEN probes/measurement-research/target.ts | wc -l
"$CC" run probes/measurement-research/records.json --json
"$CC" flip probes/measurement-research/records.json --json
```

Observed: occurrence count `2`, checker matching-line count `1`; all records passed `run`, and `flip` reported no insensitive or unresolved records, including the misspelled query. After an unrelated comment was inserted above the matches, `site-list` disagreed (`target.ts:2` rather than `target.ts:1`) while both counts still passed.

Disposition: retract the earlier claim that `site-list` is position-independent. Choose the measurement unit and scope deliberately. Keep `line-is`/nonempty `site-list` for assertions that actually depend on positions, not merely to locate a symbol. A zero-match query needs evidence that it would find the intended thing when present; `flip` alone does not provide that evidence. Retain exact expectations for real invariants, rather than replacing them with whatever the current tree happens to produce.

### The ticket lint does not implement the proposed numeric safeguard

In `claim-check/bin/claim.ts`, the `lint` branch recognizes **Acceptance criteria** headings and processes column-zero numbered first lines. It does not generally validate Problem prose, continuation lines, or a **Definition of done** heading. It exits successfully even when it emits advisory diagnostics.

A disposable Markdown fixture contained this deliberately false prose (the digits are the fixture's content, not a measurement of any checkout):

```evidence
revision: 7dfb1a0
observed: 2026-11-28
command: the contents of probes/measurement-research/unsupported.md, quoted as the lint input
output:
## Problem
The repository has 999999 files and 999999 tests. See src/store.ts:1 for its implementation.

## Definition of done
1. Remove stale copied measurements without changing required timeouts.
```

With a valid, unrelated claims block appended, this command:

```sh
"$CC" lint probes/measurement-research/unsupported.md --json
```

returned:

```json
{"unsupported":0,"unaccounted":0,"unverified":0,"implied":0,"items":[]}
```

This is not proof that the fabricated numbers are correct; the checker never asked about them. The live lint on ticket 87 returned unsupported-word diagnostics, but no criterion-coverage diagnostics for its **Definition of done** section.

In agent-huddle, `src/launch.ts`, `cmdClaims`, reads only lint's `unverified` field. `claimsRows` makes that diagnostic nonfatal. Adding a new advisory message to the external tool would therefore not automatically protect this launch path.

Disposition: add measurement-specific checking where agent-huddle consumes the ticket, with an explicit result that its caller handles. Keep semantic criterion coverage advisory rather than attaching decorative rows just to satisfy a gate. Report “recorded assertions passed”, never “all details verified”, when only the claims block ran.

### Reuse can preserve an old ticket body

`src/launch-plan.ts`, `case "ask"`, preserves an existing generated ask and prints a reuse message. This intentionally protects human edits. `src/launch.ts`, `askedFrom`, embeds the ticket as the binding spec and makes a fresh `gh issue view` optional. This is a verified route for old prose to persist, not proof it caused a particular count error.

Disposition: at reuse, report whether a generated ask corresponds to the current ticket body, or require a fresh read before treating its premises as current. Do not silently overwrite edited asks or explicit `--run` files. Treat this as a separate freshness concern, not a prerequisite for the measurement mitigation.

## Smallest implementation worth doing

1. **Authoring contract:** amend the existing prep/resolver prompts and the numbers bullet, not another standalone rule. Maintained prose uses symbol plus scoped command. Captured outputs belong to a versioned evidence section. Distinguish observations from requirements, identifiers, examples and regression expectations. Recheck a query before promoting old evidence to a new current-state claim.
2. **Shared local checker:** extract the present measurement check so docs/tests and ticket-body preflight use the same logic. Expose a local-file invocation for checking a draft before publishing. Reject high-confidence mutable-inventory statements and unversioned source-line assertions; flag ambiguous wording for review. Do not reject every digit or colon-number expression. Check the whole maintained prose, not only numbered criteria. Explicit historical evidence fences may contain observations and positions when their provenance is supplied.
3. **Actual integration:** invoke it from the existing doc gate and `cmdClaims`, and require the draft invocation in the authoring instructions before `gh issue create/edit`. Make a definite copied-measurement violation actionable at preflight; do not merely add an ignored JSON counter. A direct `gh issue edit` remains a bypass unless separately mediated. No new room or external service is needed.
4. **Focused verification:** add fixtures for numeric and worded inventory claims, continued paragraphs, supported heading variants, historical output, requirement values, issue IDs and dates. For symbol-based checks, demonstrate an irrelevant inserted line leaves the result unchanged and an actual invariant violation fails. Test the caller's refusal path as well as the checker's diagnostics. Any retained doc default should use source-derived expected values like `test/doc-defaults.test.ts`, not a second copied literal.

Start with agent-huddle. A shared-tool implementation could later live in claim-check if its owner approves, but no `_system` change is required to start and none was made for this research. Do not claim a new local safeguard automatically covers other repositories, all direct issue edits, or free-form chat.

## Rejected fixes

- **Another “be careful” reminder alone:** the rule already exists, while the bypassing inputs demonstrably pass the actual tools.
- **Ban all numbers or all `:NNN` text:** would confuse specifications, issue IDs, timestamps, URLs, historical evidence and test expectations with mutable measurements, and would miss worded counts.
- **Replace every `line-is` with `site-list`:** both can depend on line positions.
- **Automatically refresh every expected value:** it can bless a real regression; expectations defining correctness must remain independent of observations.
- **Treat `run` + `flip` + zero lint counters as full verification:** the misspelled-selector and fabricated-prose probes disprove that interpretation.

## Checks performed and limits

Executed during this research:

```sh
bun test test/doc-pointers.test.ts test/doc-defaults.test.ts test/launch.test.ts test/template-prompts.test.ts
```

Observed output:

```text
100 pass
0 fail
Ran 100 tests across 4 files.
```

This passing result coexists with the bypasses above. It proves the existing tests ran successfully, not that they cover mutable prose measurements.

Independent read-only reviews inspected local source and prompts; those workers could not run shell/GitHub tools. Remote ticket reads and disposable executable probes were performed by the parent session. Scratch probes were removed after collection. No source, ticket, global instruction or `_system` files were changed, and nothing was committed or pushed.
