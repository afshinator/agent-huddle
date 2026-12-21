# Chat-room behavior — findings and status

Ongoing status for defects and observations found during reviews of chat-room runs. Run notes under
[`runs/`](runs/) hold raw evidence and replay commands. [`decisions.md`](decisions.md) holds the rationale,
and the linked issues and pull requests hold discussion and artifacts. Update this file after each run
review.

## Summary

- All `agent-huddle` findings from the reviewed runs (`004-friday3`, `005-friday4`, `021-saturday1`) are
  closed.
- The earlier `afshin-me` ticket about the Playwright measurement is closed; new open work is the W2
  tickets.
- A fresh `dev-room-4` room was launched on current `main` to validate the landed fixes; its result is
  pending.
- Behavior observations with no ticket action remain listed below for the next review.

## Findings from reviewed runs

| Finding | Source | What changed | Result |
| --- | --- | --- | --- |
| [#154](https://github.com/afshinator/agent-huddle/issues/154) — empty turn after interjection aimed at another seat halts the chain | [004-friday3](runs/2026-12-19-004-friday3.md) | Prompt tells a seat that an interjection aimed elsewhere does not silence its turn; test in `test/prompts.test.ts` | Closed; live validation pending |
| [#155](https://github.com/afshinator/agent-huddle/issues/155) — forbidden read missed inside command substitution | [004-friday3](runs/2026-12-19-004-friday3.md) | Guard inspects command substitutions, backticks, heredocs, comments and arithmetic shifts; tests in `test/room-guard.test.ts` | Closed; live validation pending |
| [#156](https://github.com/afshinator/agent-huddle/issues/156) — self-handle message draws no reminder | [004-friday3](runs/2026-12-19-004-friday3.md) | Guard detects a message carrying only its own handle and passes the handle separately from the id; tests in `test/room-guard.test.ts`, `test/agent-env.test.ts` | Closed; live validation pending |
| [#157](https://github.com/afshinator/agent-huddle/issues/157) — reminder over-fires on status answers and re-pings an addressed peer | [004-friday3](runs/2026-12-19-004-friday3.md), [005-friday4](runs/2026-12-19-005-friday4.md) | Reminder fires only on a direct hand-off; status prose and an already-addressed peer are suppressed; tests in `test/room-guard.test.ts`; remaining false positives closed in #164 | Closed; live validation pending |
| [#158](https://github.com/afshinator/agent-huddle/issues/158) — broadcast deliverable ownership race | [005-friday4](runs/2026-12-19-005-friday4.md) | Prompt names dev1 as owner of a broadcast deliverable; tests in `test/rooms.test.ts` | Closed; live validation pending |
| [#159](https://github.com/afshinator/agent-huddle/issues/159) — design ping read as commit review | [005-friday4](runs/2026-12-19-005-friday4.md) | Prompt tells dev1 a design ping is not a commit review; tests in `test/rooms.test.ts` | Closed; live validation pending |
| [#160](https://github.com/afshinator/agent-huddle/issues/160) — waiting seat replies without a handle | [005-friday4](runs/2026-12-19-005-friday4.md) | Prompt tells a waiting seat to name the peer with a handle; tests in `test/rooms.test.ts` | Closed; live validation pending |
| [#161](https://github.com/afshinator/agent-huddle/issues/161) — `head`/`tail` on a pipe refused with read-tool reason | [005-friday4](runs/2026-12-19-005-friday4.md) | Guard uses the pipe rule for stdin truncation and the read rule for file slices; tests in `test/room-guard.test.ts`; replay checked in [021 note](runs/2026-12-19-021-saturday1.md) | Closed; live validation pending |
| [#162](https://github.com/afshinator/agent-huddle/issues/162) — erase chords concatenate handles | [021-saturday1](runs/2026-12-19-021-saturday1.md) | `InputBuffer` handles Option+Delete, `Ctrl-W` and `Ctrl-U`; tests in `test/input-buffer.test.ts`; merged [PR #165](https://github.com/afshinator/agent-huddle/pull/165), artifact `ci-check` | Closed; live validation pending |
| [#163](https://github.com/afshinator/agent-huddle/issues/163) — peer review replies get no reminder | [021-saturday1](runs/2026-12-19-021-saturday1.md) | Guard nudges a handle-less reply after a peer request and names the sender; tests in `test/room-guard.test.ts`; merged [PR #166](https://github.com/afshinator/agent-huddle/pull/166), artifact `ci-check`; dev3 replay triggers review replies and leaves human answers quiet | Closed; live validation pending |
| [#164](https://github.com/afshinator/agent-huddle/issues/164) — status-answer shapes still trigger reminder after #157 | [021-saturday1](runs/2026-12-19-021-saturday1.md) | Status classification treats sentence-start `found` and `and` as status prose; tests in `test/room-guard.test.ts`; merged [PR #166](https://github.com/afshinator/agent-huddle/pull/166); replay suppresses recorded reminders | Closed; live validation pending |
| [afshin-me #26](https://github.com/afshinator/afshin-me/issues/26) — how the theme-switch Playwright measurement runs without a Playwright dependency | [005-friday4](runs/2026-12-19-005-friday4.md) | No code change in `agent-huddle`; decision landed in `afshin-me` | Closed by [001-sunday1](runs/2026-12-20-001-sunday1.md) |

## Live validation run 001-sunday1

Live room on [dev-room-4](runs/2026-12-20-001-sunday1.md). Findings from the initial review snapshot:

| Finding | Action | Result |
| --- | --- | --- |
| Dev1 and dev2 repeatedly tried shell file readers and output pipes despite the guard | Every dev-room prompt now carries the shell-read rule, and guard refusals name the `read` call with path and slice or the rerun without the pipe | Prompt and guard tests pass; the room kept boot-time rules, so fresh-room validation is pending |
| Dev1 wrote `@lead` in the no-lead room and produced unknown-handle notices | Dev-room prompts now state the human has no handle and forbid lead handles; the guard reminder tells a human answer to carry no handle | Prompt and guard tests pass; the room kept boot-time rules, so fresh-room validation is pending |
| The #163 reminder fired on dev2's acknowledgement and dev1's report to the human | The peer-reply reminder now requires the labelled peer message to ask for work | Tests cover acknowledgements and evidence notes; the room kept boot-time rules, so fresh-room validation is pending |

The run reached `DONE` and closed the W1c issues; shell refusals and the old peer-reply reminders
continued through the run because it booted before the fixes. See [the run note](runs/2026-12-20-001-sunday1.md).

## Observed behavior without a ticket action

| Observation | Source | Action taken | Result |
| --- | --- | --- | --- |
| `dev3` model behavior: empty settlements, unaddressed replies, tool-output contradictions, `hop_limit_reached` | [021-saturday1](runs/2026-12-19-021-saturday1.md) | Guard reminder (#163) covers unaddressed replies; `dev-room-4` template uses a serial chain, read-only dev3 and quoted evidence | Fresh-room validation pending; no separate ticket |
| Unknown-handle notices: `@lead`, `@dev`, `@de` | [021-saturday1](runs/2026-12-19-021-saturday1.md) | #162 fixes erase-key corruption behind stale prefixes; remaining mistaken handles are model/human input behavior | Recheck in the next run; no ticket action |
| Transient provider errors, edit/grep mistakes, unattended-ceiling notices | [021-saturday1](runs/2026-12-19-021-saturday1.md) | No code change | Expected or transient; monitor in the next run |

## Validation pending

Run a fresh chat-room on current `main` with the `dev-room-4` template to validate the closed fixes in live
sessions, because seats load their prompt and guard at boot. Record the outcome here and in a dated run
note under `runs/`.
