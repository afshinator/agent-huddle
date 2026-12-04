# Two tickets in one session: what the transcript showed, and what it cost

Date: 2026-12-04 · room `repo-dev` · run `013-open-tickets` under this repo's `_run/` · timestamps are the
UTC stamps in that run's `messages.jsonl`, not the local clock in `room.log`.

The room was asked which open tickets to take, then took `#121` and `#116` in turn. 31 human lines, 54 agent
messages, 29 notices, about 47 minutes, three agents exited on the human's `DONE`. Both changes landed on
`run/013-open-tickets`; this note is the evidence, and the collateral it quotes is gitignored.

## What the tickets asked for, and what the room did

```bash
cd _run/013-open-tickets && rg -n 'launch: the worktree moved' room.log
rg -c '"event":"settled"' agents/reviewer/log.jsonl
rg -c '"event":"turn_start"' agents/reviewer/log.jsonl
```

`#121` was a bug with a premise the room confirmed rather than assumed: `#121`'s "nothing enforces it" is
true of the code before the fix, since the launcher's boot step returned the room's exit code and compared no
HEAD. The fix is a report, not a wall — the ticket says so, and the run shows why a wall is not available: at
18:08:51 the human typed `@dev1 commit the code`, and dev1 refused by quoting the room's own rule. A prompt
sentence held with a human pushing against it, and a launcher line is what catches the next room that pushes
harder.

`#116` came with its own live specimen, which is the useful part: at 18:28:15 a tool failure put a five-line,
200-character dump into the room, `Command exited with code 1` included, because the notice was the raw
reason. After the fix, the same event is one line ending in `…` and the whole reason stays in the pane and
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

Three human lines named no handle, and each produced the `brief` notice. The last of them, `commit the code`
at 18:39:37, was pushed to all three agents as context by 18:39:37 and read by nobody, because the human
typed `DONE` sixteen seconds later and a context push is not a task. So an unaddressed line is ingested as
the notice says; the failure mode is narrow and real: a line that arrives when nothing else will run is
ingested and never acted on, and the notice does not say so.

## Where the wall clock went

```bash
cd _run/013-open-tickets && rg -o '"tokens":[0-9]+' agents/dev1/log.jsonl | tail -3
rg -c 'working —' messages.jsonl
```

dev1's late turns report millions of tokens each, and the sum of its last three turns is most of its total.
The mechanism is not a fat context but call count: every tool call resends the turn, so a turn with tens of
calls costs tens of contexts, and those turns took minutes. Sixteen of the room's 29 notices are
`working — Ns, N tool calls, no text yet`, which is the only sign of life during them. A per-turn call bound
would have cut the turn that landed `#116` at 42 calls, so the room kept the notice and no bound.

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
