# The paste probe: this terminal sends no bracketed-paste markers

Date: 2026-12-05 · run `014-open-tickets` under this repo's `_run/` · probe typed by the human in the room's own
input strip · collateral is gitignored, so the observations and the commands that re-derive them are here.

## What was run, and what it printed

In a spare shell in the terminal the human types in:

```bash
cat -v
```

A two-line block was pasted into it. `cat -v` printed the text and **no marker sequence**: neither `^[[200~`
nor `^[[201~`, which are what a terminal that supports bracketed paste wraps a paste in. So bracketed paste is
not available here, and an input reader cannot learn from the byte stream that a paste happened — a paste and
the same characters typed line by line are the same bytes.

```bash
printf '%s\n' "$TERM"
```

Not captured during the probe, and not guessed here. The envelope that is known: macOS, the BSD userland (no
`grep -P`, no `timeout`), `sh` behind the room's relay, and the `herdr` pane the human types in.

## What the same block did to the room

The block was pasted into the live input strip of that room. The commands that re-derive its shape:

```bash
cd _run/014-open-tickets && rg -c 'PASTE PROBE' messages.jsonl
rg -c 'brief — nobody was addressed' messages.jsonl
rg -c '"message":"context.push"' telemetry.jsonl
rg -o '"text":"[^"]{0,40}' messages.jsonl | tail -14
```

What they showed, in words rather than figures: one message per non-empty line, each stored as its own
`supervisor` record with a one-line `text`; a `brief` notice per line; the blank line, the four leading spaces
and the two trailing spaces all gone; and the last line arriving in a later second than the rest, so the relay
submitted as bytes arrived rather than at one boundary.

Two traps this probe taught, both of which cost a wrong answer first:

- Counting a sentinel placed on the block's last line reports one message for a split paste, because the
  sentinel rides in a message of its own. Count a token from the first line.
- A `brief` notice is not evidence of ingestion. Only these lines were pushed as context: the first and the
  last. The rest took the interject path, which announces context it never pushes — filed as `#123`.

## Limits

One terminal, one paste mechanism, one session. A terminal that does send bracketed-paste markers is neither
tested nor claimed here; that would be a second probe. `TERM` was not recorded, so the exact emulator is not
named; the observation stands on the command that was run and its output, not on the app's name.

What this does not settle: whether the relay could preserve newlines if it read in raw mode. That is `#115`'s
job, and this note is the measurement it starts from.
