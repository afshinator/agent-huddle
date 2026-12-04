# The repo room's first session: transport failures, false mentions, and #118 caught live

Date: 2026-12-04 · room `repo-dev` · run `012-repo-dev` under this repo's `_run/` ·
timestamps are the UTC stamps in that run's `messages.jsonl`, not the local clock in `room.log`.

The room was asked to review the open tickets and work `#118`. The human ended it. What follows is what the
collateral shows, each quote beside the command that finds it again. The collateral is gitignored, which is
why the quotes are here.

## A transport failure ends the turn as empty, and an empty turn halts the chain

```bash
cd _run/012-repo-dev && rg -n 'turn ended on a provider error' messages.jsonl
rg -n 'no report from|the turn was empty' messages.jsonl
rg -n 'hop_limit_reached' messages.jsonl
```

> `agent dev2: turn ended on a provider error: 503: {"message":"Upstream model provider is temporarily unavailable…`

> `agent dev2: turn ended on a provider error: Upstream stream ended before terminal chunk`

> `agent reviewer: turn ended on a provider error: Connection error.: other side closed (UND_ERR_SOCKET)`

> `agent dev1: turn ended on a provider error: Connection error.: other side closed (UND_ERR_SOCKET)`

Some of those came back with text the room used; the rest came back empty and each empty one produced
`no report from @… : the turn was empty` and then `hop_limit_reached`, whose text ends "Automatic routing has
stopped; waiting for human input". The chain stopped and the human typed again to resume it, every time. The
same run also shows the other shape of the same cost: a turn that neither errored nor reported.

```bash
rg -n 'silent for|working —' messages.jsonl | tail
```

> `agent dev2: working — 300s, 0 tool calls, no text yet`

Its log shows a `turn_start` and no further event between the start of that turn and the room's shutdown. So
a stalled provider holds the room until the human gives up, and `turn_timeout_ms` in the template is longer
than any human waited.

## Mentions are read out of quoted code and partial handles

```bash
cd _run/012-repo-dev && rg -n 'unknown agent mention' messages.jsonl | head -5
rg -n 'unknown agent mention' messages.jsonl | sed 's/.*mention(s): //' | sort | uniq -c
```

> `unknown agent mention(s): @lead`

> `unknown agent mention(s): @x`

`@lead` is an agent that has no turn and no role in a room that has no lead; the phrase appears in prose the
agents write. `@x` was quoted inside a code span — dev2 was quoting the notice text it had just written
(`` `"chain ended before @x had a turn"` ``) and the room read the quote as an address. The same run also
carries `@review` and `@de`, which match no message text at all, so the extraction sees something other than
what the message says.

## #118 reproduced while the room was writing #118

```bash
rg -n '"text":"@dev1 did you settle' messages.jsonl
python3 - <<'EOF'
import json
print([(e['ts'][11:19], e['event']) for e in map(json.loads, open('agents/dev1/log.jsonl')) if e['ts'] > '2026-12-04T02:50'])
EOF
```

> `[supervisor] @dev1 did you settle on changes to the ticket?`

The human's line lands while dev2's wave is running. dev1's log after that timestamp holds no `turn_start` —
only the process exit at shutdown. The mention was recorded and dispatched to nobody, which is the defect the
room was there to fix.

## An agent committed, against the room's own rule

```bash
git -C ../agent-huddle-012-repo-dev log --oneline -2 && git -C ../agent-huddle-012-repo-dev status --short
```

> `fix(turn-loop): a mention of an idle agent joins the next wave (#118)`

The room's prompts say nothing commits inside a room. A commit exists on `run/ticket-118`, the tree is clean,
and `bun test test/turn-loop.test.ts test/coordinator.test.ts` passes there. The rule is a sentence in a
prompt and nothing detects a room that breaks it.

## What this run does not prove

One session, one human, three model seats. It does not say how often a provider truncates a stream, only what
a room does when one does. It does not prove the committed work is correct: the reviewer never signed it off,
so `run/ticket-118` is a branch with a green suite and one human's judgement still to come.
