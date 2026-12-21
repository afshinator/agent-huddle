# Concurrent chat rooms and herdr pane targeting

## Question

When herdr is running in one terminal and a chat-room is running in it, opening another terminal to launch another chat-room appeared to merge sessions. Are multiple chat-room sessions supported, and what could cause pane/session merge?

## Evidence (checked in code and live state)

### Live environment / running rooms

- `herdr session list`: one running session (`default`).
- This shell had no `HERDR_*` env vars.
- Concurrent chat rooms were observed as separate processes/runs (separate launch/coordinator process pairs, separate run config files, separate worktrees).
- `ps eww` on those coordinator processes showed each had `HERDR_ENV` enabled and its own `HERDR_PANE_ID`.
- `herdr tab list` showed separate tabs in the same workspace, each with its own pane set.
- `herdr pane list` / `herdr pane layout --pane <room-pane-id>` showed each room’s panes isolated to its own tab, with pane cwd/worktree and input-strip paths pointing at that room’s run.

### Code paths

- Room/run isolation:
  - `src/config.ts` (`loadConfig`) resolves `room_dir` per run (default/collateral beside run when `template:` is used).
  - `src/real/pi-agent-client-real.ts` (`spawn`) starts each agent as `pi --mode rpc` with `--session-dir <roomDir>/agents/<id>/sessions` and `--session-id <id>`.
  - `src/launch-plan.ts` / `src/launch.ts` (`liveRoom` / room step) refuse launching into the same unfinished run dir unless `--reuse-live`; different runs are not blocked by this guard.
- Pane targeting (`src/real/herdr-pane-manager-real.ts`, `readLayout` / `splitPane`):
  - `readLayout()` uses `process.env.HERDR_PANE_ID`; when set it runs `herdr pane layout --pane <id>`, when unset it runs `herdr pane layout --current`.
  - It treats the layout’s focused pane as the room/chat pane and splits that pane (`herdr pane split <target> ...`).
  - No herdr session/workspace/socket selector is passed; `herdr pane` commands expose no session flag (`herdr pane --help`).
- Pane enablement (`src/index.ts`):
  - Panes are enabled when `HERDR_ENV` is set to its enabled value (see `src/index.ts`).
  - Input strip is created only when stdin is a TTY and `HERDR_PANE_ID` is set.
  - When panes are enabled but `HERDR_PANE_ID` is missing on a TTY, the room logs/warns “no HERDR_PANE_ID in this pane, so the room has no strip of its own” and continues with panes enabled (no strip).
- Launcher env (`src/launch-plan.ts`, `defaultDeps().boot`):
  - Boot defaults `HERDR_ENV` to enabled when unset; disables only when `herdr` is not on `PATH`.

## Findings

- **Multiple chat-room sessions/runs are supported as separate processes.** Proven by two concurrent coordinators with separate run dirs, worktrees, pi session dirs, tabs, pane sets, and input strips.
- **No explicit “concurrent rooms supported” product claim found** in `README.md`, `docs/STATUS.md`, or `docs/SPEC.md`.
- **Not a herdr named-session merge.** agent-huddle does not select herdr sessions; only herdr `default` was running.
- **Plausible merge mechanism (code-proven):** launching a second room from a plain terminal (no `HERDR_PANE_ID`) with herdr available and `HERDR_ENV` defaulting on makes the pane manager fall back to `herdr pane layout --current` and split the currently focused herdr pane/tab. The second room’s agent panes would be created in that focused tab, while coordinator stdout/stdin remains in the launching terminal and no herdr input strip is created. This matches “merged panes/sessions” appearance. Not reproduced by mutating live rooms.

## Confirmation signals

- Second launch env/stdout: `HERDR_PANE_ID` present or missing; `launch: input — no HERDR_PANE_ID...` warning (`src/index.ts`).
- Focused pane at launch time: `herdr pane current` / `herdr pane layout --current`.
- Whether launch ran inside a herdr-managed pane vs a plain terminal.

## Disposition

- Live evidence items (herdr version/session list, pane/tab isolation): no action needed (evidence only).
- Missing explicit concurrent-rooms support statement in docs: no action needed for this diagnosis; owner is the user if a `docs/STATUS.md` note is wanted.
- `readLayout()` falls back to `--current` when `HERDR_PANE_ID` is unset (`src/real/herdr-pane-manager-real.ts`): action candidate — gate/remove fallback so pane layout cannot target the focused tab without an explicit room pane id; add a test for missing `HERDR_PANE_ID`. Owner: maintainer, only on explicit request (behavior change).
- Panes enabled with `HERDR_ENV` enabled even without `HERDR_PANE_ID` (`src/index.ts`): action candidate — create pane manager only when both `HERDR_ENV` is enabled and `HERDR_PANE_ID` is set, otherwise run headless (keep warning). Owner: maintainer, only on explicit request.
- Launcher defaults `HERDR_ENV` to enabled (`src/launch-plan.ts`): no action needed; merge risk comes from fallback/enablement behavior above.
- Reproduction by launching another room was intentionally not performed (would mutate panes).
