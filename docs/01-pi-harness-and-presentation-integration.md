# 01 — Pi harness and presentation integration (investigation)

A read-only investigation of how `agent-huddle` integrates the Pi harness and the herdr presentation
host, written to inform a separate multi-agent chat-room application. Nothing in this document was
implemented here; where it names a change, the change is a disposition for that new application or a
deferred repair of this repo.

**Numbering:** `01-` is the first numbered document in `docs/`. Extend the sequence with `02-`, `03-`, and
so on; the prose docs (`SPEC.md`, `STATUS.md`, `decisions.md`, `RUNBOOK.md`, `landscape.md`) are not part
of it.

## Provenance

| | |
|---|---|
| Repository | `agent-huddle` |
| Commit inspected | whatever `git rev-parse HEAD` prints at reading time; this draft was written against `6a7d2154` (2026-12-08) |
| Working tree at inspection | dirty — `git status --short` showed `test/coordinator.test.ts` modified and two `docs/rca/` files deleted |
| `pi` | whatever `pi --version` prints; this draft read 1.5.2 |
| `herdr` | whatever `herdr --version` prints; this draft read 0.9.1 |
| Repo dependencies | read `package.json`; `yaml` only, with no pi or herdr dependency and no version pin |

**Gate state is not reproducible without an install.** `node_modules/` is absent, so `bun run typecheck`
fails with `tsc: command not found` and `bun test` fails on `Cannot find package 'yaml' from
…/src/config.ts` and the same import in `test/template-prompts.test.ts`. The command that answers "is it
green here" is `bun install && bun run check`. No claim below rests on a green suite observed at this
commit.

**Figures are derived, not pasted.** Where a count or a size would go stale, this file names the command
that produces it (see "Re-deriving a figure"). Version numbers are the exception: they are what
`--version` printed, and they date the report rather than constrain the reader.

**Citation style: file + symbol, never file + line.** A line number is a copied position, so it is stale
the moment the file changes; the repo's own prose checker rejects one (`bun src/prose-measurements.ts
<file>`). Every pointer below names the file and the symbol, method, constant, section or search that
finds it. `rg -n '<symbol>' <file>` re-resolves any of them.

**Evidence labels:** `[observed]` read in the code at this commit · `[tested]` covered by a named test
(read, not run green here) · `[live]` recorded in `docs/runs/` · `[documented]` asserted in repo or
upstream docs · `[inferred]` reasoning, not directly shown · `[unknown]` no evidence.

## Re-deriving a figure

Run these from the repository root. Each answers one class of claim and needs no editing when the tree
moves.

| Question | Command |
|---|---|
| Which commit, and is the tree clean? | `git rev-parse HEAD; git status --short` |
| How big is a module? | `wc -l src/coordinator.ts src/turn-loop.ts src/real/pi-agent-client-real.ts src/launch.ts src/launch-plan.ts` |
| How many `src` / `test` lines? | `rg --files src -g '*.ts' \| xargs wc -l \| tail -1` (same with `test`) |
| How many test files? | `rg --files test -g '*.test.ts' \| wc -l` |
| Is the suite green? | `bun install && bun run check` |
| What does `PiAgentClient` / `HerdrPaneManager` require? | `rg -n '^  [a-zA-Z]+\??\(' src/seams/pi-agent-client.ts src/seams/herdr-pane-manager.ts` |
| Which RPC commands are issued? | `rg -n 'type: \"[a-z_]+\"' src/real/pi-agent-client-real.ts` |
| When did a pi field appear? | `PI="$(npm root -g)/@earendil-works/pi-coding-agent"; rg -n '<field>' "$PI/CHANGELOG.md"`, then read the nearest `## [` heading above the hit |
| What does the installed pi export? | `rg -n 'export .*RpcClient' "$(npm root -g)/@earendil-works/pi-coding-agent/dist/index.d.ts"` |
| Which herdr subcommands are used? | `rg -on '\[\"pane\", \"[a-z-]+\"' src/real/herdr-pane-manager-real.ts \| sort -u` |
| Which docs does the gate resolve pointers in? | `rg -n 'AGENTS.md\", \"README.md' test/doc-pointers.test.ts` |

---

## F1 — Integration approach

**It is subprocess RPC, hand-written. No SDK, no TUI, no extension host.** `[observed]`

- One child per agent. `RealPiAgentClient.spawn` in `src/real/pi-agent-client-real.ts` passes
  `["--mode","rpc","--session-dir",…,"--session-id",…]` plus `--provider/--model/--thinking/--tools/
  --system-prompt/--append-system-prompt`. The class header states the contract: one `pi --mode rpc`
  child per agent, JSONL on stdin/stdout, `agent_settled` (not `agent_end`) as turn completion. The
  header states the newline rule too, and it matches upstream rather than being incidental: pi's
  `docs/rpc.md` §Framing says a generic line reader splits on U+2028/U+2029, which are legal inside JSON
  strings.
- Protocol handling is by hand: `child.stdout.on("data")` accumulates a byte buffer and splits **only** on
  `\n`; `command` correlates by `id` under `commandTimeoutMs`; `handleRecord` switches on the record type.
- Session, config and environment are per-agent and project-scoped: `--session-dir` under
  `agents/<id>/sessions` with `--session-id <id>`; `PI_CODING_AGENT_DIR` from `roomAgentDir`, which writes
  `settings.json` = `{}` and symlinks the operator's `auth.json`/`models.json`/`models-store.json`; the
  child's environment comes from `agentEnv` in `src/agent-env.ts` (the `AGENT_ENV_BASELINE` allowlist), not
  from inheritance.
- Lifecycle: `RealPiAgentClient.shutdown` closes stdin, then SIGTERM, then SIGKILL, each stage bounded by
  one `waitForExit` call whose grace argument is the literal on that call. The CLI owns signals and
  restores terminal state before awaiting shutdown (`main` in `src/index.ts`).
- The application process is `bun src/index.ts <config.yaml>` (`main` in `src/index.ts`), reached from
  `rooms/launch.sh`'s final `exec bun src/launch-plan.ts "$@"`.

**APIs depended on.** `[observed]` + upstream. The table cites the symbol here and the upstream section;
when a field appeared is a CHANGELOG lookup, not a remembered version.

| Dependency | Where here | Upstream contract |
|---|---|---|
| `prompt` with `streamingBehavior: "steer" \| "followUp"` | `RealPiAgentClient.prompt`; callers in `TurnLoop.runTurn` and `TurnLoop.takeIn` | `docs/rpc-commands.md` §Prompting |
| `bash` with `excludeFromContext:false` as context injection | `RealPiAgentClient.pushContext` | `docs/rpc-commands.md` §Bash |
| `abort` | `RealPiAgentClient.waitForSettled`'s timeout path | `docs/rpc-commands.md` §abort |
| `get_last_assistant_text` | `RealPiAgentClient.settleText` | `docs/rpc-commands.md` §get_last_assistant_text |
| `get_session_stats` | `RealPiAgentClient.sessionStats` | `docs/rpc-commands.md` §get_session_stats |
| `agent_settled.aborted` | `RealPiAgentClient.handleRecord`'s `agent_settled` branch | `docs/json.md` §Session events; the release is the `CHANGELOG.md` entry that mentions `agent_settled` and `aborted` together |
| `tool_execution_end.isError/durationMs` | `RealPiAgentClient.handleRecord`'s `tool_execution_end` branch | `docs/json.md` §Tool execution events |

**No version is pinned anywhere.** A search for a pi version string across `docs/`, `AGENTS.md` and
`README.md` finds none, and `package.json` has no pi dependency. The harness is whatever `pi` is on
`PATH`, while the code depends on an optional field and on private internals by string (see F6).

**Why this approach.** SPEC §11 (the pivot-trigger table) records the choice and only a trigger: "`pi
--mode rpc` + per-agent `--session-dir`; herdr panes tail logs → switch to interactive `pi` panes if RPC
lacks needed session/extension visibility". No document explains why pi's own exported `RpcClient`, or
the SDK, was not used; that reason is `[unknown]`.

**Duplication that is now avoidable.** The installed pi ships `RpcClient` for exactly this shape — see the
`dist/index.d.ts` lookup under "Re-deriving a figure" — and pi's `docs/rpc.md` §Interface table recommends
it for a subprocess TypeScript integration. Its `RpcClientOptions` cover what this client hand-rolls:
`cliPath`, `cwd`, `env`, `provider`, `model`, `args`. Its methods cover the used surface plus
`getSessionStats`, `getLastAssistantText`, `waitForIdle`, `onEvent`, `getState`, `compact`, `clearQueue`.
`[observed]`

---

## F2 — Execution and lifecycle

**Prompting and activation.**
- Startup: `startRoom` in `src/startup.ts` submits `task:` as kind `startup_task`, which targets the lead
  when one exists (documented in `docs/STATUS.md`, "A room may have no lead").
- Mentions only: `resolveMentions` in `src/router.ts`; "no mention activates nobody" is a deliberate
  reversal of v1 (decision D6 in `docs/decisions.md`). No fallback to a lead.
- A dispatch is `prompt(text, "followUp")` in `TurnLoop.runTurn`. A follow-up is delivered when the run
  finishes, per `docs/rpc-commands.md` §prompt.

**Busy / idle / finished is the application's bookkeeping, not the harness's.** `[observed]`
- `TurnLoop` keeps an `active` set and a `pendingInput` queue; `Coordinator.submit` keeps `inFlight` and
  `submitQueue`; `AgentStatus` in `src/state.ts` is the agent's own enum
  (`starting|idle|busy|exited|error`).
- pi is never asked: a search for `get_state` or `isIdle` over `src/` finds nothing, and the command list
  produced by the "Which RPC commands are issued" lookup is `prompt`, `bash`, `abort`,
  `get_session_stats`, `get_last_assistant_text`.

**Low-level completion vs settled execution — correctly distinguished and load-bearing.**
- Turn completion is the `agent_settled` branch of `RealPiAgentClient.handleRecord`; `agent_end` is dropped
  by name in the tail of that switch. Upstream agrees in `docs/json.md` §Session events and `docs/rpc.md`
  §Run lifecycle. `[observed]` `[tested]`
- The room's own completion is weaker and separate: `hasDoneSignal` in `src/turn-loop.ts` matches a line
  that is exactly `DONE` from the lead, and `definition_of_done` is never parsed (decision D2).
  `[documented]`
- An empty or mentions-only reply is not a report: `isMentionOnly` plus `haltUnreported` halt a chain with
  one outstanding rather than completing it. `[tested]` (#94).

**Busy-agent input, steering, buffering, cancellation.**
- `TurnLoop.takeIn` steers every agent mid-turn and dispatches a mentioned-but-idle agent immediately; a
  line that does not fit the unattended budget is queued for the next wave head. A failed steer appends a
  notice, never ending the chain.
- Queued lines merge into one prompt per agent per wave through `mergeReplies`, carrying each author and
  timestamp. `[tested]`
- The idle nudge in `settleWithNudge` uses `steer` deliberately: a follow-up would arrive only after the
  turn it was meant to rescue. `[observed]`
- Cancellation is coarse: **no per-turn cancel**. A turn ends by settling, by `turn_timeout_ms` (which
  drives `abort`), by the stall bound in `settleWithNudge`, or by the room stopping — `isStopping` turns
  the chain's outcome to `cancelled`.

**Restore.** Session files persist and a resumed session's text is recoverable through
`RealPiAgentClient.settleText`'s `get_last_assistant_text` fallback; room state reconciles from
`messages.jsonl` with `state.json` as a cache (`RoomStore` and `reconcileState` in `src/store.ts`, decision
D1). An in-flight chain is **not** resumed: `reconcileState` rebuilds `chain: null`, and `docs/STATUS.md`
states it under "Known limits".

**Delegation split.** pi owns the model loop, tools, retries, compaction, sessions, queued-input
semantics and provider catalogues. The app owns routing, hop counting, the unattended ceiling, nudge and
stall policy, the `DONE` rule, context fan-out, the transcript, the panes, per-turn stats and prompt
composition (`buildRolePrompt`, `buildSocialContract` in `src/prompts.ts`). `[observed]`

---

## F3 — Presentation

**No Pi TUI. The app renders its own surface; herdr is a pane shell.** `[observed]`

- The room pane is the coordinator's stdout, duplicated to `room.log` (`main` in `src/index.ts` wires
  `createRoomLog`). Each agent gets a herdr pane running a generated script from `paneScript` in
  `src/pane-command.ts`, which tails `agents/<id>/output.log` and appends typed lines to
  `agents/<id>/inbox`; `Coordinator.bootRoom` opens them.
- herdr is driven only through its CLI. The complete list is the "Which herdr subcommands are used"
  lookup: read, close, layout, process-info, get, split, current, focus, run, rename. `HerdrPaneManagerReal`
  parses their JSON without a version check.
- Layout is computed by the app, not requested: the floors and ratios are the exported constants of
  `src/layout.ts` together with `chooseLayout`, applied by splitting and re-measuring in
  `HerdrPaneManagerReal.layoutAgentPanes`. Read the values with `rg -n '^export const' src/layout.ts`
  rather than from this document.

**Output: settled messages only; no live token stream anywhere.** `[observed]`
- One block per turn, at settle: `ChatStream.record` in `src/chat-stream.ts`, whose header comment carries
  the rationale. Deltas are not rendered — the `stream` case in `Coordinator.bootRoom`'s subscription only
  appends to `log.jsonl` and marks the agent working.
- Agent panes carry tool calls and lifecycle lines, "never the agent's prose" (`AgentStream` in
  `src/agent-stream.ts`), e.g. `[tool] bash {"command":"ls"}`, with arguments cut by `oneLine`'s own
  budget.
- Liveness is one repainted bottom row naming who is composing (decision D63; `src/typing-line.ts`; wired
  in `Coordinator`'s constructor), never written to `messages.jsonl` or `room.log`.

**Human input.** `[observed]` `[documented]`
- Two channels: the room's stdin (the `readline` handler in `main` of `src/index.ts`), and a raw-mode strip
  in its own pane that sends each finished line back into the room pane with `herdr pane run`
  (`herdrSend` and `Strip` in `src/input-strip.ts`; script from `inputScript`).
- The relay is simulated keyboard input into the room's own pane, and the repo tests the hop by typing a
  nonce through it at boot: `Coordinator.proveInput`, called from `main`. `[tested]`
- Pane→agent input is a filesystem inbox polled at the interval its constructor takes (`pollMs`, defaulted
  in `PaneInbox.start`), complete lines only, never replayed. `[tested]`

**Continuity.** Agents do not depend on the presentation: pi children are coordinator children, and
`HerdrPaneManagerReal.close` runs `herdr pane close`, whose header comment says the coordinator's own
child processes are unaffected (also `[live]` in `docs/STATUS.md`'s "Proven live" table). Presentation
**reconnect is absent**: a search for `reattach`, `reconnect` or `re-tail` over `src/` finds nothing; a
dead strip degrades to typing in the transcript (documented under "Known limits"), and pane scrollback is
not recovered because panes are `tail -f`.

**Cost of replacing the native TUI.** Nothing for this app, which never uses it. The reverse cost is
Pi's: RPC mode degrades extension UI (`docs/rpc-extension-ui.md` §Limitations), and dialog methods block
until the client answers an `extension_ui_request` — which this client never does: a search for
`extension_ui` over `src/` finds nothing. Invisible today only because the room's config dir carries no
extensions (`RealPiAgentClient.roomAgentDir`). `[observed]` `[inferred]`

---

## F4 — Communication

| Direction | Mechanism | Evidence |
|---|---|---|
| human → app | stdin lines; with a strip, a pane line relayed by `herdr pane run` | `main` in `src/index.ts`; `herdrSend` in `src/input-strip.ts` |
| pane human → agent | line appended to an inbox file, polled | `PaneInbox` in `src/pane-inbox.ts` |
| app → agent (turn) | RPC `prompt` / `steer` | `RealPiAgentClient.prompt` |
| app → agent (context) | RPC `bash` `echo <text>`, `excludeFromContext:false` | `RealPiAgentClient.pushContext`; decision D3 |
| agent → app | JSONL session events on stdout | `RealPiAgentClient.handleRecord` |
| app → human | stdout/`room.log`, panes, strip status note | `main` in `src/index.ts`; `ChatStream.record` |

No terminal scraping, no PTY parsing, no sockets. One channel *is* simulated typing (`herdr pane run`);
one is a filesystem queue (the inbox).

**Routing and permissions.** Mention-based, order-preserving, deduped; `resolveMentions` expands
`@all`/`@everyone` to the roster and `@lead` only where a lead exists, and `proseOnly` blanks fenced
blocks, inline code and double-quoted strings before the *unknown-handle* report while still dispatching
(#120). Audience/visibility are the two config switches `dispatch_scope` and `ack_scope` in
`src/config.ts`, plus the social contract from `buildSocialContract`, which states that everything written
is shown to everyone. There is no per-agent ACL and no private path: `submitFromPane` makes a pane line
public by construction (decision D7). Audience is recorded per message (`RoomMessage.mentions` in
`src/messages.ts`) and one telemetry record per routing decision (`TurnLoop.routeReply`).

**Application communication is not separable from native agent history.** `[observed]` `[inferred]`
A room message becomes a user message in the agent's own pi session, and a context push becomes a bash
execution there — `RealPiAgentClient.pushContext`'s comment says so: a bash echo stores a
BashExecutionMessage, which becomes a UserMessage on the agent's next prompt. Consequence: `pushContext`
requires the agent to have the `bash` tool. Every shipped template grants it (read the `tools:` lists in
`rooms/templates/*/template.yaml`), so this is untested rather than false.

---

## F5 — Observability

**From pi directly.** `[observed]`
- Tokens, cost, tool calls: `RealPiAgentClient.sessionStats` via `get_session_stats`, read per settled turn
  (`Coordinator.recordSettled`) and once at shutdown before the children die (`Coordinator.shutdown`,
  whose comment gives the reason).
- Stop reason and provider error text: the `message_end` branch of `RealPiAgentClient.handleRecord`,
  carried in `SettledResult` in `src/seams/pi-agent-client.ts`.
- Tool verdicts, durations, refusal reasons: the `tool_execution_end` branch of the same switch.

**Available from pi and discarded.** `[observed]` + upstream
`get_session_stats` also returns `contextUsage: { tokens, contextWindow, percent }` (see
`docs/rpc-commands.md` §get_session_stats; when it appeared is the CHANGELOG lookup described above). The
seam's `SessionStats` keeps only `tokens`, `cost` and `toolCalls`, and a search for `contextUsage` or
`percent` over `src/` and `docs/STATUS.md` finds nothing. Context utilization is one call away and
unavailable.

**Computed by the app.** Per-turn timings are re-derived from `agents/<id>/log.jsonl` (`turnTimings` in
`src/timings.ts`); cost is a stop-time snapshot, `null` when the provider is silent
(`RealPiAgentClient.sessionStats`). Telemetry is OTel-shaped JSONL written by `JsonlTelemetry` in
`src/telemetry.ts`: `chain` and `agent.turn` spans, `agent.settle_latency_ms`, `room.hops_total`, balanced
`room.active_chains`, `context.push`, `dispatch`, `pane.input` (call sites in `TurnLoop` and `Coordinator`).

**Telemetry is independent of presentation.** `Telemetry` is an injected interface with `NoopTelemetry`
for tests, and nothing in that path touches panes or the chat stream. `[observed]`

---

## F6 — Coupling and testability

**Seams.** The ports are `PiAgentClient` (`src/seams/pi-agent-client.ts`) and `HerdrPaneManager`
(`src/seams/herdr-pane-manager.ts`), each with an in-memory fake and a `failOn` knob. Turn semantics
shared by fake and real live in one module, `src/seams/turn.ts` (decision D42).

**Coupling.** `Coordinator` decides and paints: its imports include `ChatStream`, `colors`,
`typing-line`, `herdrSend`, the pane-command builder and the layout, and the same class both routes the
room and writes every line. `TurnLoop` is presentation-free — its imports are config, messages, state,
store, router, errors, the pi seam, telemetry and `TurnTrace` (`head of src/turn-loop.ts`). The decision
layer is liftable; the room experience is not. `docs/landscape.md` states the same independently.

**Replacing pi:** implement the methods `PiAgentClient` declares (read that list with the `rg` command
under "Re-deriving a figure") and keep `src/seams/turn.ts`. **Replacing herdr:** rewrite
`HerdrPaneManagerReal`, which depends on that CLI's JSON and split arithmetic.

**Testability is the strongest part.** The test tree is larger than `src` — derive both with the `wc`
lookup above — and the suite drives fakes (`test/turn-loop.test.ts`, `test/coordinator.test.ts`,
`test/client-parity.test.ts`, `test/seams.test.ts`), plus pure units. Live tiers are gated by environment:
`describe.skipIf(!piAvailable() || integrationDisabled())` in `test/pi-real.integration.test.ts` and
`test/coordinator.integration.test.ts`, with herdr additionally requiring `HERDR_ENV=1`
(`test/herdr-real.integration.test.ts`). **Doc/code mismatch:** `AGENTS.md` says live tests "are skipped
by default", but `integrationDisabled` defaults the variable to enabled
(`process.env.PI_TEST_INTEGRATION ?? "1"`), so on a machine with `pi` on `PATH` the real-pi tests run — as
they did in this investigation.

**Duplication of Pi functionality.** `[observed]`
1. The RPC client itself — framing, correlation, timeouts, process supervision, stderr routing and the
   settle state machine, i.e. the whole transport half of `src/real/pi-agent-client-real.ts` — exists
   upstream as `RpcClient`.
2. `pushContext` as `bash echo` instead of an explicit channel (D3 recorded that the seam existed so the
   mechanism could be swapped).
3. A `stty` echo controller (`silenceEcho` in `src/terminal.ts`, wired in `main`) — the cost of a pane used
   as an input surface.

**Fragile integrations.** `[observed]`
1. **Unpinned harness plus private-internal coupling.** `src/tool-availability.ts` matches pi's rendered
   error string (`EXHAUSTED`) to infer a download failure, and its header documents that it mirrors pi's
   `getToolPath`, `getShellEnv`, `getApiKeyEnvVars` and `isOfflineModeEnabled`. pi discards the status
   callback in RPC mode, so the string is the only signal.
2. **herdr CLI JSON without a version check** (`HerdrPaneManagerReal`'s `pane get`/`pane layout`/`pane
   current` parsing).
3. **Pane-as-input**: a strip program, base64 framing, an inbox poller, an echo suppressor, a boot nonce
   probe and a liveness watcher that asks herdr about foreground processes — one text box paid for in
   mechanisms.
4. **Doc drift in the repo's own status record.** `docs/STATUS.md`'s "Panes show the agent's work"
   paragraph says panes carry "streamed prose", contradicting `AgentStream`'s header and STATUS's own
   proven-by-test row about #65. And STATUS's opening line pins its claims to a commit that is not the one
   `git log -1 --format=%h -- src test` reports; `test/doc-versions.test.ts` compares the version string,
   not the commit.

**Limitations** (all under "Known limits" in `docs/STATUS.md`): one room per process; no chain resume; no
per-turn cancel; no reroute on agent failure; no sandbox; `definition_of_done` never checked; cost is a
stop-time snapshot; telemetry lost during a write outage; panes from a crashed run leak; tool arguments
print verbatim.

---

## F7 — Lessons and alternatives

**What worked.** Settling the transcript on `agent_settled` and printing whole messages (`ChatStream`,
#131); one shared turn-semantics module (`src/seams/turn.ts`, #88); fakes that can fail with a live tier
behind an explicit switch; per-agent config *and* environment isolation (#104/D52, #141/D61); "unknown"
rather than an invented cost (`RealPiAgentClient.sessionStats`).

**What cost complexity.** Writing an RPC client where the harness ships one; context fan-out through
`bash echo`, which entangles app traffic with the agent's tool history and depends on a granted tool;
pane-as-input (the mechanisms listed under F6); pane geometry as arithmetic over measured rectangles — the
source of several defects (#56, #125, #128); a launcher (`src/launch.ts` + `src/launch-plan.ts`, sized by
`wc -l`) to go from a ticket to a booted room, which is product-adjacent work a chat room does not need.

**Pi capabilities that simplify a new application.** `RpcClient` (typed methods, `onEvent`,
`waitForIdle`, prompt dispositions, stderr passthrough, and the framing and backpressure rules already
honoured); `get_session_stats.contextUsage`; the `followUp`/`steer` dispositions that distinguish "queued"
from "handled by an extension" (`docs/rpc-commands.md` §prompt); the extension UI subprotocol if
extensions ever need a human (`docs/rpc-extension-ui.md`); the SDK in-process (`docs/sdk.md`) if you would
rather own lifecycle in one process and inject context natively, at the cost of crash containment.

**Shape that fits a configurable room with a replaceable runtime and presentation.** RPC subprocess per
agent, through pi's `RpcClient`; your own turn/room model; an append-only event log as the authority;
presentation out of process consuming that log. `[inferred]`

---

## Capability matrix

| Capability | State | Evidence |
|---|---|---|
| Real per-agent pi sessions over RPC | Works | `RealPiAgentClient.spawn`; `[live]` STATUS "Proven live" |
| Settled vs low-level completion | Works | `handleRecord`'s `agent_settled` branch; `docs/json.md` §Session events |
| Mention routing, broadcast, unknown-handle report | Works | `resolveMentions`; `[tested]` |
| Steering, queued interjection, immediate dispatch | Works | `TurnLoop.takeIn`; `[tested]` |
| Hop cap, unattended ceiling, wrap-up | Works | `TurnLoop.wrapUp`, `ceilingReached`; `[live]` roundtable run |
| `DONE` sign-off / halt on missing report | Works | `hasDoneSignal`, `haltUnreported`; `[tested]` |
| Nudge, stall bound, cut-turn retry | Works | `settleWithNudge`, `runTurn`; `[tested]` |
| **Per-turn cancel by the human** | **Absent** | only timeout/abort or room stop |
| **Chain resume across restart** | **Absent** | `reconcileState`; STATUS "Known limits" |
| Per-agent config and env isolation | Works | `roomAgentDir`; `agentEnv`; `[tested]` |
| Context push to unmentioned agents | Works, via `bash echo` | `pushContext`; D3 |
| Live token streaming anywhere | **Absent by design** | `stream` case in `bootRoom`; `ChatStream` header |
| "Who is typing" row | Works | D63; `typing-line.ts`; `[tested]` |
| Input strip with paste handling | Works | `Strip`, `InputBuffer`; `[live]` |
| Pane freed without affecting agents | Works | `HerdrPaneManagerReal.close`; `[live]` |
| **Presentation reconnect** | **Absent** | a search for reattach/reconnect in `src/` finds none |
| Extension UI dialogs | **Unhandled** (moot: no extensions loaded) | a search for `extension_ui` in `src/` finds none |
| Tokens / cost / tool calls | Works | `sessionStats` |
| **Context-window utilization** | **Available from pi, not surfaced** | `docs/rpc-commands.md` §get_session_stats vs `SessionStats` |
| OTel-shaped telemetry, presentation-independent | Works | `JsonlTelemetry` |
| Per-turn timing breakdown | Works (derived from logs) | `turnTimings` |
| Fake-seam testing without agents or terminals | Works | `test/` with `seams/*.ts` fakes; size it with the table above |
| Gate green at this commit | **Not reproducible** (deps missing) | `bun install && bun run check`; here it stops on `Cannot find package 'yaml'` |

## Risks and limitations

1. **Harness version unpinned, coupling partly textual** — broken by any change to `agent_settled.aborted`,
   the `tool_execution_end` fields, `get_session_stats`, or the managed-tool error string.
2. **Context injection depends on the `bash` tool** — an agent spawned without `bash` cannot receive
   context; untested.
3. **The coordinator is the presentation layer** — reusing the room UI means untangling it.
4. **No reconnect, no chain resume, one room per process** — each is a product-level gap for a multi-room,
   human-optional room, and none is a bug in this repo's own scope.
5. **Pane geometry is arithmetic over measured rectangles** — the repo's own history (#56, #125, #128)
   shows it producing defects.
6. **Repo documentation is not fully trustworthy as evidence** — STATUS's "streamed prose" claim
   contradicts the code and its pinned commit is stale. Verify against `src/`.

## Recommended integration approach

RPC subprocess per agent, through pi's `RpcClient`, with your own room layer.

- **Harness:** a thin interface (`prompt`, `steer`, `pushContext`, `settle`, `stats`) over `RpcClient`.
  Pin the pi version and assert the protocol fields you consume at boot.
- **Isolation:** keep the D52/D61 shape — own config dir, env allowlist — via `RpcClientOptions.env` and
  `args`.
- **Scheduling/communication:** keep a turn-model module and a presentation-free loop. Do not reproduce
  `pushContext` as `bash echo` by accident; choose explicitly and record the choice.
- **Presentation:** a separate consumer of the append-only log, rendering settled messages plus a
  composing indicator. That buys reconnect and multi-client for free.
- **Observability:** read `get_session_stats` whole, including `contextUsage`; keep `null` for absent cost.
- **Extensions:** implement the extension UI subprotocol if extensions are in scope; otherwise assert the
  config dir carries none.

## Unresolved questions, with their dispositions

Each needs a live spawn, and none can run inside `agent-huddle` without adding pi as a dependency
(`package.json`), which would contradict "the harness is an external binary". Run them in the new repo;
each outcome decides a design row above.

| # | Question | Probe | Decides |
|---|---|---|---|
| 1 | Does `pushContext` fail without the `bash` tool? | spawn with `--tools read,grep`, call `bash({command:'echo x'})`, read the response | whether context delivery can keep the bash shape |
| 2 | Does `RpcClient` accept `--session-id`/`--system-prompt`/`--append-system-prompt` through `args`? | `probes/rpcclient-args.ts`: `new RpcClient({ cwd, env, args })`, then `getState()` + `getLastAssistantText()`; keep as `test/rpc-client-args.test.ts` under `PI_TEST_INTEGRATION=1` if it earns it | whether the new app needs any client of its own |
| 3 | What does an unanswered `extension_ui_request` do without a `timeout`? | `probes/ask-ui.ts`: a one-file extension calling `ctx.ui.select(...)` with no timeout, spawned `pi --mode rpc -e probes/ask-ui.ts`; never answer; log the first of `agent_settled` or a wall-clock bound you choose and record in the probe | whether extensions can be enabled before the UI loop exists |
| 4 | Does `steer` on an idle agent error or queue? | send `steer` with no run active; read `disposition` | whether the loop may steer optimistically |
| 5 | Is a chain resumable over `--session-id` after the coordinator dies? | `probes/rpc-resume.ts`: child A prompts "remember kestrel", settles, stops; child B reuses `--session-dir`/`--session-id`, asks for the word; assert `getState().sessionId` | whether the store is a cache over pi sessions or an event log replayed into a fresh session |
| 6 | Is the gate green at a given commit? | `bun install && bun run check` | whether any `STATUS.md` row may be trusted there |

Record each verdict in `docs/runs/<date>-<probe>.md` with revision, command and output — this repo's rule
that a run's evidence is tracked, not `_run/`.

## Dispositions

Nothing in this document was applied to `agent-huddle`; the investigation was read-only.

**No action needed** — described behaviour is correct and is an input to the new application: one child per
agent with its own session/config/env; startup task dispatch; mention routing with prose blanking;
`dispatch_scope`/`ack_scope` and the stated no-private-channel rule; queue merge with author and time;
nudge-by-steer; the empty/mentions-only report rule; per-message mention metadata; the stats fields read
from `get_session_stats`, `message_end` and `tool_execution_end`; settled-only printing; panes without
prose; the typing row; the shared turn module; "unknown" cost; presentation-independent telemetry; the
fake-with-failure-knobs test pattern; the pi/app responsibility split.

**Action in the new application** — `RpcClient` instead of a hand-written client; `getState()`/`waitForIdle()`
instead of inferring busy-ness; a real per-turn cancel via `clearQueue()` + `abort()`; no pane-as-input and
no relayed keystrokes; no computed pane geometry; no ticket launcher; `steer`/`followUp` dispositions
carried into the seam; presentation out of process; isolation via `env`/`args`; `contextUsage` kept;
the extension UI loop implemented or extensions asserted absent; the SDK-vs-RPC decision recorded.

**Action in `agent-huddle` (deferred, owner: the repo's author)** — surface `contextUsage` by extending
`SessionStats` and filling it in `sessionStats`; pin and assert the pi version at spawn; add a herdr version
probe beside the first `pane get`; correct the "streamed prose" sentence in `docs/STATUS.md` and its pinned
commit, and make `test/doc-versions.test.ts` derive the commit rather than accept it; `bun install` before
trusting any `STATUS.md` row. The coordinator's coupling is not a fix — it is a product decision.

**Do first:** pin the pi version. Every finding here is conditioned on the version `pi --version` prints —
the fields that differ across releases are `agent_settled.aborted` and `get_session_stats.contextUsage`, and
this repo pins neither. The two CHANGELOG lookups under "Re-deriving a figure" date both fields against the
installed package.
