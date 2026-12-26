# Runbook

The operating procedure for a supervised room. Everything here is a command you can copy; the
reasoning lives in `docs/SPEC.md` and `docs/decisions.md`.

A room is a **template** (agents, budgets, prompts) plus a **run** (an ask, a worktree, a branch). The
room's agents write real files, so every run happens in a linked worktree, and nothing is pushed.

## 1. Before the first run

- `bun`, `git`, `gh` (authenticated: `gh auth status`) on `PATH`.
- `herdr` on `PATH` for panes; without it the launcher runs headless.
- The target repo has `_run/` in its `.gitignore` (a warning, not a refusal — check it yourself).
- The target repo is a git working tree. Its uncommitted changes are not in the worktree; commit or
  accept that the room will not see them.

## 2. Check ticket wording and start a ticket run

Before publishing a ticket draft, check the bytes that get filed — no scratch file in between:

```sh
bun src/prose-measurements.ts --stdin < <draft.md>
bun src/prose-measurements.ts --issue <n> [--repo <path>]
```

The first reads the body from standard input, so `gh issue create --body-file - <<<"$body"` and an editor buffer can
be checked before they are filed. The second reads an issue's body through `gh issue view <n> --json body` in
`--repo` (default: the current directory) and checks it, which is how an already-filed body is rechecked in place,
after an edit rather than before. A path argument checks that file and is unchanged. Combining a path with
`--stdin` or `--issue`, or `--stdin` with `--issue`, is a usage error naming both rather than one silently winning.

Exit `1` reports known copied-inventory values, source line locators, or a line position stated in words (a guard said to sit at a given line or a range of lines); replace them with a scoped command or symbol/search, or mark the position as the assertion with `line-is`, `expect`, `asserts` or `exactly`. Numeric requirements, IDs, dates, commands and regression expectations are allowed. To preserve captured results as historical evidence, use a fenced `evidence` block with `revision`, `observed` (`YYYY-MM-DD`), `command`, and `output:` fields. Historical values in inline prose are not exempt; keep full outputs in an `evidence` fence. This records an observation; it does not prove the result or query is true now. The check covers documented patterns only.

Ticket preflight runs the same check before claim-check. A prose violation stops the launch without entering the prep room; fix the ticket wording and rerun. `--no-claims` skips both ticket checks. `--check` stops before ticket preflight; a run without `--issue` has no ticket body to check. Direct GitHub edits and prose inside exempt code fences are not intercepted.

- The launcher reads every blocker phrase inside `## Dependencies` as an edge, so an ordering sentence belongs in `## Approach`; re-run `./rooms/launch.sh --repo . --issue <n> --check` after editing the body, not before.

## 2.1 Start a ticket run

```sh
cd ~/Documents/dev/agent-huddle
./rooms/launch.sh --template ticket-resolver1 --repo ~/Documents/dev/finance-hub --issue 54 --slug ticket-54 --check
```

`--check` reports and creates nothing: the repo, `_run/` being ignored, the base commit and whether the
checkout is clean, whether `run/<slug>` is free — that row appears only when the launch will create the
branch, so a `--detach` check omits it — and whether `gh` is authenticated. Fix anything marked
`FAIL`; `warn` lines are yours to accept.

Then the same command without `--check`. It fetches the ticket, writes the ask, creates the
worktree on `run/<slug>`, warms the dependencies, and boots. `--dry-run` does everything except boot.

The ask needs no editing. `--issue` writes the ticket's **whole body verbatim** into `task:` — its
constraints, its dependencies, its out-of-scope list — and its acceptance-criteria section into
`definition_of_done:`. Nothing about the ticket is left for you to retype.

**Preconditions that refuse the run.** Beyond the label, the launcher reads GitHub's native dependencies:
a ticket blocked by an open issue is refused, naming it (`blocked by #64 (open)`), and `--ignore-blockers`
is the deliberate override. Both sources are read: the native links, and `## Dependencies` lines that open
by naming what the ticket waits for. A ticket whose only block is prose still refuses — that is the case a
native-only gate would have waved through. A ticket can be `ready-for-agent` and still be unsafe to dispatch — #54 is
exactly that: triaged, and blocked by #64. The gate reads the tracker, not the prose in the body, so also
read the ticket's own Dependencies section.

**The ask, if you ever do need to change it.** Editing is optional, not a step. If you change
`_run/<run>/run.yaml`, relaunch the same command — an existing ask is kept, never regenerated:

```sh
# 1. write the ask and prepare everything, without booting
./rooms/launch.sh --template ticket-resolver1 --repo <repo> --issue 54 --slug ticket-54 --dry-run

# 2. edit <repo>/_run/00N-ticket-54/run.yaml

# 3. boot with that ask: an existing run.yaml is kept, never regenerated
./rooms/launch.sh --template ticket-resolver1 --repo <repo> --issue 54 --slug ticket-54
```

Step 3 prints `reusing the ask at …`. Delete that file and re-run step 1 if you want it regenerated from
the ticket. The worktree is reused and the resolved config is re-prepared from your edited ask.

## 3. What you should see

1. One `launch:` line naming what was created — `template=… run=… worktree=… branch=… deps=clone|install` — and nothing
   else from the launcher unless a precondition warned or failed. A `launch: warn` row is the one row to read before
   the room takes the screen.
2. A banner, the brief, and a layout line; one pane per agent the template lists — derive them with
   `rg -n "^  - id:" rooms/templates/<name>/template.yaml` — each titled with the mark `src/colors.ts` gives it.
3. The lead's triage line: `bug, ready-for-agent, P2` — or a warning that the ticket was never triaged.
4. Gate 1: dev1 reports `true/false/cannot check` per claim; the reviewer does its own pass.
5. Gate 2: dev1 commits on `run/<slug>`; the reviewer runs the project's checks and rules `go` or
   `pushback`.
6. `DONE`, then the `── spend ──` block.

Nothing needs typing: the lead is dispatched with the startup task. Typing in a pane sends that agent a
message; typing in the chat sends it to the lead.

## 4. Stop a run

`Ctrl-C` in the chat pane. The turn in flight reads as `cancelled`, panes close, state is saved. A second
`Ctrl-C` kills it harder and can leak panes.

## 5. After DONE

```sh
# what the room actually produced
git -C <repo>-<slug> log --oneline -3
git -C <repo>-<slug> show HEAD

# where the time and the money went (per turn, including tokens and cost)
bun src/timings.ts <repo>/_run/00N-<slug>

# merge, then remove the worktree and the branch
git -C <repo> merge --no-ff run/00N-<slug> -m "Merge run/00N-<slug>: <what it did> (closes #54)"
git -C <repo> worktree remove <repo>-<slug>
git -C <repo> branch -d run/00N-<slug>
```

The room posts its own comment on the ticket at DONE (branch, commit, criteria, checks, what it did not
verify, and a line saying an AI wrote it). A refusal is your judgement.

Keep `run.yaml` and `notes.md` in `_run/00N-<slug>/`; the rest is runtime. Cleaning a finished run:

```sh
rm -rf <repo>/_run/00N-<slug>/{agents,state.json,messages.jsonl,room.log,telemetry.jsonl,run.resolved.yaml,summary.json,prompts}
```

Never edit a finished run's files: they are the record of what happened, including the `stats` lines that
say what each turn cost.

## 6. Troubleshooting

| Symptom | Cause | What to do |
|---|---|---|
| `launch: worktree refuse — … not merged` | the run's worktree is behind the base and its branch has unmerged work | merge or delete that branch yourself, or use a new `--slug` |
| `launch: worktree refuse — … HEAD … could not be read` / `status could not be read` / `run branch does not exist` | git could not answer one of the replacement checks, so the launcher refused rather than replace | check the worktree and branch yourself; remove them manually only after verifying what they hold, or use a new `--slug` |
| `launch: kept <path> — not created by this launch; remove manually after verifying (see RUNBOOK §5)` | a refused launch left a pre-existing run directory, reused worktree or branch that it did not create | prove the branch is contained (`git -C <repo> merge-base --is-ancestor run/<slug> HEAD`), then remove it with the commands in section 5 (`git worktree remove`, `git branch -d`, `rm -rf` of the runtime files); `--reuse-live` does not authorize deletion |
| `launch: refused — <runDir> has damaged or invalid state.json (…)` | the run directory's `state.json` is unreadable, corrupt, or not the room-state shape (not an object, missing or non-object `agents`, a non-object agent runtime, or a missing/unknown `status`) | inspect or restore `state.json`; `--reuse-live` launches into it anyway and does not weaken cleanup ownership, and a missing `state.json` reads as no room instead of this refusal |
| the summary line names a branch whose old worktree was behind and merged | the worktree was replaced from the base; that is the normal redo, and it is quiet because nothing is wrong | nothing |
| `launch: FAIL git working tree` | wrong `--repo`, or not a repo | pass the repo root |
| `launch: FAIL git working tree — <path>: does not exist`, or `: is not a directory` | the `--repo` path cannot be a working directory, so nothing was spawned or created | pass the path of a checkout that exists |
| `launch: FAIL repository root — <path> is inside <toplevel>; pass the repository root` | `--repo` names a subdirectory of a checkout, so a run would be created inside it and a room booted there | pass the checkout's root, which is the `<toplevel>` the row names |
| `launch: warn checkout clean — N uncommitted path(s)` | your checkout has changes | they will not be in the worktree; commit them or accept it |
| `launch: warn branch run/…` | a branch by that name exists | the worktree decision handles it; a fresh `--slug` avoids it |
| `launch: refusing — #54 is needs-info` | triage has not cleared the ticket | triage it, or `--any-state` if you know better |
| `deps=install` in the summary line instead of `deps=clone` | the branch changed the lockfile, or no source `node_modules` | expected: the install writes what the copy would have |
| `launch: warm refused — … both present` | two lockfiles | delete the stale one |
| `· agent <id> context push failed` | the agent's `pi` session is not answering | check `_run/<run>/agents/<id>/stderr.log`; the turn continues without it |
| `· settle timeout` | the turn ran past `turn_timeout_ms` | what it wrote is kept and the chain continues; raise the template's timeout if it recurs |
| run ends with no `DONE` | hop cap, halt, or a refusal | read the lead's last block and `docs/STATUS.md`'s known limits |
| `launch: input — stdin is not a terminal, so there is nowhere to type` | the room was started where its own stdin is not a terminal, so it gets no strip and closes when boot ends | launch from a herdr pane: `HERDR_PANE_ID` set and a tty stdin are what earn the strip |
| the room prints its banner and then returns to the prompt with nothing typed | same cause: the reader saw end-of-input at once and the room shut down | the line above says which of the two it is; relaunch from a herdr pane |
| `input: the strip is gone - echo restored, type in this pane` | the `› input` pane is gone, or the strip program died inside it while the pane stayed (the pane then shows a shell and takes nothing) | nothing to do: type in the room's own pane, which is echoing again. Relaunch for a strip. The watch stops itself, so the line appears once |
| panes left open after a hard kill | `kill -9` skips shutdown | `herdr pane close <id>` for each labelled pane |
| `_run/` not ignored | the repo's `.gitignore` | add it before the room writes there |
| a room notice saying input is not reaching it, naming a pane | the pane named by `HERDR_PANE_ID` is not the terminal the room reads — the room booted somewhere else, or another program is reading that pane | launch into a tab of its own (`herdr tab create`, then run the launcher in it). The room carries on: this is a warning, not a refusal, and typing will be lost until it is relaunched. Re-derive: `rg -n 'input is not reaching' _run/<run>/room.log` |
| provider reports `cost unknown` / `$0.0000` | the model is unpriced there | tokens are the only signal; `bun src/timings.ts` shows them per turn |

## 7. Where the record is

| File | What it answers |
|---|---|
| `_run/<run>/room.log` | what a human saw, no timestamps |
| `_run/<run>/messages.jsonl` | every message, with ids and origins |
| `_run/<run>/agents/<id>/log.jsonl` | `spawned`, `turn_start`, `delta`, `tool_start`, `tool_end`, `stats`, `settled`, `error`, `shutdown` |
| `_run/<run>/telemetry.jsonl` | `agent.turn` spans, settle latency, `dispatch` events naming what queued whom |
| `_run/<run>/summary.json` | per-agent tokens, cost, tool calls |
| `bun src/timings.ts _run/<run>` | per turn: total, first event, tool time, longest gap and its predecessor, tokens and cost |
