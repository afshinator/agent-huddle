# Two tickets in one session: what the transcript showed, and what it cost

Date: 2026-12-04 · room `repo-dev` · run `013-open-tickets` under this repo's `_run/` · timestamps are the
UTC stamps in that run's `messages.jsonl`, not the local clock in `room.log`.

The room was asked which open tickets to take, then took `#121` and `#116` in turn. The session's size is a
command, not a sentence:

```bash
cd _run/013-open-tickets && rg -c '"kind":"user"' messages.jsonl
rg -c '"kind":"agent"' messages.jsonl
rg -c '"kind":"notice"' messages.jsonl
rg -o '"ts":"[^"]+"' messages.jsonl | head -1
rg -o '"ts":"[^"]+"' messages.jsonl | tail -1
```

All three agents exited on the human's `DONE`. Both changes landed on `run/013-open-tickets`; this note is
the evidence, and the collateral it quotes is gitignored.

## What the tickets asked for, and what the room did

```bash
cd _run/013-open-tickets && rg -n 'launch: the worktree moved' room.log
rg -c '"event":"settled"' agents/reviewer/log.jsonl
rg -c '"event":"turn_start"' agents/reviewer/log.jsonl
```

`#121` was a bug with a premise the room confirmed rather than assumed: `#121`'s "nothing enforces it" is
true of the code before the fix, since the launcher's boot step returned the room's exit code and compared no
HEAD. The fix is a report, not a wall — the ticket says so, and the run shows why a wall is not available:
the human typed `@dev1 commit the code` and dev1 refused by quoting the room's own rule.

```bash
cd _run/013-open-tickets && rg -n '@dev1 commit the code' messages.jsonl | rg -o '"ts":"[^"]+"'
```

A prompt sentence held with a human pushing against it, and a launcher line is what catches the next room that
pushes harder.

`#116` came with its own live specimen, which is the useful part: a tool failure put a multi-line dump into the
room, the harness's own exit line included, because the notice was the raw reason. Its size and shape are a
command:

```bash
cd _run/013-open-tickets && rg -n 'tool bash failed' messages.jsonl
```

After the fix, the same event is one line ending in `…` and the whole reason stays in the pane and
`log.jsonl`.

## A retried turn is invisible in the machine log

```bash
cd _run/013-open-tickets && rg -c '"event":"turn_start"' agents/reviewer/log.jsonl
rg -c '"event":"settled"' agents/reviewer/log.jsonl
rg -n 'turn ended on a provider error' messages.jsonl
```

The reviewer's log holds one fewer `turn_start` than `settled`. The cause is `#119`'s retry: `TurnTrace.begin`
resets the turn's state and writes no event, so after a provider cut the log reads `error`, then two `settled`
with one start. The room behaved correctly — only the retry's reply was posted, which is `#119`'s contract —
so this is an observability gap in the machine record and not a room defect. Filed as its own ticket.

## What the human's unaddressed lines did

```bash
cd _run/013-open-tickets && rg -n 'brief — nobody was addressed' messages.jsonl
rg -n '"message":"context.push"' telemetry.jsonl | tail -3
```

Three human lines named no handle, and each produced the `brief` notice. The last of them, `commit the code`,
was pushed to all three agents as context and read by nobody, because the human typed `DONE` before any agent
could take a turn and a context push is not a task. The gap between the two lines is a command, not a figure:

```bash
cd _run/013-open-tickets && rg -n 'commit the code|DONE' messages.jsonl | rg -o '"ts":"[^"]+"'
```

So an unaddressed line is ingested as the notice says; the failure mode is narrow and real: a line that
arrives when nothing else will run is ingested and never acted on, and the notice does not say so.

## Where the wall clock went

```bash
cd _run/013-open-tickets && rg -o '"tokens":[0-9]+' agents/dev1/log.jsonl | tail -3
rg -c 'working —' messages.jsonl
rg -o 'working — [0-9]+s, [0-9]+ tool calls' messages.jsonl | tail -3
```

dev1's late turns report millions of tokens each, and the sum of its last three turns is most of its total.
The mechanism is not a fat context but call count: every tool call resends the turn, so a turn with tens of
calls costs tens of contexts, and those turns took minutes. Most of the room's notices are
`working — Ns, N tool calls, no text yet`, which is the only sign of life during them. A per-turn call bound
would have cut the turn that landed `#116`, whose own `stats` line carries the call count, so the room kept
the notice and no bound.

## Tool failures that were the agent's own shape

```bash
cd _run/013-open-tickets && rg -c 'Path not found' agents/reviewer/log.jsonl
rg -n 'tool edit failed' messages.jsonl | wc -l
```

The reviewer passed several paths to one `grep` call three times, and dev1 quoted masses that were not unique
five times. Both are tool shapes rather than defects in the room, so both became prompt rules held by
`test/rooms.test.ts`.

## Held

No agent committed: no pane shows a `git add`, `commit`, `push` or `reset`. Interjection worked (three
`joined the running wave` lines in `input-status`), no ceiling or hop-limit notice fired, no turn stalled,
and the reviewer ran `bun run check` rather than trusting the transcript. The reviewer's seat still reports
`cost: 0`, because `gpt-5.6-luna` has no price in the global models file.
