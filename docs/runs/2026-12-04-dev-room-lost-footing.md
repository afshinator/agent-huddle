# A dev room on finance-hub, and the two ways it lost its footing

Date: 2026-12-04 · room `dev-room` · run `012-finance-dev` under `~/Documents/dev/finance-hub/_run/` ·
timestamps below are the UTC stamps in that run's `messages.jsonl`, not the local clock in `room.log`.

Two defects were found by reading the run, not by a test. Each quote is one line from the collateral, and
each has the command that finds it again. The collateral is gitignored and dies with the checkout, which is
why the quotes live here.

## The room removed its own worktree and kept dispatching

The human asked for cleanup. dev1 removed the worktree the room was running in.

```bash
cd ~/Documents/dev/finance-hub/_run/012-finance-dev && rg -n 'get rid of stale worktree' messages.jsonl
rg -n 'Working directory does not exist' messages.jsonl | head
rg -n 'context push failed' messages.jsonl
rg -n 'turn failed' room.log
```

> `"text":"@dev1 get rid of stale worktree."` — the human's line

> `agent dev1: tool bash failed: Working directory does not exist: /Users/afshin/Documents/dev/finance-hub-012-finance-dev Cannot execute bash commands.`

> `agent dev2 context push failed: Working directory does not exist: …`

> `[dev1] (turn failed)` — and the same for the other two agents, at shutdown

Every subsequent bash call from every agent failed the same way, both remaining agents' context pushes
failed, and the room kept dispatching until the human closed it. No notice named the missing directory as the
cause, and nothing stopped the room. The work itself was already committed before the removal, so no work was
lost — the defect is that a room can lose its footing and spend turns doing nothing while the transcript shows
only tool noise.

## A mention of an idle agent, typed during a wave, went nowhere

The human addressed the reviewer twice while dev1 and dev2 were arguing.

```bash
cd ~/Documents/dev/finance-hub/_run/012-finance-dev && rg -n '"mentions":\["reviewer"\]' messages.jsonl
rg -n 'fh-wt-position-verdict-join' agents/dev2/log.jsonl | head -3    # what the agents were reading instead
tail -1 agents/reviewer/log.jsonl                                       # the reviewer's last event, before either line
```

> `"mentions":["reviewer"]` — once for `@reviewer do a code-review of the implementation`, once for `@reviewer ping`

> `{"ts":"…","event":"settled","text":"Verified the committed state — …"}` — the reviewer's **last** log entry, which precedes both lines

The reviewer never produced an event after that entry: no tool, no text, no liveness notice. `interject()` in
`src/turn-loop.ts` steers the agents whose turns are in flight and returns, so a mention of an idle agent is
recorded as a message and dispatched to nobody.

## What this run does not prove

One room, one human, one repository. The worktree removal was an explicit instruction from the human, so the
defect is the room's silence and its continued dispatch, not the removal itself. Nothing here says how often a
mention lands during a wave, only that when it does nothing tells the human.
