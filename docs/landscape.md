# Landscape — three takes on a collaborative agent room

A survey, not a plan. It records what each project is, where they agree, and where they cannot both
be true, so a rewrite can choose instead of merge. Nothing here is extracted, ported or decided.

## What each project is

| | `agent-huddle` | `multi-agent` | `yasf` |
|---|---|---|---|
| Form | working code, run through `rooms/launch.sh` | working code, a pi extension | design documents only, no code |
| Owns | the experience | the peer runtime | the run architecture |
| Room shape | peers hear each other, the human interjects | peers talk only to the supervisor | one supervisor role per template, agents coordinate through prompts |
| Who ends a run | the human's `DONE` | the supervisor, reconciling against a definition of done | the supervisor's `finish`, then Verify checks each criterion |
| Run record | `state.json` is a cache, `messages.jsonl` is the log | work orders and reports on an event bus, with `final.md` and `findings.md` as collateral | the event stream is the record, and state is rebuilt from it |
| Scope of one run | one conversation, any ask | an ask plus a roster, budgets and a definition of done | tickets in dependency groups, ending in a PR per group |
| Operator surface | the chat, the input strip, the panes | the supervisor's pane, a read-only web viewer | CLI now, dashboard specified |

None of the three is a superset. `agent-huddle` is the only one whose product *is* the conversation.
`multi-agent` is the only one with a peer runtime hardened by live runs — budgets, recovery, stall and
mute detection, correlation at the message level. `yasf` is the only one where the run's state machine
was designed apart from its I/O, and it has no code at all, so adopting it means building.

## Where they converge

- **A turn has a model.** `multi-agent/shared/turn.ts` and `agent-huddle/src/seams/turn.ts` describe the
  same object, derived separately. It is the one abstraction in this landscape with two independent
  implementations behind it, and therefore the one worth treating as settled.
- **A supervisor is not the human.** All three separate the agent that coordinates from the person who
  owns the work, in wording even where they differ in mechanism.
- **A run has collateral.** Each project ends a run with files on disk a human can read afterwards. They
  disagree on the format and on whether the collateral is authoritative.
- **Harness choice is admitted to be a choice.** Each project either isolates its harness or says it
  should.

## Where they conflict

Each row is a decision the rewrite has to take, not a bug in one project.

- **Whether peers talk to each other.** `agent-huddle`'s value is that agents hear one another in one
  conversation. `multi-agent` removed the peer-to-peer prompt path deliberately (`docs/adr/0002`) because
  correlation, cost and invented hand-offs were worse than the benefit. Choosing one changes the message
  bus, the router and the run-closing rule together.
- **Who may declare the work done.** The human only (`agent-huddle`), the supervisor (`multi-agent`), or
  the supervisor followed by independent verification (`yasf`). These are different products with
  different failure modes, not three settings of one policy.
- **Whether run state is derived or stored.** `agent-huddle` treats its stored state as a cache and its
  log as the record. `yasf` rebuilds state by replaying events. Replay is the stronger base for a
  dashboard and the larger commitment.
- **What a unit of work is.** One conversation over an ask (`agent-huddle`), one ask with a roster and a
  definition of done (`multi-agent`), one ticket inside a dependency group (`yasf`).

## State of the abstraction in each

- **`agent-huddle`** has ports at its harness edges (`src/seams/`, with the only real implementations in
  `src/real/`), so agent sessions and panes are replaceable. What is *not* separated is presentation from
  coordination: `src/coordinator.ts` both decides who speaks and paints a pane, and `docs/SPEC.md` carries
  harness choices as top-level sections rather than as adapter notes. The chat experience lives in that
  coupling, which is why the best part is also the least liftable.
- **`multi-agent`** localises the harness into `src/herdr/` and `src/pi/`, with the protocol in `src/bus/`
  and the peer lifecycle in `src/peer/` and `src/runtime/`. Its bus assumes processes living in panes and
  messaging over a local socket, so the transport and the room shape are one design.
- **`yasf`** states its seams as work not yet done: `docs/map-0.5.md` lists module seams as an open map
  item, with the cloud version as the reason to hide Mac-specific parts. So the boundary work this survey
  was asked about is unstarted in every project, not awaiting re-derivation.

## Reading this document later

The table above names directories and documents rather than quoting their contents. To re-derive a claim,
open the file it names. If a file has moved, the claim is stale, and so is this survey — which is the
reason it states no sizes, no counts and no positions.
