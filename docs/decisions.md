# Decision records

One entry per decision whose *reason* is not visible in the code. Written after the v1 RCA found that
none of these existed anywhere: the spec states the outcome, so the rejected alternative and why it
lost are lost with the session that chose it.

Rules:

- A decision that constrains future work gets an entry here, in the same commit as the code.
- **A spec edit made after the code exists names which side moved** — the code or the spec — in the
  commit message. Post-code spec edits were the strongest single signal in the v1 RCA: every one of
  them was a failure mode discovered late.
- If an entry stops being true, edit or delete it; do not leave a second one explaining the first.

---

## D1 — `state.json` is a cache, not the source of truth

**Decision:** `messages.jsonl` is authoritative. `state.json` is a recoverable snapshot, rewritten
atomically, and reconciled on load; a corrupt file is treated as absent and rebuilt.

**Rejected:** rebuild state from the log on every read.

**Why:** a rebuild discards in-flight chain state and pids, so a resumed room would have to re-derive
liveness it cannot observe. Reconciliation keeps the cheap read path while never trusting the file.

**Cost, accepted:** two writers of truth must agree, which produced #1 (a stale copy) and #12/#25
(damaged-file tolerance). See `src/store.ts`, `src/coordinator.ts`.

## D2 — the lead's `DONE` line is the only machine completion signal

**Decision:** a chain completes when the lead's final text contains a line that is exactly `DONE`
after trimming. `definition_of_done` is prose for the prompt, never parsed.

**Rejected:** per-agent completion flags; parsing the DoD text.

**Why:** the DoD is natural language, so any parser is a guess. One token at the end of the lead's
turn is checkable and is the lead's own judgement, which is the only judgement available.

**Cost, accepted:** a chain can end "completed" with the DoD unmet, and a lead that never writes the
line runs to the hop cap. `hasDoneSignal` in `src/turn-loop.ts`.

**Amendment (d65ff65):** the DoD prose is appended to *every* agent's system prompt (`buildDonePrompt`),
not only the lead's. It was lead-only until a ticket room needed a dev and a reviewer to work to the
same bar; a peer measured against a bar it cannot read invents one. The lead alone still certifies.

## D3 — unmentioned context is pushed over an isolated seam

**Decision:** an agent not targeted by a message still receives it as context through
`pushContext`, implemented as an RPC `bash echo` with `excludeFromContext:false`.

**Rejected:** lazy catch-up on the agent's next dispatched turn; blind `steer` injection.

**Why:** agents stay current without spending a turn, and the seam existed so the mechanism could be
swapped. It was swapped once already, at the design stage.

**Cost, accepted:** a failure here is invisible to the model and must never halt a chain, so it is
best-effort — that boundary is what #11 was about. `src/turn-loop.ts` `syncContext`, SPEC §6.6/§10.

## D4 — a failed agent halts the chain; there is no automatic reroute

**Decision:** a dispatched agent that fails or aborts appends a `notice` and stops the chain, waiting
for the human.

**Rejected:** reroute to the lead; retry the hop.

**Why:** v1 has no way to judge whether the missing work matters, and a silent reroute hides a broken
agent behind a plausible-looking room. A halt is visible.

**Cost, accepted:** an unattended run stops on the first failure. Revisit only with a reroute policy
that records the substitution. SPEC §10.

## D5 — `lastMessageId` is tracked in memory, not re-read from the log

**Decision:** `RoomStore.onAppend` updates the room state's `lastMessageId`; `persistState` never
re-reads `messages.jsonl`.

**Rejected:** reading the log inside `persistState` to find the last id.

**Why:** the read cost scaled with room history on every hop — measured at 9 reads and 387 parsed
lines per submit, and 0 after the change (#15).

**Cost, accepted:** an append that bypasses the store leaves the id stale; every append goes through
the store by construction. `src/store.ts`, `src/coordinator.ts`.

---

## D6 — a message with no mention activates nobody (v1.1)

**Decision:** a message whose text mentions no handle targets nobody: `extractMentions` returns an
empty list, every agent still ingests the text as context (§6.6), and the chain completes immediately
as `idle`. The startup `task:` is the one exception — it targets the lead, because a boot directive is
not a chat message.

**Amended 2026-11-21 (#57):** the exception is unconditional. A `task:` that names `@dev1` and
`@reviewer` still dispatches only the lead; those mentions are recorded and pushed to those agents as
context. Before this, mentions were consulted first, so the first docs-audit launch sent the lead's
instructions to two specialists and never started the lead at all.

**Rejected:** the v1 rule, where an unaddressed message fell back to the lead.

**Why:** this is a chat room, not a request queue. A supervisor or a lead must be able to say
something — a constraint, a status, context — without spending a turn and without obliging the lead to
answer every observation. The fallback also made "nobody acted" indistinguishable from "the lead
decided not to", which is a bad state for a human to debug.

**Cost, accepted:** a silent room is now reachable. A human who forgets the `@handle` sees nothing
happen, so a message with no targets must produce a room notice saying so rather than nothing.
**Cost, accepted (added #57):** a `task:` cannot start several agents at once. That is the point:
one boot directive, one accountable lead.

`src/router.ts` (`extractMentions`), `src/turn-loop.ts` (chain start, #35, #57).

---

## D7 — an agent pane shows the readable stream, and typing in it is a public message (v1.1)

**Decision:** an agent pane shows that agent's output rendered for a human — its messages as prose,
its tool calls one line each, its deltas coalesced — while `log.jsonl` stays on disk as the
machine-readable record. Panes are writable by default (`pane_writable: true`); a line typed in
`@dev1`'s pane is posted as a public room message with `@dev1` implied: visible to everyone, activating
only dev1. A read-only pane runs the tail alone behind a banner, because swallowed keystrokes give no
feedback.

**Rejected:**

- *Agent panes tail `log.jsonl`.* That is what v1 shipped: one JSON record per token fragment,
  unreadable by construction, and the reason a manned run produced a wall of noise with no conversation
  in it.
- *Agent panes show the conversation.* Two views of one conversation means the room pane stops being
  the whole story, and "what has been said" no longer has one answer.
- *Typing in a pane sends a private message to that agent.* Explored and dropped: it needs hidden
  traffic, a per-agent inbox with a leak rule for the agent's public reply, and it re-creates a second
  moderator channel. Public-with-implied-mention keeps the convenience and none of that.

**Why:** the two artefacts have different audiences. The human wants the agent's work as prose; a
debugger wants JSON events. Serving both from one file made the pane a log dump wearing a chat label.

**Cost, accepted:** a second per-agent output file to keep coherent with `log.jsonl`, and a
two-process pane command (tail plus reader) for writable panes, because a pane cannot tail a file and
read a keyboard at the same time.

---

## D8 — the pane shows tool calls through a new `tool` seam event (v1.1)

**Decision:** `AgentEventMap` gains `tool: { name: string; args: unknown }`. The real client emits it on
`tool_execution_start` and ignores `tool_execution_update` and `tool_execution_end`. The coordinator
renders one line, `[tool] <name> <args on one line, cut at 200 chars>`.

**Rejected:**

- *Parse `agents/<id>/log.jsonl` in the pane stream writer.* It puts the `pi` protocol shape into the
  presentation layer, gives the same fact two sources, and would break on the next record rename
  without any test noticing.
- *Emit on `tool_execution_end` instead of start.* A long `bash` would stay invisible until it
  finished, which is exactly the wait where the pane is the only thing to watch.
- *Carry `isError` and `durationMs` now.* No consumer reads them; adding fields "for later" is how a
  seam grows a vocabulary nobody chose.

**Why:** a coding agent's work is mostly tool calls. Without them the pane shows a model talking about
files it may never have opened. The seam already existed for streaming and errors, so the alternative
was not "no seam change", it was "protocol knowledge in the wrong layer".

**Cost, accepted:** one more event to keep wired in three places (interface overload, listener lists,
fake), and the pane prints arguments verbatim — which can be large or sensitive, hence the 200-char cut.
`docs/json.md` in the `pi` package is the only source for the record shape.

---

## D9 — pane input pins its target instead of escaping the text (#40)

**Decision:** `TurnLoop.submit` takes an optional explicit target list; pane input passes
`[paneAgentId]`, and the message text keeps every handle the supervisor typed.

**Rejected:**

- *Escape the handles in the typed text.* `MENTION_RE` in `src/router.ts` has no word-boundary guard,
  so `\@dev2` still parses as `@dev2` — measured. Stripping the `@` works but changes what the room
  records, against #40's own criterion that the text is recorded intact.
- *Change the spec so a pane line is ordinary supervisor text.* Then a line typed next to dev1 can
  start dev2, which is the surprise #40 exists to remove.

**Why:** routing and wording are different concerns. The supervisor's words belong in the record as
written; the pane decides who runs. Pinning also keeps the unknown-handle notice honest — `@nobody` is
still reported even though it cannot dispatch.

**Cost, accepted:** `mentions[]` can list an agent that was not dispatched. It records the text, not the
routing, and §6.4 now says so. `Coordinator.submit` and `TurnLoop.submit` gain an optional parameter,
which every existing caller ignores.

---

## D10 — the boot guard runs before anything writes (#38)

**Decision:** `launch_guard` (`refuse | warn | off`, default `warn`) is enforced in `boot()`, before its
`try` block and before the first spawn, pane or room file. `refuse` throws `LaunchGuardError`, which the
CLI prints as one line and exits 1.

**Rejected:**

- *Check inside `bootRoom`, after the state load.* Measured the failure: `boot()`'s catch calls
  `abortBoot`, whose `persistState` lazily rebuilds state, so a refusal left `state.json` and
  `telemetry.jsonl` inside the very tree it refused to write into.
- *Check only in `src/index.ts`.* Any other entry point — tests, a future CLI, an embedder — bypasses it,
  and the coordinator is the only place that holds the `cwd` the agents inherit.
- *Default `refuse`.* It would stop every existing room launched from a repository root, including a room
  run from a worktree of a room repo, with no way to accept the risk without editing YAML first.

**Why:** the guard exists to stop a room writing into someone else's working tree. A guard that writes
there first fails its own purpose, and the ordering is invisible in the code — `boot()` looks like it
could do the check anywhere.

**Cost, accepted:** a refusal writes nothing at all, so its only evidence is stderr, not telemetry. The
check flags a repository **root** only: a launch from a subdirectory of a repository is not caught. The
entry is later than the code it describes (#38), which breaks the "same commit" rule above; #45 exists
because that was missed.

## D11 — A turn that dies during shutdown is `cancelled`, not `halted`

**Context.** Ctrl-C in the room pane signals the whole foreground process group: the coordinator and
every `pi` child. A turn in flight therefore dies, and the coordinator recorded that as a failed hop —
a `notice` in the transcript and `status: "halted"` in `state.json`, for a stop the operator asked for.

**Decision.** `Coordinator.shutdown()` sets `stopping` as its first statement, before any `await`. The
turn loop asks (`isStopping`) before judging a failed dispatch: while stopping it logs
`agent turn cancelled by shutdown` at `info`, appends no notice, and finishes the chain `cancelled`,
which clears the chain and leaves the room `idle`.

**Rejected alternatives.**
- *Set each agent's shutdown flag in one tick and rely on the flag in the client's exit handler.* This
  is also in place (all stops start before the first `await`), but on its own it is not enough: the
  child can die before the coordinator's signal handler runs, and a turn in flight then still fails.
  Measured twice in a real room: no `[error]`, but the notice and the halt remained.
- *Ignore a child exit whose `signal` is `SIGINT`.* It silences the real symptom too (an agent that
  crashed mid-turn and a stop would read the same), and it puts the judgement in the transport, which
  cannot know whether the room is stopping.
- *Report the cancellation as a `notice` and keep `halted`.* The transcript needs no entry for a turn
  the operator killed, and `halted` describes a chain the room gave up on, not one that was stopped.

**Why:** the flag is the only place that knows the operator's intent, and it is set before any code that
could yield. The ordering is invisible in the code — `shutdown()` looks like it could set the flag later.

**Follow-up, found on CI:** the rejected turn unwinds *after* `shutdown()` returned, so the final state was
written while a chain was still writing it (a rename on a temp dir the caller had already removed). Shutdown
now waits for the chain that owns the dead turn — `submitQueue` and `bootRun` — before persisting. A stop
during boot was reachable all along: `index.ts` installs the signal handlers before `await boot()`.

**Cost, accepted:** a genuine crash that happens to land in the few milliseconds after shutdown began is
recorded as a cancellation. The pane still shows `[exited]`, and the room writes nothing to the transcript
to say a chain was interrupted, so `messages.jsonl` can end mid-chain with no explanation.

## D12 — The launch guard ignores a linked worktree, and warns out loud

**Context.** Run #3 tripped `launch_guard: warn` while being launched from a worktree — the placement
`AGENTS.md` mandates for supervised runs — because `git rev-parse --show-toplevel` returns the worktree
root, which is a repository root by every measure the guard used (#48). A guard that fires on the correct
launch and on the dangerous one distinguishes neither, and its record went only to `telemetry.jsonl`, so
an operator never saw it either.

**Decision.** A linked worktree root is not a guarded situation: `inspectLaunchDir` reports
`worktree: true` (from `rev-parse --git-dir` ≠ `--git-common-dir`), and both `warn` and `refuse` stay
silent there. In a main checkout, `warn` logs the record **and** prints one line to stderr.

**Rejected alternatives.**
- *Print the line and keep the predicate.* It would nag on every correct worktree launch, which is how a
  warning becomes noise and then becomes ignored.
- *`test -f .git` to detect a worktree.* Cheaper, but it also matches a `--separate-git-dir` clone, where
  `.git` is a file and the checkout is not a worktree.
- *Refuse in a worktree too.* It would make the documented safe workflow unreachable with `refuse`.

**Why:** the guard's question is not "is this a repository" but "is this a tree someone would miss". The
predicate is invisible in the code — `isRepoRoot` reads like the whole test.

**Cost, accepted:** a worktree of a repository you care about is not flagged, and neither is a
subdirectory launch. The record still names the directory and branch, so a `warn` in a log is readable
after the fact.

## D13 — A room is a template plus a run, and the run is never tracked

**Context.** A room's collateral was spread across four directories: `rooms/<name>.yaml` beside other
rooms' configs, its prompts in a shared `prompts/` that also held prompts of rooms long gone, its launcher
at a third level, and its run note in `docs/runs/`. Nothing said which files belonged together, so the
`.gitignore` rule had to be `rooms/*/` — coarse enough to forbid ever tracking a template directory. The
worse half was the run: `task` and `definition_of_done` lived in the same file as the agents, models and
prompt paths, so asking a different question of the same room meant copying thirty lines of roster and
watching the copy drift.

**Decision.** A **template** owns the kind of room: agent count, models, thinking, tools, prompts and
budget defaults, all inside one tracked directory (`rooms/templates/<type>/`). A **run** owns one ask: a
small file naming `template:` plus `task`, `definition_of_done` and any budget it wants to change. The
run's collateral — the resolved config, a snapshot of the prompt files that ran, the ask, notes, and the
room's runtime files — goes in `_run/<slug>/` in the repo the room runs in, gitignored. The room's output
goes to a linked worktree on `run/<slug>` when the run produces something to check in, and to a detached
worktree when it does not.

**Rejected alternatives.**
- *Co-locate the files and leave the config format alone.* It fixes the template half and makes the run
  half worse: every run file repeats the roster, and a roster duplicated across runs is how a room runs
  models nobody chose.
- *Deep-merge an agent override field by field.* Half-merging a model with a tool list produces a room
  that exists in no file; a run replaces an agent whole, or adds one.
- *Commit the run's collateral next to the template.* It makes every run a tracked directory, turns the
  repo's history into run logs, and puts a prompt snapshot in the way of the template someone is editing.
- *Run in the main checkout when there is no branch.* Agent writes would land in a tree that holds work
  and tests; a detached worktree costs one command and keeps the invariant.

**Why:** the boundary that decides what may be committed should be visible in the file layout, not
inferred from a config key. Templates are the thing worth sharing; a run is one question asked once.

**Cost, accepted:** two files to read instead of one, and `room_dir` changes meaning between a standalone
config (default `<cwd>/rooms/<name>`) and a run (default the run file's directory). The resolved snapshot
is what a run is reproducible from, so a template edited later silently stops describing past runs — which
is the point, but it means the snapshot is the evidence, not the template.

## D14 — The pane shape is computed from the tab, not fixed

**Context.** The manager split the current pane once per agent with herdr's default ratio, so the room
pane halved itself repeatedly and the last agent landed furthest from the chat. `herdr` only accepts a
`--ratio` per split, and a probe elsewhere measured exactly this failure: repeated 0.5 splits produce a
staircase (each split keeps half of what it was given), while equal bands come from splitting one base pane with
`(n-k)/(n-k+1)` (probe notes in `pi-herdr-panes/SPEC.md`, F6/F7).

**Decision.** `src/layout.ts` owns the geometry: the named constants at the top of that one file, and
`chooseLayout` tests both orientations and every grid shape against two floors (a pane needs `MIN_PANE_COLS` x
`MIN_PANE_ROWS`, the chat `MIN_CHAT_COLS` x `MIN_CHAT_ROWS`), scoring survivors by worst aspect against
`TARGET_ASPECT`. The manager reads the tab from
`herdr pane layout`, carves the chat pane once, splits the region with those ratios, and assigns slots
by measured `rect` order.

**Rejected alternatives.**
- *Keep one split per agent with the default ratio.* That is the staircase; the chat ends at 1/8.
- *Three or four equal columns always.* At 176 columns each pane would be 58 wide, under the floor.
- *Assign slots in creation order.* The probes measured slice sizes, not which end a split lands on;
  sorting by `rect` makes the question moot.

**Why:** the tab size is the only fact that decides whether a shape is readable, and it is measurable
before the first split.

**Amended 2026-11-21 (#59):** the seam exposes the measurement, not the decision:
`HerdrPaneManager.layoutReport?()` returns the tab, the orientation, the chat box and each pane's
`rect`. The room prints it in its boot banner, which is how the plan is checked against a real tab
without a screenshot. It is optional so a manager that owns no geometry (a fake, a headless run) says
nothing rather than inventing it.

**Cost, accepted:** an unreadable tab now fails boot instead of producing panes nobody can read, and
the constants are judgement values until a live run measures rows against a real tab.

## D15 — A direct message is acknowledged by the agent, and the room notices when it is not (#60)

**Context.** A mention like `@dev1 check the footer` can sit unanswered for minutes while the agent
works. A reader cannot tell a slow pickup from a lost message, and the first docs-audit launch showed
how much a silent room costs.

**Decision.** An agent dispatched by a direct mention begins its reply with `Got it: <what it
understood>`, the first non-blank line of its own text. A broadcast (`@all`, or several named agents)
and the startup task are exempt.

**Scope (added the same day, at the user's request).** `ack_scope` decides whose direct mention counts:
`lead` (default) — the lead or the supervisor — or `anyone`. The default is `lead` because a peer's
hand-off is ordinary work and the acknowledgement is a receipt for instructions, not for conversation.
The social contract reads the same key, so the agents are told exactly what is enforced. The line carries no `@handle`, because the router cannot tell a
quotation from a hand-off. The turn loop enforces it: a direct-mention reply whose first line fails
`/^Got it:\s+\S/` appends one room notice naming the agent.

**Rejected.**
- *The coordinator writes the acknowledgement.* It would arrive instantly, but it puts words in an
  agent's mouth, and a room whose transcript lies about who said what is worse than a slow one.
- *A prompt rule with no check.* This repo has already paid for rules nobody verifies; a skipped
  acknowledgement would look exactly like a prompt that was obeyed.
- *Exempting a reply that ends in `DONE`.* Tempting, because a lead's closing verdict looks like an
  answer. It is still a direct message answered without saying what was understood, so it is not
  exempt; if that noise is unwanted in practice, the exemption is the thing to revisit, deliberately.

**Why:** the cost of a missing acknowledgement is a reader guessing, and a guess costs more than one
line per direct message.

**Cost, accepted:** one line per direct reply and a notice per agent that ignores the rule, which is
noisy when a model drifts. `hasAck` / `needsAck` in `src/turn-loop.ts`, the rule in
`buildSocialContract` (`src/prompts.ts`).

## D16 — The room prints an agent's words as it writes them (#63) — superseded by D59 for the room, kept for the record

**Context.** The room printed a message when it was appended to `messages.jsonl`, and a message is
appended when a turn settles. A ten-minute turn was therefore ten minutes of silence followed by a wall
of text, and the acknowledgement (`Got it: …`, D15) reached the room at the end of the very turn it was
meant to prove had been picked up. The 2026-11-21 launch showed this directly: dev1 worked for ten
minutes, the room said nothing, and the first thing it printed was a timeout.

**Decision.** The coordinator prints each agent's prose from the `stream` deltas as it arrives,
coalesced per line, with one `[handle] ` prefix per turn. `messages.jsonl` remains the record and the
settled text is not printed again; a turn that streams no deltas prints its settled text once, because
some providers send `text_end` without deltas. A partial line is held rather than terminated with an
invented newline, and an open line is closed with `[handle] (interrupted)` when a notice, an abort or an
error ends the turn.

**Rejected.**
- *Keep printing on append and tell users to read the agent's pane.* That is what the room was, and it
  is why the operator could not follow the conversation. The pane also shows tool calls, so it is not a
  readable conversation either.
- *Print a "working…" ticker instead of the text.* It says an agent is alive without saying anything,
  and a stalled turn would look identical.
- *Print every delta verbatim, including tool calls.* The room would be buried in shell commands.

**Why:** the room's job is to be followable while it runs. Latency to first visible word is the measure,
and it is now one delta rather than one whole turn.

**Cost, accepted:** two agents streaming at once interleave in one pane; the prefix keeps them
separable, and interleaving is the honest appearance of two people talking. Partial lines also mean the
screen updates mid-sentence, which a log-file reader will not see — `room.log` gets the same writes.
`src/chat-stream.ts`, wired in `src/coordinator.ts`.

## D17 — Colours come from one table, in truecolor (#66)

**Decision.** `src/colors.ts` maps agent id to an RGB triple; every `@handle` in the room and every
`[handle]` prefix is printed in that colour, and nothing else in the repo restates the values. That file
is the one a human edits to change them.

**Why RGB, not the 16 names:** a named colour resolves against the reader's terminal palette, and herdr
(after `theme.name = terminal`) follows the host palette, so `red` is a different red in a light theme. A
24-bit triple looks the same in every herdr session.

**Rejected:** herdr UI theming — the CLI has no per-pane or per-label colour (`herdr pane rename` accepts
only `--clear`) and `[theme]` styles the UI, not an agent's identity. A probe confirmed the label is
stored as a raw string (`label` came back as `\u001b[38;2;90;170;255m@dev1\u001b[0m`, 27 chars), so herdr
keeps the escape; whether its UI renders it as colour or as literal characters cannot be measured from a CLI — and a live
run answered it: the titles showed the escape as characters, so a pane title stays **plain**. Colour in a
pane is not possible at all: the title is herdr's text, and `output.log` is a file. An earlier draft
printed a coloured handle line at the top of each pane; that duplicated the title and was removed.

**Amendment (#72):** herdr prints a pane title as text, measured live — an escape shows as characters. So
each title starts with a coloured mark from the same table (`🟨 @lead`): a square renders in a title where
an escape does not, and the handle stays greppable beside it.

**Amendment (#77):** a known `@handle` inside a sentence is marked, not coloured. The mark says "this is an
address"; colour would say "this agent is speaking", which is what the prefix already says. Styling runs on
the finished line, because a handle can arrive split across two deltas. `AH_COLOR=0` turns it off with the
colour, and `room.log` stays plain.

**Amendment (#70):** colour marks the speaker, not the subject. Only a message's `[handle]` prefix is
painted; `@handle` named inside text is plain, as are the banner's handle list and the brief. The first
version painted every mention, which made a room where everybody's name was coloured and nobody's voice
was.

**Cost, accepted:** a terminal without truecolor shows the escapes literally, which is why
`PALETTE_MODE` exists (`rgb` or `256`); and `room.log` is stripped of colour, so the archive and the
screen can differ in appearance but not in content.

## D18 — Who a mention dispatches is the room's choice (#68)

**Decision.** `dispatch_scope: anyone | lead`, default **anyone**. `anyone` keeps v1's rule: every mention
dispatches. `lead` restricts it — an agent's reply dispatches only the lead, or anyone when the author is
the lead; every other mention is recorded and pushed to that agent as context and starts nothing. The
docs-audit template sets `lead`.

**Why:** a live run had dev1's report end with a `@reviewer count is … rows` line and the reviewer began verifying
on its own initiative, mid-report, before the lead had asked for anything. A report is not an assignment,
and a mention inside a report must not be read as one. Reports go to the lead because that is the one
edge the loop needs.

**Why a key and not the only rule:** the first version of this made `lead` unconditional. That is a
policy a room may want either way — a factory of peer agents is not a lead-led audit — so the rule lives
in config and the template that needs it opts in.

**Rejected:** asking prompts not to name peers — the failure was mechanical, not textual, so the router
has to hold it whichever scope a room picks. Also rejected: a notice when a mention is ignored under
`lead`; the lead already has the text as context and the room is noisy enough.

**Amendment (#71):** under `lead`, a reply from anyone but the lead always reports upward, whether or not
it names the lead. A live run had the reviewer answer with its evidence and `go` but no `@lead`, so
nothing was dispatched and the room ended one step short of DONE, looking stuck.

**Cost, accepted:** under `lead`, a two-agent handoff that does not involve the lead needs the lead to
relay it.

## D19 — The brief is background, and notices are the room's own voice (#68)

**Decision.** The startup task prints as a framed block (`── brief ── … ── end brief ──`), not as
`[room] <task>`, and a room notice prints as `· <note>` with no participant prefix — dim, when colour is
on, so it cannot be mistaken for a message. Neither ever reaches
an agent as a prompt.

**Why:** agents read `[room] …` as somebody speaking, so a brief looked like a live instruction and a
notice looked like chat from a participant that does not exist. Both are the human's channel: the brief is
what the room was launched to do, the notice is the room reporting on itself.

**Cost, accepted:** the boot pane now prints the task twice — once as `ask:` in the banner (a one-line
pointer) and once as the brief block. That is deliberate: the banner is the index, the block is the text,
and the reference run showed a human cannot read the whole ask off a banner anyway.

## D20 — A turn that times out hands on what it wrote (#73)

**Decision.** When `waitForSettled` fails with a settle timeout and the turn had streamed text, the loop
records that text as the turn's message, prints a notice saying how much it kept, and carries on with the
mentions inside it. A timeout with nothing streamed still halts, as before.

**Why:** dispatch happens on settle, so a lead that printed "`@dev1` do the tally" and then went quiet took
the assignment with it: the room sat with every pane saying "never dispatched" until a human typed. The
work had been *done out loud*; only the settle was missing.

**Cost, accepted:** the timed-out turn's process may still be running its own version of the turn, and its
eventual settle is ignored. The room prefers a slightly stale message to a dead chain. And the text is
partial by definition: `DONE` inside it still counts, which is deliberate — a model that writes `DONE` and
then hangs has finished its turn.

**Seam:** `ChatStream` gained `messageBoundary`, fed by a new `message_end` event on the client seam. A
provider may stream a turn's messages glued and only say afterwards where the next one starts; without the
event the room has to print a run-on or hold the text back, and it holds nothing back, because live
streaming is the point of D16.

## D21 — A turn's open line is printed when the work starts, not when it ends (#75)

**Decision.** A tool call, or the end of an assistant message, flushes the line the room is holding. A
`DONE` the lead writes as the close of its last sentence (`… said go. DONE`) ends the chain, while
`almost DONE` still does not. An empty reply owes no acknowledgement.

**Why:** a model writes "Got it: …" with no trailing newline and then runs tools for a minute, so the line
sat unprinted until the next newline arrived and the acknowledgement appeared with the final report — the
room looked like the agent had skipped it, twice, and both times the check complained. The same run had
the lead close with `… said go with evidence. DONE`, which the room did not accept, so it dispatched the
agent it had just named for a turn with no work in it; that turn settled empty, and the ack check
published a notice about a reply that said nothing.

**Rejected:** holding text back to judge it, and matching `DONE` anywhere in the text — a model discussing
`DONE` would end the chain. The punctuation requirement is what keeps "almost DONE" out.

## D22 — The record says why a pause happened, and what the run cost (#76)

**Decision.** The adapter surfaces `tool_execution_end` (a `tool_end` event carrying the tool's own
`durationMs`), the coordinator writes `tool_start` / `tool_end` to each agent's `log.jsonl`, and
`bun src/timings.ts <run-dir>` reports per turn: dispatch → first event, time in tools, the longest gap
and what preceded it. On chain completion the room prints each agent's tokens and cost and writes
`summary.json`, with `unknown` — never `0` — where a provider reports no cost.

**Why:** "the room looks stuck" is not actionable. A gap after `tool_start` is a tool; a gap after a
`delta` is the model; a gap after dispatch is the provider. Only the third and fourth shapes are worth
acting on, and before this the record could not tell them apart because only tool *starts* were logged.

**Rejected:** inferring cost from a model price table inside the room — the provider is the authority,
and a stale table would print a confident wrong number. Also rejected: blocking the summary on a
provider that never answers; a five-second race leaves it out.

**Amendment (#106):** the block prints once, when the session ends, on both paths a room can end. It used to
print after every chain, in the middle of a conversation, with rows that are running totals — so the same figures
arrived repeatedly at the moment a human was reading a reply. Per turn, `src/timings.ts` answers from
`telemetry.jsonl`; the pane has the one number that matters for a whole run. The figures are read from the agents
before they stop, because their RPC is the only source and it dies with them: a stop mid-turn therefore reports
what was known then, and the room says so in one line rather than presenting a partial total as final.

## D23 — Gate 1 asks both verifiers at once, and a prefix is a name, not an address (b675953)

**Amendment (b675953):** gate 1 is one message to `@dev1` and `@reviewer`, not one then the other. The
second opinion is clean because it never saw the first, not because it waited for it; serialising cost a
lead turn in the middle of work the lead could have handed out at the start. The room still dispatches
one turn at a time within a chain, so what the change buys is the missing lead round-trip, not two
simultaneous turns.

**Amendment (b675953):** a message's prefix prints the handle without its `@` — `[lead]`, not `[@lead]`. The
sigil is mention syntax, which is how one agent addresses another; it is not part of the agent's name, and
a prefix carrying it reads as a name with a character in it. Colour still marks the speaker (D17/#70) and
a name inside a sentence is still marked (#77), and the mark is inverse video because italic was too quiet
to find in a wall of prose (1715407).

## D24 — A verifier may read the database and may never write it (8980ddf)

**Context:** run `002-ticket-64` had a verifier query production to check the ticket's counts, because
the ticket's claims are database measurements and nothing said what was allowed. It found the one false
claim in the ticket (#19), which an "unverifiable" verdict would have left standing — so banning reads
loses gate 1's value, and saying nothing leaves each agent to invent a rule.

**Decision:** a read-only `select` against the connection string the project documents is allowed and
expected for both verifiers, using their own queries. Writes, DDL, restores and applying a migration are
out. A migration the ticket asks for is a file committed under `db/`; applying it is the human step
before deploy, for the same reason the room never pushes or merges. A database that cannot be reached
yields `cannot check — needs the database`, which is a named gap rather than a failure.

**Cost accepted:** production credentials are inside an agent's reach, guarded by instruction alone —
there is no sandbox (`docs/STATUS.md`). The rule lives in the two verifier prompts, and a rooms test
fails if either stops carrying it.

## D25 — A turn gets thirty minutes, and a timeout no longer ends the chain (#T13)

**Context:** run `002-ticket-64` died twice at the 900 s cap. Gate 1 took 48 provider round trips
(median 5.0 s, p90 27.2 s, one stall of 354 s, 858 s in total), and gate 2 was still editing eleven files
when the second cap fired. The cap is per turn, so it was never the run's budget.

**Decision:** `turn_timeout_ms: 1800000` for this template. A timed-out turn no longer ends the chain
either: D20's "hand on what it wrote" now works, because the room's stream listener survives the spawn
(`src/real/pi-agent-client-real.ts` no longer clears an agent's listeners in `register`). A turn with
nothing written still halts, which is the honest case.

**Why it was broken:** the coordinator builds `TurnLoop` — which subscribes — in its constructor, and
`bootRoom()` spawns afterwards; `register()` cleared the agent's listeners, so the room's own copy of the
stream was always empty and the salvage branch never fired. Every stub test passed because the fake
client's `spawn` never cleared anything.

## D26 — One message's targets are dispatched together, not one after another (ab35cc4)

**Context:** a gate that asks two agents the same question ran them in series: the second agent sat idle
for the whole of the first agent's turn. Run `003-ticket-54` showed it plainly — the lead addressed
`@dev1 @reviewer` in one message, dev1 worked, and the reviewer's own log held a single `spawned` event
and nothing else. An earlier prompt change ("ask both in one message") removed the lead turn between
them, which is not the same thing as letting them work at once.

**Decision:** the agents one message names are dispatched as a wave — `Promise.all` over the distinct
targets, each with its own turn, session and pane. A reply's mentions form the next wave. An agent
appearing twice in one wave is deferred to the next, so one agent still runs one turn at a time. Hops are
counted per dispatch, the `max_hops` check is per wave, and a `DONE` finishes the chain after that wave's
turns have spoken. Context is pushed once per wave rather than once per reply: pushing per reply told
every spectator the same thing twice, which two existing tests caught.

**Cost accepted:** two turns run at the same time, so a chain can spend two agents' tokens in one
wall-clock window. A turn that times out no longer holds up the other agent's turn, and the room's
accounting is unchanged per dispatch (hops, telemetry spans, `room.active_chains`).

*Added later (`#123`):* a wave is not the only push. A human line that joins a running chain is also pushed
to the agents it was not steered to or queued for, before the notice that says so — see SPEC §6.6. The claim
above stays true: nothing is pushed once per reply.

**Not changed:** `wrapUp` and the concluding turns stay sequential — they exist so a chain can end, and
running them together would race the halt.

## D27 — A silent turn is asked for status, and a nudge is a steer (T16)

**Context:** run `002-ticket-64` lost 15 minutes to a turn that ran 85 tool calls and never spoke; run
`003-ticket-54` had 24 tool calls and not one line for the room. In both cases a human typed a status
request and the agent answered from context within seconds. The room had no way to ask.

**Decision:** a turn that shows no `stream`, `tool` or `tool_end` event for `NUDGE_IDLE_MS` (2 min) gets
one status request, and the room records that it asked. The request goes out as `streamingBehavior:
"steer"`, not `followUp`: pi delivers a follow-up only when the agent stops, which is after the turn it
was meant to rescue (`docs/rpc-commands.md`). A steer lands at the agent's next tool boundary, inside the
same turn, so it costs no hop; it is sent once per turn, and a failed steer is a notice rather than the
end of the chain. A steer therefore joins the turn instead of starting one: it must not replace the
settle the room is already waiting on, and it must not clear the buffers that turn is still filling
(`src/real/pi-agent-client-real.ts`, `prompt`). Run 007 stalled a nudged turn until `turn_timeout_ms`
fired because the steer replaced that settle and left the room waiting on a promise nothing resolved.

**The wording is the point:** the room records a turn's words (`settled.lastText`), so the request says
the status must be written, and that a tool call is not an answer. An agent answering by running a command
is precisely the case that looks silent from the room's side.

**Cost accepted:** a nudge changes the model's context mid-turn; an agent may abandon a half-finished
verification to answer. That is why it is tied to silence and not to the clock, and why the settle timeout
stays as the outer bound.

**Rejected:** a lead ping when a reply lacks `Got it: …`. The notice already tells the lead and the report
already goes upward (`turn-loop.ts`), so a ping would spend two turns on a line that changes nothing about
whether the work was done.

## D28 — A reader can order the transcript, and a reply cannot answer a superseded message (T17)

**Context:** run `003-ticket-54` at 00:57 showed the reviewer's verdict, then the lead asking for it eight
seconds later, then the review done twice. Both replies had settled in the same millisecond and both
addressed the lead; the room dispatched the lead twice, in queue order, so the first turn answered dev1's
superseded "standing by" and that answer bought the second review.

**Decision:** replies that address the same agent in one round are merged into a single prompt, each
labelled `@handle (HH:MM:SS): …` in settle order, and dispatched once. Hops drop by one for that round.
Every printed line carries the time it was said, from one clock (`src/stamp.ts`), so order is readable
rather than inferred; notices keep their `·` form and streamed prose still prints as it is written.

**Rejected:** buffering replies to print them in sorted batches — it delays a live transcript to fix an
ordering problem the reader can settle for themselves once the times are on the lines; and collapsing
duplicate turns — a reader should see that the review was asked twice, because that was the cost.

## D29 — A turn that works without printing reports that it is working (T19)

**Context:** run `004-ticket-55`, gate 1: the reviewer made twenty tool calls across 51 seconds and emitted
no text, then sent its whole reply in 6.7 s. dev1 spent seven minutes the same way. Nothing was wrong, but
the transcript went silent, and a human reading it cannot tell a working agent from a hung one.

**Decision:** while a turn runs with no text printed, the room writes `· agent <id>: working — <n>s, <k> tool
calls, no text yet` once a minute (`WORK_NOTICE_MS`), and stops the moment the turn prints. It is a notice:
no hop, no dispatch, no effect on the acknowledgement rule. The idle nudge keeps its own trigger and stays
suppressed while a tool runs.

**Rejected:** printing every tool call as a line — the pane already shows them, and the transcript exists to
be read afterwards; and lowering the nudge instead — asking a healthy agent for status spends a turn and
changes nothing about what the reader can see.

**Amendment (#205).** The notice now fires at 120s, then at most once more at 240s (`WORK_NOTICE_MAX`), and
stops when the turn prints: run 008's scorecard and timings show a long turn costing a tick every minute
(`bun src/room-review.ts _run/008-tickets-198-201`, `bun src/timings.ts _run/008-tickets-198-201`).

## D30 — A green check is not re-derived, and a gate has a budget (T20)

**Context:** run `007-ticket-52`, gate 1. Both checkers were dispatched with the same instruction, "verify
every factual claim", while the ticket's ```claims block had already answered its structural claims in a fraction
of a second at Gate 0. The reviewer settled in seconds with a counts line. dev1 spent tens of tool calls and a
long stretch of wall clock — `rg` per symbol, `git log -S` per absent declaration, files read in slices, and a run
of `psql` queries against production to re-derive counts no record covers. Same prompt, same message, an order of
magnitude apart: nothing told either of them the block had settled the claims, and dev1's prompt said a
read-only `select` was "allowed and expected".

**Decision:** every gating template's checker prompt says a green check already settled its claims and is
not to be re-derived, and that a red row is the evidence rather than something to prove again; a gate has
a command budget (about twelve, batched with `rg -e` where one command answers several); the database gets
at most one query, and only when a criterion turns on a stored number. The lead says which claims are
already settled when it dispatches. `test/template-prompts.test.ts` walks `rooms/templates/` and fails
unless every template is either listed as gating (and carries the rules) or listed as exempt with a
reason, so a template added later is covered the day it is created and no prompt can lose the rules by a
careless edit.

**Rejected:** raising `turn_timeout_ms` — it buys more of the same waste; swapping dev1's model — the turns
were spent on real commands, not on reasoning; and deleting the claims block from tickets before dispatch
— the block is the evidence a gate is supposed to start from.

**Superseded in part by D35:** the command budget this entry introduced was removed after run 009.

## D31 — Green means the rows hold, not that every criterion has one (T21)

**Context:** #52's block passed pickup with every row green while criterion 1 asked for a `new: rollup.ts`
declaring `ComboAccum` — a name then exported from `group-stats.ts`, and moved into `rollup.ts` by the
fix this entry describes — and the leaf's second
type was named in neither the criteria nor any record. `claim-check` had no way to see this: it derives
records, and nothing in it reads criteria. `lint` read prose but only for four adjectives, so a criterion
backed by no record produced no output at all. This room's Gate 0 said "both must exit 0 … a non-zero
result means the ticket is not ready", which reads as: green means checked.

**Decision:** coverage is reported, not assumed. `claim-check` AC20 makes `lint` print `UNACCOUNTED` for
every numbered criterion that neither cites `record:<id>` nor states `cannot be recorded`, with a count;
it stays advisory (exit `0`). The skill states the authoring rule — account for every criterion, give a
`new:` name an `absent-symbol` row, give a criterion naming two artefacts two rows — and Gate 0 in the
claims template says green covers the rows that exist, not the criteria, and to report the `UNACCOUNTED`
count before calling the gate passed.

**Rejected:** making coverage a gate — a behavioural criterion can never be a record, so a blocking check
would push authors to write a decorative row or an opt-out phrase under pressure; and widening `run` to
consume criteria — the tool's whole contract is that it derives code facts, and prose parsing is `lint`'s
job alone.

## D32 — A refused ticket is repaired once, by a room, and the choice lives where a test can hold it (#70)

**Context:** #68 made the launcher gate a boot on the ticket's own `claims` block and refuse a ticket whose
records disagree, and #69 added a room that repairs one. Nothing connected them: the human had to read the
refusal, remember `--template ticket-prep --no-claims --any-state`, wait for prep to publish, then run the
launcher again. Two facts made a naive chain unsafe. The default run name for an issue is `ticket-<n>`,
which `formatRunName` produces from the issue number, and `formatRunName` hands back an existing directory
for a name it has seen (its bare-name reuse rule), so whoever asks for that name second gets the first one's
collateral: prep runs first, so a prep
run asking for `ticket-<n>` would leave the resolver's re-run reusing the prep directory. And the launcher
resumes an existing ask, taking the template from its `template:` line (`src/launch-plan.ts`, the `ask` step,
reading it through `templateFromRunFile`), so a second launch that resumed would boot the room recorded
*before* the repair.

**Decision:** the launcher asks one question of `prepFirst()` in `src/launch.ts` — `prep`, `resolver` or
`stop` — and the plan only carries the answer (`src/launch-plan.ts`, `planLaunch`). A refusal runs the prep
room once, under `ticket-<n>-prep`, in its own detached worktree with the gate skipped, and then re-runs the
original command rather than reusing its collateral: the ticket is read again, the template is picked again
from the repaired body, and the preflight runs again in the new worktree. `--prep-ran` marks the pass spent
(a field on the launch, not an environment variable), so a second refusal stops with one message and a
ticket that is still red does not boot a second room.

**Rejected:** looping until green — a room cannot repair a ticket whose ask is broken, and every launch
would spend two rooms over the same body; deciding in `rooms/launch.sh` — nothing executes that script in
the suite (`test/rooms.test.ts` only stats it), so the rule would be the one thing nobody checks; and
resuming the prepared `run.yaml` — it is the file that records the pre-repair template, which is the exact
choice the repair is meant to change.

## D33 — A missing `claim-check` is not a disagreement (#70)

**Context:** `cmdClaims` returned `1` for a row that disagrees *and* for a binary it could not find. With the
chain in place that one code became a decision: the first live dry run of #70 printed `FAIL claims binary —
claim-check is not on PATH` and the launcher answered `would boot ticket-prep first`, which would have spent
a prep room discovering that a tool was not installed.

**Decision:** the preflight exits `2` when it cannot run, `1` only when records disagree, and the launcher
treats `2` as a stop with its own message (`install claim-check or pass --no-claims`).

**Rejected:** treating both as repairable — a room is spent to learn something the first line of output
already said; and skipping the gate when the binary is absent — silence has never been a pass here (D31,
`UNACCOUNTED`), and a launch that quietly stops checking is the failure the gate exists to prevent.

## D34 — The prep run gets its own name, `ticket-<n>-prep` (#70)

**Context:** `nextRunName` reuses a directory whose requested name it has already seen (that reuse rule
lives in `formatRunName`, measured: with `_run/002-ticket-70` present, `run-slug.ts next _run ticket-70`
printed `002-ticket-70`, and `ticket-70-prep` printed `003-ticket-70-prep`). Prep runs first and the resolver
then asks for the default name, so if prep had asked for `ticket-<n>` the *resolver* would inherit prep's
directory and its `template:` line. (The resolver's own directory is removed before prep starts —
`src/launch-plan.ts`'s cleanup step — so the collision is the second asker's, not the first's.)

**Decision:** the prep run asks for `ticket-<n>-prep`, so the two phases read apart in `ls _run/` and the
resolver's re-run gets a fresh `ticket-<n>` of its own, with the template it picked from the repaired body.

**Rejected:** reusing `ticket-<n>` for both — the second phase would overwrite the first's ask and inherit
its template; a timestamp — unreadable history in `ls _run/`, which the ordinals exist to keep.

## D35 — A gate is bounded by its report, not by a step count (#75, run 009)

**Context:** run `009-ticket-59`, gate 1, with D30's budget in force. dev1 reported `Commands: 24` against
the twelve-command ceiling and never wrote the `cannot check — beyond this gate's budget` line; the
reviewer made 24 calls across its two turns, wrote `claims: 5 checked, 5 true, 0 false`, and missed the
material defect — criterion 4 treats `reached_tp1 && !stopped_first` as a second definition of "hit" while
`group-stats.ts:148`, `fragility/route.ts:207` and `getRecommendationStats.ts:257` take "hit" from
`prospectIdsWithHits`. @lead confirmed dev1's finding at `_run/009-ticket-59/room.log` (`15:07:28`) and the
room went on to gate 2, so the cheap pass produced a green on a ticket whose criterion was false. Neither
agent used the escape hatch: a step ceiling in prose is not enforced, and the one gate that obeyed its
spirit returned the wrong answer.

**Decision:** the checkers' prompts carry no step budget — `turn_timeout_ms` is the only limit and it
fires. In its place an output contract both prompts state and `test/template-prompts.test.ts` pins: every
criterion in the ticket's Definition of Done is reported as true, false or cannot check, and a criterion
left out is a hole in the gate. Phase 1 also permits exactly one probe: dev1 may write a scratch file under
an ignored path, delete it before reporting and name it; the reviewer has no write tool, so its probe is an
inline one-liner it quotes. Both carry the command and its output, and neither is ever a heredoc — dev1's
behaviour evidence in run 009 came from such a probe, taken while the prompt said edits were
forbidden. The reviewer's report shape gains a `dod:` line, `<n> of <n>` criteria reported, because the
counts line alone is what let a five-of-fifteen pass read as a green. The prep room gains a seventh rule: a
criterion needs a record that would go red if the
criterion were false, since run 009's criterion 4 was "accounted for" by rows that all passed.

**Rejected:** keeping the ceiling and adding an enforcement check — the honest agent would be the one
punished, as the reviewer was rewarded here for stopping early; a per-claim command dump instead of
completeness — the true claims are the count, and a dump buries the two lines that matter; and leaving the
probe prohibition in place — it was already broken, silently, in the only run that produced evidence.

## D36 — A criterion about the future gets an `after` record (#76)

**Context:** `#59` landed from run 009 with 15 `before` records and none for the landing.
`claim-check run --phase after` therefore printed `no records in phase after, nothing was checked` and
exited `2`, and the merged tree was accepted on the suite the room ran, which proves the repo did not
regress and says nothing about the ticket's criteria. The prep room could have written the missing rows the
whole time: `publish` carries `after` records verbatim and prints `N after row(s) not checked`, and an
all-`after` set is legal (`bin/claim.ts:679`, `:682`). Its prompt said the opposite in effect — "`after` rows
describe what the fix will show and cannot be verified before the fix exists. Leave them."

**Decision:** prep rule 8 and the remit bullet tell the prep agent to write the `after` record a criterion
is missing, with the command that will show it, and to publish it even though nothing can derive it yet.
The "leave them" sentence keeps its first half and gains the exception. `test/template-prompts.test.ts`
pins the new sentence in `PREP_RULES`.

**Rejected:** making a missing `after` record a refusal — a ticket with no `after` rows is legal and its
criteria may all be `before` facts, so the refusal would fire on the wrong table; inventing rows for
criteria that are not about the future — rule 7 already forbids a nearby fact standing in for a criterion.

## D37 — An absence claim is scoped to the tree that could declare the symbol (#77)

**Context:** `absent-symbol` reads every file under `dir`, not only source, because prose that names the
symbol is a place it appears (`bin/claim.ts:94-95`, `:354`, pinned by AC29 after `_system`#13 read a `.md`
as absent). A run's own collateral is such prose. Smoke ticket #77 carried
`{"symbol": "smokeAfterRow", "dir": "."}`: `publish` derived it green from the room's worktree, and the same
row is red in the main checkout, where the run's own `_run/006-ticket-77/` collateral lives — the walk finds the
symbol there, under a path `.gitignore` ignores. The same claim scoped to `src` passes from either checkout. Of
the `absent-symbol` rows in the smoke tickets, the ones scoped to `src`, `src/lib/fastmail` or `fixtures/src` pass
from both, and `#77` was the only `.`.

**Decision:** prep rule 9 tells the prep room to scope an absence claim to the tree that could declare the
symbol — `src`, `scripts`, `tests`, one row per root, because `dir` is a single path — rather than `.`.
The tool keeps its behaviour: an ignored run log does contain the name, so the row was answering the
question it asked. The deeper fix — a walk that skips paths matched by `git check-ignore`, plus never
scanning the records file being read — is `_system`'s ticket, because it changes a decided behaviour and
needs its own AC and a fixture that is a git repo.

**Rejected:** making `absent-symbol` read only `.ts`/`.tsx` — that reverts AC29 and reopens `_system`#13;
refusing `dir: "."` — a whole-repo absence claim is sometimes exactly right, and the cost lands in narrow
dirs; and `git ls-files` as the file list — it would hide a symbol declared in an untracked new file, which
is what a working-tree row must see.

## D38 — The client seam hands over one event union, not six callbacks (#81)

**Context:** the seam narrowed every harness record to the fields a consumer happened to want. Three
separate failures came from that one boundary, each fixed on its own: a nudge that replaced the settle
(`0e48519`), a turn with no text (#49), and a tool call the harness refused, which arrived as an ordinary
`tool_end` while run 008's dev1 burned a Gate 2 turn on it. The fourth instance was already foreseeable,
which is why the fix belongs at the boundary rather than at the fourth symptom.

**Decision:** one discriminated `AgentEvent` union behind a single `subscribe(agentId, fn)`, carrying what
the harness sends for the records the room reads: `isError`, `result` text and `toolCallId` on a tool end;
`stopReason` and `errorMessage` from the completed message; and an absent `durationMs` kept absent, because
the harness documents it as "the tool did not run". The mapping, with what is dropped and why, is in the
module doc above the union. Nothing about what the room prints changes; #82 decides how a failure reads.

**Rejected:** widening the `tool_end` payload only — it fixes the third failure and leaves the fourth to
another seam edit, which is the pattern being paid for; and a `Record<string, unknown>` bag — it compiles
without telling any listener the field exists, so the fake drifts silently again.

**Cost:** every `on(event, …)` site becomes a `subscribe` with a `switch`, and a new harness field is a
compile error in the coordinator, the turn loop, the fake and the tests. That is the point, and it is 27
call sites.

## D39 — A harness failure goes through one funnel, keyed on the failure itself (#82)

**Context:** #81 made the seam carry `isError`, the refusal text, and the provider's `stopReason` /
`errorMessage`; nothing read them. The room's only failure reporter, `reportFailure`, was called exclusively
by the room about its own operations. So run 008's two refused writes were logged as `tool_end write` and
announced as `working — 60s, 0 tool calls, no text yet`.

**Decision:** `reportHarnessFailure` funnels a refused tool end and a provider error into one record: one
telemetry `error`, one `[error]` line in the agent's pane, one `error` record in its log, and one room
notice. Both surfaces, because they have different readers: the pane is for the operator watching, the
notice for the lead, who otherwise learns of a truncation from the agent's own account of it. No halt, and
no chain-status change — run 008's dev1 kept working around the refusals. The de-duplication key is the
failure's identity, the `toolCallId` for a tool and the settled turn for a provider error, so an agent that
truncates twice reports twice; the run-long `(op, agent)` key the room's own operations use would have
printed the first and swallowed the second. A missing `durationMs` now prints `never ran`, not a blank.

**Rejected:** keying on `(op, agent)` for the new funnel too — one line per agent per run, which hides the
recurrence that matters; and notice-only — the operator watching the pane is the one who can stop a room
that is failing in a loop, and the pane was where the failure was already invisible.

**Cost:** more `watchFailure` call sites (no existing message edited), one new notice per harness failure in the
transcript, and a room that can now say "failed" where it used to say nothing.

## D40 — The warm-up's effects take their IO as parameters, and return the row (#90)

**Context:** `warmPlan` decides and was tested; the code that read the worktree's listing, hashed two
lockfiles, removed a tree, attempted `cp -cR` and fell back to `cp -R`, or ran an install, was reachable only
by spawning `warm`, and nothing spawned it. A lockfile name added to `LOCKFILES` was invisible to the probe,
because the probe retyped the list.

**Decision:** one exported `warmUp(dirs, io)` takes six IO operations and a clock, and returns
`{ code, row }`; `cmdWarm` parses `--repo`/`--worktree`, passes the real implementations, writes the row and
returns the code. The row is a value so the elapsed seconds come from an injected clock and a fake can assert
the text exactly. The lockfile is `lockfileFor(io.readdir(worktree))` — `lockfileFor` already filters against
`LOCKFILES` and reports `ambiguous:`, so the copy is deleted rather than exported, and ambiguity keeps its
single owner. `copy` hides the volume trick, so the fake sees one call and not a fallback decision.

**Rejected:** injecting only `copy` and `install`, leaving the probes and the clock in `cmdWarm` — the
listing, the two hashes and the printed duration would stay untested, which is most of what this seam is for.
Exporting `LOCKFILES` and keeping the `existsSync` filter — the filter loop survives, and a caller has to
remember to use the export. Asserting the row by regex on real output — a real clock makes the seconds
nondeterministic, so the test would prove the format and not the branch.

**Cost:** `cmdWarm` is no longer testable end to end without a directory, the fake answers seven methods, and
the IO test is longer than the decision test it sits beside.

## D41 — A run directory whose room has not finished is refused, and the override is the human's (#80)

**Context:** `nextRunName` reuses a directory whose name it has already seen, by design (D34's context). Nothing
checked whether the room that wrote that directory was done, so a second launch into it interleaved two chains
in `messages.jsonl` and `telemetry.jsonl`, had the last writer win `state.json`, and dropped the first room's
`paneId`s, because `reconcileState` carries only `sessionFile` forward. `state.json` is the only record a
launch can read: `shutdown` marks every agent `exited` and persists, a boot starts every agent at `starting`,
and no field is refreshed while a room waits — so a live idle room and a room killed with `kill -9` look
alike apart from a stalled `lastActivityAt`.

**Decision:** `liveRoom` reads that directory's own `state.json` and calls it live when any agent's status is
not `exited`, naming those agents. The plan's first step is that check, before `ask` creates the directory and
`prepare` rewrites the config inside it; a live directory refuses with the directory and the agents in the
reason, and `--reuse-live` drops the step. No lock file, no heartbeat, no process probe: the state a room
already writes is the signal, and the human who knows the room is gone is the escape.

**Rejected:** a lock file written on boot — a `kill -9` leaves it too, so it needs the same override and adds a
file to explain; `kill -0` on the persisted agent pid — that pid is the `pi` child, not the room, and an
orphan outlives the parent it was started by; a heartbeat timer in the room — correct, but it changes every
room's write path and the window this ticket closes does not need it; refusing only on room `status: "active"`
— a live room between turns reads `idle`, which is exactly the window in which a second launch boots unnoticed.

**Cost:** a killed room blocks until a human passes `--reuse-live`, and that flag is a foot-gun: it shares the
directory with a room that may still be writing. A room whose agents all exited but whose process lives is not
refused, which reads as finished.

**Measured, not assumed:** `liveRoom` and the refusal were exercised on a fabricated directory carrying
`lead idle, dev1 busy`: the launch printed the refusal, wrote nothing into the directory and exited `1`; with
`--reuse-live` it ran the same dry run to exit `0`. A directory whose agents are all `exited` (a copy of a
finished run's state) passed without the flag.

## D42 — What a turn means lives in one module, not in both clients (#88)

**Context:** the fake re-derived the steer rule, the settle timeout and its wording, and the child-exited
wording, and `test/client-parity.test.ts` existed to notice when the copies drifted. They had already drifted
once: at `0e48519^` the fake carried the steer guard while the real client replaced `pendingSettle` on every
prompt. And a fourth semantic was not a copy but a live divergence: a turn that settled before anyone asked
returned `{ aborted, lastText, ...verdict }` through the real client and `{ aborted, lastText }` through the
fake, so `stopReason` and `errorMessage` vanished on one side with no test comparing it.

**Decision:** `src/seams/turn.ts` holds `steersInFlight`, `awaitSettle`, `childExitedMessage` and
`settledResult`; both clients call them. The fake keeps its script, its recorder and its timing. Both clients
also keep the last settle's record (`lastAborted`, `stopReason`, `errorMessage`) and answer a later
`waitForSettled` from it, which is what makes the divergence go away rather than get a second implementation.
The budget and the wording are one function because a caller that shares one and not the other is the bug.

**Rejected:** leaving the parity test as the only guard — it notices the copies disagree, not that both are
wrong, and it did neither for the early return nobody compared; a base class or shared `waitForSettled` — the
real client's version also aborts the turn on timeout, and that is a fact about the harness, not about a turn.

**Cost:** one more module in the seam, and the fake inherits the real client's per-turn reset rules
(`lastAborted`, verdict cleared on a new prompt) it previously did not need.

## D43 — A failure's severity is a table, and the de-duplication key stays a parameter (#85)

**Context:** `reportFailure` decided loudness by comparing its `op` argument to the literal `pane inbox read`,
and defaulted the de-duplication key to `${op}:${agentId}`. Sixteen call sites typed that name by hand, four
through `watchFailure` and two calling `reportFailure` directly — and the two direct ones are the names the
comparison exists for. #82 had already given `reportFailure` a `key` and a `message` parameter, so the harness
funnel keys on the failure's identity (`tool_failed:<agent>:<callId>`), because an agent that truncates twice
is two facts.

**Decision:** `FailureOp` is a closed union of the six names, `FAILURE_LEVEL: Record<FailureOp, "warn" | "error">`
says how loud each is, and both `watchFailure` and `reportFailure` take the union. Severity is a table lookup.
`key` and `message` stay parameters with their defaults, so closing the set does not touch de-duplication. A
test asserts every name in the table is the first argument of a call, because a table entry nobody uses is a
rename that silently became a second key.

**Rejected:** one supervisor object per agent, registering writes — a bigger shape for the same guarantee, and
the table already makes a typo a compile error; folding the de-duplication key into the op — that would re-merge
the funnel's two records per call into one per run, which is what #82 removed; a `switch` in `reportFailure` —
the same comparison with more syntax, and no place to see all six names at once.

**Cost:** a name added to the union now fails the build until it has a level, which is the point but makes the
table the place two thoughts meet; and the dead-key test reads `src/coordinator.ts` as text, so it fails loudly
when the file is restructured even when the code is right.

## D45 — The room checks bounded measurement prose before spending a ticket run

**Context:** `test/doc-pointers.test.ts` checked selected measurement phrases only in room prompts. It did not read ticket bodies. The ticket preflight ran claim-check's `before` records and advisory `lint`, neither of which examines arbitrary problem prose; both can be green while a copied measurement or locator is stale. A misdiagnosed prose violation would otherwise enter the existing `claimsStatus === 1` prep path, spending a room intended to repair record disagreements.

**Decision:** `src/prose-measurements.ts` owns one bounded Markdown check, shared by maintained-doc tests, the local draft command and ticket preflight. A definite matching prose violation has its own preflight result and stops before claim-check and before either room boots; it is not repaired by prep. Record disagreement and missing-checker results keep their existing routing. `--no-claims` remains an explicit bypass. The help text documents covered inputs and bypasses; direct issue edits and free-form prose remain outside automated coverage.

**Rejected:** treating a green claims block or an empty lint report as proof of the ticket body; neither reads all prose or validates a query's intended meaning. Banning every number would also reject requirements, identifiers and regression expectations. This matcher intentionally recognizes known forms only; an unmatched false statement still requires review.

## D44 — Agent fields are named once, and each consumer must consume it (#89)

**Context:** an agent field was named in three places — the accepted-key set, the parser's assignments, and the
run snapshot's loop — and two of them lost a field silently when it was missed. Both were executed with a probe
field on a throwaway checkout: in the key set but not the snapshot loop, the snapshot dropped it and a reload
read `undefined`; in the key set but not the parser's assignments, the value was `undefined` with no error. The
third way to be wrong is loud (`config.agents[0]: unknown key`), which is why a fixture-only test proves nothing
here. #74 was a *room* setting, not an agent field, so it is not the precedent this change rests on.

**Decision:** `AGENT_FIELDS` in `src/config.ts` is the one list; `AGENT_KEYS` is derived from it, and
`agentForSnapshot` iterates it, keeping `system_prompt` and `system_prompt_file` explicit above the loop because
the snapshot must record the copied prompt path rather than the template's absolute one. The parser runs a map
whose values are the assignments (`AGENT_FIELD_ASSIGNED`), each entry carrying its own cast, so a field added to
`AgentSpec` fails the build until it has one and there is no separate assignment step to forget.

**Rejected:** a `Record<field, true>` as the parser guard — it compiles an entry that assigns nothing, which is
exactly the silent path, and that was the first shape tried here before the assigner map replaced it; a generic
assignment over the list with `(agent as Record<string, unknown>)[key] = obj[key]` — it folds the per-field casts
(`thinking as ThinkingLevel`) into one cast and stops the field's type from being checked where it is written.

**Cost:** the parser's assignments now read `obj` a second time, after the validation block that already
extracted them into locals; and the snapshot loop carries a two-name skip that a reader has to notice is
deliberate.

## D46 — A turn with no report in it is a notice, and cannot be signed off (#94)

**Context.** A live run had a specialist reply with the literal text `@lead`; under `dispatch_scope: lead`
every non-lead reply is handed upward, so that mention reached the lead as a report and the lead answered
`DONE`. Two guards existed and neither fired: the acknowledgement notice tests `trim() !== ""`, and `@lead` is
not empty, and nothing at all read the reply for content before routing it. `reportUp` is unconditional by
design (a report that forgets `@lead` must not leave the chain silent, #68), so the defect was in what counted as
a report, not in where it went.

**Decision.** `isMentionOnly` in `src/router.ts` decides from the text alone, beside `resolveMentions`, which
already owns the mention grammar the router validated. It strips every `@handle` token, then whitespace,
punctuation and symbols: nothing left means the turn carried no report. A silent reply (empty or mentions only)
appends one `no report from <handle>` notice, dispatches nobody, and records the agent in
`ChainState.unreportedAgentIds`; a reply with any remaining word clears that record. A chain that runs out of
turns with someone still unreported halts through `haltUnreported` instead of completing, in the wave loop and
in `wrapUp`, and a wave's `DONE` is honoured only when the whole wave has been routed, so a lead that signs off
before its peer's turn settles cannot sign off that peer.

**Rejected:** judging the prose (truth is not checkable here, and the ticket's limit says so); counting words or
characters (a one-line report is a report, and a threshold punishes brevity); holding the lead's `DONE` inside
the wave loop (tried first, and removed: a silent reply dispatches nobody, so the loop simply ends with the agent
still unreported and the check at completion already catches it, while a hold inside the loop can bounce a `DONE`
the lead meant and leave the wave running); suppressing the ack notice only (it fixes the duplicate line and
leaves the sign-off reachable); and reporting a signed-off chain as complete with an advisory notice (the status
is what a reader and a test both act on).

**Cost.** The predicate is structural: `@lead` followed by one wrong word passes, `@lead (done)` passes, and a
turn that names an agent and then says nothing real is indistinguishable from a real one-word report. A room
that expects a specialist to acknowledge and continue in one turn now sees that turn's ack notice replaced by
the `no report from` notice, which is one line instead of two by design. A wave no longer stops at the lead's
`DONE`: every peer's turn in that wave is routed first, so one extra routing step happens after a sign-off that
used to end the chain immediately. An empty specialist reply is now a halt as well, where it used to be handed
upward like any other string; that is the ticket's scope (`the trimmed reply is empty, or every word in it is an
agent mention`), not a side effect. And a chain that would previously have completed quietly now halts with a
notice naming who did not report, which is visible work for the supervisor where there was none.

---

D47 to D51 define the live room: a session the human directs from the terminal, with no lead agent and no
fixed ask. Every one of them is opt-in — with the new keys absent the room behaves exactly as it does
otherwise — and D51 makes that the condition of landing them.

## D47 — A human line joins the turn already in flight, and no longer resets the hop counter

**Context.** The input path was built for ticketed runs. `Coordinator.submit` chains onto `submitQueue` and
`src/index.ts` awaits it inside the readline loop, so a line typed while a chain runs is buffered and
dispatched only when the whole chain settles; the queue notice exists because a pasted line once waited and
then spoke as an instruction nobody remembered writing (T18). For a fixed ask that is correct. For a room the
human directs, it means the room cannot be directed: a long debate is that many hops of silence from the only
participant who can stop it.

**Decision.** Supervisor input from the room's own terminal can enter the wave already running, by two paths.
While an agent is mid-turn the text is delivered with `streamingBehavior: "steer"` — the same RPC path the idle
nudge already uses (`settleWithNudge` in `src/turn-loop.ts`), so it lands at that agent's next tool boundary,
costs no hop, and leaves the settle the room is waiting on intact. When a chain is running but no turn is in
flight, `runChain` drains the supervisor queue before it builds the next wave and merges those lines into
`pending`, which the loop already rebuilds every iteration. Pane input keeps the old path and the old notice: a
line typed into an agent's pane addresses one agent and cannot join a wave that has already chosen its speakers.
The hop counter stops resetting per human line; it belongs to the chain, and a chain now spans several turns of
the conversation. The whole path is opt-in: `interject: on` in a room's file, and a room without that key keeps
the queue it has always had, hop reset included.

**Rejected:** interjecting every input channel (a pane line is addressed to one agent, and
`test/coordinator.test.ts` pins both the queueing and the notice that distinguishes a queued line from an
ignored one); a plain `prompt` while a turn is in flight (it replaces that turn's settle, so the room loses the
reply it was waiting for); aborting the in-flight turn to take the floor (an aborted turn halts the chain, and
nothing resumes it); making interjection unconditional (a ticketed room's typed lines would change behaviour for
a room that never asked for it, which is the compatibility D51 forbids); and keeping `hopCount = 0` per
supervisor submit (with interjection, a debate plus one word from the human would run its hops again,
indefinitely).

**Cost.** `max_hops` now bounds a conversation rather than a chain, so it can no longer be estimated from the
size of the ask; D49's counter is the one that means what a reader expects. A steered line can arrive after the
agent has decided what to say, because the delivery point is a tool boundary and an agent inside one long
generation sees nothing until it stops — "live" means "at the next boundary". And a second counter now exists
alongside the hop count, which was the only one the room had.

**Amendment (#100, this commit).** The mechanism exists: `interject: on` in a room file, read by
`Coordinator.interjectsIntoRunningChain` and delivered by `TurnLoop.interject`. What building it settled: the
CLI had to stop reading its input with `for await`, because awaiting each submit held the next line back until
the chain it was typed into had already ended — the delivery is event-driven now, and the queue notice still
describes the rooms that do not set the key. A steer goes to every agent whose turn is in flight, not to one
chosen target, because a wave can have several; and a line that arrives between waves waits for the next one
rather than starting its own. The key is written into a resolved config only when it is set, so no golden moved.

**Amendment (#118, this commit).** A line typed mid-wave that named an agent with no turn in flight was
recorded and dispatched to nobody: `interject()` steered the turns in flight and returned, so the mention list
it had resolved was dropped, and the transcript could not tell that apart from a line that was answered. The
mentions the steer did not reach now wait for the next wave, and an agent already in flight is not queued twice
— it has the steer, and one agent gets one turn at a time. Two consequences the earlier text did not state:
the wave loop turns for a queued line even when no reply opened a wave head, and a queued dispatch is a real
turn, so it costs the hop a dispatch costs, while the steer still costs none. A queued line the chain ends
before dispatching is announced once, quoting the words that went nowhere, because the transcript keeps no
other copy of them — `dropQueuedInput` in `src/turn-loop.ts` is that one place, called from `runChain`'s
`finally`.

**Amendment (#134, 2026-12-07).** A line typed mid-wave that named an agent with no turn in flight waited for
the next wave head (#118), so the agent the human named sat idle for the whole of a wave it had nothing to do
with — the case the room's own prompts invite, "@dev2 check what @dev1 just did" typed while dev1 still works.
`TurnLoop.interject` now dispatches those mentions immediately: it starts the turn itself, because the loop is
awaiting the wave it is already running and nothing else can, and records it in `midWaveTurns` for the loop to
settle and route through `routeReply`, so a `DONE` and the unreported-report rule are honoured in one place and
a mention in that reply earns a wave. Two consequences the queue did not have. The turn is a dispatch, so it
costs a hop and a ceiling turn, and it is **cut by the budget a wave is cut by**: `budget()` is the one rule
both paths ask, and a line that does not fit is queued, so refusing to dispatch is announced by the notice that
already existed. And `runChain`'s `finally` awaits `midWaveTurns` before it reports done, because a turn the
chain started that is still writing when the chain returns is a write arriving after the room said the run was
over.

**Rejected:** keeping the queue and draining it first at the next wave head (that is the bug — the named agent
is idle for a whole wave, and the room already knows who was asked for); treating the mid-wave mentions as a
*second* submit, so they run in their own chain (the hop counter and the ceiling would be per chain again, D47's
whole point, and `@dev1 keep going, @dev2 look` would become two conversations); dispatching without asking the
budget (a typed line would be a way around a limit the human set — a wave is cut, so a line must be too); and
letting the turn settle outside the loop, route nothing and record itself (the reply would show in the
transcript with no `DONE` seen and no report owed, and `runTurn` already appends it, so recording it again
wrote it twice).

**Cost.** The loop now has a second source of turns in flight, so a mid-wave line can put more than one agent in
`active` at a time and the room's wording for "one turn per agent" is enforced by `active`, not by the wave.
A refused line still waits for a wave head that may never come, which is the old notice's job and unchanged.

**Amendment (#134, second pass).** `src/index.ts` does not await `interject`, and `interject` yields before it
dispatches. A wave that settles a `DONE` in one of those yields finishes the chain, and a dispatch after that
is a turn nothing awaits and nothing routes, on a chain that has already reported done. The guarantee is now
**"once `finish` begins, no dispatch"**, not "a release before the `interject` call always prevents one": a
line that arrived while the room was live is honoured or announced, and never silently dropped. Three things
hold it. `finish` clears `currentChain` before its first await, so a yielded line can see the chain is over.
`interject` re-checks `currentChain` synchronously, immediately before the dispatch loop, and a line that fails
the check is announced with the drop notice (one `lineNotDispatched` wording, shared with `dropQueuedInput`).
And the settled mid-wave batch syncs its replies as context for the agents it did not address, as a wave does —
without that, a mid-wave agent's reply was the one path in the room whose words nobody else heard.

**Rejected:** waiting on an in-flight `interject` from `runChain`'s `finally` (a `takingIn` counter, tried and
removed: with the synchronous re-check in place it changed no outcome in any test or probe, so it was a second
mechanism guarding a window the first one already closed); asserting that a release before the `interject` call
always prevents a dispatch (not a property the room has — a line legitimately in flight when the wave settles
has already been accepted, and queueing then announcing is what the room promises for it, which is why the
older expectation of zero prompts was wrong).

**Test seam.** `test/turn-loop.test.ts`'s harness can delay a supervisor line's append (`appendDelayMs`). A
real append is I/O and takes time, but the fake settles fast enough that without the delay the window is never
reachable in a test — so a case that does not delay it passes whichever way the fix is written.

**A mid-wave dispatch that rejects is `null`, not an unhandled rejection.** `runTurn` notifies the chain state
before its own `try`, so a state-write failure rejects `dispatch` with no notice ever appended. On the wave path
`Promise.all` propagates that; on the mid-wave path `interject` is called fire-and-forget from `src/index.ts`, so
propagating it would be an unhandled rejection. The promise handed to the loop is therefore `.catch(() => null)`
— the same verdict a turn that never reported carries — and the chain halts rather than claiming a report. The
accepted cost: on that path the room says nothing about the failed write, because the write is what failed.
`test/turn-loop.test.ts` pins the verdict and the absence of a stray report (a one-shot `onChainState` throw at
the mid-wave dispatch); the notice is not asserted, because there may be nowhere to write it.

## D48 — The room can run without a lead, and only the human's `DONE` closes it

**Context.** `lead` was a required field and the human's role was to watch. The lead owned every termination
rule: it self-certified `DONE` (D2), it was the only target of a startup task, and `wrapUp` sent it the finish-up
nudge. A room whose human decomposes the work has no agent above the others, so each of those rules pointed at
a participant that does not exist.

**Decision.** `lead` becomes optional. With a lead, every rule above is unchanged, and the field is validated as
strictly as before when it is present — a malformed lead is still a load error, not a room that quietly lost its
lead. Omitting the field is the whole switch, and a room that omits it while also setting `task:` is refused at
load, because a boot directive addresses the lead and accepting it there would drop the ask. Without one: nothing is
dispatched at boot, `wrapUp` and the `DONE` scan have no target and are skipped, and `DONE` typed by the human
closes the room — after the wave in flight settles, so nothing in progress is discarded — printing the run's
turns and spend and writing the terminal state. `ack_scope` gains `off`, because with no lead above the agents
every direct message is the human's and an acknowledgement line per assignment is noise in a conversation. An
unaddressed message still briefs every agent and starts nobody (D6); its notice is reworded to read as a brief
rather than as a message that addressed nobody. No idle timeout exists and none is added: the room does not end
itself on silence, at D49's ceiling, on an agent failure, or on a crash.

**The lead is a role, not an agent.** In a room without one, "the lead" in the prompts is the person at the
terminal, and the deference rule is written as a role rather than a handle: direction comes from the lead, a
peer's message is a hand-off or a challenge, and a round ends when the lead says the question is settled. For
that to be actionable a dispatched message has to say who said it, since the same sentence from the boss and
from a peer currently arrives as an identical string: the text is handed over labelled `lead (12:04:31): …` or
`alex (12:04:31): …`, the shape `mergeReplies` already uses for a merged prompt, with no `@` in it because a
mention in a label would dispatch the agent it names.

**Rejected:** a lead agent whose only job is relaying the human (a hop and a model call to say what the human
already typed, and it re-introduces the participant the change removes); keeping `DONE` an agent's line in a
leadless room (an agent declaring the room finished is the self-certification D2 already restricts, now with no
lead to restrict it); closing on stdin EOF or an idle timer (a room is a workspace, not a command — a human who
walks away should find it as they left it); an `ack_scope: off` that also silences the peer rule (peers still
owe each other a line when one hands work over, and that is what makes a debate readable); and expressing the
deference rule through `dispatch_scope: lead` (it stops an agent's mention of a peer from starting anything, so
it removes the debate rather than ordering it, while looking like the stricter setting).

**Cost.** Two termination paths, both tested: the lead's `DONE` and the human's. `leadAgentId` in `src/store.ts`
and the `@lead` resolution in `src/router.ts` become absent-able, so a leadless room has no `@lead` token at all
and typing it is an unknown handle. `buildLeadPrompt` in `src/prompts.ts` is gated on the lead's presence, so the
prompt layer has two shapes. The role change then forces two prose fixes that are not optional:
`buildSocialContract` has the lead addressing an agent directly, which in a leadless room names nobody, and
`buildDonePrompt` announces a definition of done of `(none specified)` to every agent in a room that has none.
And the human is the only authority on completion, so a run that ends without `DONE` carries no record of why it
ended — the transcript is the record.

**Amendment (#98, this commit).** The mechanism exists now, so the paragraph above D47 describes it
wrongly for this entry: D48 is code. What building it added to the decision: `leadIdOrNull` in
`src/config.ts` is the one accessor, so every dispatch decision that read `config.lead.id` reads it
instead; a room that omits `lead` **and** sets `task:` is refused at load, and a room with neither a
lead nor an agent is refused, because both would be accepted and then do nothing; `ack_scope: off`
removes the acknowledgement from the social contract as well as from the turn loop, since a contract
that states a rule the room does not enforce is worse than silence; the notice for a message that
addresses nobody was leadless-worded at the time and has since been removed altogether (D60); and
`leadAgentId` in `src/store.ts` is `string | null`. The `readonly` half of the cost is now measured:
`isDone` needs no separate null guard, because comparing an agent's id to a null lead already answers.

## D49 — An unattended bounce is capped by turns since the human last spoke

**Context.** With the lead gone, the hop cap and the lead's `DONE` were the brakes, and D47 removed the second's
precondition. Two agents that keep naming each other run until something stops them, and the human who set them
going may be reading the transcript rather than watching the room.

**Decision.** A room counts dispatched turns since the supervisor's last message, with the value owned by one
constant in `src/config.ts` and set per room. It is opt-in: a room that sets no ceiling has none, which is every
room today. The count only means something a second time while D47's interjection is on — with a human line
still resetting the chain, the hop cap already bounds an unattended run, and the two would measure the same
thing. At the head of the next pending wave, once the count has reached or exceeded the configured value,
the coordinator dispatches nothing in that wave and appends one notice carrying the count. It leaves the room
open: the agents keep their sessions, the transcript keeps growing, and the human's next line resets the count
and the debate continues with its context intact. It is not a chain halt and not a wrap-up: nothing is asked of
the agents and no concluding turn is bought.

**Rejected:** a spend ceiling (a provider may report no cost at all, and `unknown` cannot be compared to a
limit); a wall-clock ceiling (a turn may legitimately take minutes, so time measures the provider, not the room);
reusing `max_hops` (it counts a chain, and D47 made a chain span the human's turns); and halting as `wrap_up`
does (that buys one concluding turn per agent to say what the room already knows, with a human sitting there).

**Cost.** The suggested value is a guess about how long a useful debate lasts, so a room that needs a longer one
must raise it, and a productive bounce stops and waits. The count is per room, not per agent, so a room with more
agents spends it faster. A room at the ceiling is silent rather than finished, which reads as idle to a human
who did not read the notice.

**Amendment (#101, this commit).** The mechanism exists, and building it settled three things. The counter is
a declared field on the turn loop, reset in `append` for a supervisor message rather than in `submit`, because
a line can arrive through `interject` without ever starting a chain — and a boot task must not reset it, since
its author is the room. The ceiling is checked before the hop cap at the same refusal point, so the two cannot
both report. And the notice's phrase (`turns since you last spoke`) is part of the contract: a case has to be
able to say the ceiling was reached, and a room's other notices are free prose. What the decision did not
settle and the ticket had to: the round line that names the last speaker and the turn count is printed by the
coordinator, which is where the spend figures already live, so the line and the cost read as one event.

**Amendment (#105).** The ceiling is exact: the value bounds dispatched turns, so a wave that does not fit in
what is left of it is cut, and the agents that do not fit are dropped without being dispatched. The first
implementation checked at the wave head and let a queued wave finish, so a room set to stop after a given
number of turns dispatched more and then reported the larger number in the same notice — a setting that
disagrees with its own report, in front of the human it exists to protect. The decision set the number; this is
what was built to honour it.

## D50 — A debate ends on a reply that addresses nobody, and that is a prompt rule

**Context.** Termination here is mechanical: a reply that mentions no agent ends the chain, which is what makes
"the specialist answered, the work is done" work (D6). A debate produces the opposite hazard. Every reply names
the other agent, so the room never sees a reply that addresses nobody — until one of them writes the conclusion
and forgets a handle, which closes the debate with the decision unstated and looks like success.

**Decision.** The rule is carried in the agents' prompt, not in the router: during a debate every reply addresses
the other agent, even to disagree, and the agent that concludes states the decision plainly and addresses
nobody. That last reply ends the bounce. Nothing verifies it beyond the mention grammar the router already owns.
The room prints the bounce's close immediately before the spend block, naming the last speaker and the turn
count, so a bounce that stopped early and one that stopped right are distinguishable without the transcript.

**Rejected:** a `DECISION:` sentinel of the kind `DONE` is (a second machine token for a judgement only the
participants can make, and D2 records what self-certification already costs); parsing the conclusion for a
verdict (nothing in the room can tell a decided question from a well-phrased one); and requiring the human to
close every bounce by hand (that is the prompting the room exists to remove).

**Cost.** A forgotten handle ends a debate that has not finished, and it looks like success. The stop is the
agents' own claim: the room knows only that the last reply addressed nobody, so a fluent wrong conclusion passes
as a finished one. That is acceptable only because the human is watching live and can type that it is not
decided — an unattended room has no brake but D49's count, which counts turns rather than judging them.

**Amendment (#101, this commit).** The print is built, as the decision says: one line naming the last speaker
and the turns it took, immediately before the spend block. The rule itself — every reply addressing the other
agent until the decision is reached — is still prompt text, and lands with the template that carries it (#102),
because it belongs to a room's brief and not to the loop.

## D51 — New behaviour is opt-in, and the compatibility surface is checked rather than promised

**Context.** The live room adds four things a room does not have: interjected input (D47), a leadless room
(D48), a human `DONE` (D48) and an unattended ceiling (D49). Each of them changes what a typed line does, who
may end a run, or when the room stops — the parts of a room that existing collateral, existing templates and
seven months of documented behaviour already assume. The cheap way to land them is to change the shared path
and fix what breaks; that is also how a ticketed room silently acquires a second meaning for "the human typed
mid-chain".

**Decision.** Every new behaviour is reached by configuration and every switch defaults to the behaviour in the
code today: `interject` and `unattended_turns` are optional keys, `ack_scope: off` is a new value of an existing
enumeration, and a leadless room is the absence of `lead` rather than a mode flag, because a mode flag beside an
optional field gives a room two ways to say the same thing and leaves the loader to reconcile them. No existing
default changes, and no existing template is edited: the live room's behaviour is a new template. The
compatibility surface is then checked, not asserted: every shipped template's resolved configuration is compared
against a checked-in copy, and every committed snapshot pair replays through the loader, because those
files were written by the old code and a parser that quietly accepts less than the old writer produced is the
failure this rule exists to catch. A ticket that has to rewrite a passing test is a ticket that moved existing
behaviour, and it says so in its own description instead of doing it quietly.

**Rejected:** a schema or version field on the room file (a second thing to keep consistent for every room, to
buy what absence of a key already expresses); a migration pass over old templates and run snapshots (it edits
files that are working to make a parser change safe, and the snapshots in particular are historical evidence);
relying on the test suite alone to notice a change (the suite asserts behaviour it already knows, so an unchanged
room whose config resolves differently can still be green); and one `mode: live` enumeration (see above).

**Cost.** The configuration surface grows by optional keys rather than staying flat, so a reader of a template
has to know what an absent key means — the entries above say so, and the alternative is a schema that documents
nothing. Two behaviours now live behind a switch that the code path reads, so every new branch is reachable in
tests only by constructing the room that asks for it, which is more test setup than a single-path change would
need. And the golden copies are maintained files: they rebaseline only when a room's configuration is meant to
change, and a rebaseline that comes with no explanation is the same defect the check exists to catch.

## D52 — A room's agents run under a config of the room's own, not the operator's

**Context.** Each agent is spawned as a `pi` child, and `pi` reads the operator's config directory: extensions
included. The first live run of the roundtable room recorded two `tool bash failed` notices that came from an
extension on one machine — it classifies a turn as a question when the human's line ends in `?` and refuses
mutating tools — so the clerk could not investigate on exactly the turns it was asked a question. Nothing in the
room's template or prompts produced that; it was the host's harness arriving through the spawn.

**Decision.** The spawn passes `PI_CODING_AGENT_DIR=<room_dir>/agents/pi-config/`, a directory this repo writes
before the first agent starts: an empty `settings.json`, plus `auth.json`, `models.json` and `models-store.json`
symlinked from the operator's config so the room still authenticates and still knows its model catalogue.
Extensions, packages and skills are absent by construction.

**Rejected.** `--no-extensions` alone: measured on a real spawn, it did not disable a settings-configured
extension — the same prompt was refused with the same message. Copying the operator's whole config directory and
filtering one key: it would silently inherit the next thing the operator configures. Copying credentials rather
than linking them: a room directory is gitignored scratch that outlives nothing, and a stale token in it would
present as a room that cannot authenticate.

**Cost.** A room no longer inherits anything the operator configures for their own work — including tools they
may expect every agent to have, which now has to be stated in the template. The symlinks make the room depend on
the operator's config directory existing; on a machine with no `auth.json` the room still boots and fails at the
provider, which is the honest failure but a later one than a missing binary.

## D53 — The human types in a pane of their own, and the transcript is output only

**Context.** The room pane is one terminal: it prints the transcript and reads the human's keystrokes. That meant
the human typed inside the thing they were reading, the terminal echoed it, and the room printed the same line
again as `[supervisor] …` — two renderings of one message, and a transcript that could not be read while writing
(#108).

**Decision.** The pane keeps the transcript and nothing else. A strip at the bottom of the chat region takes the
typed line, forwards it with `herdr pane run` into the room pane's stdin — the path a keystroke already took — and
echo is turned off in the room pane, restored on every exit path. What happened to a line (queued behind a run,
joined the wave) reaches the strip as a note the coordinator writes and the strip tails, so it is state read from
the room, not a guess from a pause.

**Rejected.** Leaving typing where it was and accepting the double render: it is the complaint, not a workaround
for it. A fifo or a socket between the two panes: `herdr pane run` is text plus Enter in one measured call, and an
in-process reader keeps one owner of the queue-versus-join decision. Inferring delivery status from how long the
transcript takes to change: it reads a slow provider as a refusal. And a full-screen TUI in the room pane: the
agents' panes are separate terminals, so the room is already a layout, not a frame buffer.

**Cost.** One more pane, and `INPUT_ROWS` rows of transcript. The relay is a shell loop, so its line editing is
the shell's (`read -e`) rather than a richer editor, and history dies with the pane. `stty -echo` is a terminal
state the process must give back — a crash that skips the restore leaves that pane silent, which is why the
restore is registered on exit rather than at the end of a happy path.

**Amendment (#109).** The strip can die under a live room, and nothing watched it. It is now polled while the
room runs; when the pane is gone the room turns echo back on, says so once, and reading resumes from the
transcript's own stdin — the room that existed before the strip. Failing the boot was rejected here: a room
mid-conversation is worth keeping, and the pre-strip path is a working one. A strip that cannot be *opened* is
still fatal, because then there is nothing to fall back to and echo is already off.

**Amendment (#112).** The strip was opened as a split that kept no focus, while the room pane kept it and echo
was off there — so the human's keystrokes landed in the one pane that prints nothing. The strip is now the only
split that takes focus, and `test/herdr-pane-layout.test.ts` asserts both halves: the strip omits `--no-focus` and
an agent pane still passes it.

**Amendment (#138).** The #109 watch asked whether the strip's *pane* still existed, and room `018-tickets` ended
as the shape that cannot see: the strip process was gone, its pane was still in the tab, and `room.log` had no
line — the pane's shell took the typing and the room sat idle. The watch now asks a second question, and the
signal is `herdr pane process-info --pane <id>`: the pane's `foreground_processes[].argv`, matched against the
strip path the room itself generated into `input.sh`, as an exact argv element rather than a substring (`argv[0]`
is the interpreter; a `.bak` beside the strip must not pass). Measured, not assumed: a live pane reports
`["-zsh"]` or whatever it runs, a pane the room's strip holds reports
`["…/bun.exe", "…/src/input-strip.ts", "--room", …, "--status", …]`, and a reaped id answers `pane_not_found` on
stderr with exit 1. So a pane that is merely present cannot fake liveness, which is the property the old check
lacked.

The seam answers three ways, and the third is the point: `true` the marker is a foreground process; `false` when
herdr answered with at least one foreground process and none matched, **or** with `error.code === "pane_not_found"`
— definitive, because `stripAlive` is only asked once `hasPane` said yes, so that answer means the pane was reaped
between the two calls, the #109 shape one tick late; `null` for any other error, a non-JSON body, or an empty
process list. The body is parsed before the status is believed and `pane_not_found` is checked first, because herdr
writes the same error response to stdout with a zero exit as to stderr with a non-zero one — reading the exit status
alone filed a reaped pane as "could not ask". Only `false` feeds the one fallback. A timeout, another non-zero, an unparseable body or an empty
process list is "no news": echoing death there would restore echo and silence a *live* strip, which is the bug
wearing the fix's face. The method is optional on the seam, so a manager that cannot answer keeps exactly today's
pane-only watch.

**Rejected:** a heartbeat file the strip stamps, read by the coordinator (it turns "dead" into a staleness
threshold, and choosing a constant is the same temptation as stretching the watch interval to hide flapping); a
`read -e`-style shell check inside the pane (which is the shell belonging to the pane, not the process the room
started); folding the question into `hasPane` as a tri-state (that method answers the pane-gone case for every
caller, and changing its meaning would rewrite the #109 path for all of them); and treating any error from herdr
as death (a single wedged CLI call would then take the human's input away while the strip was working).

**Cost.** One more `herdr` call per watch tick, on a 2s interval, next to the layout question that was already
there. The signal is presence, not liveness: a strip that is running but wedged reads as alive, and detecting that
— by restart, timeout or output probe — is a different ticket.


## D54 — A provider that cut the stream is asked once more, and a dead turn is ended by an opt-in bound

**Context.** A live room lost turns to its providers, not to its work: three seats reported a transport
failure in one session, and each of those turns was recorded as empty. An empty turn is the room's
strongest statement — the chain cannot be signed off on a turn with no report in it — and it was being
made about a turn that never got to speak. The stall shape had no rule at all: a turn that sent nothing
printed liveness notices while the human decided whether the room was broken, up to the room's
`turn_timeout_ms`, which a room like `repo-dev` sets to the runtime of its own test gate.

**Decision.** Two rules, both at the turn seam.

- A settle that carries `errorMessage` is retried once, with the same message to the same agent, and the
  retry's result is what routes. A second failure is not asked a third time: it is recorded as an empty
  turn, exactly as before.
- A room may set `stall_timeout_ms`. A turn that sends no event for that long is ended with one notice and
  reads as a turn with no report. The bound is on silence, not on wall clock, and an open tool call keeps it
  away: a long command is work, and ending it would be the bound firing on a healthy turn. Absent means the
  room waits, which is every room that predates the key (D51). A turn the room ended for a stall is not
  retried. The bound aborts the turn through `abortTurn` (§9.1): the room drops the pending settle, sends
  `abort`, and waits for `pi` to answer, because `pi` queues a prompt sent during a live run behind it, so
  otherwise the seat hangs or the stalled turn's late answer joins the front of the next reply and is
  routed. Dropping the settle releases it, so the abandoned `waitForSettled` timer cannot stay armed until
  `turn_timeout_ms` and later abort a healthy turn.

**Rejected:** a retry policy (attempts, backoff, per-provider tables). One retry answers the only thing the
evidence supports — a provider hiccup is not a fact about the work — and a knob nobody can tune without live
data is a knob that gets set once and never revisited. Retrying a stalled turn: the bound already ended that
wait, and asking again doubles it. Deriving the bound from `turn_timeout_ms`: that key means how long a turn
may take, and the rooms that need a bound have set it to their slowest legitimate turn, so a fraction of it
would be a number nobody chose.

**Cost.** A provider that fails deterministically costs one extra call per turn, and the harness still prints
its own `turn ended on a provider error` line for the attempt it spoiled — the room's retry cannot unsay a
record the harness already wrote, and the transcript therefore shows one error line followed by a successful
report. The bound's value is a judgement bounded by the open-tool rule: an agent that thinks for a long time
with no tool and no text is indistinguishable from a dead stream. Aborting the turn is bounded by the
command's existing 5s limit: a `pi` that ignores `abort` leaves the turn queued, which is the pre-abort
behaviour for that process.

The retry is not opt-in, which is where it departs from D51's letter. A room cannot opt out of a provider
cutting a stream, and the alternative on offer was to keep charging the human a typed line for a transport
event; the bound is opt-in because it does change what a room waits for, and no room's config could express the
retry as a choice it makes.

## D55 — A room that loses its own directory says so once and stops dispatching

**Context.** A live room's worktree was removed by the human's own instruction, from inside the room. Every
later bash call from every agent answered `Working directory does not exist`, every context push failed the
same way, and the room kept dispatching: the turns after that point could not run a command, could not report,
and cost hops until the cap. A missing-directory failure is not a statement about the agent's work.

**Decision.** The coordinator reads a harness tool failure as a room-level fault when two things are true: the
failure carries the harness's `Working directory does not exist`, and the directory the room is running in is
gone. Then one notice naming the directory, the room's status becomes `halted`, and the turn loop stops
building waves. A human line typed while the directory is missing is answered with that same line and nothing
dispatched; once the directory is back the next line runs with no restart.

**Rejected:** a periodic check of the room's own directory. It fires in rooms whose work is fine — an agent
running commands against a path of its own, a human cleaning up a sibling tree — and it is a timer whose period
is a number nobody chose. The pair is the signal: the harness said this directory is missing, and it is the one
the room is in. Also rejected: killing the turn in flight when the fault is noticed. There is no abort on that
path, and the turn's own words are worth more than the seconds saved.

**Cost.** The detection is on the payload of a tool failure, so a harness that reports the condition in a
different wording does not trigger it, and a directory that exists but is the wrong tree — a sibling worktree,
a stale checkout — is invisible to the room and remains the human's first line to catch. Both are the shape of
the bug: the room cannot tell what it cannot run.

## D56 — The input strip holds a pasted block, and the read boundary is what says "paste"

**Context.** A pasted block reached the room as one message per line, and every message lost its blank lines,
its leading spaces and its trailing spaces. Two line readers caused it: the strip's `read -e`, which accepts on
every newline, and the room's own line reader, which trims. A probe found this terminal sends no bracketed-paste
markers, so nothing in the byte stream announces that a paste happened.

**Decision.** The strip runs `src/input-strip.ts` in raw mode and keeps the text until the human sends it. The
paste signal is the read boundary: one chunk that carries a newline and more text after it is a block, held
until sent; a typed line is unchanged and Enter still sends it. Enter sends a block as well — the block's own
newlines are content, so the strip behaves like a text box — and `Ctrl-C` discards it. A message containing a
newline crosses the room's line reader as one framed line and is decoded before the trim, so only framed messages
keep their whitespace.

*Changed after the fact:* the first version kept Enter as "add a line" and put the send on `Ctrl-V`, so that a
multi-line message could be composed from the keyboard. That traded the ordinary act of paste-then-send for a key
nobody guesses, and a terminal with no detectable Shift-Enter was the reason it looked necessary. Enter sends;
a multi-line message arrives by pasting one.

**Rejected:** detecting a paste by timing — bytes arriving close together. It cannot be told apart from fast
typing, it makes behaviour depend on a period nobody chose, and the suite already refuses a clock in this path.
Rejected too: a sentinel the human types before pasting — a worse key than the paste itself, and it fails whenever
the human forgets it. Rejected: keeping `read -e` and framing inside it. Readline submits on the newline that
arrives, so the block is already split before any framing could apply.

**Cost.** A paste is only one message when the bytes arrive as one read; a terminal or multiplexer that delivers
a paste a line at a time produces the old behaviour, and that is a second probe rather than an assumption.
Editing inside a block is append, backspace and erase — no cursor movement and, since Enter now sends, no newline typed
from the keyboard — so a block is edited from its end and its line breaks come only from the paste itself. Raw
mode also costs readline's history: the strip keeps no previous lines. And a block
that arrives with the reader out of block mode still sends per line, which is the behaviour this decision
removes only when the read carries the block whole.

**Amendment (#162).** The erase-word chords use whitespace as the word boundary: Option+Delete (`ESC DEL` and
`ESC BS`) and `Ctrl-W` delete the previous word whole, including a handle prefix such as `@de`, and `Ctrl-U`
clears back to the start of the current line while earlier pasted lines stay. The block flag stays as backspace
leaves it; only `Ctrl-C` discards the block.

## D57 — The strip is the tab's last row, and its paint is the prompt and the text

**Context.** The strip was carved out of the chat pane after the agent panes existed, which put it between the
transcript and the agents — mid-screen, not where a chat input lives. Its paint also reserved a row for the keys,
which in a pane herdr hands back short is half the pane, for text the human reads once.

**Decision.** The strip is carved from the tab's own bottom before the agent region is laid out, so it is the
tab's last rows, full width, under everything. A pane split out of a sibling afterwards can only land beside that
sibling, which is why the order is the decision rather than a detail. The paint is the prompt and the text on one
line, anchored to the pane's last row with an absolute cursor move, and nothing else: the keys are printed once in
the transcript at boot, and the room's note about a failed line is transient. A send that worked paints nothing.
herdr cannot focus a named pane, only move focus one pane in a direction, so the room walks focus down from
wherever it is until it reaches the strip; an unfocused strip is a room whose keystrokes land in a pane with echo
off.

**Rejected:** keeping a hint row and shrinking it — any standing instruction row costs a row of a pane that may
have two, and no client in the set surveyed for this (WeeChat, irssi, Slack, Discord, Element, readline, the Emacs
minibuffer) keeps one; every one of them puts help behind a command and hints inside the input only while it is
empty. Rejected: painting from the top and padding with newlines to reach the bottom — the padding scrolls the
pane the moment it outruns the height. Rejected: focusing the strip by splitting into it, which only works if the
strip is the last split, and it is not any more.

**Cost.** The tab gives up the strip's rows before anything else is placed, so a tab that is short by those rows
is refused at boot rather than quietly cropping an agent pane. The foot of the screen is the input even in a
layout whose agents sit in a full-width band there, so that band is one band shorter than the tab allows. And the
focus walk is a sequence of CLI calls at boot whose length depends on the layout; it stops on the first refusal,
which leaves focus where it was rather than failing the room.

## D58 — The split reserves the rows a border costs, and the check reads the pane's own height

**Context.** `pane layout` reports a rectangle per pane, and it is the only geometry herdr accepts as input: the
split ratios are computed from the tab's area and the rectangles the layout reports afterwards. A split's
rectangle is not what the pane's terminal gets, though: the pane's own `tput lines` and `pane get`'s
`scroll.viewport_rows` agree with each other and are `STRIP_BORDER_ROWS` short of the rectangle, every time. So
reserving `INPUT_ROWS` rectangles handed the strip `INPUT_ROWS - STRIP_BORDER_ROWS` rows, and a boot check that
compared the rectangle to `INPUT_ROWS` found them equal and stayed silent in exactly the case it exists for. The
strip itself never complained, because it sizes from `process.stdout.rows`: the pane adapted while the room said
nothing.

```evidence
revision: 517eaaa
observed: 2026-12-05
command: herdr pane split <pane> --direction down --ratio 0.5; herdr pane run <new> "tput lines"; herdr pane layout --pane <new> | jq .result.layout.panes[0].rect.height; herdr pane get <new> | jq .result.pane.scroll.viewport_rows
output:
terminal rows 26, rect 28, viewport_rows 26 — and on a second split at a different ratio, 19, 21, 19
```

**Decision.** The carve reserves `INPUT_ROWS + STRIP_BORDER_ROWS` rectangles, so the pane's terminal gets
`INPUT_ROWS` of them. The boot check reads that pane's `scroll.viewport_rows` from `pane get` — the command that
names one pane — and stays silent when herdr will not answer, rather than guessing from a rectangle known to be
larger. A rectangle that disagrees is not printed: the human cannot act on the difference, and the notice names
the pane and both heights it can act on.

**Rejected:** computing the split from `viewport_rows` — the pane does not exist yet when the ratio is chosen, so
there is nothing to ask about; the border is the part of the rectangle that is knowable in advance, and it is a
measured constant. Rejected: falling back to the rectangle when `pane get` cannot answer — it is two rows too
tall, which turns a silent check into a false alarm. Rejected: dropping the check and letting the strip's paint
carry the whole story — the paint adapts silently, so a pane handed back short is invisible to the human.

**Cost.** One more CLI call at boot, and a herdr that omits `scroll.viewport_rows` makes the check silent again —
the same quiet it had before this decision, now only when the height cannot be read at all. The tab also gives up
two rows of border as well as the strip's rows, so a tall tab that used to fit the readable floors may now be
refused; the strip's terminal height is what it asked for either way.

Measured after the change, on a tab whose height the manager reads from `pane layout`: the ratio it computes is
`(height - (INPUT_ROWS + STRIP_BORDER_ROWS)) / height`, the strip's `tput lines` is `INPUT_ROWS`, `pane get`
reports the same, and a healthy launch therefore prints no notice.

## D59 — The chat shows a finished message; the strip shows who is still writing

> **Superseded by D63 (#133)** as to *where* who-is-still-writing is shown: it is the chat pane's last row. The
> rest of this entry — one settled block per turn, no partial text, nothing streamed — stands.

**Context.** The room printed every `stream` delta as it arrived (#63), so a long turn was not silence. With two
agents working at once — which a wave of mentions produces on its own, `Promise.all` over the wave's dispatches —
that printout is two pens alternating, a line each: not garbled (each agent's line was assembled from its own
buffer) but unreadable, and with nothing saying who is still working. A chat room shows a finished statement under
its speaker and marks the ones still composing, which is what Matrix's typing notification and Discord's
`Typing Start` are for.

**Decision.** The room prints an agent's turn once, from the record that lands when it settles: one block, under
its handle, in settlement order. Nothing is printed while a turn runs, and no partial line exists to close when one
dies — the text a timed-out turn had written comes back as a message (D20). The live signal is the strip's note,
written by the coordinator as a set of the agents whose turns are dispatched and not yet settled, and cleared when
the set empties. The chat is the conversation; the strip is where composition shows.

**Rejected:** a pinned activity band at the foot of the chat pane — that pane is an append-only log written through
one sink, and any line printed between painting the band and clearing it scrolls it out of place; the strip is
already a repainted surface with one owner. Rejected: keeping delta printing and prefixing each line — that is what
produced the wall. Rejected: screenshot-style "X is typing" lines in the chat itself — every one would be a message
in `messages.jsonl` or a line the scrollback keeps forever, and a chat room does not archive its typing indicator.

**Cost.** The human no longer watches prose arrive word by word; they see a name and an ellipsis until the turn
lands. `#63`'s own problem — a ten-minute turn reading as ten minutes of silence — is answered by the strip rather
than by the room, and a reader who scrolls back sees no record of how long an agent took to write, only when its
turn settled.

## D60 — A line that names nobody is stored and pushed, and announced no further

**Context.** Two paths appended a `notice` when a message resolved to no target: the submit path printed
`no agent addressed; <n> agents have the message as context` (or `brief — nobody was addressed…` in a leadless
room), and the interject path repeated it. Both sat after the same context push, so the sentence described work the
room had already done and a line the transcript already showed. In a leadless room the `brief —` wording read as if
the room had been briefed, when all that happened was that nobody was asked to do anything.

**Decision.** Neither path appends anything. The line is stored once, every agent it did not reach is pushed it as
context, and whoever answers appears under it. The `notice` kind keeps every other use: unknown handle, failed
steer, queued line, ceiling, halt, undeliverable paste, startup brief.

**Rejected:** re-wording the notice instead of deleting it — a string check would pass while the noise moved, and
the room would still be telling the human something the line above it says. Rejected: keeping the leadless wording
only — the lead-holding wording was the same claim.

**Cost.** A human who types into a room whose agents are all busy loses the one receipt the notice was: nothing
answers, and the only sign the line landed is its own stored record. That is what the context push exists for, and
it is why the tests assert the pushes rather than only the absence of the row.

## D61 — An agent's environment is built from an allowlist, and the provider names come from the room's catalogue

**Context.** The spawn handed each `pi` child `{ ...process.env }`. A room is started from a shell that holds provider
keys, deploy tokens and CI credentials, so every seat — and every command an agent chose to run through its `bash` tool
— saw all of them. Nothing warned, nothing logged, and the transcript looked identical whether an agent held one
credential or thirty. D52 had already scoped the room's config directory for the same reason: the environment was the
hole left open beside it. The same inheritance also decided what an agent's shell could run, since the room's own `PATH`
was passed through unchecked.

**Decision.** `agentEnv` in `src/agent-env.ts` starts from `{}` and adds only named values: a documented baseline, the
room's two own values (`PI_TEST_INTEGRATION=0`, `PI_CODING_AGENT_DIR=<room>/agents/pi-config`), and the provider key
names the room's linked `models.json` refers to by environment variable. A name the parent does not export is absent in
the child rather than an empty string. The room's own two are set last, so a parent carrying either cannot override
them. The provider names are derived per spawn, not hardcoded: pi reads a provider's key from a per-provider variable
before the stored auth, so a catalogue whose `apiKey` is an uppercase identifier needs that name, and one whose `apiKey`
is a literal needs nothing. A `models.json` that is missing, unreadable or malformed yields no names — the room narrows
and still boots.

The name test is `^[A-Z_][A-Z0-9_]*$`, a deliberate superset of the derivation the ticket gives (`^[A-Z_]+$`): it admits a
digit inside or at the end of a name. Widening in that direction can only copy a name `pi` might look up and never drop
one it does, so the difference costs an unused variable at worst — stated here because the two patterns read side by
side look like a slip.

The baseline is `PATH`, `SHELL`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `TMPDIR`, `TMP`, `TEMP`
and `TERM`. Each is a case in `test/agent-env.test.ts`, so the list is checked name by name rather than trusted.

`PI_OFFLINE` is named because a child genuinely reads it (#140). It is not a claim that the baseline covers every
variable pi reads: the proxy and certificate variables (`HTTP_PROXY`, `HTTPS_PROXY`, `SSL_CERT_FILE`) are the same
class and are deliberately not named, since no ticket has needed them yet and naming one is a case and a decision.

The room's own variables are not in it. `HERDR_ENV` selects whether this repo opens panes; it is read by `src/index.ts`
and `src/launch-plan.ts` and never by `pi`, and the old spawn passed it through. A child holding `1` is a child that
could take its own room's pane switch as licence to open panes that outlive the process.

**Rejected.** Filtering the parent instead of allowlisting — a deleted deny-list is silent by construction, and the next
secret exports itself. Enumeration without `USER`, `LOGNAME` and `SHELL` — an agent's `bash` runs `git commit`, which
needs a committer, and tools that shell out read `$SHELL`; dropping them trades a leak for a confusing failure. A
prefix rule for `PI_*` — the inheritance bug wearing a narrower hat. Passing `HERDR_ENV` through, as the old spawn did,
on the reasoning that it is the room's own variable — it is the room's to read, not the agent's, and the case that named
it was asserting inheritance rather than need. Hardcoding the provider variable names — the ticket's
own derivation shows a catalogue can name any of them. Refusing the spawn when `models.json` cannot be read — a
permissions problem in the operator's home would become a room that will not start, where D52's precedent is that a
config-dependent failure lands later and in the provider's own words.

**Cost.** An agent no longer inherits anything the human's shell exports, so a workflow that relied on a token in the
environment now needs it in the room's template or in the agent's own config — known by its absence rather than by a
setting. The baseline is a list a person maintains: a tool that reads a variable nobody listed fails in the child, so
each addition needs a case, and the cost of forgetting is one more confusing failure whose cause is written down here. A
provider whose key arrives through a variable the catalogue does not declare breaks until that declaration is fixed.

## D62 — The room links the operator's managed tools, and names the cause pi discards

**Context.** pi resolves `rg` and `fd` by looking in `<agent dir>/bin` first and the process PATH second
(`getToolPath`), and prepends that same `bin` to the shell it gives a `bash` call (`getShellEnv`). A room scopes
`PI_CODING_AGENT_DIR` (#104), so the directory pi looked in was the room's own and was empty at boot: the first search
in a fresh room was a race against a network download, and on the machine that produced #140 that race was lost. The
failure was unreadable because pi's `grep` and `find` tools call `ensureTool` with no status callback, so every cause
it computes — offline, an unsupported platform/arch, a download failure with its cause chain — is discarded before it
reaches the rpc stream the room reads. The room's notice then collapsed whatever happened into one sentence.

**Decision.** Two halves, both in `src/tool-availability.ts`.

The room links. `linkOperatorTools` creates `<room>/agents/pi-config/bin/` and symlinks every executable in the
operator's own `bin` — `~/.pi/agent/bin` by default — beside the `auth.json`/`models.json`/`models-store.json` links
D52 already makes. Symlinks, not copies, because a copy is a stale binary nobody updates; nothing is fetched, so a tool
the operator does not have is simply absent. A missing operator directory links nothing and does not refuse the boot.

The room names the cause it can measure. `describeToolAbsence` replaces pi's `is not available and could not be
downloaded` sentence with three answers: offline and nothing linked (naming `PI_OFFLINE` and both directories it
looked in), nothing linked and pi online (saying pi fetched and did not report why, and pointing at `pi` interactive
mode, which is the one place pi does pass the status callback), or the result unchanged when the tool resolves or the
failure is not this one at all.

Two details decide whether that row is true. "Offline" is `offlineModeEnabled`, pi's own predicate mirrored exactly —
`1`, `true` and `yes`, case-insensitively, and everything else including `false`, `no` and `0` is online, because a room
that read them the other way would report a download pi actually attempted as one it skipped. And only `rg` and `fd` are
linked, from `MANAGED_TOOLS`, not every executable in the operator's bin: the room's job is its agents' search tools,
not exposing the rest of that directory to every seat.

`PI_OFFLINE` joins the agent environment allowlist (#141).
The row names the tool the agent called and the binary it needs separately, because the two differ — pi's event
says `grep` while the binary is `rg` — and a lookup keyed on the event's name would find `/usr/bin/grep` on a
machine whose search tool is genuinely missing and call it resolved. pi reads it from the child's environment and the room never
does, so without the name a room asked to run offline would have the switch dropped — and the offline run this ticket
is verified by would pass without testing offline mode.

**Rejected.** Reading the cause out of pi: rpc mode discards it, so the alternatives are patching or wrapping a vendored
dist's tool modules, which is a dependency this repo should not take. Copying pi's `getReleaseTarget` platform/arch map
to name "unsupported platform" — a copy of an upstream table that goes stale the first time pi adds a target, the frozen
measurement this repo's checker exists to refuse. Downloading the tools into the room at boot, D52's rejected copy for
the same reason. A boot-time probe of tool availability: an online room whose tool would be fetched successfully on
first use would be told at boot that the tool is missing, reporting a failure that never happens.

**Cost.** Nothing is `chmod`ed after linking — `chmod` follows a symlink and would rewrite the *operator's* file mode,
so a mode the room did not create is a mode it must not change. The room matches pi's wording — a string contract with a vendored dist, like the `exited before settling`
matching it already does — so a change upstream must fall through to the generic row, and a case asserts exactly that
rather than the match's success alone. The third answer admits it does not know, so an operator on an unsupported
platform reads "pi did not report why" and has to run `pi` interactively to learn more; the alternative was a table
that lies the moment upstream moves. Linking alone does not stop pi from downloading when the operator has no copy, so a
machine with neither a linked tool nor a network still spends a failed fetch before the room's row appears.

## D63 — Who is composing is the chat pane's last row, erased and repainted, and never archived

**Context.** D59 removed streaming: the room prints a finished turn once, when it settles, so an agent working shows
nothing at all. The liveness went into the input strip — the coordinator writes a note naming the agents still
writing and the strip paints it above the prompt — which is the wrong pane (a reader watching the conversation is
not looking at the box they type in) and the wrong form (Matrix, Discord and Slack all put this where the messages
are: an `m.typing` event, a `Typing Start` gateway event, an "X is typing" line). The human raised it after seeing
`@dev1 …` in their input pane: the concept was asked for, the placement was the implementer's choice (#131 → #133).

**Decision.** The chat pane's last row carries one line: a phrase per composing agent, `@dev1 is typing…` joined by
` · ` when several are, so every handle names itself and no verb is shared; a row too wide for the pane is
truncated to the width with a single ellipsis, which is the ticket's wording and also the honest one — a dropped
phrase would leave the reader unable to tell a name that is missing from a name that was never there. It is held by the coordinator — the same
set that already knows a turn is dispatched and not yet settled — and painted by a band that owns the row, not a
line of output: **erase, write, repaint**. A repaint happens only after a write that ended its line, so a message
never shares a row with the row. The ordinary settle rides the write rather than the client's `settled` event, in
`writeTurn`: erase, the reply, the agent leaves the set, repaint if anyone else is left. Turns with no reply to
append — an abort, an error — settle from their own event, because nothing else would clear them. Both files are
told apart at the seam: the row is painted on the terminal, while messages go to the transcript sink, which is
`room.log` as well; a non-TTY gets no row and no escape. The width is the terminal's, re-read on every paint: the
pane manager's `layoutReport()` is the shape the tab was laid out at and never moves, so a row fitted to it would
keep wrapping onto a second line after the pane shrank. The strip's `@dev1 …` note is deleted with its call sites;
the strip keeps its one remaining note (a line that had to wait behind a run), which is a fact about the human's
own line and belongs where they typed it.

**Rejected:** delta printing with a prefix per line (D59's wall of two pens). Rejected: the strip's note as the live
signal (D59) — the wrong pane, and the human said so. Rejected: printing "X is typing" *into* the transcript, the way
a naive implementation does — every one is a line in `messages.jsonl` or in the scrollback, and a chat room does not
archive its typing indicator; a `write`-only sink cannot unprint a line, which is why this is a row with an erase
rather than a message. Rejected: a separate repainting region (a status line at the top of the pane, a second
full-screen surface): both fight the terminal for rows the pane manager already laid out, and the chat pane's last
row is the one place that costs nothing. Rejected: settling from the client's `settled` event and letting the
append repaint — measured in review, the event fires before `TurnLoop` appends the record, so a sole turn wrote
erase-then-erase and the message landed on the row the name had been on; the sequence is now the write's, where the
two cannot be separated.

**Cost.** The band writes `\r\u001b[2K` around every chat line, so a non-terminal sink is the one place the row is
dropped entirely rather than degraded — a piped room has no liveness signal, which is the honest reading of "no
terminal". A repaint that lands while a message is mid-line would erase it, so the repaint is gated on the write
having ended its line: `ChatStream.record` terminates every message for exactly this reason. The row is the
pane's last row, so a message that arrives while nothing is composing repaints it empty — one erase per chat line,
which is invisible but is real bytes on the wire. And a turn whose reply is appended *after* its `settled` event is
the ordering this decision depends on; a harness that appended later, or a second append path that bypassed
`printMessage`, would leave the name up until the next write.

## D64 — A room inherits the operator's user-level instructions by link, and nothing else

**Context.** pi loads context files from the agent directory (`AGENTS.override.md`, `AGENTS.md`,
`AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`, first match, "user instructions applied across working directories") and from
the working directory with its parents. A room scopes the first one — D52 puts `PI_CODING_AGENT_DIR` at
`<room_dir>/agents/pi-config/` — and that directory held credentials, the model catalogue, an empty `settings.json`
and linked tools, but no context file. So a room's agents ran on the project's `AGENTS.md` alone: measured in the
live room `006-issues-4`, a phrase only the user-level file carries was absent from the child's session while a
phrase from the project file was present. The cost showed in the same room's tool calls — `find`, `cat`, `grep -rn` —
each of them a rule in the file the child never saw. The commands that re-derive every step are in #150.

**Decision.** The room's config directory carries the operator's context file as a symlink, resolved by pi's own
candidate order with first match winning (#150). Nothing else from the operator's config is inherited:
`settings.json` stays the room's, extensions, packages and skills stay out, and an operator with no such file links
nothing.

**Rejected.** Restating the tool rules in each template's prompts: that duplicates policy into every template and
drifts, the same defect class as prompts that teach a mention syntax the router does not honour (#149). Rejected:
`--append-system-prompt <path>`, which works but puts user policy in the room's own prompt channel, where it is
indistinguishable from the room's instructions and is no longer a context file. Rejected: dropping
`PI_CODING_AGENT_DIR` so children read the operator's directory directly — it would inherit the operator's
extensions, skills and settings along with the instructions, a far larger change than D52 allows. Rejected: copying
rather than linking, for D52's own reason: a copy is policy nobody updates.

**Cost.** A room now obeys operator-level behavioural rules written for a person at a keyboard, including the ones
about how to answer. That is the intent — a room is a pi session — but a user-level rule that is wrong for an
unattended room steers every room until it is edited. The link is resolved at spawn: a room keeps the instructions
it booted with, and an edit reaches the next room, not the running one.

## D65 — A launch puts the run on `run/<slug>`, and a throwaway worktree is asked for in one word (#153)

**Context.** `addWorktree` built `git worktree add --detach` unless the human wrote `--branch`, so the default was a
worktree whose commits no branch names. A dev room's prompts tell it to commit and push its branch; a room launched
without the flag did that on a detached HEAD, where the commits survive only until `worktree remove` or `gc` and the
sha is written down nowhere. The flag existed for the probes `ticket-prep` and the docs-audit runs want, so the
safety of the common case was traded for the tidiness of the rare one.

**Decision.** No flag means the branch. `--detach` asks for the old shape, and the prep room passes it explicitly
because its output is a ticket body, not a commit. `--branch` stays in the parser as a no-op so every RUNBOOK line,
README example and script already written keeps working, and the re-ask carries `--detach` forward so a repaired
ticket does not silently change where the fix lands (#153). The `--check` step is told `--detach` too, and drops its
`run/<slug> is free` row there: a detached launch never creates or consults that branch, so the row answered a
question nobody asked.

**Rejected.** Leaving the default and documenting `--branch` louder: the failure is silent and unrecoverable, and the
sentence that prevents it is one a reader skimming the flags never sees. Rejected: refusing a launch that omits the
flag, since a launch that cannot be done without a flag is a launch that will be done with the wrong one. Rejected:
renaming outright and erroring on `--branch`, which breaks the RUNBOOK lines and any script in the middle of a ticket.

**Cost.** A launch that wanted a detached worktree now leaves a branch behind until `git branch -D`, and so does a
`ticket-prep` invocation that forgets `--detach`. That trade is one-sided on purpose: a stray branch is a name a
human can delete, and a stray detached commit is work nobody can find.

## D66 — A room's own guard is a pi extension loaded from the room's pi-config

**Context.** The room inherits the operator's tool rules by link (#150): `read` over `cat`, `rg` over `grep -r`, `fd`
over `find`. In run `003-seo` the seats still read files by `cat` and `sed -n`, and dev1 read ticket #14 as
`gh issue view 14 --json body -q .body | head -100` so the acceptance criteria past the cut never reached it. In the
same run dev1 answered `@dev3`'s pushback with a message that named dev3 bare, the room dispatched nobody, and the
human retyped the reminder. A prompt line cannot stop a call already made or a message already written.

**Decision.** A room-owned pi extension, `src/room-guard.ts`, linked into `<room>/agents/pi-config/extensions/` by
`roomAgentDir()` and auto-discovered by pi (it reads `extensions/` under the agent directory). It registers
`tool_call`, which blocks a bash call that uses `cat`, `head`, `tail`, `sed -n`, `grep -r`, `find`, `node -e` or
`npx tsx` and states the replacement the operator's rules name, and `agent_before_settle`, which reads the last
assistant message of a settled run and, when it names a peer bare and carries no handle, appends a note and requests
one continuation. A latch cleared by `before_agent_start` bounds that to one nudge per run. The guard reads the roster's
`@`-stripped handles, its own id and its own `@`-stripped handle from `AH_ROOM_HANDLES`, `AH_AGENT_ID` and
`AH_AGENT_HANDLE`, which `agentEnv` sets from the room's resolved config.

**Rejected.** Adding the rules to the prompts: they were already there (`A peer acts only on a message that
carries their handle`, and the whole-body ticket line) and the calls happened anyway — a rule the model can pass
over is not enforcement. Rejected: a room-side nudge in `turn-loop.ts` that steers an agent after a handle-less
message — it changes what "names nobody" means on the routing path and leaves the tool rule with no guard at all.
Rejected: loading the operator's extension package — D64 deliberately keeps the operator's extensions out, and a
room-owned guard is the room's decision.

**Cost.** Each nudge costs an extra provider turn, and it fires on a closing summary that names a peer bare as
well as on a missed hand-off; the note offers the way to end. The bash classifier reads
command text, so a command in a bare subshell `(...)`, an `xargs` or an alias slips past it, and `head`/`tail` on a
pipe are refused as file slices (the pipe reads as the offending use too). A room whose `run.resolved.yaml` cannot
be read has an empty roster, and the mention guard then stays quiet rather than naming a phantom peer.

**Amendment (#155).** The bash classifier now inspects command substitutions (`$(...)`) and backtick bodies,
recursing through the same rules. Extraction runs on the raw command before `segments()` so a separator inside a
substitution does not cut it; it honours quotes, backslash parity (an odd run before `$(` or `` ` `` escapes it),
and shell comments (an unquoted `#` starting a word hides substitutions through the newline). A quoted heredoc
body is skipped; an unquoted heredoc body is scanned for expansions, and `<<-` matches its terminator with
leading tabs stripped. Inside arithmetic expansion `$((...))` and an arithmetic command `((...))` the `<<` is a
shift, not a heredoc introducer, and substitutions there are still inspected. The existing segment rules are
unchanged.

**Amendment (#156).** The mention guard treats a router-visible peer handle or broadcast token as addressed, and a
message carrying only the author's own handle as addressed nobody, continuing the run once with a note naming that
handle (`selfOnlyMention` / `selfMentionNote`). The guard's self is the agent's `@`-stripped handle from
`AH_AGENT_HANDLE` (falling back to `AH_AGENT_ID` when absent), because a valid config may give an agent an id that
differs from its handle; `agentEnv`/spawn passes the handle separately.

**Amendment (#157).** The bare-peer reminder fires only on a direct address or hand-off: a third-person status
reference (possessive, a copula/auxiliary, `-ed`/`-ing`/third-person `-s` follower, an article/determiner/pronoun opener, or a non-imperative mention such as `I asked dev3 to check` or `I will send dev3 the draft`) is left alone, and a peer whose handle is already in the same message is not re-pinged. The note drops `If nobody should act, say so and stop.` so a status note needs no reply. There is no context-history scan: an earlier turn's handle never suppresses a later hand-off.

**Amendment (#161).** A `head`/`tail` segment with a file operand still names the `read` tool, but one reading
stdin (no file operand: a pipe, a redirect or bare) names the pipe rule instead (`limit command output with the
command's own flags …`), so the refusal no longer recommends a tool that cannot replace pipe truncation. File
operands come from quote-aware words with option values and redirects excluded (`> "out file"`, `2>/dev/null`,
`<&0` leave none; `< file` supplies one).

**Amendment (#175).** The pipe rule now refuses only a pipeline that can hide an answer. A `head`/`tail`
reading stdin is allowed when the segment feeding it is read-only (`rg`, `grep`, `fd`, `ls`, `wc`, `echo`, `git
log|show|diff|status|grep`), and allowed for a gate or build step (`bun test|run|build`, `npm|pnpm|yarn
test|run`, `tsc`, `vitest`, `pytest`, `make`, `gh pr`, `cargo|go test`) only when the command sets `set -o
pipefail`. Everything else, including a producer the classifier cannot place, a bare `head` with no pipe, and a
pipe into a redirect, still names the pipe rule. **Why:** the blanket rule refused the operator rules
repeatedly in one live run and changed no behaviour, because for search output no command flag does what `| head`
does (`-m` caps per file), and it also refused the `set -o pipefail` form the prompts themselves prescribe.
**Rejected:** keeping the blanket
rule and adding another prompt line - the run had both and the refusals bought nothing; auto-rewriting the
command - the safe subset is one shape and the guard is a refusal, not a shell. **Cost, accepted:** a gate
piped without `pipefail` is now the only way to hide a failing step, so a seat that omits it is still refused.
The same amendment makes a repeat cost the channel: the second refusal of one rule in a turn refuses every
remaining `bash` call in that turn (`Bash is closed for the rest of this turn ...`), reset on `before_agent_start`.
The guard cannot address a room line (`RoomGuardApi` exposes `on` only), so the transcript's own `tool bash
failed: Operator tool rule ...` rows are what tells the human a seat kept going.

**Amendment (#163).** A substantive reply with no handle after a labelled peer request that carried this seat's
handle is continued once with `room-mention-reminder` naming the sender. A reply to the human's label, a reply
already carrying any handle, a reply before a peer message addressed elsewhere, and an empty reply are left
alone. Status classification also treats `found` and `and` after a sentence-start bare peer as status prose
(#164), so the remaining #157 false positives are suppressed.

**Amendment (live run 001-sunday1).** The peer-reply reminder now requires the labelled peer message to ask
for work (`please`, a review/check/answer/verdict cue, or a trailing question); a peer acknowledgement or
evidence note no longer forces a continuation, and the note says the human answer carries no handle. Dev-room
prompts state the human has no handle, forbid `@lead`, and put the shell-read and pipe rule in the prompt.
Shell-read refusals name the `read` call with `path=`, `offset=` and `limit=`, and pipe refusals name the
rerun without the pipe using the command's own limit flag.

## D67 — Every dispatched message carries the worktree's HEAD

**Context.** In run `003-seo` dev3 reviewed a commit behind dev1's push; dev1 answered that the review was stale,
repeatedly, and again at 13:46:47. The room dispatches a wave per message — every agent a message
names gets its turn in the same wave — so on a shared worktree dev1's commit lands while dev3 is still reading
the files. The dispatch label names the speaker and the time (`roomLabel`), never the tree: nothing on the message
says which commit it was written against.

**Decision.** The room stamps the worktree's HEAD on every dispatch label — `dev3 (13:46:47 · HEAD <sha>):`.
`roomLabel` takes an optional head, `dispatchLabel` passes it, and `TurnLoopDeps.headSha` is a synchronous hook
the coordinator answers with `git -C <cwd> rev-parse --short HEAD`. Synchronous on purpose: an await there reorders
the paints of a wave by whichever git child exits first, and the typing-row tests caught it (the row painted
`dev2 … · dev1 …`). Null when git cannot answer, and the label keeps its old shape. The prompts say what the stamp
means: dev1's hand-off names the sha and makes no commit until dev3 answers; dev3 starts with
`git rev-parse --short HEAD`, names the sha it read, and calls a hand-off stale when it names another.

**Rejected.** Asynchronous `execFile` for the same git call: it puts an await ahead of each dispatch, and the
dispatches of a wave then finish in either order (measured: the typing row painted `dev2 … · dev1 …`). Rejected:
relying on the prompt alone to name the commit — dev1 already named it; the reader still could not tell which tree
the message was written against, and dev3 reviewed the older one anyway.

**Cost.** Every dispatch runs a git child; when it fails the label falls back to the bare stamp. The stamp is
HEAD at dispatch, not at the moment the author wrote the message: a message queued for a later wave carries the
tree it is dispatched into, which is what the reviewer will read. The input-strip tests in
`test/coordinator.test.ts` waited for the painted row before releasing a held turn; that was a race, because the
paint precedes the prompt, and they now wait for the prompt.

## D68 — An agent repeating its own last reply does not dispatch its mentions again

**Context.** In run `003-seo` the provider was down for a spell (`ECONNREFUSED`, then `ENOTFOUND
api.commandcode.ai`). Each retried turn re-emitted its previous text, that text carried a mention which
dispatched the peer, and the peer's own retry repeated too: chain `241bc239` spent most of its hops on identical
rounds between dev1 and dev3. The transcript holds the same dev1 text repeatedly, the same dev3 text repeatedly,
and a dev2 text repeated as well. The chain stopped only at the hop cap, and a prompt rule cannot stop it: the model
answers the same prompt and generates the same sentence.

**Decision.** `routeReply` in `src/turn-loop.ts` keeps the last reply text per agent per chain. A reply
that repeats it and would dispatch at least one target is still recorded (the append has already run), gets one
notice (`<handle> repeated its previous reply — its mentions were not dispatched`), and routes nobody: `next`
becomes empty for that reply. The map is keyed by chain, so a new human line starts clean and the same answer to
a new ask still dispatches.

**Rejected.** Deduplicating by text across chains: in `002-chat2` dev3 answered "Yes." to different questions
and both owed a dispatch — only the same chain makes the repeat mechanical. Rejected: dropping the echoed message
from the record, which would hide what the agent said. Rejected: changing the retry policy — the retry is right,
the re-dispatch is what has to stop.

**Cost.** An agent that legitimately repeats its exact text with a mention inside the same chain starts nobody;
it gets the notice and can say it again in other words. The last-reply map holds an entry per agent per chain and
is never cleared: chains are many, agents few, and the process is short-lived.

**Amendment (#182).** In run `002-monday-2-agent-huddle` dev3 answered a design handoff with `design holds`,
dev1 sent a revised design, and dev3 answered `design holds` again; the echo rule silenced the second verdict.
A repeat is now an echo only when the reply repeats the agent's previous reply and the agent has already
answered that same incoming message with that same reply text in the chain. Merged waves key on the stable
pre-merge `from|text` multiset serialized as JSON tuples, because the rendered merge embeds fresh room labels
and timestamps; the key is order-independent and injective, so distinct message sets cannot collide. The
003-seo ping-pong still stops: each seat re-answers the peer's repeated text with its own repeated text, and the
second identical answer to the same incoming key is suppressed. Rejected: changing the prompt verdict to carry
a per-handoff token such as ticket id or reviewed sha — the same ticket can be revised and a design handoff has
no sha, so the prompt could still repeat within one ticket and die on every prompt remembering the token.

## D69 — An ordered ticket chain continues at the runtime, within the unattended ceiling (#197)

**Context.** Run `006-tickets-190-193` was given "Work the ticket chain in this order: #190, #191, #192, #193".
The dev-room prompts tell dev1 to start the next ticket after each closing report, but dispatch needs a handle
in the message text and a closing report carries none: `resolveMentions` returned no targets for the #190
closing report, the chain finished, and the room sat idle until the human typed `@all continue`. Run
`005-monday-dec-22-01` hit the same wall.

**Decision.** The runtime reads the ordered chain from a supervisor or startup ask matching
`in this order: #N, #M, ...` and keeps the next ticket on the turn loop. When a reply matches a closing report
for the chain's expected ticket (`#N landed and closed`), `routeReply` routes a `Next ticket: #<next>` turn to
the closing reporter in the same chain. No supervisor line is written: the next ticket is a new wave like any
other, under the same hop, echo and ceiling rules.

**Rejected.** Prompt-only: make the closing report carry a peer handle so dispatch fires. Run 006 shows the
model does not reliably write one once its work is done, a handle-less report still dispatches nobody, and
putting a peer handle in a report addressed to the human turns the closing comment into a hand-off. A config
key or explicit chain declaration: the ask is free text, and the chain is already named there. A synthetic
supervisor message: it would forge a human line and reset `unattended_turns` for a turn the human did not type.

**Cost, accepted.** Continuation is bounded by `unattended_turns`: each ticket in run 006 used a large share
of the template's ceiling, so a multi-ticket chain reaches the ceiling partway through, prints the waiting
notice, and stops; the loop-level pointer survives, so the human's next line resumes the chain at the next
ticket. It relies on the ask saying `in this order:` and on the closing report carrying `#<ticket> landed and
closed`; a reply without that shape leaves the room waiting for the human as before.

## D70 — Boot joins the same queue as submit, so a line typed during boot waits (#194)

**Context.** `boot()` tracked its startup chain in `bootRun` while `submit()` chained only on `submitQueue`,
so a line typed while the room booted started a second chain beside the boot chain. Both clients keep one
settle slot per agent and replace it when a non-steer prompt arrives, so the second dispatch orphaned the
first turn's `waitForSettled` until the configured turn timeout. The queued notice printed from `inFlight`
claimed the line waited behind a run it did not wait behind (#195), and two chains could also race the one
`currentChain` slot in the turn loop.

**Decision.** Order boot: `boot()` runs its setup and startup chain inside the same `submitQueue` as
`submit()`. A line typed during boot queues behind the boot chain, so the notice is true and no agent is
prompted twice while holding a settle. `currentChain` is assigned only by a chain that finds it null, and
cleared only by the chain that owns it.

**Rejected.** Serialise per agent: leave the chains concurrent and make a non-steer prompt to an agent with a
turn in flight wait for that turn. It adds a per-agent queue to both clients and the loop, leaves the two
chains competing for `currentChain` and context pushes, and still has to special-case the boot chain. Ordering
both through the existing `submitQueue` is the smaller change and fixes the queue notice at the same time.

**Cost, accepted.** A line typed during boot waits for the whole boot and its startup chain instead of
running beside it; under a slow provider the human sees their line queued until the startup task finishes.
A launch refusal still writes nothing, and a queued line runs after a boot that fails.

## D71 — `max_hops` sits above the chain, so the ceiling is the brake that fires

**Context.** Run `007-tickets-192-197` carried five tickets in `dev-room-5`, whose `max_hops` and
`unattended_turns` were both 35. Its closes fell at hops 8, 18, 28 and 32 for the first four tickets — about
nine hops a ticket, derived by matching each ticket's `closed_at` to the last message before it in
`_run/007-tickets-192-197/messages.jsonl` — so a five-ticket chain needs roughly 45 hops. Both brakes were due
within a few dispatches of each other, and the hop cap fired at hop 35: it stops with the `hop_limit_reached`
notice and no resume, where the ceiling prints `N turns since you last spoke` and keeps `pendingChainTurn`, so
the human's next line re-dispatches the ticket in flight (#197, `5efecbd`).

**Decision.** `rooms/templates/dev-room-5/template.yaml` sets `max_hops: 50`, five tickets at the measured
nine hops plus the wrap-up waves, and leaves `unattended_turns: 35`. The announced, resumable brake fires
first; the hop cap is a backstop for a chain that ignores it. `rooms/templates/dev-room-4/template.yaml`
moves with it, because `test/rooms.test.ts` pins dev-room-5 to be dev-room-4 with two seats' models changed and
nothing else.

**Rejected.** A launcher refusal sized on the ticket count: `rooms/launch.sh` picks a template from the issue
body and cannot know a chain's hop cost, so the refusal would be a guess printed with the authority of a gate.
Also rejected: raising `unattended_turns` with it, which removes the stop the human chose (#101) instead of
letting it fire first.

**Cost.** A chain that ignores the ceiling can now spend up to 50 dispatches before the hard stop, and a room
that sets `unattended_turns` above `max_hops` meets the cap with no resumable stop at all. The figure is
measured on one chain whose tickets overlapped, so it errs high — the safe direction for a backstop.

## D72 — The ceiling is sized from a per-run measurement, not from memory

**Context.** D71 sized `max_hops` from one chain's closes and left `unattended_turns: 35`. Run 008 then spent
35 hops on four tickets and stopped one step before its last close, as run 007 had stopped at its cap: the
brake, not the work, decided when a four-ticket chain ended. The numbers are now one command per run —
`bun src/room-review.ts _run/<run>` prints `hops a ticket` from the ask and the highest hop — and across runs
005, 006, 007 and 008 it prints 8.8, 3.3, 7 and 8.8. The 3.3 is a run whose four tickets each got their own
chain, so it understates a chained run; the chained runs agree at 7–8.8.

**Decision.** `rooms/templates/dev-room-5/template.yaml` and `dev-room-4` set `unattended_turns: 60` and
`max_hops: 70`: 60 covers six tickets at the measured 8.8 plus wrap-up waves, and 70 keeps the hop cap above the
ceiling in every case, which is what D71 required and what a larger ceiling alone would have broken.

**Rejected.** Sizing per ticket class (docs versus code tickets): the measurement that matters is hops a ticket
in the run being launched, which is not knowable before the room starts, and a table of classes would be a guess
with a second column. Also rejected: leaving 35 and warning in the ask — the warning would print on every
four-ticket chain and change nothing about when the room stops.

**Cost.** A runaway chain now spends up to 60 dispatches before the human is asked, roughly eleven million
tokens more than the old ceiling in the worst measured case (`_run/008-tickets-198-201`: 31.5M tokens over 35
hops). The per-run figure is printed, not inferred, so the next sizing is a measurement rather than an
impression.
