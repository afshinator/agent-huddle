# Run snapshot fixture: ticket-84

A copy of the collateral a real room wrote before it booted, kept because `_run/` is gitignored and
would otherwise die with the checkout (D51).

- **Source:** `_run/009-ticket-84/run.resolved.yaml` and its `prompts/`
- **Written by:** `bun src/room-run.ts prepare`, when that room started at 2026-11-28T19:38Z
- **Run note:** `docs/runs/2026-11-28-ticket-84.md`

## What is verbatim, and the one line that is not

Everything is byte-for-byte as the old writer produced it — the ticket body, the agents, the prompt
paths, the key order — with one exception: `room_dir`.

The original line records the machine that ran it:

```
room_dir: /Users/afshin/Documents/dev/agent-huddle/_run/009-ticket-84
```

A copy of that cannot be position-independent. Two things follow, and both are deliberate:

- here it reads `/run/009-ticket-84`, an absolute path that exists on no machine, since nothing in
  the test reads or writes the room directory and the loader only resolves it;
- the golden normalises any path outside the checkout to `external:<basename>`, so whether the suite
  runs in the main checkout, in a worktree one level down, or in a detached one, it derives the same
  value. Without that rule the same snapshot produces `_run/009-ticket-84` in the checkout and
  `../../009-ticket-84` in a worktree, and this test would only pass where it was baselined.

## The golden

`expected.json` is what `loadConfig` derives from the file above — the same shape as
`test/fixtures/config-golden/*.json`, with paths normalised the same way. The claim is that a parser
accepts at least what the old writer produced. Regenerate it only when the loader is *meant* to
resolve a snapshot differently, and say why in the commit: a rebaseline with no reason is the defect.
