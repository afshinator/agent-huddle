# Offline, a real agent's grep and find run: #140's live half

Date: 2026-12-08 · worktree `run/019-tickets2`, one agent, one turn, `PI_OFFLINE=1` in the room's environment.

The suites prove the link and the diagnosis without a model. They cannot prove what the ticket actually asks: with no
network, a real `pi` child answers a `grep` call and a `find` call, using the tool the room linked rather than a
download. That is this run.

The probe spawns `RealPiAgentClient` with no `piBin` override — the real binary — a room directory of its own, and an
agent whose `--tools` allowlist is `grep,find`. Before the turn it prints the directory pi resolves tools from, so the
link is visible rather than inferred; then it asks for a `grep` for a symbol in this repository and a `find` for a
`package.json`, and reports every tool the agent called and every tool error it hit.

```evidence
revision: 6186761b38814ccadcc5f599002c6590a7747f3a
observed: 2026-12-08
command: PI_OFFLINE=1 PI_TEST_INTEGRATION=1 bun run ./live-tools-probe.ts
output:
scoped bin: fd rg
{
  "tools": [
    "grep",
    "find"
  ],
  "toolErrors": [],
  "stopReason": "stop",
  "error": null,
  "lastText": "I'll run both searches in parallel.\nDONE"
}
```

`scoped bin: fd rg` is the link `linkOperatorTools` makes at spawn; `toolErrors` empty is the fetch never happening
with `PI_OFFLINE=1` — the case that failed before this change, when the room's `bin` was empty and pi tried to
download. The turn settled `stop` with no provider error.

The probe was a scratch file and is not kept. What it did is the four lines above; a machine with `rg` and `fd` in
`~/.pi/agent/bin` reproduces it from the source in this repo's history.

## What this does not cover

- **A machine whose operator has neither tool.** The row `describeToolAbsence` prints is covered by cases, not by a
  live room; nothing here shows what a human reads when the download is attempted and fails for a network reason.
- **The `find` tool's `fd` on a platform pi has no download for.** No such machine was available, which is exactly why
  the third answer says pi did not report why instead of naming a platform cause.
- **A herdr pane.** No room was booted, so the pane path is untouched by this note.
