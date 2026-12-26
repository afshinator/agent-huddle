# Status — v1.3

Version: **v1.3** · 2026-12-02 · code at commit `5fd63bd` (the last commit touching `src/` or `test/`:
`git log -1 --format=%h -- src test`) · spec: [`SPEC.md`](SPEC.md) · decisions:
[`decisions.md`](decisions.md) · room findings: [`chat-room-issues.md`](chat-room-issues.md) · evidence:
[`runs/`](runs/), [`rca/`](rca/)

Capabilities listed here are backed by a test or a live run. Each claim names its evidence: a run note
under `runs/`, a live adapter test, or a test file. Anything unproven is listed under **Not proven**
rather than softened.

## What it does

**A template owns a kind of room; a run owns one ask.** `rooms/templates/<type>/` is tracked and holds
the template plus its prompts, and one shared `rooms/launch.sh`, which takes a template (`--template
<name>`) or a ticket (`--issue <n>`) and picks the template itself when given the latter. A run is a small file naming `template:` plus `task`,
`definition_of_done` and any budget it overrides, and its collateral — the resolved config, a snapshot of
the prompts that ran, the ask, notes and the room's runtime — lives in the gitignored `_run/<NNN>-<slug>/`
in the repo the room runs in (D13). The ordinal is creation order, so `ls _run/` reads as a history, and
re-running the same `--slug` reuses that directory.

**A ticket decides the room, and its own records gate the boot.** `rooms/launch.sh --repo <path> --issue <n>`
is the whole command: the template is picked from the ticket body (a `claims` block means the
claims-carrying room, no block the base room), the run is named `ticket-<n>`, and the ticket's own
`claims` block is re-derived inside the run's worktree before anything boots — records resolve against
the working directory, and the main checkout may be dirty. A missing block, a row that disagrees, or a
`claim-check` that cannot run stops the launch and removes the worktree and run directory it just created
(#68, #70 — a binary it cannot find exits `2`, D33). When a disagreeing row is the reason, the launcher runs the `ticket-prep` room once — its own run
name, its own detached worktree, the gate skipped — and then asks the original question again, so the
template is picked from the repaired body; a second refusal stops rather than running prep a second time
(#69, #70, D32). `--no-claims` skips the gate, and an explicit `--template` disables the chain: a human
who named the room is not overruled by one the launcher picked.

**A room, defined by one YAML file.** A template (or a standalone room file) declares the lead and
specialists: id, handle,
role, prompt (inline or file), provider, model, thinking level, tool allowlist, `pane_writable`. Room
keys: `name`, `room_dir`, `task`, `definition_of_done`, `max_hops`, `turn_timeout_ms`, `launch_guard`,
`lead`, `agents` — the defaults are `src/config.ts`, except `launch_guard`, which defaults where it is
applied where `DEFAULT_LAUNCH_GUARD` is consumed in `src/coordinator.ts` (search `DEFAULT_LAUNCH_GUARD`). Unknown keys are rejected; reserved handles (`@all`,
`@everyone`, `@lead`) are rejected naming the offending field; the handle grammar lives once in
`src/router.ts` and is derived from it, never restated.

**Real agent sessions.** One `pi --mode rpc` child per agent, one persistent `--session-dir` each,
spawned with its own system prompt, provider, model, thinking level and `--tools` allowlist.

**A room may have no lead.** `lead` is optional (#98): omitted, the room has no coordinator agent, so
nothing is dispatched at boot, no agent's prompt carries a lead block, `@lead` is an unknown handle, and
no agent's `DONE` signs off a chain. A room that also sets `task:` is refused at load, as is one with
neither a lead nor an agent. `ack_scope: off` is the matching switch for the human's own room: no
acknowledgement is owed and the social contract states none. A room that states a lead takes exactly
the path it took before this existed.

**A room the human can lead live.** Three switches make a room a conversation rather than a job, each
reached by configuration and none of them a default: `interject: on` lets a line typed while the room is
talking join the wave already running instead of queueing behind it, steering every agent whose turn is
in flight; `unattended_turns: <n>` bounds how many turns the room dispatches without the human — a wave
that does not fit is cut, so the agents that do not fit are dropped rather than dispatched — and at the value
the room dispatches nothing further, records one notice carrying that number and one round line
naming the last speaker, and stays open; and a `DONE` typed at the terminal closes a
room with no lead, after the wave in flight settles, recorded as a message so the transcript says what
ended it. The ceiling is checked before the hop cap, so when both are due the ceiling reports and no
concluding turn is bought. `rooms/templates/roundtable/` is the room that uses every one.

**The human types in a pane of their own.** With panes, the room pane carries the transcript and nothing else, and
what it shows while an agent works is its own last row naming who is composing — not the strip's note (#133, D63):
a strip on the tab's last rows, full width, takes the typed line and hands it to the room's stdin through `herdr`,
so the room keeps one reader and the queue-versus-join decision stays where it was. The room pane's terminal echo is
turned off — the human's line is the room's own `[supervisor]` record, not two copies of one keystroke — and put
back on every exit path, signal included. A line that had to wait says so in the strip — the coordinator writes that
note and the strip tails it, so it is state rather than a guess from a pause — and a line that was delivered says
nothing at all, because the agents' replies are the confirmation.
If the strip disappears under a live room, echo comes back, one line says so and typing returns to the
transcript; a strip that cannot be opened at all fails the boot, because there is nothing to fall back to (#108,
#109, D53).

**A room's agents run under the room's config, not the operator's.** Each agent spawns with
`PI_CODING_AGENT_DIR` pointing at a config directory this repo writes: an empty `settings.json` with the
operator's credentials and model catalogue symlinked in, and no extensions, packages or skills. A run's tool
access is therefore the room's decision rather than whatever the host has installed (#104, D52). The child's
**environment** is chosen the same way (#141, D61): an allowlist starts empty and adds named variables, so a
secret in the human's shell does not reach every seat, and the provider key names come from the room's own
`models.json` so a provider that needs one keeps working.

**Mentions decide who acts, nothing else.** `@agent` dispatches those agents, `@all` dispatches
everyone, `no mention activates nobody` — the message is still delivered to every agent as context, so
information can be shared without starting work. The startup `task:` is the one exception: it targets
the lead. A reply's mention of **its own author** is ignored.

**Bounded, observable chains.** Hops count against `max_hops`; at the cap the lead gets one wrap-up
prompt and each dispatched specialist one concluding turn, then a `hop_limit_reached` halt. An agent's
line that is exactly `DONE` signs off the chain only where a lead exists; a room with no lead has no such
sign-off, and the human's own `DONE` closes it instead. Agent failure, abort or a dead child halts
with a `notice` and marks the agent `error`.

**Two input channels, one conversation.** The coordinator's terminal is the room: its stdin takes
supervisor messages, its stdout prints every message and notice. An agent's pane also takes input: a
line typed there is posted as a public message addressed to that agent (`@dev1 check the parser`),
visible to everyone, activating only that agent. There is no private channel.

**Panes show the agent's work, not its log.** One pane per agent tailing `agents/<id>/output.log`:
streamed prose, one blank line per turn, one `[tool] <name> <args>` line per tool call, lifecycle lines
(`[started]`, `[error] …`, `[exited]`). `agents/<id>/log.jsonl` keeps the JSON records for analysis and
no pane reads it. `pane_writable: false` gives a tail-only pane behind a read-only banner.

**A boot guard against writing into someone's tree.** Agents inherit the coordinator's cwd and write
real files there. Before the first spawn, if that cwd is a git repository root *and not a linked
worktree*, `launch_guard: warn` logs one record naming the directory and branch and prints one line;
`refuse` stops boot with one line and exit 1, before any agent spawns, pane opens, or room file is
written; `off` skips the check. A linked worktree is a repository root but a throwaway one, and it is
where a supervised room belongs, so the guard leaves it alone (#48).

**Durable, damage-tolerant state.** `messages.jsonl` (append-only; a truncated final line is skipped
and counted), `state.json` (recoverable cache, atomic write, terminal status on shutdown),
`telemetry.jsonl` (OTel-shaped: `chain` and `agent.turn` spans, `agent.settle_latency_ms`,
`room.hops_total`, balanced `room.active_chains`, one `context.push` per push, `pane.input` per typed
line), plus per-agent session dirs, `output.log`, `inbox`, `pane.sh` and `stderr.log` (the child's own stderr, kept out of the room unless `PI_STDERR=1`).

**Clean lifecycle.** Ctrl-C/SIGTERM stops the inbox poll, stops agents, closes the panes it opened,
flushes telemetry, writes `state.json`, exits 0. A failed boot rolls back the agents and panes it
started.

## Proven live (`runs/`)

| Behaviour | Run |
|---|---|
| Routing lead → specialist → lead; hop counting | #1, #2 |
| Context push reaches an unmentioned agent's context | #1 |
| `DONE` accepted from a real model; 3-hop chain completes | #2 |
| A 201.5s turn completes under the 300s timeout | #2 |
| Self-mention does not re-dispatch the author | #2 (4 hops → 3) |
| Panes open with the right labels, `close` spares the child, panes close on shutdown | #1, #2 |
| Telemetry spans, latencies, balanced `active_chains` | #1, #2 |
| Ctrl-C mid-turn → exit 0, telemetry flushed | #2 |
| Killed `pi` child → notice, agent `error`, chain halted | #2 |
| Readable prose and one `[tool] …` line per call in real `herdr` panes | #3 |
| A line typed into an agent's pane during an active chain becomes a public `@that agent` message and dispatches it | #3 |
| `launch_guard: warn` records the repo root and branch at boot | #3 (record only — see #48) |
| Three agents (lead, dev, reviewer) on three models boot, audit and reach `DONE` | `2026-11-21-docs-audit` |
| Launcher's claims preflight refuses a ticket, removes the worktree and run dir it had just created, then re-asks and boots the prep room | `2026-11-25-prep-and-claims-runs` |
| Prep room repairs a ticket and the same command boots the resolver room on the repaired body, with no second launch | `2026-11-25-prep-and-claims-runs` |
| Prep room refuses a ticket whose ask has no observable end state, publishing nothing | `2026-11-25-prep-and-claims-runs` |
| A room ends without `DONE` when its own gate is red — the lead declines to certify | `2026-11-25-prep-and-claims-runs` |
| A line typed into a leadless room mid-debate joins the wave already running — the ask and the interjection share one chain id — instead of starting a chain of its own | `2026-12-02-live-room-roundtable` |
| Two agents argue from the decision alone, a third stays silent until addressed and then answers from the record, and the debate ends on a reply that names nobody | `2026-12-02-live-room-roundtable` |
| The unattended ceiling stops dispatch and prints the notice and round line, and the human's next line resumes the room with its context intact | `2026-12-02-live-room-roundtable` |
| The human's `DONE` closes a room with no lead, recorded as the final message, with no spend block of its own | `2026-12-02-live-room-roundtable` |
| A room opens idle with no ask, prints no brief, and dispatches nothing until the human speaks | `2026-12-02-live-room-roundtable` |
| The input strip sits at the tab's bottom at the height the terminal reports, a line typed there reaches the room once with no terminal echo, and killing the strip restores echo and hands typing back while the room keeps running | `2026-12-02-input-strip` |

## Proven against the real thing (`test:live`, and probes)

| Behaviour | Evidence |
|---|---|
| Real `pi`: spawn → prompt → settle → last text; `pushContext` produces no reply | `test/pi-real.integration.test.ts` |
| Real `herdr`: pane opens, tails a file, `close` spares the child process | `test/herdr-real.integration.test.ts` |
| Real `herdr`: a line typed into a writable pane reaches the agent's inbox | `test/herdr-real.integration.test.ts` |
| Real `pi` emits `tool_execution_start`; the client maps it to one `tool` event | probe, #39 close (`deepseek-v4.1-flash`, `bash` → `{"command":"echo tool-marker"}`) |
| A startup task drives lead → specialist → `DONE` through the real RPC framing and persists room state | `test/coordinator.integration.test.ts` |

## Proven by test only

| Behaviour | Test |
|---|---|
| No mention activates nobody; everyone still gets the text as context; the room appends no notice about it | `test/turn-loop.test.ts`, #35, D60 |
| A startup task with no mention still targets the lead | `test/turn-loop.test.ts` |
| Panes tail readable prose, not JSON; no record braces; `log.jsonl` unchanged | `test/coordinator.test.ts`, `test/agent-stream.test.ts` |
| Tool calls render as one `[tool]` line; the settled text is not printed twice | `test/agent-stream.test.ts`, `test/coordinator.test.ts` |
| A pane line becomes `@dev1 <line>` from the supervisor, `mentions: ["dev1"]` | `test/coordinator.test.ts`, #37 |
| `pane_writable: false` opens a read-only pane and ignores the inbox | `test/coordinator.test.ts` |
| Inbox lines are consumed once and never replayed after a restart | `test/pane-inbox.test.ts` |
| The real client maps `tool_execution_start` to a `tool` event (stub pi, real framing) | `test/pi-protocol.test.ts` |
| `launch_guard` refuse / warn / off, and a refusal writes no room files | `test/coordinator.test.ts`, `test/launch-guard.test.ts`, #38 |
| A linked worktree is left alone by both `warn` and `refuse`; a main checkout is not | `test/launch-guard.test.ts`, `test/coordinator.test.ts`, D12, #48 |
| The fake and the real `PiAgentClient` agree on what a stop does to a turn in flight | `test/client-parity.test.ts`, #52 |
| The fake and the real client agree on what a turn means — steer, a settle timeout and its wording, a child exiting mid-turn, and the verdict an already-settled turn carries — because those rules live in `src/seams/turn.ts`, not in each client | `test/client-parity.test.ts`, #88, D42 |
| A failed write's severity comes from a table keyed on a closed set of six op names, every name in it is the first argument of a call in `src/coordinator.ts`, and the harness funnel keeps its own de-duplication key | `test/coordinator.test.ts`, #85, D43 |
| Every optional agent field is named once in `AGENT_FIELDS`; the accepted-key set and the run snapshot both read it, the snapshot still records the copied prompt path, and a field added to `AgentSpec` without an assignment entry fails the build | `test/room-run.test.ts`, `test/config.test.ts`, #89, D44 |
| The test harness fails a test that ends with a chain still running, naming it | `test/coordinator.test.ts`, #53 |
| `AH_DEBUG=1` traces boot, the signal, each stop and each child's exit with code and signal | `test/debug.test.ts`, `test/pi-protocol.test.ts`, `test/coordinator.test.ts`, #55 |
| A startup task that names agents dispatches only the lead, and pushes the text to the named agents as context | `test/turn-loop.test.ts`, #57 |
| The room prints its banner (name, handles, run dir, ask, transcript) and the measured layout before dispatching, and appends every line to `room.log` | `test/coordinator.test.ts`, `test/room-log.test.ts`, #59 |
| An agent's reply reaches the room once, whole, when its turn settles — its own line, terminated, so three answers to one question print as three lines — no partial text, and two turns settling at once print one block each rather than interleaved | `test/chat-stream.test.ts`, `test/coordinator.test.ts`, #131, D59 |
| What the room shows while the work runs is the chat pane's last row: `@dev1 is typing…`, or one row naming each agent that is composing, erased before every write and repainted after — the settle and its reply are one write, so a sole turn ends erase-message — truncated to one row with a single ellipsis when the pane is narrower, the width read from the live terminal on each paint so a resize mid-turn lands on the next write, and never in `messages.jsonl` or `room.log`, never on a non-TTY output | `test/typing-line.test.ts`, `test/coordinator.test.ts`, #133, D63 |
| An agent's pane stream belongs to one boot: truncated on open, `log.jsonl` still append-only, and the pane clears herdr's restored scrollback first | `test/agent-stream.test.ts`, `test/pane-command.test.ts`, `test/coordinator.test.ts`, #61 |
| A pane opens with `[started] pid=<pid>` and nothing else, and marks `handle — working` once per turn, so an unused pane cannot read as activity | `test/coordinator.test.ts`, #62 |
| The agent pane carries tool calls and lifecycle lines, never the agent's prose | `test/coordinator.test.ts`, `test/agent-stream.test.ts`, #65 |
| Only a speaking message's prefix takes the agent's colour; a handle named in text is italic instead | `test/chat-stream.test.ts`, `test/colors.test.ts`, #70, #77 |
| A room note prints dim, so it cannot be read as somebody speaking | `test/coordinator.test.ts`, D19 |
| A pane title starts with a coloured mark (`🟨 @lead`); an escape there shows literally — measured live | `test/coordinator.test.ts`, D17 |
| A reply logs why it dispatched whom (`dispatch`: targets, queued, broadcast, self-mention) | `test/turn-loop.test.ts`, #73 |
| A turn that times out hands on what it streamed, so the agent it named is still dispatched | `test/turn-loop.test.ts`, D20 |
| An acknowledgement prints when the turn settles, with the rest of the reply, not when the turn starts working | `test/chat-stream.test.ts`, `test/coordinator.test.ts`, D21, D59 |
| Per-turn timing readout: first token, tool time, longest gap and what preceded it | `test/timings.test.ts`, `test/coordinator.test.ts`, `test/pi-protocol.test.ts`, D22 |
| Per-agent tokens and cost printed once, when the session ends — not after a chain, and not mid-conversation — `unknown` where the provider is silent, and one line saying a stop mid-turn may have missed its last usage | `test/coordinator.test.ts`, D22, #106 |
| A room's agents spawn under a config directory of the room's own: `PI_CODING_AGENT_DIR` is in the child's environment, and the `settings.json` it names carries no `extensions` and no `packages`, so an operator's extension cannot gate a room's tools | `test/pi-protocol.test.ts`, D52, #104 |
| A spawned agent's environment is built from an allowlist: a marker variable in the room's own environment is absent in the child through the spawn seam, the baseline names are copied one by one and none is invented when the parent lacks it, the room's own `PI_*` values cannot be overridden by a parent, and a provider key named by the room's `models.json` reaches the child while a literal-key catalogue asks for nothing | `test/agent-env.test.ts`, D61, #141 |
| A room's agents find `rg` and `fd` without a download: the room symlinks the operator's executables into `<room>/agents/pi-config/bin`, links only files the shell can execute, links nothing and still boots when the operator has no such directory, and when pi reports a managed tool unavailable the room names what it measured — offline, or absent from both directories — while passing every other tool failure through untouched | `test/tool-availability.test.ts`, D62, #140 |
| The input strip is the tab's last rows, full width, it is where focus lands, and the relay sends each line to the room pane with one `herdr pane run` | `test/layout.test.ts`, `test/pane-command.test.ts`, `test/herdr-pane-layout.test.ts`, D53, #108, #112 |
| The strip paints to the rows the terminal reports, not the rows the plan reserved: it repaints when the pane is resized, a shorter pane drops the transient note rather than the line being typed, and the boot check reads that pane's own height from `pane get` — a split's rectangle is `STRIP_BORDER_ROWS` taller than its terminal, so the carve now reserves those rows too and a healthy launch has nothing to report | `test/input-strip.test.ts`, `test/herdr-pane-layout.test.ts`, #125, #128, D58 |
| A tab below the readable floors still boots: the plan falls back to the small floors and the room says once that its panes are small | `test/layout.test.ts`, `test/herdr-pane-layout.test.ts`, f8d273e |
| The room proves its own input hop once at boot by typing a nonce through the relay the human's lines use: a room that hears it says nothing and stores nothing, and a room that does not says once that typing would go nowhere, naming the pane | `test/coordinator.test.ts`, #124 |
| The strip holds a pasted block instead of sending it line by line: one read carrying a newline is the paste signal, the block's own newlines are content, Enter sends it exactly as it sends a typed line, `Ctrl-C` discards it, and a block reaches the room as one framed line decoded before the trim, so blank lines, indentation and trailing spaces survive | `test/input-buffer.test.ts`, `test/input-strip.test.ts`, `test/pane-command.test.ts`, `test/turn-loop.test.ts`, #115, D56 |
| A block that arrives damaged is announced and not stored: the frame carries the size it claims, so a line cut short, a payload base64 cannot carry and a missing size are all refusals rather than a shorter message; and the strip says why a send failed — never started, refused, or outlived its wait — while still reading keystrokes | `test/input-buffer.test.ts`, `test/input-strip.test.ts`, `test/coordinator.test.ts`, #126, f84648c |
| Echo is turned off in the room pane and restored by a guard that is idempotent, so a close and a signal cannot toggle the terminal twice | `test/terminal.test.ts`, #108 |
| The strip's only note is the coordinator's own knowledge that a line had to wait behind one in flight, never an inference from how long the transcript takes to change, and never a confirmation of a line that was delivered | `test/coordinator.test.ts`, #108, #109 |
| A strip that dies mid-run restores echo, prints one line and hands typing back to the transcript while the room and its agents keep running | `test/coordinator.test.ts`, #109 |
| A strip that dies *inside a live pane* is detected and takes the same fallback: the watch asks herdr which foreground processes the pane has and matches the strip's own path as an exact argv element, so a shell holding a live pane is not mistaken for a working strip, the line appears once rather than on every tick, a herdr that cannot answer fires nothing and does not latch the watch off, and a manager with no process query keeps the pane-only watch | `test/coordinator.test.ts`, `test/herdr-pane-layout.test.ts`, #138, D53 |
| A strip that cannot be opened fails the boot instead of leaving a silent input surface | `test/coordinator.test.ts`, #108 |
| `… said go. DONE` ends the chain; `almost DONE` does not, and an empty reply owes no ack | `test/turn-loop.test.ts`, D21 |
| A turn's messages print on their own lines even when the provider streams them glued | `test/chat-stream.test.ts`, `test/pi-protocol.test.ts`, D20 |
| A turn's settled text is every assistant message it contains, and a message boundary starts a new room line | `test/pi-protocol.test.ts` (two stubs) |
| `dispatch_scope: anyone` (default) dispatches every mention; `lead` makes a peer's mention context | `test/turn-loop.test.ts` (both scopes), `test/config.test.ts`, D18 |
| A reply that is empty or mentions only is no report: one notice, it dispatches nobody, and a chain that runs out with one outstanding halts instead of completing | `test/turn-loop.test.ts`, `test/router.test.ts`, #94 |
| The startup task prints as a brief block and notices as `·`, never as a participant's message | `test/coordinator.test.ts`, D19 |
| The caller decides colour; the coordinator cannot see a terminal through a wrapped stdout | `src/index.ts`, `test/coordinator.test.ts`, #67 |
| A direct mention must be acknowledged with `Got it: …` (scope `lead` by default, `anyone` on request); a broadcast or the startup task need not, and a missing acknowledgement appends one notice naming the agent | `test/turn-loop.test.ts`, `test/prompts.test.ts`, #60 |
| A room's `pi` children are spawned with `PI_TEST_INTEGRATION=0`, so an agent running the suite opens no panes | `test/pi-protocol.test.ts`, #58 |
| A run overlays a template: ask from the run, agents from the template; an agent of the same id is replaced whole; a run may not set `name` | `test/config-template.test.ts`, D13 |
| A run's collateral is self-contained: resolved config plus prompt snapshot reload to the same room | `test/room-run.test.ts`, `test/config-template.test.ts` |
| Run directories are numbered in creation order, and a rerun reuses its directory | `test/run-slug.test.ts` |
| Every shipped template loads, and no template's prompts sit outside its own directory | `test/rooms.test.ts` |
| The preflight's verdict is fatal for a missing block or a disagreeing row, and a warning is not | `test/launch.test.ts`, #68 |
| The template comes from the ticket body: a `claims` block wants the claims room, a body without one the base room | `test/launch.test.ts`, #68 |
| An issue names its run `ticket-<n>` | `test/run-slug.test.ts`, #68 |
| A requested name keeps its ordinal, and a name an existing run already carries reruns that directory | `test/run-slug.test.ts`, `2b9cd83` |
| A refused preflight decides to run the prep room once, and stops when the pass is spent; a template named with `--template` keeps the chain out | `test/launch.test.ts`, #70, D32 |
| The prep room carries its nine repair rules, and a template that is not gating must be exempt with a reason | `test/template-prompts.test.ts`, #69, D30, D35, D36, D37 |
| Every agent granted `write` is told what a refused call means: scaffold and extend, retry smaller than the call that failed, report the refusal; the writers are derived from each template's agents, so the prep room's `prep` is covered too | `test/template-prompts.test.ts`, #83 |
| The client seam carries what the harness sends for the records the room reads: a refused tool's `isError` and reason, a turn's `stopReason`, and an absent `durationMs` distinguishable from `0`, through one event union | `test/pi-protocol.test.ts`, `test/client-parity.test.ts`, #81, D38 |
| A failure the harness reports reaches the room once per call: a pane `[error]` line, a room notice, an `error` record in the agent's log and one telemetry `error`; a tool end with no duration prints `never ran` | `test/coordinator.test.ts`, `test/client-parity.test.ts`, #82, D39 |
| The warm-up's copy, install and two skip branches and its refusal, each with the row it prints, driven through a fake filesystem and clock; the lockfile names come from `lockfileFor` over the worktree's listing, so the list has one owner | `test/launch.test.ts`, #90, D40 |
| A launch into a run directory whose room has not finished is refused before the ask is written, naming the directory and the agents that did not exit; a finished room's directory passes, and `--reuse-live` is the way past a killed one. A missing `state.json` is no room; an unreadable, corrupt or schema-invalid one is refused naming damaged or invalid state (`--reuse-live` overrides), while legacy extra or missing fields stay tolerated | `test/launch.test.ts`, #80, #209, D41 |
| A `--repo` path that cannot be a working directory — absent, or not a directory — is refused before the first child is spawned, with one `launch: FAIL git working tree — <path>: <reason>` row and no stack trace, because a spawn whose `cwd` is missing fails as `ENOENT: posix_spawn` and names the wrong thing | `test/launch.test.ts`, #132 |
| A launch that passes its preconditions prints one line — `template=… run=… worktree=… branch=… deps=clone|install` — and nothing else before the room: the check step's `ok` rows, git's `Preparing worktree`/`HEAD is now at`, the worktree row and the warm timing are relayed only when their step failed, while a `warn` row survives a successful step because it is the one that changes what the human should do; `--check` prints every row except the `run/<slug> is free` row of a `--detach` launch, which creates no branch to collide with | `test/launch.test.ts`, #130, #153 |
| The launcher reads the worktree's HEAD before the room boots and after it exits, and prints one `launch: the worktree moved — …` line naming the branch and a `rev-list --count` figure when the two differ, so a room that commits is visible without the launcher blocking, refusing or changing the room's status | `test/launch.test.ts`, #121 |
| A room with no lead loads and keeps its roster; one with no agents, or with a `task:`, is refused; a malformed lead is still a load error rather than a dropped field | `test/config.test.ts`, #98, D48 |
| In a leadless room the contract names the human where the prose said the lead, no prompt carries a bar the room never set, and `ack_scope: off` states no acknowledgement rule at all | `test/prompts.test.ts`, #98, D48 |
| `@lead` is an unknown handle in a room nobody leads, while a peer's handle still resolves | `test/router.test.ts`, #98, D48 |
| A leadless snapshot writes no `lead` and replays to the same roster; every committed snapshot that has one still replays | `test/room-run.test.ts`, `test/run-snapshot-replay.test.ts`, #98, D48 |
| A message that addresses nobody in a leadless room starts no turn and appends no notice — the line is stored once and every agent is pushed it as context — an agent's `DONE` marks no sign-off, and the hop cap spends no wrap-up turn | `test/turn-loop.test.ts`, #98, D48, D60 |
| Every shipped room resolves to a committed golden config, and a change to a default shows up as a golden diff rather than as a silent behaviour change; the goldens cover every room and nothing that is not one | `test/config-golden.test.ts`, `test/fixtures/config-golden/`, #96, D51 |
| A committed run snapshot replays to the same resolved config, so a past run's collateral is read rather than re-derived | `test/run-snapshot-replay.test.ts`, `test/fixtures/run-snapshots/`, #96 |
| One function owns the `handle (HH:MM:SS):` form — the wave and the dispatch path both call it, so a duplicated template fails the case even when the output matches; the label was seen in a room in `2026-12-02-live-room-roundtable` | `test/turn-loop.test.ts` (structural: source grep), #97 |
| The human's `DONE` closes a room with no lead after the wave in flight settles, is recorded as a message, and adds no spend block; a room with a lead never closes that way | `test/coordinator.test.ts`, #99, D48 |
| A line typed while a wave runs joins it instead of starting a chain of its own, reaches every agent whose turn is in flight, is pushed as context to the agents it was not steered or queued to, an agent whose steer failed is pushed the line rather than left with neither route, and a failed steer is a notice rather than the end of the chain | `test/turn-loop.test.ts`, `test/coordinator.test.ts`, #100, #123, #127, D47 |
| A line typed while a wave runs that names an agent with no turn in flight dispatches that agent immediately, concurrently with the turn already running, and is cut by the ceiling exactly as a wave is; an agent already in flight is steered and not dispatched a second time, a second line naming an agent that now runs is a steer rather than a third turn, the turn it starts costs its hop and its ceiling turn, the chain waits for such a turn before reporting done, and a line the room's brake refuses is queued and still announced once if the chain ends first | `test/turn-loop.test.ts`, #118, #134, D47 |
| The unattended ceiling is checked before the hop cap, counts dispatched turns since the human's last line, resets on a submitted, interjected or pane line and not on a boot task, and a room that sets no ceiling runs exactly as before | `test/turn-loop.test.ts`, `test/coordinator.test.ts`, `test/config.test.ts`, #101, D49 |
| A room that sets no interjection and no ceiling resolves to the config it resolved to before the keys existed, and a run's resolved snapshot carries both when the room sets them | `test/config-golden.test.ts`, `test/room-run.test.ts`, #96, #100, #101, D51 |
| A turn the provider cut is retried once and the retry's reply is the record, a second cut reads as an empty turn exactly as before with no third attempt, and a room that sets `stall_timeout_ms` ends a turn that sends nothing with one notice while an open tool call keeps the bound away and a stalled turn is not retried | `test/turn-loop.test.ts`, #119, D54 |
| A tool failure that names the room's own vanished directory produces one notice naming it and stops dispatch, the next human line asks again while it is gone and resumes the room once it is back, and neither a room whose directory exists nor an ordinary failure in a vanished tree changes anything | `test/coordinator.test.ts`, #117, D55 |
| A handle inside a fenced block, an inline code span or a double-quoted string is not reported as an address, an unclosed quote and an apostrophe leave the prose alone, and a handle the room can route to still dispatches wherever it is written | `test/router.test.ts`, #120 |
| A multiline tool failure, provider error or agent error reaches the room as one line cut to the transcript's width, the width comes from the pane manager's chat pane before the terminal's columns and a named fallback, the ellipsis appears only when text was lost, and the agent's pane and `log.jsonl` still hold the whole reason | `test/chat-stream.test.ts`, `test/coordinator.test.ts`, #116 |
| An agent named in the colour table keeps its colour and pane mark wherever its roster slot puts it, the human's tag is bold teal and the room's is bold and uncoloured with both payloads in `src/colors.ts`, and the clock beside a styled line carries its own grey and no bold | `test/colors.test.ts`, `test/coordinator.test.ts`, #114 |
| An agent's pane carries `working` at the start of a turn and a bold `Turn done.` when the turn settles cleanly, while an aborted turn and one its provider cut twice keep their own line and are never marked done, with the payload in `src/colors.ts` | `test/coordinator.test.ts`, #113 |
| A room's own guard is linked into its pi-config as an extension: a bash call using `cat`, `head`, `tail`, `sed -n`, `grep -r`, `find`, `node -e` or `npx tsx` is refused with the replacement named, including inside command substitutions and backticks (a quoted heredoc body is skipped, an unquoted one scanned for expansions, comments and backslash parity handled), `head`/`tail` reading stdin name the pipe rule while a file slice names the read tool, a settled reply that addresses a peer bare as a hand-off is continued once with the nudge while a third-person status reference or a message already carrying that peer's handle does not fire, a substantive reply with no handle after a labelled peer request to the seat is nudged naming the sender only when that message asks for work or carries a design proposal, while a peer acknowledgement, evidence note, reply to the human, empty reply or reply carrying a handle is not, shell-read refusals name the `read` call with path and slice and pipe refusals name the rerun, a reply carrying only its own handle is nudged as addressed to nobody, the roster and the seat's own handle reach the guard as `AH_ROOM_HANDLES`, `AH_AGENT_ID` and `AH_AGENT_HANDLE`, and the latch allows one nudge per run | `test/room-guard.test.ts`, `test/agent-env.test.ts`, `test/rooms.test.ts`, `test/prompt-handles.test.ts`, #155, #156, #157, #161, #163, #164, D66, [001-sunday1](runs/2026-12-20-001-sunday1.md) |
| Every dispatch label carries the worktree's HEAD (`dev3 (13:46:47 · HEAD <sha>):`), the room reads it with `git rev-parse --short HEAD` in the worktree, and a room whose git cannot answer labels with the bare stamp | `test/turn-loop.test.ts`, `test/coordinator.test.ts`, D67 |
| An agent repeating its own last reply in the same chain has its message recorded but its mentions not dispatched again, with one notice; a different reply still dispatches, and the same text in a new chain dispatches | `test/turn-loop.test.ts`, D68 |

## Not proven

- **Nothing beyond the agent count the templates ship.** A shipped template booted to `DONE` in a manned room
  (`2026-11-21-docs-audit`) — derive which agents any template lists with
  `rg -n "^  - id:" rooms/templates/<name>/template.yaml` — so a room of that size is behaviour, not
  configuration. Unproven above that: `@all`, more agents than any template ships, a lead that refuses to emit
  `DONE`, a chain that reaches `max_hops`, and a reviewer that pushes work back to another specialist.
- **The template/run launcher is verified to the boot, and once past it.** `rooms/launch.sh` writes the
  collateral, creates the worktree on `run/<slug>`, resolves the config and boots; `--detach` is the throwaway
  worktree instead (#153). The `ticket-prep` room booted through it
  on smoke tickets (#71, #72–#75), read the ticket, published one corrected row or refused, and stopped.
- **The prep chain has run live end to end once.** `#70`'s path — refusal, prep room, re-asked launch,
  template re-picked from the repaired body — ran on the #75 smoke ticket: runs `004-ticket-75-prep`
  (`ticket-prep`, verdict `repaired`) then `005-ticket-75` on `ticket-resolver1-claims`, which reached
  `DONE`. `docs/runs/2026-11-25-prep-and-claims-runs.md` quotes the verdict lines and the command that
  re-derives each of those facts. The second half is thin: #75's criterion already held at `HEAD`, so the
  resolver room closed it as already-satisfied rather than fixing code.
- **The prep room's three judgement branches have each been observed once**, in runs `001-prep-noop`
  (`Verdict: already-correct`, published nothing), `002-prep-reason` (`Verdict: repaired`, the false
  supporting reason cut), and `003-prep-noend` (`Verdict: refused — no observable end state`); the same
  run note carries the quoted lines. One observation each, on purpose-built smoke tickets, not on tickets
  that mattered.
- A provider other than `commandcode` (deepseek-v4-pro, deepseek-v4.1-flash); one provider is measured.
- Crash (SIGKILL) of the coordinator: panes from that run are not tracked and will leak.
- `definition_of_done` is never checked; `DONE` is the lead's self-certification.
- The `launch_guard` **refusal** path was run through the CLI (#38) but not in a real room: nobody has
  watched `refuse` stop a boot at the terminal. The other half is proven both ways: a linked worktree is
  left alone under `refuse`, and a main checkout is refused (`test/launch-guard.test.ts`, `test/coordinator.test.ts`).
  This is the repo-cleanliness guard, not the claims gate — a claims refusal removing its own worktree and
  run dir is in the proven table above.
- A pane line typed while **no** chain is active, and a pane line typed into a `pane_writable: false`
  pane, are proven by test only.

## Known limits

- **The input strip is watched by asking herdr what is running in its pane** (#138), which closes the older
  blind spot where a dead strip under a live pane read as alive. What remains open: a strip that is *running but
  wedged* still reads as alive, because the signal is presence, not liveness — restarting or probing it is out of
  scope for #138. The relay has its own blind spot from the other side — after an abnormal room death it keeps
  typing into the room pane's shell (#108).
- **The cost block is a stop-time snapshot.** It is read from the agents' RPC while they can still answer,
  because that is the only source and it dies with them, so a long in-flight turn may be undercounted; the room
  says so in one line rather than presenting the number as final (#106).
- **`stty -echo` is terminal state the room must give back.** The restore is registered on exit and on a
  signal; a crash that skips both leaves that pane silent, and nothing in the room can put it back (#108).

- **An agent cannot run the live adapter tests from inside a room.** Every `pi` child is spawned with
  `PI_TEST_INTEGRATION=0` (#58), so a `bun test` inside a room skips the `herdr`/`pi` integration
  tests. That is deliberate: those tests open real panes, and one launch showed them appearing
  beside the room.
- **No sandbox.** Agents inherit the coordinator's cwd and write real files there: run #2's specialist
  created `src/rate-limiter.ts`, `test/rate-limiter.test.ts` and a `shrink/` directory in the repo and
  ran `bun run check` against them (all removed since). `launch_guard` warns about the repository root but does not prevent
  it, and a launch from a **subdirectory** of a repository is not flagged at all.
- **No validation of reports beyond "was there one".** A reply that is empty or only mentions is
  reported as `no report from <agent>` and cannot complete the chain. What the report says is not
  checked: a fluent wrong sentence still passes, and a model that writes a mention plus one real
  line is a report.
- **No reroute.** A failed agent halts the chain; the lead does not re-dispatch.
- **One room per process.** No multi-room, and an in-flight chain is not resumed across restart
  (`chain` is rebuilt as `null`).
- **Tool arguments print verbatim**, cut at a fixed width (`src/agent-stream.ts`): a call carrying file
  contents or a token shows it in the pane.
- **Telemetry during a write outage is lost** (no buffering, by design; reported once on stderr).
- **Panes from a previous crashed run are yours to close.** Their ids are in that run's `state.json`
  (search `paneId` in `src/coordinator.ts` and `src/state.ts`), so a hard-killed run's panes can be found and closed by hand
  (`docs/RUNBOOK.md`); no later run reads them.
- **A model that declines to use a tool produces no `tool` line**, and no test asserts otherwise: a
  model's choice is not a check.
- **`launch_guard` cannot see a launch from a subdirectory** of a repository, and a worktree of the tree
  you care about is indistinguishable from a throwaway one.
- **Pane text carries noise a clean run should not have** (run #3): a lead turn with no text is committed
  as an empty `agent` message (#49). (#50's child stderr and #51's false `[error]` are fixed.)
- **A run's collateral is only as good as the machine it ran on.** `_run/<NNN>-<slug>/` is gitignored, so a
  run is reproducible from its snapshot but not shareable: the resolved config and prompt copy die with the
  checkout. What survives a merge is the run's output, and a run note only if the ask produced one.
- **Run numbering assumes the launcher.** A hand-made `_run/<name>/` is ignored when counting, and two
  launchers started at the same moment can pick the same ordinal — nothing locks.
- **`_run/` being ignored is the repo's job, not the launcher's.** `rooms/launch.sh` warns when `_run/` is not in
  `.gitignore` and then writes there anyway.
- **The tool-substitution rules are enforced outside this repo.** `sed -n` file slices, heredoc file writes,
  interpreter rewrites and `git add -A` are refused by a user-level agent extension, so a clone gets the rules
  in `AGENTS.md` without the check.

## v1.1 (superseded 2026-12-02, commit `1519d20`)

v1.1's claims and their evidence are unchanged in [`runs/`](runs/) and were carried forward above. One
v1.1 behaviour was replaced:

| v1.1 | v1.2 | Why |
|---|---|---|
| The chain completes only on the lead's line that is exactly `DONE` | an agent's `DONE` signs off a chain only where a lead exists; in a room with no lead it marks no sign-off, and the human's own `DONE` closes the room | the authority moved with the lead becoming optional, and a room the human runs needs a way for the human to end it (D48, #98, #99) |

## v1 (superseded 2026-11-20, commit `2cc434a`)

v1's claims and their evidence are unchanged in [`runs/`](runs/) and were carried forward above. Four
v1 behaviours were deliberately replaced:

| v1 | v1.1 | Why |
|---|---|---|
| A message with no mention routed to the lead | activates nobody; everyone still ingests it | "nobody acted" was indistinguishable from "the lead declined" (D6, #35) |
| Agent panes tailed `log.jsonl` (one JSON record per token fragment) | panes tail `output.log`, rendered prose + tool lines | the pane showed a log dump with a chat label (D7, #36, #39) |
| Panes were read-only | panes are writable by default; a typed line is a public message to that agent | talking next to the agent you mean, with no private channel (D7, #37) |
| Nothing stopped a room writing into the repo root | `launch_guard` warns or refuses at boot | a run's test files became part of the repo's own suite (#38) |

## How to update this file

Bump the version line on a release. Keep the previous version's claims — move the ones that no longer
describe the code into a `## v<N>` section with what replaced them, rather than deleting them silently.
Attach a run note, a live test, or a test file to every capability added. A capability without any of
those belongs under **Not proven**.

`README.md` states the current version too, in its opening paragraph, and `test/doc-versions.test.ts`
fails when the two disagree — bump both in the same commit or the gate stops you.
