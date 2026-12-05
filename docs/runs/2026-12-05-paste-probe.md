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

Not read from the pane: `ps -E -p <pane pid>` returns nothing for a process this shell does not own, so the
pane's own environment is not observable from here. What is observable, and what the ticket therefore requires:

```bash
printenv TERM
```

In a shell under the same emulator it reports `xterm-256color`, which is what Terminal.app sets for its panes.
That is an inference about the pane, not a measurement of it, and it is marked as one.

The envelope, each part derived rather than remembered:

```bash
sw_vers -productVersion
defaults read /System/Applications/Utilities/Terminal.app/Contents/Info.plist CFBundleShortVersionString
ps -axo comm | rg -i 'iterm|ghostty|alacritty|kitty|wezterm|warp|terminal'
ps -p $(pgrep -f _run/014-open-tickets/input.sh) -o tty=
```

macOS, the BSD userland (no `grep -P`, no `timeout`), **Terminal.app** as the only terminal emulator running, the
pane's tty from the last command (`ttys010` at the time of writing, itself derived and not typed), and the
room's relay: `sh` behind `herdr`.

## The revision this was observed against

```bash
git -C /Users/afshin/Documents/dev/agent-huddle-014-open-tickets log --oneline -3
```

The room's worktree stood at the commit below its own, which is where the paste was typed.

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

## The raw records, verbatim

Captured here rather than summarised, because a summary is a claim about the records and these are the records:

```text
{"ts":"04:08:50","text":"PASTE PROBE — please read, do not act."}
{"ts":"04:08:50","text":"This block tests the input strip, not the room's work. It is deliberately"}
{"ts":"04:08:50","text":"unaddressed so no agent gets a turn from it."}
{"ts":"04:08:50","text":"What we are checking:"}
{"ts":"04:08:50","text":"1. Whether the strip holds all of these lines as one editable buffer."}
{"ts":"04:08:50","text":"2. Whether anything is sent to the room before Enter is pressed."}
{"ts":"04:08:50","text":"3. Whether the room receives one message, not one per line."}
{"ts":"04:08:50","text":"4. Whether newlines survive exactly, including the blank line above."}
{"ts":"04:08:50","text":"5. Whether indentation survives: this line starts with four spaces."}
{"ts":"04:08:50","text":"6. Whether a code-ish line survives: `if (a && b) { return \"x\" }`."}
{"ts":"04:08:50","text":"7. Whether a trailing double space survives, right here:"}
{"ts":"04:08:50","text":"8. Whether an empty line at the end of the block survives."}
{"ts":"04:08:53","text":"End of paste probe. Marker: PQ-END-4718."}
04:08:50 notice room "brief — nobody was addressed; all 3 agents have it as context"
04:08:53 notice room "brief — nobody was addressed; all 3 agents have it as context"
```

The notice lines are shown once each here; the file holds one per stored message, and
`rg -c 'brief — nobody was addressed'` counts them.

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
