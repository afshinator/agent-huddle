# Run snapshot fixture: ticket-84

A byte-for-byte copy of the collateral a real room wrote before it booted, kept because `_run/` is
gitignored and would otherwise die with the checkout (D51).

- **Source:** `_run/009-ticket-84/run.resolved.yaml` and its `prompts/`
- **Written by:** `bun src/room-run.ts prepare`, when that room started at 2026-11-28T19:38Z
- **Run note:** `docs/runs/2026-11-28-ticket-84.md`

`run.resolved.yaml` is verbatim: nothing in it was edited to fit the fixture, including its absolute
`room_dir`, which the test makes repo-relative the same way it does for every golden.

`expected.json` is what `loadConfig` derives from that file — the same shape as
`test/fixtures/config-golden/*.json`, with paths repo-relative. The test's claim is that a parser
accepts at least what the old writer produced; regenerate it only when the loader is *meant* to
resolve a snapshot differently, and say why in the commit.
