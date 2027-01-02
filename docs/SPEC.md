# v1 Spec — Config-Driven Multi-Agent Chat Room (`pi` + `herdr`)

Status: implemented. The design is here; what ships and what is proven is `STATUS.md`, and why each choice was made is `decisions.md`.

---

## 1. Scope & non-goals

**In scope (v1)**

- YAML team templates: room config, one lead coordinator, N specialist agents (each with identity, lane, system prompt, provider, model, thinking, tools).
- One shared chat room. Every agent sees every room message (shared awareness).
- Mention-gated routing: `@handle` targets that agent; a message with no mention activates **nobody** and is ingested by everyone (v1.1; was: route to the lead).
- Hard `max_hops` cap per user-turn chain, one lead "finish-up" nudge, then `hop_limit_reached` halt.
- Persistent room log (`messages.jsonl`) + room state (`state.json`) as the single source of truth.
- One persistent `pi --mode rpc` session per agent under its own `--session-dir`.
- `herdr` terminal panes: one shared chat-room pane (the coordinator terminal: stream + input) and per-agent log panes (hidden/closed without stopping `pi`).
- Two test seams: `PiAgentClient` and `HerdrPaneManager` (fake + real implementations).

**Out of scope (deferred from the source video)**

- Web/browser UI, generative HTML canvas, tracing dashboard, durable cron loop, sub-rooms.
- Autonomous agent self-reconfiguration (agents editing team config).
- Automated Definition-of-Done verification. v1: the **lead self-certifies** completion against the free-text `definition_of_done` and emits a completion signal (see §6.5).

---

## 2. Architecture

```
                     ┌────────────────────────────────────────────┐
 human (supervisor)  │            Coordinator (TypeScript)         │
 ── room pane        │                                            │
     (stdin) ──────► │  config.yaml ─► Router ─► TurnLoop          │
                     │      │             │           │            │
                     │   messages.jsonl  │           │            │
                     │   state.json      │     PiAgentClient (seam)│
                     │                   │           │            │
                     │   HerdrPaneManager (seam)      ▼            │
                     │                   │    pi --mode rpc × N   │
                     └───────────────────┼─────────│──────────────┘
                        herdr panes      │         └─ per-agent --session-dir
                        (tail logs)      └──────────── room log
```

Ownership rules:

- **Coordinator** owns `messages.jsonl`, `state.json`, the router, the turn loop, and spawns/owns all `pi` child processes.
- **`pi` processes** are children of the coordinator, **not** of herdr panes. A pane only tails a log file; closing/hiding a pane never touches the `pi` process.
- **Room log** (`messages.jsonl`) is the single source of truth (D3). Every message — human, agent, notice, directed `@agent` — appends here. Agent `pi` sessions are per-agent and isolated from the room log.

Data flow per message:

1. Message enters via the room pane (human types on the coordinator's stdin) or a startup task (D2).
2. Coordinator appends it to `messages.jsonl`, updates `state.json`.
3. Router parses `@mentions`, selects target agent(s) (§6).
4. Coordinator pushes the message as room context to **unmentioned** agents (§6.6, Q3/D8) and dispatches a turn to the target(s) via `PiAgentClient.prompt`.
5. Agent's `pi` streams `message_update` events; the coordinator renders them to the agent's pane + appends the final assistant text to `messages.jsonl` on `agent_settled`.
6. Turn loop repeats until a stable state or `max_hops` halt.

---

## 3. YAML template schema (Q2)

Room-level fields plus one `lead` block and an `agents` list.

A file may instead be a **run**: `template:` names a template file (one level only — a template may not
reference another template) and the run supplies only what is specific to that run. The template
provides `name`, `lead` and `agents`; the run may override `task`, `definition_of_done`, `max_hops`,
`turn_timeout_ms`, `launch_guard` and `room_dir`, may replace an agent of the same id whole (never field
by field) and may add an agent the template lacks. `name` in a run is an error. With a template, a
missing `room_dir` defaults to the run file's own directory, so a run's collateral sits beside its ask.
Every prompt path resolves against the file that wrote it, so a run's own agent can point at its own
prompt directory without touching the template's.

```yaml
template: /path/to/rooms/templates/docs-audit/template.yaml
task: |                    # the ask this run exists for
  Audit the docs against the code.
definition_of_done: |      # what makes this run done
  docs/DOCS-AUDIT.md lists every tracked .md with a verdict and evidence.
max_hops: 20               # optional overrides of the template's budgets
```

A standalone room file (no `template:`) is unchanged:

```yaml
name: my-room              # required, slug. default room_dir = <cwd>/rooms/<name>
room_dir: ./rooms/my-room   # optional override
task: |                    # optional initial mission (D2). omit -> idle start.
  Design and document a small service.
definition_of_done: |      # optional, one bar every agent is told (D2). omit -> none.
  A README plus one tested module.
max_hops: 12               # D6. default 12.
turn_timeout_ms: 300000    # how long one agent turn may take. default 300000.
launch_guard: warn         # refuse|warn|off. default warn. (#38, §10)
ack_scope: lead            # lead|anyone|off. default lead: whose direct mention needs `Got it:` (#60, §6.2b)
dispatch_scope: anyone     # anyone|lead. default anyone: whose mention may start a turn (D18)
stall_timeout_ms: 180000   # optional, #119: end a turn that sends no event for this long. omit -> wait, as before

lead:                      # D5. required.
  id: lead
  handle: "@lead"
  role: "Lead coordinator: decompose, assign, integrate. Never do specialist work."
  system_prompt_file: prompts/lead.md   # XOR system_prompt
  provider: commandcode
  model: deepseek/deepseek-v4-pro    # shorthand "deepseek-pro"
  thinking: medium
  tools: [read, bash, edit, write, grep]   # omit -> pi defaults

agents:                    # D4/D5. specialists. v1 default roster: 2 devs + 1 reviewer.
  - id: dev1
    handle: "@dev1"
    role: "Implement features and tests."
    provider: commandcode
    model: deepseek/deepseek-v4.1-flash   # shorthand "deepseek-flash"
    thinking: high
    tools: [read, bash, edit, write, grep]
    pane_writable: true      # v1.1, default true
  - id: dev2
    handle: "@dev2"
    role: "Implement features and tests."
    provider: commandcode
    model: z-ai/glm-5.3-flash           # shorthand "glm-flash"
    thinking: high
    tools: [read, bash, edit, write, grep]
  - id: reviewer
    handle: "@reviewer"
    role: "Review changes for correctness and safety."
    provider: commandcode
    model: gpt-5.6-luna                   # shorthand "gpt-luna"
    thinking: high
    tools: [read, grep]
```

Rules:

- `id` is unique across `lead` + `agents` and becomes the agent's stable `--session-id` (D7).
- `handle` must match `/^@[A-Za-z0-9_-]+$/` (the router's mention token, §6.2), so it must be quoted in YAML. It is unique across the roster, and `@all` / `@everyone` are rejected everywhere while `@lead` is allowed only on the lead — the router resolves those tokens before the handle map, so any other use would leave that agent unreachable.
- `system_prompt` and `system_prompt_file` are mutually exclusive; validation rejects a config with both.
- `tools` is an optional allowlist passed as `--tools`. Omit to inherit `pi` defaults.
- `pane_writable` (v1.1, bool, default `true`) — whether the agent's pane accepts typed input, which posts a public message addressed to that agent (§6.4). `false` opens a tail-only pane with a read-only banner.
- Unknown keys are rejected at load time (fail fast, do not silently drop).

### 3.1 TypeScript types

```ts
// config.ts
export interface AgentSpec {
  id: string;                    // unique, stable session id (D7)
  handle: string;                // "@name"
  role: string;                  // one-line lane description
  system_prompt?: string;        // XOR system_prompt_file
  system_prompt_file?: string;   // resolved relative to the YAML file
  provider?: string;             // pi --provider
  model?: string;                // pi --model
  thinking?: ThinkingLevel;      // pi --thinking
  tools?: string[];              // pi --tools allowlist
}

export interface RoomConfig {
  name: string;
  room_dir: string;              // absolute after load
  task?: string;                 // D2 optional startup task
  definition_of_done?: string;   // D2 optional; appended to every agent's prompt (d65ff65)
  max_hops: number;              // default 12
  turn_timeout_ms: number;       // default 300000
  launch_guard?: "refuse" | "warn" | "off";  // default warn
  ack_scope: "lead" | "anyone" | "off";  // default lead: whose direct mention needs `Got it:` (#98)
  dispatch_scope: "anyone" | "lead"; // default anyone: whose mention may start a turn
  lead?: AgentSpec;              // #98: omitted, the human directs the room (§6.2c)
  agents: AgentSpec[];
}

export type ThinkingLevel =
  | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface LoadedConfig {
  config: RoomConfig;
  sourcePath: string;
  allAgents: AgentSpec[];        // [lead, ...agents] in stable order
  agentById: Map<string, AgentSpec>;
}
```

---

### 3.2 Launching a run (`rooms/launch.sh` → `src/launch-plan.ts`, e12c556)

A run is created by one command, and the launcher owns the steps a human used to remember:

| Step | Who decides |
|---|---|
| the run directory is free | `liveRoom`: a missing `state.json` is no room; a directory whose `state.json` has an agent that did not report `exited` belongs to a room that has not finished, so the launch refuses and names the directory and those agents before anything is written into it (`--reuse-live` overrides). Statuses are `starting`, `idle`, `busy`, `exited` and `error`; an unreadable, corrupt or schema-invalid file (not an object, missing or non-object `agents`, a non-object agent runtime, or a missing/unknown status) is damaged state, refused naming the problem, while unrelated extra or missing fields stay tolerated. Reads that run's own state, never a process list: a room killed with `kill -9` leaves its agents as they were, and the override is how a human starts |
| repo is a git tree, `_run/` ignored, `gh` authed for a ticket run | launcher, `check` subcommand; fatal ones stop before anything is created |
| the ask (`run.yaml`) | `--issue <n>` writes the ticket's whole body verbatim into `task:` — constraints, dependencies and out-of-scope included — and its acceptance-criteria section into `definition_of_done:`, falling back to the whole body when there is no such heading, never to an empty bar (2957787) |
| a room that needs no ask | `--template <name>` with no `--run` and no `--issue` asks `templateLeads` about the chosen template: one with no `lead:` gets a run file holding the template line alone and the launch goes on to boot it, because such a room opens idle and the human's first line is the ask, and a `task:` there is refused at load (e64d051, D48). A template that has a lead still stops with a skeleton ask to edit, which is the only honest thing the launcher can write for it |
| may this ticket be handed to a room | `eligibility`: only `ready-for-agent` passes (`--any-state` overrides); `blockerReason`: a dependency that is still open refuses the run and names it (`--ignore-blockers` overrides). Two sources, because either can be missing: GitHub's native links, and the body's `## Dependencies` lines that *open* by naming what the ticket waits for (`Needs…`, `Blocked by…`, `Requires…`, `Depends on…`). A line about what this ticket blocks is the other direction and is not read as a blocker — reading it as one refused the only runnable ticket (5ae0c30). A failed read of the dependencies refuses too: "no blockers" and "could not ask" must not look alike |
| the worktree | `worktreeAction`: create, reuse, replace (behind, clean, branch merged), or refuse (behind and dirty, behind and unmerged, a missing run branch, or any git question — HEAD, status, ancestry — that could not be answered). `safeToReplace` holds the replacement predicate apart from ownership: the worktree exists, both HEADs resolve and differ, `git status --porcelain` exits 0 empty, and `git merge-base --is-ancestor run/<slug> HEAD` exits 0 |
| a refused launch's cleanup | removes only collateral this launch created: a run directory that did not exist before the launch, a worktree it created or replaced, and a `run/<slug>` branch it created. A pre-existing run directory, a reused worktree, or a branch the launch did not create is kept, named in a row, and left for the operator's manual removal (RUNBOOK §5). `--reuse-live` overrides the room check only and never authorizes deletion |
| dependencies | `warmPlan`: clone the launching checkout's `node_modules` when the lockfile hashes match; install when they differ or no source tree exists; refuse when two lockfiles disagree |
| the ticket's ` ```claims ` block | `claimsRows`: a ticket with no block is fatal (`--no-claims` skips the check); with one, `claim-check run --phase before` must exit 0, and a non-zero exit is a refusal the prep room may repair. A missing `claim-check` binary exits 2, which stops the launch there — a missing tool is not something a room can repair (`#70`) |
| the ask, before a resolver room sees it | `prepFirst`: a refused launch boots the `ticket-prep` room over the same body and relaunches afterwards; if a prep room has already run (`--prep-ran`) or `--template` named a room, it stops instead of booting a second one. A repair the prep room made is republished to the ticket, and the rerun reads the repaired body |

The decisions live in `src/launch.ts` and are unit-tested; the sequence of effects lives in
`src/launch-plan.ts`, where `planLaunch` returns the ordered steps and `performLaunch` runs them through
git, gh and a boot function injected as parameters (#78). `rooms/launch.sh` resolves where the repo is and
starts that entry point: it parses no YAML, decodes no exit code, and re-execs nothing. Nothing is silently
reused: a worktree cut from an older commit is replaced or refused, because a run quietly based on last
week's commit looks healthy and is not.

## 4. Room persistence schemas (D3)

### 4.1 `messages.jsonl` — append-only room log

One JSON object per line. Every record has `id`, `ts`, `kind`, `from`, `handle`, `text`.

```ts
// messages.ts
export type MessageKind =
  | "user"              // human supervisor input
  | "startup_task"      // task posted at boot (D2)
  | "agent"             // final assistant text from an agent turn
  | "notice"            // room lifecycle notice (boot, halt)
  | "hop_limit_reached";// D6 halt notice

export interface RoomMessage {
  id: string;            // uuid
  ts: string;            // ISO-8601, coordinator wall clock
  kind: MessageKind;
  from: string;          // "supervisor" | agentId | "room"
  handle: string;        // "supervisor" | "@lead" | "@dev1" | "room"
  text: string;          // message body (final text for agents)
  mentions: string[];    // agent ids targeted by @mention, in order of appearance
  chainId: string;       // user-turn chain this belongs to
  hop: number;           // hop index within chain (0 for user/startup/notice); non-counted nudge/conclude turns reuse the current hopCount
  doneSignal?: boolean;  // true when an agent message carries the DONE signal (§6.5)
}
```

Sample line:

```json
{"id":"m-001","ts":"2026-01-01T00:00:00.000Z","kind":"user","from":"supervisor","handle":"supervisor","text":"@dev1 find the docs","mentions":["dev1"],"chainId":"c-001","hop":0}
```

### 4.2 `state.json` — live room state (rewritten atomically on change)

```ts
// state.ts
export type RoomStatus = "idle" | "active" | "halted";
export type AgentStatus = "starting" | "idle" | "busy" | "exited" | "error";

export interface ChainState {
  chainId: string;
  startedBy: "supervisor" | "startup";
  hopCount: number;          // dispatched agent turns so far
  nudgeIssued: boolean;      // D6 finish-up nudge sent to lead?
  status: "active" | "wrap_up" | "halted";
  dispatchedAgentIds: string[]; // agents dispatched ≥ once this chain ("active agents" for the nudge)
}

export interface AgentRuntime {
  id: string;
  handle: string;
  sessionDir: string;        // --session-dir (per-agent, D7)
  sessionFile?: string;      // from pi get_state
  pid?: number;
  paneId?: string;           // herdr pane id, if any
  status: AgentStatus;
  lastActivityAt?: string;
}

export interface RoomState {
  name: string;
  configPath: string;
  startedAt: string;
  status: RoomStatus;
  leadAgentId: string;
  chain: ChainState | null;
  agents: Record<string, AgentRuntime>;
  lastMessageId: string | null;
}
```

Atomic write: write to `state.json.tmp`, `fsync`, `rename` over `state.json`. The room log is the durable truth; `state.json` is a recoverable cache (on boot it can be rebuilt from `messages.jsonl` + config).

**Agent status rules:** an agent moves `idle` → `busy` only when it is dispatched (waves, mid-wave interjections and retries all go through the dispatch hook), and at no other time. `error` stays `error` until that agent settles a turn; being dispatched does not clear it. The end of a chain turns every `busy` agent to `idle`, because a turn that timed out or stalled emits no `settled` event. Shutdown leaves every agent `exited`.

---

## 5. System prompts (D4/D8 social contract)

Each agent spawns with two prompt layers:

1. **Role prompt** (`--system-prompt`): the agent's own `role` + `system_prompt`/`system_prompt_file`.
2. **Social contract** (`--append-system-prompt`): identical for every agent, generated by the coordinator:

```
You are {handle} in the shared room "{roomName}".
Every room message is shown to you as context.
Everything you write is shown to every agent in the room; there is no private channel.
A message that mentions nobody is context for everyone and starts nobody's turn.
- If a message mentions you ({handle}), respond from your lane: {role}.
- If a message mentions only other agents, read it and do not answer it; a turn already in progress still finishes and reports its work.
- If the lead addresses you directly, respond from your lane.
- You may mention other agents with @handle to hand off work.
```

Lead additionally gets (in its role prompt):

```
You are the lead coordinator. Decompose the task, assign work via @handle,
and integrate results. Do the specialist work yourself only as a last resort.
When the definition of done is satisfied, end your reply with the line: DONE
```

and every agent's prompt ends with the run's own bar:

```
The definition of done for this run is: {definition_of_done}
```

A peer that is measured against the bar is told the bar (d65ff65): a dev that has to infer it builds to
its own, and a reviewer cannot rule on whether it was met. The lead alone still self-certifies.

---

## 6. Routing & turn loop (D4/D5/D6)

### 6.1 Message lifecycle

```
supervisor input / startup task
        │
        ▼
append messages.jsonl (kind user|startup_task, hop 0)
        │
        ▼
Router.extractMentions(message)
        │
        ├─ has @mentions ──► targets = mentioned agent ids (dedup, order preserved)
        │                     (mention of "lead"/lead.handle maps to lead id)
        │
        └─ no @mentions ───► targets = []   // v1.1: nobody is activated (D6)

startup_task overrides both branches: targets = [lead], always (#57, D6). A boot
directive names the agents it is about, so its mentions are recorded and pushed as
context but never choose the first targets — the lead decides who works.
        │
        ▼
TurnLoop: dispatch every target of one message together (a wave), then route each
reply as it settles — one agent never runs two turns at once
        │
        ▼
agent_settled per turn: append agent text to messages.jsonl (kind agent, hop n)
        │
        ├─ agent text contains @mention(s) ──► those become next hop targets
        ├─ lead emitted DONE ────────────────► chain complete, status idle
        └─ no mentions and DoD not signalled ─► chain complete, status idle
```

A **hop** = one dispatched agent turn (one `prompt` → `agent_settled`). `chain.hopCount` increments on dispatch, not on receipt.

### 6.2 Mention routing (D4)

- **Deterministic layer (Router):** only mentioned agents are ever dispatched. An unmentioned agent never receives a `prompt` in this chain. This is enforced in code, independent of the prompt text.
- **Prompt layer (social contract):** the silence-unless-addressed text (§5) backs the deterministic gate and covers agents that still ingest the message as context (§6.6).
- Mentions are parsed with `@handle` against the handle map; `@lead` and the lead's `handle` both resolve to the lead.
- **No mention activates nobody** (v1.1, D6). Every agent still ingests the text (§6.6), so a message can inform the room without requesting work. The chain completes immediately with status `idle`, and the room appends no notice about it: the stored line and the context pushes are the whole record, and a `brief — nobody was addressed` row only said what the transcript already showed (D60, #129). The one exception is the room's startup `task:`, which targets the lead by construction — a boot directive is not a chat message.
- A reply's mention of its **own author** is ignored by routing: "report to @lead" from the lead does not dispatch the lead again. The handle stays in `mentions[]` for the record; the queue drops it.
- Broadcast: `@all` or `@everyone` targets every agent (lead + all specialists). Each dispatched agent is one hop. A broadcast speaks only from prose: a token inside a fenced block, an inline code span or a quoted string is an example, not an instruction, and dispatches nobody (#206). A peer handle in code still dispatches (#64, #120).

### 6.2b Acknowledgement of a direct message (#60)

An agent dispatched by a **direct mention** (exactly one target, no `@all`) must begin its reply with
one line saying what it understood: `Got it: <short phrase>`, the first non-blank line of its own text.
A broadcast (`@all` / `@everyone`, or several named agents) and the startup task owe no
acknowledgement — the first is not addressed to one agent, the second is a boot directive.

**Whose mention counts is configurable** (`ack_scope`, default `lead`): `lead` means a direct mention
from the lead or the supervisor (the human) needs the acknowledgement, and a peer's hand-off is
ordinary work; `anyone` makes every agent's direct mention need one; `off` owes none, and the social
contract states no rule at all rather than one the turn loop does not enforce (#98). In a room with
no lead (§6.2c) the prose says "the human directing this room" where it used to say "the lead", so a
deference rule never points at a participant that does not exist. The value reaches the agents
too — the social contract states the rule in the same scope the turn loop enforces (§9.1).

The acknowledgement carries **no `@handle`**: the router cannot distinguish a quotation from a
hand-off, so a mention inside it dispatches that agent. The social contract says so, and a test pins
the hazard.

Enforcement is the turn loop's, not the prompt's: after a dispatch triggered by a direct mention, a
reply whose first line does not match `/^Got it:\s+\S/` appends one room notice naming the agent
(`@dev1 answered a direct message without "Got it: …" — a silent pickup is indistinguishable from a
miss`). The words in the room stay the agent's own; the room never acknowledges on its behalf.

### 6.2c A room with no lead (#98)

`lead` is optional. Omitted, the room has no coordinator agent: nothing is dispatched at boot, and a
room file that sets `task:` without a lead is refused, because a boot directive addresses the lead.
The lead block is absent from every prompt and the definition-of-done line is announced only when the
room states a bar, so an agent is never told it is measured against "(none specified)". `@lead`
resolves to nobody and is reported as an unknown handle. `wrapUp` spends no wrap-up turn; the
concluding turns it used to derive still queue and the hop cap still halts. No agent's `DONE` ends a
chain, because a sign-off belongs to the lead and a room with none has no such agent. A room with no
lead and no agents is refused. A room that states a lead takes exactly the path it took before this
existed (D51).

### 6.3 Hop cap & finish-up nudge (D6)

| Condition at dispatch time | Action |
|---|---|
| `hopCount < max_hops` | dispatch target normally |
| `hopCount == max_hops`, DoD not signalled, `nudgeIssued == false` | route to **lead** with a wrap-up prompt (below); set `nudgeIssued = true`, chain `status = "wrap_up"`. Nudge does **not** increment `hopCount`. |
| `nudgeIssued == true`, DoD still not signalled, target would be another hop | **halt**: append `hop_limit_reached` notice, `status = "halted"`, stop auto-routing, wait for human. |
| DoD signalled (`DONE`) at any point | chain complete; room status returns to `idle` (chain state is transient) |

Wrap-up prompt to lead:

```
You have hit max_hops ({max_hops}) without finishing the definition of done.
Instruct the active agents to conclude now: summarize what is done, what
remains, and the blockers. Do not start new work.
```

After the lead's wrap-up settles, the coordinator deterministically dispatches each agent in `chain.dispatchedAgentIds` (excluding the lead) exactly **one** concluding turn, with the prompt "Wrap up: summarize what is done, what remains, and the blockers. Do not start new work." This does **not** rely on the lead @mentioning them. If DoD is still not signalled after those concluding turns, the next dispatch attempt halts (table row 3).

Human input always resets the chain (`hopCount = 0`, `nudgeIssued = false`, new `chainId`) — except in a room that set `interject` (§6.4), where a line typed while the chain runs joins it and resets nothing (#100).

### 6.4 Human steering (D5)

- Human message with `@agent` → targets that agent (supervisor directive). Multiple `@mentions` target all named agents.
- Human message `@all` / `@everyone` → every agent (lead + specialists), unless the token sits inside code or a quoted string (D6, #206).
- Human message without `@mention` → **nobody is activated**; every agent ingests it (§6.2, v1.1).
- Human message `@lead` → lead only.
- Human may type in the room pane at any time; by default input is queued and delivered at the next settle boundary (never interrupts an in-flight turn mid-stream). A room whose file sets `interject: on` (#100) lets the line join the wave it was typed during instead: with a turn in flight it is steered into **every** agent whose turn is in flight, because a wave is one message and the line answers that message rather than one agent's share of it; the steer lands at the agent's next tool boundary. A mention of an agent with no turn in flight is **dispatched now, beside the turn already running** (#134): that agent's turn starts at once and settles with the ones in flight, so a line typed mid-wave is answered without waiting for a wave it has nothing to do with. It is a dispatch, so it costs the hop any dispatch costs and counts toward the unattended ceiling (§6.6b), and it is cut by that ceiling exactly as a wave is — the agents that do not fit are queued for the next wave head, which is where the ceiling notice and the hop-cap wrap-up already come from. The turn it starts is the chain's: the chain does not report done until that turn has settled and its reply is recorded. One agent still gets one turn at a time, so a second line naming an agent that is now running is a steer, not a third turn. A line the room's brake refuses, and a line the chain ends before dispatching, is announced once, quoting the words that went nowhere. With the key absent none of it exists, so a queued line and its notice are exactly what they were. A steer that cannot be delivered is a notice and the chain carries on, and that agent is pushed the line as context instead, so no agent in flight is left with the human's words on neither route (#127).
- **Typing in an agent's pane** (v1.1, D7) posts a public room message with that agent's handle implied: text typed in `@dev1`'s pane becomes `@dev1 <text>` in `messages.jsonl`, with `from: supervisor`. It is visible to everyone and activates only that agent — there is no private channel in v1.
- **A pane line routes by its pane, not by its words** (#40). Dispatch targets are pinned to that agent, so a handle the supervisor types into the line stays a word in the message: typing `@lead look` in `@dev1`'s pane activates dev1 and the lead ingests the text as context. `mentions[]` still records every handle the text contains, because it records the text. The unknown-handle notice still fires for `@nobody`, but only in prose: an `@` inside a fenced block, an inline code span or a double-quoted string is not an address, and neither is an `@` that is part of a path or an address — a scoped package (`@testing-library/react`) and an email (`dev1@example.com`) are not mentions (9275c44, #120). A handle the room can route to still dispatches wherever it is written, quotes and code included, because dispatch reads the text and only the *unknown* report reads the prose.

### 6.5 Definition of Done (v1 boundary)

Automated DoD verification is **out of scope**. v1 rule: the lead declares completion by ending a reply with a line matching `/^DONE$/m` (a line whose trimmed content is exactly `DONE`). The coordinator scans the lead's final assistant text for that sentinel; on match it marks the chain complete. `DONE` is the only machine-readable signal; the `definition_of_done` prose is judged by the lead. A human can also force completion by sending `@lead` with an explicit instruction (normal routing).

In a room with no lead (§6.2c) the authority moves to the human: a `DONE` line typed at the room's own terminal closes the room, after the wave it was typed during has settled (#99, D48). The line itself is recorded as a message, so the transcript says what ended the room; the close adds no block of its own — the cost the last dispatched turn printed is the run's last word, and a second identical block read as a duplicate (#102) — it stops the room through the shutdown path Ctrl-C uses — so panes, telemetry and `state.json` are handled where they already were — and nothing else closes a room: not silence, not an agent error, not a dead child, not the ceiling.

### 6.6 Unmentioned-agent context sync (D8 / Q3)

When a message targets only some agents, the coordinator pushes the message to every **unmentioned** agent as context **without dispatching a turn**, so they stay current while staying silent.

The same rule holds for a line that joins a running chain instead of starting one: the agents it was not steered to or queued for ingest it as context, and the notice that says so is written after the pushes it describes. Before `#123` the interjecting path pushed nothing, so a line could be announced as context every agent had while reaching none of them.

Mechanism (v1, behind the seam): `PiAgentClient.pushContext(agentId, text)` runs the RPC `bash` command `echo`-ing the room message with `excludeFromContext: false`. `pi` stores it as a `BashExecutionMessage`; it becomes a `UserMessage` in that agent's context on its **next** prompt. No run is started, so no reply is produced. Deterministic gating (§6.2) guarantees the agent is not dispatched until it is mentioned.

The seam hides this mechanism, so the Q3 pivot (lazy catch-up) is a one-implementation swap, not a contract change.

---

### 6.6b The unattended ceiling (#101, exact since #105)

A room may set `unattended_turns`. The room counts dispatched turns since the human's last message —
reset wherever a supervisor message is written, which includes a line that arrives through `interject`
and a pane line, and not a boot task, whose author is the room. The value is a bound on dispatched turns,
not on waves: a wave that does not fit in what is left of it is **cut**, and the agents that do not fit
are dropped without being dispatched, so they are owed neither an acknowledgement nor a report. Once the
count has reached the value, the room dispatches nothing further, records one notice carrying the count and
the phrase **turns since you last spoke**, prints one round line naming the last speaker and the turns it
took, and stays open: nothing is asked of the agents, no concluding turn is bought, and the human's next
line resets the count and the conversation continues with its context intact. The notice therefore carries
the number the room was configured with, rather than one it overshot to.

The ceiling is checked **before** the hop cap, at the same place both refuse a dispatch. Both can be due
on one dispatch; the ceiling is the one that reports, because it is the brake that names what the human
cares about, while a wrap-up buys a concluding turn. A room that sets no ceiling has none, which is
every room that predates the key.

## 7. `pi` session lifecycle (Q1 / D7)

### 7.1 Spawn command per agent

```
pi --mode rpc \
   --session-dir <room_dir>/agents/<id>/sessions \
   --session-id <id> \
   --provider <p> --model <m> --thinking <t> \
   --tools <comma,list>            # omitted if not configured
   --system-prompt "<role prompt>" \
   --append-system-prompt "<social contract>"
```

- `--session-dir` is unique per agent → isolated sessions, no collisions (D7).
- `--session-id <id>` pins a stable, resumable session across restarts (D3/D7).
- `--system-prompt` + `--append-system-prompt` carry role + social contract (§5).
- Working directory = the project `cwd` (so agents share the workspace the human launched in).
- `PI_CODING_AGENT_DIR` points at `<room_dir>/agents/pi-config/`, a config directory this repo writes
  before the first spawn: an empty `settings.json`, and the operator's `auth.json`, `models.json` and
  `models-store.json` symlinked in so the room can authenticate. Extensions, packages and skills are
  deliberately absent (#104). Operator extensions are settings-configured, so `--no-extensions` does not
  remove them — measured on a real spawn, where a question-ended prompt still hit a guard extension and
  refused an agent's `bash` — and a room whose tool access depends on whose machine booted it cannot produce
  reproducible evidence.
- `<room_dir>/agents/pi-config/bin/` holds symlinks to the operator's managed tools (`rg`, `fd`), so pi's
  lookup finds them without a download and the shell an agent's `bash` call runs gets the same directory
  on its PATH (#140, D62). Nothing is fetched at boot; a tool the operator does not have is absent, and
  the room names the cause it can measure when pi reports the tool unavailable.
- The child's environment is built from an allowlist, not inherited (#141, D61): `agentEnv` in
  `src/agent-env.ts` starts empty and adds a named baseline, the room's own `PI_TEST_INTEGRATION` and
  `PI_CODING_AGENT_DIR`, and the provider key names the room's `models.json` refers to by environment
  variable. A variable in the room's environment reaches an agent only because it is named, so an operator's
  secrets are not handed to every seat, and the provider names come from the room's own catalogue rather
  than a list in the code.

### 7.2 RPC protocol usage

- **Framing:** strict JSONL. Write one JSON object + `\n` to stdin; read stdout as a UTF-8 byte stream, split only on `\n` (never Node `readline`, which also splits on U+2028/U+2029).
- **Dispatch:** `{"id":"<unique>","type":"prompt","message":"<composed>","streamingBehavior":"followUp"}` when the agent may still be streaming; `"followUp"` queues until settled. Use unique ids and correlate responses by `id`, not order. The composed `message` is the room message text **verbatim** (no wrapper) in a room that states a
`lead`; a room with no lead prefixes it with its speaker — `lead (12:04:31): …` for the human, `dev1
(12:04:31): …` for a peer, composed by `roomLabel` (§6.2c, #97). The agent's persistent session and
social-contract prompt supply the rest.
- **Wait for completion:** `prompt` success only means accepted. Wait for the `agent_settled` event (with `aborted` flag) before counting the hop as done. `agent_end` is not sufficient (retry/compaction/steering can follow).
- **Read final text:** on `agent_settled`, call `get_last_assistant_text` (or accumulate `message_update`/`text_delta` deltas) to get the turn's text for `messages.jsonl`.
- **Context push:** `{"type":"bash","command":"echo '<escaped message>'","excludeFromContext":false}` (§6.6).
- **Shutdown:** close stdin, then SIGTERM, then allow a grace period before SIGKILL. A second signal forces exit.

### 7.3 Events consumed by the coordinator

| Event | Use |
|---|---|
| `message_update` (`text_delta`) | stream agent output to its herdr pane |
| `agent_end` | log run end; do **not** treat as turn complete |
| `agent_settled` | hop complete; read final text, append `messages.jsonl`, advance loop |
| `tool_execution_start` | one `[tool] <name> <args>` line in the agent's readable stream (D8); `tool_execution_update`/`_end` are ignored |
| `response` (command responses) | correlate by `id`; log `success:false` as agent error |

---

## 8. `herdr` pane layout & tailing (D1)

Layout (agent panes created at boot, via `herdr pane split` / `run` / `rename`; the room pane is the coordinator's own terminal):

```
┌─────────────────────────────────────────────────────┐
│ pane "room"   : coordinator terminal (transcript only)│
├─────────────────────────────────────────────────────┤
│ pane "input"  : the human types here                  │
├──────────────────────────┬──────────────────────────┤
│ pane "@dev1"             │ pane "@dev2"              │
│  (tail agent log)        │  (tail agent log)         │
│                          ├──────────────────────────┤
│                          │ pane "@reviewer"          │
│                          │  (tail agent log)         │
└──────────────────────────┴──────────────────────────┘
```

The input strip (#108) is the tab's last rows, full width, carved before the agent region is laid out: a
pane split out of a sibling afterwards can only sit beside that sibling, which put the input between the
transcript and the agents. That reservation is a request: the strip paints to the
rows the terminal reports on `process.stdout.rows`, repaints when the pane is resized, and falls back to
`INPUT_ROWS` only when the terminal cannot answer. The carve reserves `INPUT_ROWS` plus `STRIP_BORDER_ROWS`, because
a split's rectangle carries the two rows its terminal does not and a strip is the one place where those are the
whole difference (#128, D58). If the pane's terminal ends up with a height other than `INPUT_ROWS` the room says so
once, naming the pane and both heights, and it reads that height from `pane get`'s `scroll.viewport_rows`, never
from the layout's rectangle, which is known to be taller (#125, #128). The strip fits what it has rather than painting past it. The paint carries the
prompt and the text being written, on one line, anchored to the pane's last row: the keys are printed once in the
transcript at boot, because a standing instruction row spends a row the transcript could use, and no chat client
keeps one. The room's transient note is the only thing painted above the prompt: that a line had to wait behind one
in flight, or that a send failed. Nothing is painted for a message that was delivered — the replies are the
confirmation, as in any chat client. Echo is turned off in the room pane — its
terminal is output only, and the human's line is the room's own `[supervisor]` record rather than two
copies of the same keystrokes — and restored on every exit path, a signal included, because a terminal
left silent does not echo the next command anybody types in it. The strip is polled while the room runs, and
the poll asks two questions: whether its **pane** is still in the tab, and whether the **strip program is still a
foreground process of that pane** (#138, `pane process-info` and an exact argv match on the path the room
generated). A pane is not a strip — a strip that died inside a live pane leaves a shell holding the typing, and a
watch that only asked about the pane sat silent while every keystroke went there. If either answer is gone, echo
comes back and the room says once that typing has moved to the transcript (#109). An answer herdr could not give
is *not* such evidence: the watch asks again rather than restoring echo over a live strip. A strip that cannot be
opened fails the boot instead, since there is nothing to fall back to. A room started with
no input surface at all — `HERDR_PANE_ID` unset, or stdin not a terminal — prints why, once, before it boots:
that room draws its panes and closes the moment boot ends, and silence there reads as a room that simply does
not work (ab7bc45).

**The room hears itself once at boot (#124).** A room whose relay cannot reach its own stdin looks alive — panes laid out, transcript header printed, the strip taking keystrokes — and loses every line. That was seen in run `015-open-tickets` and never explained, so the room does not ask why: after its reader is listening it types a nonce through the same `herdr pane run` the human's lines use, swallows it when it comes back, and otherwise notices once that input is not reaching it, naming the pane the relay was told to use. A room that hears its own probe says nothing. The probe is not a message: it is never stored and never dispatched.

**What the strip does with a paste (#115).** The strip runs `src/input-strip.ts` in raw mode, not a shell's
`read -e`, because readline accepts a line the moment it sees a newline: a pasted block arrived as one message
per line, and every message lost its leading and trailing spaces. The tested terminal sends no bracketed-paste
markers, so the boundary that identifies a paste is the read: one chunk carrying a newline and more text after
it is a block, and it is held until the human sends it. The strip behaves like a text box: what is pasted fills
it and is sent by **Enter**, the same key that sends a typed line, and a block's own newlines are content rather
than submits. `Ctrl-C` throws the buffer away, backspace deletes the last character, and the erase chords
delete the previous whitespace-delimited word (Option+Delete and `Ctrl-W`) or the current line (`Ctrl-U`). A typed line is
unchanged: Enter sends it, and the room trims it as it always did. A message whose text contains a newline crosses the room's
line reader as one framed line (`frameMessage` in `src/input-buffer.ts`), carrying the size it claims to be, and
is decoded before the trim, so a block keeps its blank lines, its indentation and its trailing spaces. A frame
that arrives damaged — cut short, altered, or carrying something base64 cannot hold — is announced in the room
and not stored: the payload of a block looks exactly like a message, so storing it silently is the outcome the
size exists to rule out. After a send the strip paints one line saying what left it, so a hop that goes nowhere
is visible where the human is looking. A send that cannot start, is refused, or outlives its wait says why on
the strip's own pane and leaves the reader reading. A block is one message: one dispatch decision,
not one per line.

The drawing above is an illustration, not a promise: the actual shape follows the tab. The manager
reads `herdr pane layout --current` for the tab's size in cells and asks `src/layout.ts`
(`chooseLayout`) for a plan, which keeps the room pane at or above `MIN_CHAT_COLS` x `MIN_CHAT_ROWS`
and every agent pane at or above `MIN_PANE_COLS` x `MIN_PANE_ROWS`, preferring shapes whose cells
come closest to `TARGET_ASPECT`. Those constants live only in `src/layout.ts`. The room pane is carved
**once** (the ratio is what it keeps); the agent region is then split into bands and each band into
panes using herdr's measured rule that the pane being split keeps `(n-k)/(n-k+1)`, never repeated
`--ratio 0.5` halving. Slots are assigned by measured `rect` position, sorted by `(y, x)`, so the
order does not depend on which end a split lands on. When the tab cannot meet those floors the manager
asks for a plan under the small floors (`SMALL_*` in the same file) and boots with it, saying once that
the panes are below the readable size: a tab narrower than the readable floors is an ordinary terminal,
and "open the room in a bigger tab" is an instruction its owner cannot follow (f8d273e). A tab that cannot
meet the small floors either fails with one line naming the size and the agent count (#56).

Rules:

- **room pane** (the shared chat room): runs the coordinator process. Its stdout prints a finished turn as one
  block under its speaker's handle, when the turn settles (D59, #131): no partial text, nothing spliced, and two
  turns that settle at once print one after the other rather than interleaved. The settled record goes to
  `messages.jsonl` and is printed once, from that record; a turn that produced no text prints nothing. What the
  room shows while the work runs is its own last row naming the agents still writing (§8), which is the chat
  client's typing indicator and the reason nothing here streams — never the input strip (D63). A turn is every assistant message it contains,
  joined by a newline: pi opens a message with `agent_start`, and a model's acknowledgement and its `DONE` are two
  messages (§T11). A turn that times out hands on the text it had written,
  with a notice, instead of ending the chain (D20). Its **stdin** is where the human types. Input → appended to `messages.jsonl` as a user message → routed per §6 (`@agent` / `@all` / no mention → nobody, D6). Notices/errors print here too. The human can steer at any time (§6.4).
- **per-agent panes**: one per agent, `tail -f <room_dir>/agents/<id>/output.log` (D7). The coordinator writes tool calls (`[tool] <name> <args>`) and lifecycle lines to it, never the agent's prose — the conversation lives in the room, once (#65). `log.jsonl` holds the JSON records for machines, deltas included, and no pane reads it. Writable by default (`pane_writable: false` gives a tail-only pane with a banner, §9.2); closeable (hidden) in herdr — this only hides the pane; the `pi` process keeps running (child of coordinator, §2).

### 7.9 Who a mention dispatches (D18, #68)

`dispatch_scope` decides, per room. `anyone` (the default) makes every mention a dispatch, exactly as v1
routed. `lead` makes an agent's reply start a turn only for the **lead**, or for anyone when the author
**is** the lead; any other mention — a report naming a peer — is recorded and pushed to that agent as
context and starts nothing. Under `lead` every reply from a non-lead reports upward whether or not it
names the lead: the lead is the router, and a report that forgets the handle must not end the chain. The room config holds this, not the prompts: the failure that produced it was
mechanical. `dispatch_scope: lead` is the docs-audit template's choice, because a tally report that ends
"@reviewer count is 28" must not summon the reviewer before the lead asks.

### 7.95 Pauses, spend, and what the record can prove (#76)

Every pause in a room is one of three things, and the records separate them: the provider's first
token (`dispatch` → first `delta`), a tool running (`tool_start` → `tool_end`, with the tool's own
`durationMs`), or the model thinking (any other gap). `bun src/timings.ts <run-dir>` prints, per turn,
the total, the first-token latency, time inside tools, and the longest wait together with what preceded
it — so "the agent is churning" and "the agent is stalled" are facts rather than impressions, and the
same line carries what the turn spent (`stats`, T12): the tokens and cost of that turn, not the running
total, because a total repeated per turn says nothing about any single turn. A gap with
no event in it, ending in `settle timeout`, is the only real stall, and it is the case the room now
survives.

When the session ends the room prints what it cost, per agent, and writes the same numbers to
`summary.json`. Once: both ways a room ends — a typed `DONE` and a signal — go through the same shutdown, so
there is one block, at the end, and nothing in the middle of the conversation where a cost report interrupts the
reading it is meant to inform (#106):

```
── spend ──
  @lead  <tokens> · <$cost> · <tool calls>
  total  <tokens> · <$cost>
```

The rows are the session's totals, which is what makes one block enough; per turn, `bun src/timings.ts <run>`
answers what each turn spent, from `telemetry.jsonl` rather than from the pane. The total is read from the agents
while they can still answer — their RPC is what reports it and it is gone once they stop — so a room stopped
mid-turn prints one line saying so: `· stopped with a turn in flight - its last usage may be missing`.

A provider that reports no cost prints `cost unknown` and the total prints `unknown`: a room must not
claim a run was free because its provider stayed quiet. A cost under a cent prints four decimals —
`$0.0036`, not `$0.00`, because rounding a real charge to zero reads as "free" (#76). If an agent does not answer the question in five
seconds, it is left out rather than holding the summary.

### 8.0 What the room prints before it works (#59)

The startup task then prints as a framed block (`── brief ── background: what this room was launched to
do` … `── end brief ──`), because it is background rather than an instruction issued now by a participant.
A room notice prints as `· <note>`: the room's own voice, never a `[handle]` line, and never an agent's
prompt (D19).

Before the first dispatch the coordinator prints a banner: the room's name, its handles, the run
directory, the ask's first non-blank line, and the path of `room.log`. After the panes exist it prints
the measured shape — `layout: tab <cols>x<rows> above · chat <cols>x<rows> · <n> panes <cols>x<rows>` — read back from
`HerdrPaneManager.layoutReport()`, so a shape nobody can read is visible instead of guessed at from a
screenshot. A manager that reports nothing says so; the line is never silently absent. With
`AH_DEBUG=1` each pane's `rect` is traced too.

An agent's prose reaches the room once, when its turn settles (D59), and what it prints is the turn's own text:
the provider's `get_last_assistant_text` is the fallback when a turn produced none (#64). Nothing is printed
mid-sentence, so a turn that dies — timeout, abort, a notice — leaves no half line to close: the text it had
written comes back as a message and the failure is a notice (D20). Tool calls stay in the
agent's own pane: the room is the conversation, not the machine log.

**What the chat shows while an agent works (#133).** The pane's last row names who is composing, phrase by
phrase — `@dev1 is typing…`, and `@dev1 is typing… · @dev2 is typing…` when several are — one row for all of
them, never one row each and never a shared verb. It is the same set the room already keeps: an agent joins it
when its turn is dispatched and leaves it when that turn's reply is written. Every chat write erases the row
before the text and repaints it after (`\r\u001b[2K` + text + `\r\u001b[2K` + row), so a message never shares a
row with it and no notice can land on it; the settle and the reply are one write, so a sole turn ends
erase-message rather than erase-repaint-erase. A pane narrower than the row truncates the composed line to the
width and marks the cut with a single ellipsis — the phrase punctuation goes first, so a narrowed row never
carries two `…` — and the width is the terminal's, read on every paint, so a resize mid-turn is respected by the
next write rather than painted at the width the tab was laid out at. The row is not a message: it never reaches `messages.jsonl` and never reaches `room.log`, which
is why it is painted on the terminal while the messages go to the transcript sink. Output that is not a terminal
gets no row and no escape at all. The room clears the row when it stops.

Every agent gets a colour, and the `[handle]` prefix of the messages it speaks is printed in it; a
handle named inside somebody's text stays **uncoloured**, because colour marks the speaker and not the
subject (#70) — it is **inverted** instead, so `@reviewer verify this` reads as an address and not as a
word (#77, 1715407). Only handles the room knows are styled, and only where the `@` starts a word. The agent panes cannot carry an escape — herdr prints a pane title as text — so each title starts with a
coloured mark instead (`🟨 @lead`), taken from the same table in `src/colors.ts`. `output.log` carries no
speaker colour — a pane has no clock and no tag — with one exception: the bold `Turn done.` that closes a
clean turn (#113). The table lives in
`src/colors.ts` and nowhere else (#66), together with the two speakers that are not agents: the human's
`[supervisor]` tag is bold teal and the room's own `[room]` tag is bold and uncoloured, fixed by name and
never by a roster slot, and a named agent keeps its colour and mark wherever the roster puts it (#114). A
speaker's style is on the tag: the clock beside it keeps its own colour and carries no bold. Colours are 24-bit RGB so they do not
change with the reader's terminal theme. `AH_COLOR=1` forces colour, `AH_COLOR=0` or `NO_COLOR` disables
it, and the default is colour when the room's stdout is a terminal — decided by `src/index.ts`, because
the coordinator receives a wrapped `stdout` and cannot see one (#67) — so a piped run and the test
suite are plain. `room.log` is written without escapes, so the archive stays greppable.

Every line the room prints also appends to `<room_dir>/room.log`. `messages.jsonl` stays the machine
record (D3); `room.log` is the human transcript, so closing the pane does not lose the run. A
transcript that cannot be written warns once on the terminal and never ends the room.

### 8.1 Seam (§9) is the only herdr touchpoint

All herdr interaction goes through `HerdrPaneManager`. No coordinator code shells out to `herdr` directly.

---

## 9. Seams (Q4)

Both interfaces get **fake (in-memory) test doubles** and **real** implementations. The coordinator depends only on these interfaces.

### 9.1 `PiAgentClient`

```ts
// pi-agent-client.ts
export interface SpawnOptions {
  cwd: string;
  systemPrompt?: string;        // --system-prompt (built by T5 buildRolePrompt)
  appendSystemPrompt?: string;  // --append-system-prompt (built by T5 buildSocialContract)
}

export interface PromptRequest {
  message: string;                 // composed room message for this turn
  streamingBehavior?: "followUp" | "steer";
}

export interface SettledResult {
  aborted: boolean;
  lastText: string | null;
  stopReason?: string;      // the provider's own verdict: stop, length, aborted, error
  errorMessage?: string;    // the provider's error text, when it stopped with one
}

export interface AgentProcessInfo { sessionDir: string; sessionFile?: string; pid: number; }

export interface PiAgentClient {
  spawn(agent: AgentSpec, opts: SpawnOptions): Promise<AgentProcessInfo>;
  prompt(agentId: string, req: PromptRequest): Promise<void>;      // accepted, not settled
  pushContext(agentId: string, text: string): Promise<void>;       // D8/Q3 (§6.6)
  waitForSettled(agentId: string, timeoutMs: number): Promise<SettledResult>;
  abortTurn(agentId: string): Promise<void>;                       // stop the turn in flight; never rejects
  shutdown(agentId: string): Promise<void>;
  // One union, not a method per event: a field the harness sends is carried even when the room does
  // not print it yet, so the boundary does not have to be reopened for each new failure (#81, D38).
  subscribe(agentId: string, fn: (event: AgentEvent) => void): void;
}

export type AgentEvent =
  | { type: "settled"; result: SettledResult }
  | { type: "stream"; delta: string }
  | { type: "error"; error: Error }
  | { type: "tool"; name: string; args: unknown; toolCallId?: string }
  | { type: "message_end"; text: string }
  | { type: "tool_end"; name: string; isError: boolean; toolCallId?: string; durationMs?: number; result?: string };
```

Real implementation: spawns `pi --mode rpc`, parses JSONL, correlates by `id`, emits `stream` on `text_delta`, `settled` on `agent_settled`. Fake: in-memory map of `agentId → {messages, replayScript}`, returns scripted responses, records all calls for assertions.

What a **turn** means is not part of either implementation: `src/seams/turn.ts` holds the rules both call —
`steersInFlight`, `awaitSettle` (the budget and the human-readable `settle timeout after <duration>` wording together),
`childExitedMessage`, `abortedTurnMessage`, and `settledResult` (the only place the optional verdict fields are added). The fake keeps
only what a fake must own: the script and the timing. A divergence is then a missing import, not a passing
parity test (#88, D42).

The completed text reaches the caller through `SettledResult.lastText`, and the provider's verdict on how the turn stopped rides beside it (`stopReason`, `errorMessage`); nothing prints that verdict yet (#82). The real client asks `pi` for the authoritative text at settle time (`get_last_assistant_text`) and puts it there, so no seam method exposes the last text separately (removed in v1; #21).

**Failure semantics** (required section: a seam is signatures *plus* this grammar):

| Method | Rejects when | Notes |
|---|---|---|
| `spawn` | the binary is missing or the process cannot start | creates `sessionDir` first; spawning an id that is already live replaces the runtime entry **without** killing the previous child, so the coordinator spawns each agent once |
| `prompt` | the RPC answers `success:false`, or no response arrives within the 30s command timeout | resolves when the prompt is *accepted*, not when the turn settles |
| `pushContext` | the RPC fails or the child is gone | caller treats every rejection as best-effort and never halts a chain (§10). Each successful push emits one `context.push` telemetry record carrying `agentId` and `chars` — before that, success and failure were both silent |
| `waitForSettled` | `timeoutMs` elapses (it then calls `abortTurn` and re-rejects), the child exits before settling, or the turn failed | a timeout **rejects**; it does not resolve `{aborted:true}`. `aborted:true` means the turn ended aborted on its own. A no-text timeout is retried once by the turn loop with a report-only prompt and stops with `automatic routing has stopped` on a repeat (§10) |
| `abortTurn` | never | drops the pending settle and releases any waiter on it (`abortedTurnMessage`), sends `abort`, and resolves when `pi` answers or the existing 5s command limit passes; a missing process is a no-op. `pi` queues a prompt sent during a live run behind it, so a turn the room stops waiting on must be aborted or its late answer joins the next reply (#211) |
| `shutdown` | never after the child has exited | idempotent; stdin close → SIGTERM → SIGKILL after a grace period |
| `subscribe` | never | listeners run synchronously while records are handled, so a throwing listener breaks that record's dispatch: callers wrap them (the coordinator routes every listener through `watchFailure`). A refused tool is not a rejection: the event arrives with `isError: true` and the harness's reason in `result`, and what the room does with it is #82 |

### 9.2 `HerdrPaneManager`

```ts
// herdr-pane-manager.ts
export type PaneId = string;

export interface PaneSpec {
  id: PaneId;
  title: string;
  command?: string[];      // e.g. ["tail","-f", logPath]
}

export interface HerdrPaneManager {
  openAgentPane(spec: PaneSpec): Promise<PaneId>;       // one per agent
  tailLog(paneId: PaneId, logFile: string): Promise<void>;
  readOutput(paneId: PaneId): Promise<string>;          // consumer: herdr integration test (§9.2)
  close(paneId: PaneId): Promise<void>;                 // herdr pane close; hides pane, pi keeps running
}
```

`readOutput` has no coordinator caller and is kept deliberately: it is the only way to assert that a pane received the output it was opened for, so its named consumer is `test/herdr-real.integration.test.ts` plus manual troubleshooting. Nothing in the room flow reads pane contents back (kept in v1; #21).

**Failure semantics:**

| Method | Rejects when | Notes |
|---|---|---|
| `openAgentPane` | `herdr` fails, or its output is not the expected JSON | the pane id is returned by `herdr`, not invented by the caller; a pane already split is closed again if the run/rename step fails |
| `tailLog` | `herdr` fails | the real manager does not track panes; the fakes reject an unknown pane id |
| `readOutput` | `herdr` fails | the only read-back; the real manager does not track panes, so reading a closed pane is up to `herdr` and the fakes reject an unknown id |
| `close` | `herdr` fails | hides the pane; the agent's `pi` process keeps running because it is a coordinator child, not a pane process. The fakes reject an unknown id |

The room pane is the coordinator's own terminal (the human launches the coordinator in it); it is **not** managed by this seam. Only agent panes are.

**Pane content (v1.1, D7).** An agent pane shows that agent's **readable output stream** (`agents/<id>/output.log`), not `log.jsonl`: its deltas written as prose, one blank line between turns, lifecycle events as one prefixed line each (`[started]`, `[error] …`, `[exited]`). A turn that streamed no deltas writes its settled text, because a provider may send `text_end` without `text_delta`. `log.jsonl` remains on disk as the machine record and no pane tails raw JSON. Tool calls appear as one `[tool] <name> <args>` line, cut at 200 characters (D8). The pane opens only after that file exists: the coordinator awaits its header write before starting the
tail (#42), so a pane never tails a path that is not there yet. Each agent pane therefore opens with one line,
`[started] pid=<pid>`, and says nothing more until the room hands that agent a turn: `handle — working` is
written at the start of each turn, once per turn, so an unused pane cannot be read as activity (T15, #62).
A turn that settles cleanly ends with a bold `Turn done.` line, so the pane's last line is not `working` on a
finished agent; a turn that was aborted, cut twice by its provider, or whose process exited carries its own
line and never `Turn done.` (#113). The bold payload is `TURN_DONE_LINE` in `src/colors.ts`, with the other
styled payloads.
The name carries no sigil in a pane: `@` marks an address, and a pane addresses nobody. That file belongs to **one boot**: it
is truncated when the agent's stream is opened, so a pane never shows an earlier boot's lifecycle
lines (#61). `log.jsonl` stays append-only — it is the machine record and nothing tails it. The pane
script also clears the terminal before its tail, because herdr restores a pane's previous scrollback
and would otherwise leave it above the new output.

**Pane input (v1.1, D7).** A writable pane (`pane_writable: true`, the default) runs `sh agents/<id>/pane.sh`: the tail in the background, a reader in the foreground that appends each complete typed line to `agents/<id>/inbox`. The coordinator polls each inbox and turns every line into a public room message from the supervisor, addressed to that agent (§6.4). Two measured constraints shape this: a POSIX background job takes its stdin from `/dev/null`, so a backgrounded reader never sees a keystroke, and `herdr pane run` types its arguments into the pane shell one word per argument, so an inline `sh -c '…'` loses its quoting. Hence a script file, and the reader in the foreground. A read-only pane runs the tail alone behind a `read-only - type in the chat pane` banner, because otherwise swallowed keystrokes give no feedback.

Real implementation: shells to `herdr pane split/run/rename/read/close`. Fake: in-memory pane registry, records commands and log tails for assertions.

Hiding a pane = `close` (D1's "hidden or collapsed" is met by `close`; `pi` survives because it is a coordinator child, not a pane process).

---

### 9.3 `Telemetry` (OTel-informed, no SDK)

Observability seam. OTel signals mapped to the room (traces = chain/hop spans; metrics = counters/histograms; logs = correlated records).

```ts
// telemetry.ts
export interface Span {
  addEvent(name: string, attrs?: Record<string, unknown>): void;
  setStatus(code: "ok" | "error", description?: string): void;
}

export interface Telemetry {
  span<T>(name: string, attrs: Record<string, unknown>, fn: (s: Span) => T): T;
  log(level: "info" | "warn" | "error", msg: string, attrs?: Record<string, unknown>): void;
  counter(name: string, attrs?: Record<string, unknown>, inc?: number): void;
}
```

- `NoopTelemetry` for tests; `JsonlTelemetry` appends OTel-shaped records to `<room_dir>/telemetry.jsonl` (same append-only pattern as `messages.jsonl`).
- Records carry `trace_id`/`span_id`/`parent_id`/start/end/`attributes`/`events`/`status`, so a later `@opentelemetry/api` + OTLP implementation swaps in behind the same interface.
- Span map: one root span per chain; `agent.turn` child span per hop (attrs `agentId`, `model`, `chainId`, `hop`); `router.resolve` and `store.append` leaf spans.
- Metrics: `room.hops_total` (counter), `agent.settle_latency_ms` (histogram), `room.active_chains` (updown). `agent.tokens_total` from `get_session_stats` is deferred until the PiAgentClient seam exposes session statistics; v1 emits no token metric.
- Logs: notices, errors, agent lifecycle — each carrying `trace_id`/`span_id`.

**Failure semantics:** `log`, `counter`, `histogram` and `upDownCounter` never throw on a failed write: the first failure is reported once on stderr and later records are still attempted (§10). They can still throw synchronously if a caller passes attributes `JSON.stringify` cannot serialise. `flush()` resolves and never rejects. `span(fn)` runs `fn` and ends the span with `status: error` plus the message if `fn` throws, then rethrows — a span never swallows a failure.

---

## 10. Error handling & process lifecycle

- **Agent exit mid-chain:** mark `AgentStatus.error`, append a `notice` to `messages.jsonl`, halt the chain, and wait for human input. Do not spin. (v1: no automatic reroute to the lead.)
- **RPC parse error** (`success:false` with no id): log to the agent pane, do not count as a hop.
- **A turn in flight when the room stops is cancelled, not failed (#51):** Ctrl-C reaches the `pi` children too (same process group), so a running turn dies with them. `shutdown()` sets a `stopping` flag before anything else; a dispatch that fails while it is set logs `agent turn cancelled by shutdown` at `info`, appends **no** notice, and finishes the chain `cancelled`, which clears it exactly as `completed` does. The room then persists `status: "idle"` with `chain: null`, so a deliberate stop is not recorded as a halt.
- **Timeout:** `waitForSettled` enforces a per-turn timeout, `turn_timeout_ms` (default 300000). On timeout, call `abortTurn` and notice `agent <id>: settle timeout after <duration>`, where `formatDuration` reports whole minutes as `<n>m` and other durations in seconds — a slow turn is reported as a timeout, never as `failed`. A timeout with streamed text hands the partial on (D20) and is not retried. A timeout with no streamed text retries the same agent once per chain, with no extra hop and the report-only prompt `Do not redo work; report what you have`; the retry notice says `retrying once` and `automatic routing has stopped if it also times out`. A second consecutive timeout for that agent appends `agent <id>: settle timeout after <duration>; automatic routing has stopped; waiting for human input` and halts the chain.
- **A turn the provider cut is retried once (#119):** a settle carrying `errorMessage` means the provider stopped the turn, so the room asks the same agent the same message once more and the retry's result is what the chain sees. A second failure is recorded exactly as an empty turn is today — `no report from @<handle>: the turn was empty`, then the halt notice. The provider's own line (`agent <id>: turn ended on a provider error: …`) is printed for each attempt it spoils, since it is the harness's record, not the room's report. The retry is also a turn in `agents/<id>/log.jsonl`: it writes its own `turn_start`, and a settle's `stats` and `settled` are one queued write per agent, so the next turn's start cannot land between them and the timing readout keeps one row per settle (#122).
- **A turn that stops moving is ended (#119):** when a room sets `stall_timeout_ms`, a turn that sends no event for that long is ended with one notice, `agent <id>: stalled — nothing for <n>s, ending the turn`, and the chain reads it as a turn with no report: the rest of the wave still runs, and the halt that follows is the one an empty turn already produces. An open tool call counts as work and keeps the bound away, so a long command is not a stall. With the key absent nothing changes, and a stalled turn is not retried — the bound already ended it once. The bound aborts the turn (`abortTurn`, §9.1) so it cannot reach a later one: `pi` queues a prompt sent during a live run behind it, and without the abort the seat hangs or the late answer joins the front of the next turn's reply and is routed.
- **A room whose working directory is gone (#117):** when an agent's tool failure carries the harness's `Working directory does not exist` and the room's own cwd no longer exists, the room appends one notice naming the directory, sets its status `halted`, and stops dispatching: the turn in flight still settles, and no further wave is built. The check is the pair, so the same message about some other path, or an ordinary tool failure in a vanished tree, changes nothing. The next human line asks again — one notice, and nothing dispatched — and resumes the room once the directory is back, with no restart. A directory that exists but is the wrong tree is indistinguishable to the room and stays out of scope: the answer there is the human's first line, not a check.
- **A failure notice is one bounded line (#116):** a tool failure through `noteHarnessFailure` and an agent error through `handleAgentError` both reach the room as the reason's first line, bounded to the transcript's width: a line that fits is kept, a longer line keeps its head and tail with one `…` between them so the end of a failure survives the cut, and a short first line followed by lost lines ends in `…`. The width is the chat pane's own from `layoutReport()`, then `process.stdout.columns`, then a named fallback for a headless run, and the budget is derived from the `roomLine` prefix the printer puts before it, so the bound is on the visible line. The whole reason is still written to the agent's pane and its `log.jsonl` before the notice is built, so only the room's copy shortens. Not every notice is bounded: the room-fault and hop-limit notices end on the words that are their reason for existing.
- **Pane inbox read failure (§9.2, #46):** the coordinator keeps running and records one `warn` per agent naming the error; a poll that fails never rejects or halts a chain, and later polls do not repeat the record. A missing inbox file is not a failure — it is the state before the first typed line — so `ENOENT` stays quiet.
- **Context push failure (`pushContext`, §6.6 / Q3):** best-effort. A failed push is logged and appended as a `notice`, then routing continues; it never halts the chain and never aborts boot.
- **Boot guard (`launch_guard`, default `warn`):** before the first `spawn`, if the coordinator's cwd is the root of a git repository **and not a linked worktree**, log one `warn` naming the directory and branch, print one line saying so, and — with `refuse` — stop boot with `LaunchGuardError` before any agent spawns or pane opens. `off` skips the check. A linked worktree is a repository root but a throwaway one, and it is where a supervised room belongs, so both modes leave it alone (#48); a main checkout is the case the guard exists for. Agents inherit that directory and write real files into it, including test files that the repo's own test command then picks up; a subdirectory of a repository is not flagged, and a missing `git` binary reads as "not a repository".
- **Boot:** on start, if `state.json` exists and `status != "halted"`, the coordinator may resume: re-open each agent session (`--session-id`) and continue. v1 minimum: resume is optional; a fresh boot starting `idle` is acceptable, and `state.json` rebuild is always possible from `messages.jsonl`.
- **Damaged files:** a line of `messages.jsonl` that is not readable JSON (a crash mid-append) is skipped on read and counted in one `warn` log; a damaged `state.json` is treated as absent and rebuilt. Neither aborts boot.
- **Telemetry write failure:** the `telemetry.jsonl` write chain is best-effort. The first failed write is reported once on stderr (`[telemetry] write failed, records are being dropped: …`), later records keep being attempted, and records produced while writes fail are lost (no buffering, no retry). `flush()` resolves and never rejects, so shutdown always completes.
- **Lifecycle trace (`AH_DEBUG=1`, #55):** off by default, and silent unless the variable is exactly `1`. When on, one `[debug +<elapsed>ms] <event>` line per event goes to stderr and never to stdout, which is the conversation: `boot start` / `boot done`, `signal SIGINT|SIGTERM`, `room stop start` / `room stop end`, `agent stop start|end <id>`, `child spawn <id> pid=<n>`, and `child exit <id> code=<n> signal=<name>`. The last two are what let an operator answer "did the signal handler run before the children's exit callbacks" without patching source. It is not telemetry: a crash before boot writes no telemetry file, and this trace outlives it.
- **Shutdown:** coordinator stops the inbox poll, closes each agent's stdin, SIGTERM, grace period, SIGKILL; then closes the panes it opened (best-effort: a failing `close` is a `warn`, never a reason to skip the telemetry flush or a zero exit); writes final `state.json` with a terminal status (`idle`, or `halted` when the chain halted).

---

## 11. Pivot triggers (recorded, not reopened)

| Question | Settled v1 choice | Pivot trigger |
|---|---|---|
| **Q1** pi invocation & herdr panes | `pi --mode rpc` + per-agent `--session-dir`; herdr panes tail logs | Switch to interactive `pi` panes driven via herdr CLI/IPC if RPC lacks needed session/extension visibility or live TUI inspection is required during debugging |
| **Q2** YAML schema | §3 fields only | Extend only if a concrete v1 requirement proves a new field is needed before `/to-spec` lock |
| **Q3** unmentioned context sync | Push via RPC `bash` echo (`pushContext`), silence-unless-addressed prompt | Switch to lazy catch-up on next dispatched turn if pushing causes noisy replies, high idle token burn, or RPC queue backpressure |
| **Q4** test seam | `PiAgentClient` + `HerdrPaneManager` interfaces, fake + real | Narrow or split the seam if integration tests with real `pi`/`herdr` expose timing or process-lifecycle edge cases |

---

## 12. `/to-tickets` tracer-bullet slices

Each ticket is one fresh context window, ships a working increment, and depends only on earlier tickets. Tests use the fakes; the final ticket swaps in real `pi`/`herdr`. The per-slice ticket files (`docs/tickets/T1..T19`) were deleted once every slice landed; this table and the tests it names are the record, and the reasons behind the slices are in `decisions.md`.

### 12.1 How to write a DoD bullet

A bullet that says "persists state" cannot fail, so it cannot be a criterion. Post-RCA rules:

- Name the **exit paths and state**, not the capability.
  - Not: "persist `RoomState`". Instead: "`startedAt` and each agent's `pid`/`sessionDir` are identical across boot, submit, halt, shutdown, and after re-reading the file".
  - Not: "atomic write". Instead: "a partial final line reads as N complete messages plus one skipped".
- Every seam method the ticket implements needs its failure case in the DoD (rejects / returns / hangs), because §9's failure table is the contract.
- Fakes must be able to fail: a DoD that needs a rejection names the fake's failure knob (`failOn`) or the ticket adds one.
- **A criterion is written after the command that decides it has been run.** One invented from the shape of the fix encodes the author's assumption, which is the one thing a criterion exists to test.
- **A claim about an artefact is written from a read of it, not from what its author believes they did.** A close that says "the docs moved with it" is a claim about two files; only a read of both settles it.

| # | Ticket | Deliverable (DoD) | Depends on |
|---|---|---|---|
| T1 | **Config loader** | Parse + validate YAML → `LoadedConfig`; resolve `room_dir`/`system_prompt_file`; reject unknown keys, `system_prompt`+`system_prompt_file` together, duplicate ids; unit tests. | — |
| T2 | **Persistence** | `messages.jsonl` append + `state.json` atomic write; types from §4; append/read/rebuild unit tests. | T1 |
| T3 | **Seams (interfaces + fakes)** | `PiAgentClient` + `HerdrPaneManager` interfaces and in-memory fakes with scripted agents and a pane registry; tests. | T1 |
| T4 | **Router** | `extractMentions`: @mention parse, `@lead`/handle resolution, dedup/order; pure unit tests. (v1's no-mention → lead fallback was reversed by D6, #35.) | T1 |
| T5 | **System prompt builder** | Role + social contract + lead DoD prompt from config (§5); golden tests. | T1 |
| T6 | **Turn loop + hop cap + nudge** | `TurnLoop` over fakes: dispatch, settle, append, chain propagation, `max_hops` nudge, `hop_limit_reached` halt, human reset; state-machine tests. | T2, T3, T4, T5 |
| T7 | **Startup task / idle modes** | Boot posts `task` + triggers lead when present; idle start otherwise; D2 tests. | T6 |
| T8 | **Real `PiAgentClient`** | Spawn `pi --mode rpc` with `--session-dir`/`--session-id`/`--system-prompt`/`--append-system-prompt`; prompt→settle→`get_last_assistant_text`; pushContext via `bash`; shutdown. Integration test against a real `pi` session. | T3 |
| T9 | **Real `HerdrPaneManager`** | Open agent panes, tail logs, close (hide) without killing pi. Integration test. | T3 |
| T10 | **Coordinator wiring** | Compose config→persistence→router→turn loop→real seams→panes; end-to-end run of a 2-agent room; `typecheck` + `bun test` green. | T6, T8, T9 |

Sequence is linear (T1→T10). T3/T4/T5 are parallelizable after T1, then T6 joins them; T8/T9 are parallelizable after T3; T10 is the integration join.

---

## 13. Definition of Done for the project

- `bun test` green (fake-seam unit tests + at least one real-`pi` integration test + one herdr integration test, the latter skippable when herdr is absent).
- `tsc --noEmit` clean.
- A 2-agent YAML team runs end-to-end: startup task → lead → specialist → `DONE`, visible in the room pane, with per-agent panes tailing logs.
- `max_hops` nudge and `hop_limit_reached` halt both observed in a test.
