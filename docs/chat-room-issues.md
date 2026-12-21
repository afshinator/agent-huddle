# Chat-room behavior — findings and status

Ongoing status for defects and observations found during reviews of chat-room runs. Run notes under
[`runs/`](runs/) hold raw evidence and replay commands. [`decisions.md`](decisions.md) holds the rationale,
and the linked issues and pull requests hold discussion and artifacts. Update this file after each run
review.

## Summary

- All `agent-huddle` findings from the reviewed runs are closed.
- The earlier `afshin-me` ticket about the Playwright measurement is closed; new open work is the next
  wave of tickets.
- A fresh `dev-room-4` room was launched on current `main` to validate the landed fixes; it exposed
  a design-proposal handoff the peer-reply reminder missed, now fixed in the guard while the room
  remains on its boot-time guard pending a decision.
- Behavior observations with no ticket action remain listed below for the next review.

## Findings from reviewed runs

| Finding | Source | What changed | Result |
| --- | --- | --- | --- |
| [empty turn after interjection aimed at another seat halts the chain](https://github.com/afshinator/agent-huddle/issues/154) | [run note](runs/2026-12-19-004-friday3.md) | Prompt tells a seat that an interjection aimed elsewhere does not silence its turn; test in `test/prompts.test.ts` | Closed; live validation pending |
| [forbidden read missed inside command substitution](https://github.com/afshinator/agent-huddle/issues/155) | [run note](runs/2026-12-19-004-friday3.md) | Guard inspects command substitutions, backticks, heredocs, comments and arithmetic shifts; tests in `test/room-guard.test.ts` | Closed; live validation pending |
| [self-handle message draws no reminder](https://github.com/afshinator/agent-huddle/issues/156) | [run note](runs/2026-12-19-004-friday3.md) | Guard detects a message carrying only its own handle and passes the handle separately from the id; tests in `test/room-guard.test.ts`, `test/agent-env.test.ts` | Closed; live validation pending |
| [reminder over-fires on status answers and re-pings an addressed peer](https://github.com/afshinator/agent-huddle/issues/157) | [earlier run note](runs/2026-12-19-004-friday3.md), [later run note](runs/2026-12-19-005-friday4.md) | Reminder fires only on a direct hand-off; status prose and an already-addressed peer are suppressed; tests in `test/room-guard.test.ts`; remaining false positives closed in the later status-answer fix | Closed; live validation pending |
| [broadcast deliverable ownership race](https://github.com/afshinator/agent-huddle/issues/158) | [run note](runs/2026-12-19-005-friday4.md) | Prompt names the implementer as owner of a broadcast deliverable; tests in `test/rooms.test.ts` | Closed; live validation pending |
| [design ping read as commit review](https://github.com/afshinator/agent-huddle/issues/159) | [run note](runs/2026-12-19-005-friday4.md) | Prompt tells the implementer a design ping is not a commit review; tests in `test/rooms.test.ts` | Closed; live validation pending |
| [waiting seat replies without a handle](https://github.com/afshinator/agent-huddle/issues/160) | [run note](runs/2026-12-19-005-friday4.md) | Prompt tells a waiting seat to name the peer with a handle; tests in `test/rooms.test.ts` | Closed; live validation pending |
| [`head`/`tail` on a pipe refused with read-tool reason](https://github.com/afshinator/agent-huddle/issues/161) | [run note](runs/2026-12-19-005-friday4.md) | Guard uses the pipe rule for stdin truncation and the read rule for file slices; tests in `test/room-guard.test.ts`; replay checked in the [saturday run note](runs/2026-12-19-021-saturday1.md) | Closed; live validation pending |
| [erase chords concatenate handles](https://github.com/afshinator/agent-huddle/issues/162) | [saturday run note](runs/2026-12-19-021-saturday1.md) | `InputBuffer` handles Option+Delete, `Ctrl-W` and `Ctrl-U`; tests in `test/input-buffer.test.ts`; merged [PR](https://github.com/afshinator/agent-huddle/pull/165), artifact `ci-check` | Closed; live validation pending |
| [peer review replies get no reminder](https://github.com/afshinator/agent-huddle/issues/163) | [saturday run note](runs/2026-12-19-021-saturday1.md) | Guard nudges a handle-less reply after a peer request and names the sender; tests in `test/room-guard.test.ts`; merged [PR](https://github.com/afshinator/agent-huddle/pull/166), artifact `ci-check`; reviewer replay triggers review replies and leaves human answers quiet | Closed; live validation pending |
| [status-answer shapes still trigger reminder after the earlier status-answer fix](https://github.com/afshinator/agent-huddle/issues/164) | [saturday run note](runs/2026-12-19-021-saturday1.md) | Status classification treats sentence-start `found` and `and` as status prose; tests in `test/room-guard.test.ts`; merged [PR](https://github.com/afshinator/agent-huddle/pull/166); replay suppresses recorded reminders | Closed; live validation pending |
| [how the theme-switch Playwright measurement runs without a Playwright dependency](https://github.com/afshinator/afshin-me/issues/26) | [run note](runs/2026-12-19-005-friday4.md) | No code change in `agent-huddle`; decision landed in `afshin-me` | Closed by the [live run](runs/2026-12-20-001-sunday1.md) |

## Live validation run

Live room on [dev-room-4](runs/2026-12-20-001-sunday1.md). Findings from the initial review snapshot:

| Finding | Action | Result |
| --- | --- | --- |
| Seats repeatedly tried shell file readers and output pipes despite the guard | Every dev-room prompt now carries the shell-read rule, and guard refusals name the `read` call with path and slice or the rerun without the pipe | Prompt and guard tests pass; the room kept boot-time rules, so fresh-room validation is pending |
| The implementer wrote `@lead` in the no-lead room and produced unknown-handle notices | Dev-room prompts now state the human has no handle and forbid lead handles; the guard reminder tells a human answer to carry no handle | Prompt and guard tests pass; the room kept boot-time rules, so fresh-room validation is pending |
| The peer-reply reminder fired on a peer acknowledgement and a report to the human | The peer-reply reminder now requires the labelled peer message to ask for work | Tests cover acknowledgements and evidence notes; the room kept boot-time rules, so fresh-room validation is pending |

The run reached `DONE` and closed the earlier wave of issues; shell refusals and the old peer-reply
reminders continued through the run because it booted before the fixes. See [the run note](runs/2026-12-20-001-sunday1.md).

## Current validation run

Live room on [dev-room-4](runs/2026-12-20-001-w2-validation.md). Findings while it runs:

| Finding | Action | Result |
| --- | --- | --- |
| Seats still attempted shell file readers despite the actionable refusal | Guard refusals name the `read` call with path, offset and limit | Model compliance remains the open risk |
| Reviewer answered the design proposal with a handle-less `design holds`, so the implementer got no turn and the room stopped idle | Guard `PEER_REQUEST` now recognizes `design proposal`; regression test in `test/room-guard.test.ts` and mutation checked | Running room loaded the old guard; intact pending a decision |

## Observed behavior without a ticket action

| Observation | Source | Action taken | Result |
| --- | --- | --- | --- |
| Reviewer seat model behavior: empty settlements, unaddressed replies, tool-output contradictions, `hop_limit_reached` | [saturday run note](runs/2026-12-19-021-saturday1.md) | Guard reminder covers unaddressed replies; `dev-room-4` template uses a serial chain, read-only reviewer and quoted evidence | Fresh-room validation pending; no separate ticket |
| Unknown-handle notices: `@lead`, `@dev`, `@de` | [saturday run note](runs/2026-12-19-021-saturday1.md) | Erase-key fix prevents stale-prefix corruption; remaining mistaken handles are model/human input behavior | Recheck in the next run; no ticket action |
| Transient provider errors, edit/grep mistakes, unattended-ceiling notices | [saturday run note](runs/2026-12-19-021-saturday1.md) | No code change | Expected or transient; monitor in the next run |

## Validation pending

Run a fresh chat-room on current `main` with the `dev-room-4` template to validate the closed fixes in live
sessions, because seats load their prompt and guard at boot. The current validation room is idle after the
reviewer verdict and remains untouched pending a decision. Record the outcome here and in a dated run note
under `runs/`.
