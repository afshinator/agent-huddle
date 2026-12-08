# A narrowed environment still authenticates: the live turn #141 owed

Date: 2026-12-08 · worktree `run/019-tickets2`, one agent, one turn, no room booted.

The suites can prove what the child's environment *contains* — a marker in the parent never arrives, the baseline
names do — but not that a provider still authenticates once the parent's environment is gone. On this machine that
question is the whole provider path: `providerEnvNames` over the operator's catalogue returns no names, because every
provider there carries a literal key, so the derivation is exercised by fixtures and the turn is what proves the
symlinked `auth.json`/`models.json` still work under the allowlist.

Derive which shape the catalogue is in before reading the result:

```sh
jq -r '.providers | to_entries[] | .key as $k | ($k + ": " + (if (.value.apiKey // "") == "" then "no apiKey" elif (.value.apiKey | test("^[A-Z_]+$")) then "env-name " + .value.apiKey else "literal" end))' ~/.pi/agent/models.json
```

All three providers reported `literal`, so the child needed no provider variable and the environment carried only the
baseline plus the room's own two values.

The run is `RealPiAgentClient` with no `piBin` override — the real binary — one agent on the configured provider, one
turn, and the settled result printed:

```sh
git rev-parse HEAD            # the revision under test
PI_TEST_INTEGRATION=1 bun run ./live-env-probe.ts   # the probe: spawn, prompt "Reply with exactly: OK", settle
```

```evidence
revision: 1ff351b4965765f52b1a88370f1f2628b3443805
observed: 2026-12-08
command: PI_TEST_INTEGRATION=1 bun run ./live-env-probe.ts
output:
{
  "aborted": false,
  "stopReason": "stop",
  "errorMessage": null,
  "lastText": "OK"
}
```

`stopReason: "stop"` with no `errorMessage` and the expected text is a turn the provider finished: the auth was
resolved from the room's linked config, under an environment that no longer carried the operator's shell. The probe
was a scratch file and is not kept; what it did is the four lines above, and the same turn runs as
`PI_TEST_INTEGRATION=1 bun test test/pi-real.integration.test.ts`, which passes.

## What this does not cover

- **A provider whose key arrives through the environment.** No provider on this machine is shaped that way, so the
  derivation is covered by fixture cases only. Proving it needs a catalogue with an env-name `apiKey`.
- **An agent's `bash` tool inside a real room.** The shell half was checked by hand — the narrowed environment with a
  real shell in it, running `git status --short`, `ls` and printing the identity variables — not by a room turn.
- **The herdr pane path.** No room was booted, so nothing here says a narrowed child behaves the same inside a pane.
