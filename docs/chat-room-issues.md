# Chat-room behavior — findings and status

Ongoing status for defects and observations found during reviews of chat-room runs. Run notes under
[`runs/`](runs/) hold raw evidence and replay commands. [`decisions.md`](decisions.md) holds the
rationale, and the linked issues and pull requests hold discussion and artifacts. Update this file after
each run review.

## Summary

- The `dev-room-5` run `004-monday-night-05` ([run note](runs/2026-12-21-004-monday-night-05.md)) landed and
  closed #162, #185, #184. It booted on the previous run's fixes and validated #170, #172, #180 and #183
  live; #181 and #182 booted with the fix but their trigger shapes did not occur. #184 reproduced live
  during its own design review and was fixed later in the run. New fixed observation: a recovered
  mid-turn provider error stayed on the turn verdict, so the room retried a completed proposal and the
  retry replied handle-less status until the human nudged; fixed in `src/real/pi-agent-client-real.ts`.
- The `dev-room-5` run on current `main` ([run note](runs/2026-12-21-003-monday-ag-4.md)) landed and closed
  #170, #182, #183, #181, #180, #172, #169. The #168 continuation reset held live: reminders no longer
  duplicate room messages. #162 recurred and was mis-closed as already fixed; it is reopened. New from the
  run: #184 (a guard reminder continuation discards the pre-reminder reply and can halt the room) and #185
  (read-only `gh issue view`/`git branch` caps refused contrary to the prompt).
- The earlier `dev-room-5` run ([run note](runs/2026-12-21-002-monday-2-agent-huddle.md)) landed and closed
  #179, #178, #176, #177 and validated #175; its fixes for #168, #176 and #177 were not in its booted room,
  so the pre-fix behaviour recurred there. The next run booted those fixes and validated #170, #172, #180
  and #183; #181 and #182 booted with the fix but their trigger shapes did not occur.

## Findings from reviewed runs

| Finding | Source | What changed | Result |
| --- | --- | --- | --- |
| [empty turn after interjection aimed at another seat halts the chain](https://github.com/afshinator/agent-huddle/issues/154) | [run note](runs/2026-12-19-004-friday3.md) | Prompt tells a seat that an interjection aimed elsewhere does not silence its turn; test in `test/prompts.test.ts` | Closed; no recurrence in the monday1 run |
| [forbidden read missed inside command substitution](https://github.com/afshinator/agent-huddle/issues/155) | [run note](runs/2026-12-19-004-friday3.md) | Guard inspects command substitutions, backticks, heredocs, comments and arithmetic shifts; tests in `test/room-guard.test.ts` | Closed; holds in the monday1 run |
| [self-handle message draws no reminder](https://github.com/afshinator/agent-huddle/issues/156) | [run note](runs/2026-12-19-004-friday3.md) | Guard detects a message carrying only its own handle and passes the handle separately from the id | Closed; holds |
| [reminder over-fires on status answers and re-pings an addressed peer](https://github.com/afshinator/agent-huddle/issues/157) | [run notes](runs/2026-12-19-004-friday3.md), [friday4](runs/2026-12-19-005-friday4.md) | Reminder fires only on a direct hand-off; status prose and an already-addressed peer are suppressed | Closed; holds |
| [broadcast deliverable ownership race](https://github.com/afshinator/agent-huddle/issues/158) | [run note](runs/2026-12-19-005-friday4.md) | Prompt names the implementer as owner of a broadcast deliverable | Closed; holds |
| [design ping read as commit review](https://github.com/afshinator/agent-huddle/issues/159) | [run note](runs/2026-12-19-005-friday4.md) | Prompt tells the implementer a design ping is not a commit review | Closed; holds |
| [waiting seat replies without a handle](https://github.com/afshinator/agent-huddle/issues/160) | [run note](runs/2026-12-19-005-friday4.md) | Prompt tells a waiting seat to name the peer with a handle | Closed; holds |
| [`head`/`tail` on a pipe refused with read-tool reason](https://github.com/afshinator/agent-huddle/issues/161) | [run note](runs/2026-12-19-005-friday4.md) | Guard uses the pipe rule for stdin truncation and the read rule for file slices | Closed; the classification is right, the pipe rule itself is now #175 |
| [erase chords concatenate handles](https://github.com/afshinator/agent-huddle/issues/162) | [saturday run note](runs/2026-12-19-021-saturday1.md) | `InputBuffer` handles Option+Delete, `Ctrl-W` and `Ctrl-U` | Closed; holds |
| [peer review replies get no reminder](https://github.com/afshinator/agent-huddle/issues/163) | [saturday run note](runs/2026-12-19-021-saturday1.md) | Guard nudges a handle-less reply after a peer request and names the sender | Closed; holds |
| [status-answer shapes still trigger reminder](https://github.com/afshinator/agent-huddle/issues/164) | [saturday run note](runs/2026-12-19-021-saturday1.md) | Status classification treats sentence-start `found` and `and` as status prose | Closed; holds |
| [how the theme-switch Playwright measurement runs](https://github.com/afshinator/afshin-me/issues/26) | [run note](runs/2026-12-19-005-friday4.md) | Decision landed in `afshin-me` | Closed |
| [guard continuation keeps the pre-reminder reply](https://github.com/afshinator/agent-huddle/issues/168) | [monday1 run note](runs/2026-12-21-001-monday1.md), [monday-2 run note](runs/2026-12-21-002-monday-2-agent-huddle.md) | Reset the continuation boundary on `entry_appended` (`entry.customType === "room-mention-reminder"`), replay the recorded pi stream fixture | Closed at `374f8d8`; holds in the monday-ag-4 and monday-night-05 runs |
| [a settle-timeout halt is silent: no stop line and no retry](https://github.com/afshinator/agent-huddle/issues/176) | [monday1 run note](runs/2026-12-21-001-monday1.md) | Turn loop retries a no-text timeout once with a report-only prompt and appends the stop line on a repeat (`dd8b177`) | Closed by the monday-2 run; reproduced live in that run before the fix landed |
| [a handle inside quoted evidence or a code span dispatches a spurious turn](https://github.com/afshinator/agent-huddle/issues/177) | [monday1 run note](runs/2026-12-21-001-monday1.md) | Guard reminds at settle when a handle appears only in quoted evidence; router reports doubled `@@` mentions; dev-room-4 prompts add the quoted-evidence rule (`5f12cce`) | Closed; reproduced live in the monday-2 run before the fix booted |
| [`rg` no-match reported as a failed call with no output](https://github.com/afshinator/agent-huddle/issues/178) | [monday1 run note](runs/2026-12-21-001-monday1.md) | `tool_result` handler labels no-match searches and keeps the failure-marker tail with a both-ends notice (`73391ac`, `8e646f3`) | Closed |
| [`test/room-guard.test.ts` reads the seat's ambient handle](https://github.com/afshinator/agent-huddle/issues/179) | [monday1 run note](runs/2026-12-21-001-monday1.md) | Tests pin `AH_AGENT_HANDLE` and add a reviewer-environment regression check (`d66b443`) | Closed; landed in the monday-2 run, reviewer gate green after |
| [oversized framed block wedged the room's stdin](https://github.com/afshinator/agent-huddle/issues/167) | [monday1 run note](runs/2026-12-21-001-monday1.md) | Oversized lines go straight to the relay; the relay is truncated before it is tracked and started before boot | Closed; found by the reviewer and by dev2 independently |
| [human-facing timeouts printed raw milliseconds](https://github.com/afshinator/agent-huddle/issues/174) | [monday1 run note](runs/2026-12-21-001-monday1.md) | `formatDuration` reports minutes or seconds in every human-facing notice | Closed |
| [the pipe rule refused the prompt's own remedy and had no satisfiable form for search output](https://github.com/afshinator/agent-huddle/issues/175) | [monday1 run note](runs/2026-12-21-001-monday1.md) | Guard allows a read-only producer, allows a gate step behind `set -o pipefail`, and closes bash for the turn on a repeat; prompts and D66 amended | Validated in the monday-2 run: pipe refusals drop by rule, read-only pipes pass, escalation recovered; gate piped into `rg`/`tee` remains (#181) |
| [empty reviewer reply drops a hand-off / clean empty dev3 turns halt routing](https://github.com/afshinator/agent-huddle/issues/170) | [monday1 run note](runs/2026-12-21-001-monday1.md) | dev-room-4 and dev-room-5 prompts require a non-empty no-review reply (`1664083`) | Closed; validated live in the monday-night-05 run |
| [dev3 sends design holds and requests work before a design handoff exists](https://github.com/afshinator/agent-huddle/issues/172) | monday1 run | dev-room-4/5 prompts require a real handoff before dev3 verdicts and gate dev1's design handoff on dev2 (`43e6927`) | Closed; validated live in the monday-night-05 run |
| [dev2 verdict shape carries no handle](https://github.com/afshinator/agent-huddle/issues/180) | monday-2 run note | dev-room-4/5 dev2 verdict shape carries `@dev1` (`7ac557a`) | Closed; validated live in the monday-night-05 run |
| [gate piped into rg/grep/tee hides exit status](https://github.com/afshinator/agent-huddle/issues/181) | monday-2 run note | Guard refuses gate pipes to any consumer and tracks `pipefail` per segment (`e5fe285`..`e86039f`) | Closed; booted with the fix in the monday-night-05 run, trigger not exercised |
| [D68 echo rule drops repeated prompt-mandated `design holds` verdict](https://github.com/afshinator/agent-huddle/issues/182) | monday-2 run note | Echo rule narrowed to the same incoming message (`3cfcf81`) | Closed; booted with the fix in the monday-night-05 run, trigger not exercised |
| [room-guard reminder fires on closing reports](https://github.com/afshinator/agent-huddle/issues/183) | monday-2 run note | Guard ignores quoted bare names and peer verdict openers (`f502c4a`) | Closed; validated live in the monday-night-05 run |
| [launcher prints a moved-worktree warning after a merged room](https://github.com/afshinator/agent-huddle/issues/169) | monday1 run note | Suppress the warning for clean landed worktrees (`d506aa7`) | Closed by the monday-ag-4 run |
| [input strip ignores word/line erase keys, leaving stale prefixes](https://github.com/afshinator/agent-huddle/issues/162) | [monday-ag-4 run note](runs/2026-12-21-003-monday-ag-4.md), [monday-night-05 run note](runs/2026-12-21-004-monday-night-05.md) | `InputBuffer` decodes CSI-u Backspace/Ctrl-U/Ctrl-W and CSI `3~` delete with any modifier (`37aa6a7`) | Closed by the monday-night-05 run; fresh-room check pending |
| [a guard reminder continuation discards the pre-reminder reply](https://github.com/afshinator/agent-huddle/issues/184) | [monday-ag-4 run note](runs/2026-12-21-003-monday-ag-4.md), [monday-night-05 run note](runs/2026-12-21-004-monday-night-05.md) | Continuation keeps the first non-empty addressed pre-reminder report; real and fake clients share `continuedReply` (`1f86b79`, `d471f50`) | Closed; reproduced live in the monday-night-05 run before the fix booted; fresh-room check pending |
| [pipe rule refuses read-only `gh issue view` and `git branch` caps](https://github.com/afshinator/agent-huddle/issues/185) | [monday-ag-4 run note](runs/2026-12-21-003-monday-ag-4.md), [monday-night-05 run note](runs/2026-12-21-004-monday-night-05.md) | Guard allows capped `gh issue/pr view|list` and allowlisted `git branch` listings (`dd2eb4c`) | Closed by the monday-night-05 run; fresh-room check pending |

## Open findings after the monday-night-05 run

No open findings: #162, #184 and #185 were landed and closed by the monday-night-05 run. The provider-error
observation from that run is recorded below; its root cause was fixed directly.

## Observed behavior without a ticket action

| Observation | Source | Action taken | Result |
| --- | --- | --- | --- |
| Reviewer seat model behavior: unaddressed replies, `hop_limit_reached`, empty settlements | [saturday run note](runs/2026-12-19-021-saturday1.md) | Guard reminder covers unaddressed replies; `dev-room-4` template uses a serial chain, read-only reviewer and quoted evidence | Empty settlements recurred in monday1 and are now on #170 |
| Seats hunting the harness's own RPC source under a package scope that does not exist on this machine | [monday1 run note](runs/2026-12-21-001-monday1.md) | No code change | Wasted calls on the seats that tried it; the room prompts do not say where pi lives |
| Unknown-handle notices: `@lead`, `@dev`, `@de` | [saturday run note](runs/2026-12-19-021-saturday1.md) | Erase-key fix prevents stale-prefix corruption | None appeared in monday1; the human's `@@dev2` was still accepted silently, folded into #177 |
| Transient provider errors, edit/grep mistakes, unattended-ceiling notices | [saturday run note](runs/2026-12-19-021-saturday1.md) | No code change | Expected or transient |
| Ticket quality: #169 offered default-branch inference as its fix, which no local repo without `origin/HEAD` can answer | [monday1 run note](runs/2026-12-21-001-monday1.md) | No code change | Each design was killed by a reproduced probe; the run reached design only |
| The implementer closed tickets over an unexplained reviewer gate failure | [monday1 run note](runs/2026-12-21-001-monday1.md) | Cause found in #179 | Fixed and landed in the monday-2 run; reviewer gate green after |
| dev-room-5 model switches (dev1 Flash Fast, dev2 glm-5.3-flashx) | [monday-2 run note](runs/2026-12-21-002-monday-2-agent-huddle.md) | No code change | Tokens lower on every seat; dev2 still found blocking defects |
| Recovered mid-turn provider error stayed on the turn verdict: pi removed the failed message and completed the reply, the client kept the error, the room retried a completed proposal, and the retry replied handle-less status | [monday-night-05 run note](runs/2026-12-21-004-monday-night-05.md) | Fixed in `src/real/pi-agent-client-real.ts`: each assistant `message_end` sets the turn's provider error, so a later successful message clears an earlier error; regression test in `test/pi-protocol.test.ts` | Fixed; gate green |

## Validation pending

`#175` and `#168` are validated in the runs above; `#170`, `#172`, `#180` and `#183` are validated live
in the monday-night-05 run. `#181` and `#182` booted with their fixes there but their trigger shapes did
not occur, so a live trigger is still pending, as is the `#176` no-text timeout retry/stop line. `#162`,
`#184` and `#185` landed during the monday-night-05 run, whose booted seats ran pre-fix input, guard and
continuation code, so they wait on a fresh room. Seats load their guard, client and prompts at boot, so
a room already running when a fix lands does not test it.
