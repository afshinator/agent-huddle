# The live room — roundtable, run 011 (`_run/011-roundtable2`)

Date: 2026-12-02 · base commit `bffd8c5` on `design/live-room` · one run, one provider set · worktree
`../agent-huddle-011-roundtable2`, detached · ask: none, typed live.

This is the episode `#102` needs: a room with no lead, no ask and no definition of done, in which the
human types the decision, interjects once mid-debate, is asked nothing, and closes the room with `DONE`.

## The episode, and the ceiling it was chosen against

`unattended_turns: 6` in `rooms/templates/roundtable/template.yaml`, and 6 in the run's resolved config:

```bash
rg -n 'interject|unattended_turns' _run/011-roundtable2/run.resolved.yaml
# 7:interject: true
# 8:unattended_turns: 6
```

Six, not a round number: the count is dispatched turns since the human's last line, so six is three
exchanges a side — long enough for the disagreement to form, short enough that the room stops while the
human is still reading. It also has to be below `max_hops` (`12`), because both refuse a dispatch and the
ceiling is checked first; a ceiling at or above the cap could never fire.

## What happened, with the lines it rests on

The room opened idle and did nothing until the human spoke. Two agents argued with nothing prompting them
beyond the decision itself, and the third stayed out until called:

```bash
rg -n '^[0-9]{2}:[0-9]{2}:[0-9]{2} \[' _run/011-roundtable2/room.log | head -4
# 16:11:25 [supervisor] @advocate @critic should a room's ceiling live in the template or in the run?
# 16:11:32 [critic] The effective ceiling belongs in the **run** …
# 16:11:46 [advocate] The record answers it: the ceiling is a property of the room …
```

The human's interjection **joined the wave already running** rather than starting a chain — the one fact
that separates a steer from an ordinary line, and the one the first attempt at this run failed:

```bash
bun -e 'const l=(await Bun.file("_run/011-roundtable2/messages.jsonl").text()).trim().split("\n").map(JSON.parse); for (const m of l.filter(m=>m.from==="supervisor")) console.log(m.ts.slice(11,19), m.chainId.slice(0,4), JSON.stringify(m.text.slice(0,40)))'
# 00:11:25 8195 "@advocate @critic should a room's cei…"
# 00:11:50 8195 "@advocate you are arguing cost; the "
# 00:13:58 34c1 "@advocate @critic keep going: every re…"
# 00:16:11 dab3 "@clerk did they agree on anything?"
```

Two chains carried the turns before the first notice, and the interjection shares `8195` with the line that
started it:

```bash
bun -e 'const l=(await Bun.file("_run/011-roundtable2/messages.jsonl").text()).trim().split("\n").map(JSON.parse); const by={}; for (const m of l) if (m.kind==="agent") by[m.chainId.slice(0,4)]=(by[m.chainId.slice(0,4)]??0)+1; console.log(JSON.stringify(by))'
# {"8195":2,"34c1":6,"dab3":7}
```

`8195` carried two agent turns and ended when the human interjected; `34c1` carried six and ended at the
first ceiling notice. The first run of this room did not look like this: all six of its supervisor lines
had chain ids of their own, because the resolved config carried neither `interject` nor
`unattended_turns` — that defect and its fix are `#102`'s own commit history.

The ceiling fired twice, and both firings name the count and the speaker:

```bash
rg -n 'turns since you last spoke|round closed' _run/011-roundtable2/room.log
# 16:15:32 [room] · 6 turns since you last spoke (unattended_turns=6) — waiting for you
# · round closed after 6 turns · last word @critic
# 16:17:50 [room] · 7 turns since you last spoke (unattended_turns=6) — waiting for you
# · round closed after 7 turns · last word @advocate
```

The second firing reports a count past the ceiling, and that was the behaviour at the time: the check ran at
the wave head, so a wave that queued more than one dispatch carried the count past the limit before anything
read it. The brake held — nothing dispatched after either notice — but the number it reported could exceed
the value the template set. `#105` made the ceiling exact, so a wave that does not fit is now cut; this note
describes the room as it ran, which is why the two notices disagree with each other and with the current spec.

The silence after the first notice was not an ending: the human's `@clerk` line at 16:16:11 resumed the
room, which is what "waiting for you, not finished" means in practice. `@clerk` had said nothing between
the room's first line and that call, and nothing in the config would have stopped it — `dispatch_scope:
anyone` dispatches anyone mentioned, and it was not mentioned. Its prompt held it out, and it answered 12
seconds after being addressed:

```bash
bun -e 'const l=(await Bun.file("_run/011-roundtable2/messages.jsonl").text()).trim().split("\n").map(JSON.parse); const call=l.find(m=>m.kind==="user"&&m.text.includes("@clerk")); const reply=l.find(m=>m.kind==="agent"&&m.handle==="@clerk"); console.log("silent for", Math.round((new Date(call.ts)-new Date(l[0].ts))/1000), "s before the call; answered in", Math.round((new Date(reply.ts)-new Date(call.ts))/1000), "s")'
# silent for 287 s before the call; answered in 12 s
```

The round's last reply addressed nobody, at 16:17:49:

```bash
rg -n 'Decision reached' _run/011-roundtable2/room.log
# 16:17:49 [advocate] Decision reached. The ceiling (`unattended_turns`) lives in the template …
```

What this establishes is the shape and no more: the reply names no handle, which is D50's rule, and the
line is followed one second later by the second ceiling notice. This episode therefore cannot say the
round ended *because* of D50 rather than because the same wave hit the ceiling — both were due at once,
and the ceiling is the brake that reports. The claim the run supports is "the concluding reply supplies
D50's no-mention shape" or the chain terminates; that the termination was D50's would need an episode
whose ceiling is high enough not to fire, which this one does not provide.

And the human's `DONE` is the last thing in the record, as a message rather than a vanished keystroke:

```bash
bun -e 'const l=(await Bun.file("_run/011-roundtable2/messages.jsonl").text()).trim().split("\n").map(JSON.parse); console.log(l.length+" messages; last: "+l.at(-1).kind+" "+l.at(-1).text)'
# 24 messages; last: user DONE
```

## Spend and timing, as the artefacts report them

```bash
bun src/timings.ts _run/011-roundtable2    # per-turn totals, first-token latency and what each turn spent
rg -c '── spend ──' _run/011-roundtable2/room.log   # one block per dispatching chain: 3
```

The final block in `room.log` reports the run's cumulative tokens and cost as the room printed them; the
per-turn figures in `timings.ts` are the ones to quote for anything narrower, since the block's rows are
running totals and nothing in it labels itself final.

## What this run exposed, and where each went

- **The clerk's `bash` calls were refused** by `· agent clerk: tool bash failed: Last message ends with
  '?': answer it and make no changes.` That string is the operator's own pi extension, inherited because
  room agents spawn as `pi --mode rpc` without config isolation. A room's behaviour therefore depends on
  whose machine runs it. Not fixed here: it changes every room's boot path and needs its own ticket.
- **Two spend blocks in a row printed the same numbers**, because the rows are running totals. The header
  now says what the block added (`#102`, commit `1519d20`); this run predates it.
- **The round line had no clock** — it printed through `printLine` while every other room line carries a
  timestamp. Fixed in the same commit, after this run.
- **The ceiling overshot its own value** on the second firing (7 against 6). Documented above as the
  wave-head check, not changed.

## What this run does not prove

One run, one model set, one human. It shows the room does this once under observation: it does not show
that a debate reaches a good decision, that the agents obeyed the human rather than each other, or that a
different `unattended_turns` would behave the same way. The ceiling is demonstrated at 6 and at no other
value. The third agent's silence is a prompt holding it out, not a router exclusion, and the run cannot
distinguish "was briefed and stayed quiet" from "had nothing to say" beyond the fact that it answered
correctly when finally addressed. Human-shaped decisions the room made along the way — whether a ceiling
belongs to a template or a run — are the agents' conclusions, not this repo's.

And one thing this run explicitly cannot separate: the concluding reply named nobody and the ceiling was
due in the same wave, so the round's own end and the brake's are indistinguishable here. D50's rule is
shown in the reply's shape, not in the chain's termination; a run with a ceiling high enough not to fire
would be needed to say which stopped it.
