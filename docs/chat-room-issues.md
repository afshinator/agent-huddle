# Chat-room behavior — findings and status

Ongoing status for defects and observations found during reviews of chat-room runs. Run notes under
[`runs/`](runs/) hold raw evidence and replay commands. [`decisions.md`](decisions.md) holds the
rationale, and the linked issues and pull requests hold discussion and artifacts. Update this file after
each run review.

## Summary

- The earlier `agent-huddle` findings from the `afshin-me` and docs-audit runs are closed; the live
  validation they were waiting on has now run, and it reopened the rule-compliance question rather than
  closing it.
- The `dev-room-4` run on current `main` ([run note](runs/2026-12-21-001-monday1.md)) landed two tickets
  and exposed new defects, filed as #175–#179. The reviewer's gate failing only in the reviewer's seat
  (#179) is the one that damaged this run's review loop.
- Shell-rule compliance is still the open risk, and it is now understood: the pipe rule refused the
  remedy the prompts themselves give and has no satisfiable substitute for search output. Another prompt
  line will not fix it (#175).
- Empty reviewer turns recurred and are recorded on the open #170.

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
| [guard continuation keeps the pre-reminder reply](https://github.com/afshinator/agent-huddle/issues/168) | [monday1 run note](runs/2026-12-21-001-monday1.md) | `continuation` event resets the client buffers and the turn-loop partial; continuation skips the stale session fallback | Closed; recurred in the run before the fix landed at `235407a` |
| [oversized framed block wedged the room's stdin](https://github.com/afshinator/agent-huddle/issues/167) | [monday1 run note](runs/2026-12-21-001-monday1.md) | Oversized lines go straight to the relay; the relay is truncated before it is tracked and started before boot | Closed; found by the reviewer and by dev2 independently |
| [human-facing timeouts printed raw milliseconds](https://github.com/afshinator/agent-huddle/issues/174) | [monday1 run note](runs/2026-12-21-001-monday1.md) | `formatDuration` reports minutes or seconds in every human-facing notice | Closed |
| [the pipe rule refused the prompt's own remedy and had no satisfiable form for search output](https://github.com/afshinator/agent-huddle/issues/175) | [monday1 run note](runs/2026-12-21-001-monday1.md) | Guard allows a read-only producer, allows a gate step behind `set -o pipefail`, and closes bash for the turn on a repeat; prompts and D66 amended | Implemented on `fix/175-pipe-rule`, CI green; live validation pending |

## Open findings from the monday1 run

| Finding | Class | Ticket |
| --- | --- | --- |
| A settle-timeout halt stops the room with no stop line and no retry | new | [#176](https://github.com/afshinator/agent-huddle/issues/176) |
| A handle inside quoted evidence or a code span dispatches a spurious turn | new | [#177](https://github.com/afshinator/agent-huddle/issues/177) |
| `rg` no-match (exit 1) reported as a failed call with no output | new | [#178](https://github.com/afshinator/agent-huddle/issues/178) |
| `test/room-guard.test.ts` reads the seat's ambient handle, so the gate is red in every reviewer seat | new | [#179](https://github.com/afshinator/agent-huddle/issues/179) |
| Empty reviewer reply drops a hand-off | recurrence | [#170](https://github.com/afshinator/agent-huddle/issues/170) |

## Observed behavior without a ticket action

| Observation | Source | Action taken | Result |
| --- | --- | --- | --- |
| Reviewer seat model behavior: unaddressed replies, `hop_limit_reached`, empty settlements | [saturday run note](runs/2026-12-19-021-saturday1.md) | Guard reminder covers unaddressed replies; `dev-room-4` template uses a serial chain, read-only reviewer and quoted evidence | Empty settlements recurred in monday1 and are now on #170 |
| Seats hunting the harness's own RPC source under a package scope that does not exist on this machine | [monday1 run note](runs/2026-12-21-001-monday1.md) | No code change | Wasted calls on both seats that tried it; the room prompts do not say where pi lives |
| Unknown-handle notices: `@lead`, `@dev`, `@de` | [saturday run note](runs/2026-12-19-021-saturday1.md) | Erase-key fix prevents stale-prefix corruption | None appeared in monday1; the human's `@@dev2` was still accepted silently, folded into #177 |
| Transient provider errors, edit/grep mistakes, unattended-ceiling notices | [saturday run note](runs/2026-12-19-021-saturday1.md) | No code change | Expected or transient |
| Ticket quality: #169 offered default-branch inference as its fix, which no local repo without `origin/HEAD` can answer | [monday1 run note](runs/2026-12-21-001-monday1.md) | No code change | Each design was killed by a reproduced probe; the run reached design only |
| The implementer closed tickets over an unexplained reviewer gate failure | [monday1 run note](runs/2026-12-21-001-monday1.md) | Cause found in #179 | Until #179 lands, "did not reproduce" is not evidence |

## Validation pending

The fix in #175 is guard- and prompt-level, so it needs a fresh room on `main` to be validated: seats
load their guard and prompt at boot. Record the outcome here and in a dated run note under `runs/`.
