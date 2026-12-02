# The input strip, and what happens when it dies (#108, #109)

Date: 2026-12-02 · base commit `5fd63bd` on `design/live-room` · one herdr session, one terminal version · rooms
in `~/Documents/dev/finance-hub/_run/011-finance-roundtable`, driven by hand from outside with `herdr`.

Two live probes, each in a scratch herdr tab that was closed afterwards. Neither spent an agent turn: every line
typed named nobody, which the room records as context and answers with `brief —`.

## The strip exists, at the size the plan promised

```bash
herdr pane layout --pane <room>
# room   181x26 @y=0
# strip  181x3  @y=26      ← INPUT_ROWS, directly under the transcript
# agents 14 rows each, @y=29…
herdr api snapshot | rg -o '"label":"[^"]*"'
# "› input" beside the three agent labels
```

## One line typed in the strip reaches the room once

```bash
herdr pane send-text <strip> "hello from the strip"; herdr pane send-keys <strip> enter
herdr pane read <room> --source recent-unwrapped
# 20:01:41 [supervisor] hello from the strip
tail -2 <run>/room.log
# 20:01:41 [supervisor] hello from the strip
# 20:01:41 [room] · brief — nobody was addressed; all 3 agents have it as context
```

One record, and no second copy from the terminal: the room pane's echo is off. The strip's own read shows the
banner `type here - Enter sends it to the room` and a `>` prompt.

A line typed while a turn was running wrote its state to the file the strip tails:

```bash
cat <run>/input-status
# joined the running wave
```

## Killing the strip under a live room

```bash
herdr pane close <strip>
herdr pane read <room> --source recent-unwrapped
# input: the strip is gone - echo restored, type in this pane
herdr api snapshot | rg -o '"label":"[^"]*"'
# still: 🟦 dev1, 🟥 dev2, 🟪 reviewer — the room and its agents keep running
herdr pane send-text <room> "typed after the strip died"; herdr pane send-keys <room> enter
# typed after the strip died                     ← echo is back
# 20:33:01 [supervisor] typed after the strip died
```

That pair is the pre-strip behaviour on purpose: raw echo visible, one room record. Closing with `DONE` left the
room pane alone and `stty -a` reported `echo`; a fresh boot stopped with Ctrl-C behaved the same, with
`state.json` idle and every agent `exited`.

## What these probes do not prove

One terminal, one herdr version, and none of these lines dispatched an agent — the relay is proven for the
human-to-room direction, not for a sustained argument. The zombie-shell case (a pane herdr still lists whose
shell is gone) was not produced. The strip surviving a room that halts was not produced: every probe ended with
`DONE` or Ctrl-C.
