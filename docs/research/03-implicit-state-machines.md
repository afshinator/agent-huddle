# Implicit state machines audit

Read-only audit of clusters of fields representing one entity's lifecycle: booleans, nullable timestamps, loose strings/enums paired with flags, and multi-step flows driven by scattered guards. Files were not modified. Candidates are sorted by risk rank descending.

## 1. Launch / run collateral lifecycle — HIGH

### Fields and mutation sites

- `LaunchFlags` (`src/launch-plan.ts:33-54`): `issue`, `runFile`, `template`, `dryRun`, `checkOnly`, `branch`, `warm`, `noClaims`, `anyState`, `ignoreBlockers`, `prepRan`, `reuseLive`.
- `Launch` (`src/launch-plan.ts:55-66`): `slug`, `runFile`, `runDir`, `worktree`, `template` (mutated at `src/launch-plan.ts:399-403`), `name`.
- `LaunchFacts` (`src/launch-plan.ts:68-84`): `worktreeAction`, `claimsStatus`, `created`, `branch`, `prepRan`, `templateRequested`, `config`, `warm`.
- `Step` union (`src/launch-plan.ts:86-104`); plan built in `planLaunch` (`src/launch-plan.ts:121-188`).
- Executor facts initialized at `src/launch-plan.ts:313-318`; mutated in `case "worktree"` (`src/launch-plan.ts:423-447`), `case "claims"` (`src/launch-plan.ts:448-455`), `case "prepare"` (`src/launch-plan.ts:410-422`), `case "ask"` (`src/launch-plan.ts:370-409`), `case "warm"` (`src/launch-plan.ts:494-506`).
- `WorktreeAction` / `worktreeAction()` (`src/launch.ts:125-160`), `cmdWorktree` (`src/launch.ts:478-499`); `liveRoom()` / `readRoomState()` (`src/launch.ts:82-123`); run name reuse (`src/run-slug.ts:12-44`); `prepareRun` overwrites collateral (`src/room-run.ts:87-124`).

### Inferred states and transitions

```
slug resolved -> check -> ask (run.yaml) -> prepare (run.resolved.yaml, prompts/)
  -> worktree: create | reuse | replace | refuse
  -> claims (skipped if issue null): 0 green | 1 disagree | 2 tool missing | 3 prose violation
  -> cleanup (on nonzero claims) -> prep -> reAsk | stop | hardStop | proseStop
  -> [warm] -> summary -> dryRun | boot -> reportMoved
```

### Contradictory combinations allowed by types

- `LaunchFacts` is built as `Partial<LaunchFacts>` and cast to `LaunchFacts` (`src/launch-plan.ts:554-562`); `claimsStatus` can be `undefined`, distinguished from `0` only by the `flags.issue === null` branch at `src/launch-plan.ts:133-136`.
- `reuseLive: true` together with a refusing claims status: the room guard is skipped (`src/launch-plan.ts:123`), but `cleanup` still removes `runDir` and the worktree unconditionally (`src/launch-plan.ts:456-467`) and may delete `run/<slug>` (`src/launch-plan.ts:146,464-465`).
- `created` is true for both `create` and `replace` (`src/launch-plan.ts:430`), so a replaced launch's pre-existing branch is treated as this launch's own (`src/launch-plan.ts:146`).
- `worktreeAction === "reuse"` with a claims refusal: cleanup still deletes a reused worktree/run directory because deletion is not gated on `created`.
- `flags.issue === null && flags.runFile === null` is accepted; `dryRun`, `checkOnly`, `reuseLive` are independently combinable; `prepRan` can be true while `templateRequested` is false and vice versa.
- `Launch.template` is mutable during `ask` (`src/launch-plan.ts:399-403`); `launchOf` computed `name` from the pre-mutation template (`src/launch-plan.ts:197-206`).

### Missing guards

- `case "cleanup"` does not check whether the run directory/worktree was created by this launch, whether the room is live, or whether `--reuse-live` was set (`src/launch-plan.ts:456-467`).
- `case "room"` treats missing or unreadable `state.json` as not live (`readRoomState` returns null, `liveRoom` false, `src/launch.ts:96-123`), so a damaged state file allows overwriting an existing run directory via `prepareRun` (`src/room-run.ts:87-124`).
- `case "worktree"` trusts stdout cast to `WorktreeAction` (`src/launch-plan.ts:428-430`); only unknown values are rejected afterwards (`src/launch-plan.ts:443-445`).
- `nextRunName` reuses an existing named run directory (`src/run-slug.ts:24-32`) without requiring the `room` check to have passed when `--reuse-live` is given (`src/launch-plan.ts:123`).

### Cross-boundary risks

- Writes/deletes on disk: `_run/<slug>` (`run.yaml`, `run.resolved.yaml`, `prompts/`, `state.json`, `notes.md`) and sibling git worktrees/branches.
- `reportMoved` reads git state after boot (`src/launch-plan.ts:526-535`); wrong collateral state creates orphaned or deleted branches.
- No DB/HTTP boundary.

### Risk

HIGH — destructive git/worktree and run-directory deletion.

---

## 2. Room / agent / chain lifecycle — MEDIUM

### Fields and mutation sites

- `RoomStatus`, `AgentStatus`, `ChainState`, `AgentRuntime`, `RoomState` (`src/state.ts:1-34`).
- Persisted JSON via `RoomStore.writeState` / `readState` (`src/store.ts:69-103`); rebuilt by `reconcileState` (`src/store.ts:118-145`).
- Coordinator fields `roomState`, `roomStatus`, `stopping`, `bootFailure`, `cwdFault`, `inFlight` (`src/coordinator.ts:152,183-190`).
- Mutations: boot idle `src/coordinator.ts:379-380`; submit sets `roomStatus = "active"` and all agents `busy` (`src/coordinator.ts:647-649`); post-loop clears `busy -> idle` (`src/coordinator.ts:656-657`); settle handler sets agent `idle` + `lastActivityAt` (`src/coordinator.ts:472-475`); shutdown sets `exited` (`src/coordinator.ts:771-776,792`); abortBoot sets `exited`/`error` (`src/coordinator.ts:807-820`); `updateChainState` (`src/coordinator.ts:829-833`); persist writes `roomStatus` into `roomState.status` (`src/coordinator.ts:836-840`); room fault sets `halted` (`src/coordinator.ts:970-1006`); agent error sets agent `error` and room `halted` (`src/coordinator.ts:983-1006`).
- Chain mutations in `src/turn-loop.ts:495-509` (create `active`), `1010-1011` (`wrap_up`, `nudgeIssued`), `1070-1083` (`dispatchedAgentIds`, `unreportedAgentIds`), `1243-1245` (`halted`), `1261-1281` (ticket fields).
- External readers: `liveRoom` / `readRoomState` (`src/launch.ts:82-123`).

### Inferred states and transitions

```
Room:   idle --submit--> active --chain completed/cancelled--> idle
                         active --chain halted / agent error / cwd fault--> halted
                         any --shutdown--> idle unless halted

Agent:  starting --spawn--> idle --submit--> busy --settle--> idle
                                   |--provider/protocol error--> error
                                   |--shutdown--> exited
        error --settle--> idle     (no guard prevents this)
        idle/busy --shutdown--> exited
        crash --no coordinator transition--> stale idle/busy

Chain:  (none) --new submit--> active --max_hops--> wrap_up --DONE--> completed
                                                     |--halt/abort--> halted
                             active --DONE/unreported guard--> completed/halted
```

### Contradictory combinations allowed by types

- `RoomState.status: "idle"` with any `AgentRuntime.status: "busy"` is representable and reachable during the window after `updateChainState(null)` persists idle (`src/coordinator.ts:829-833`) before post-loop clears busy (`src/coordinator.ts:656-657`).
- `AgentRuntime.status: "exited"` with `pid`/`paneId` still set (`src/coordinator.ts:771-776`, `807-818`).
- `AgentRuntime.status: "error"` followed by `idle` for the same agent on `settled` (`src/coordinator.ts:472-475` vs `983-989`), including while the room is `halted`.
- `RoomState.status: "halted"` with `chain === null` (`appendRoomFault`, `src/coordinator.ts:969-981`) or with `chain.status === "active"` (`handleAgentError`, `src/coordinator.ts:993-1005` never changes chain status).
- `ChainState.status: "wrap_up"` with `nudgeIssued: false`, or `"active"` with `unreportedAgentIds` containing ids not in `dispatchedAgentIds`; JSON is read with a blind cast (`src/store.ts:95-101`).
- `RoomState.chain === null` after `completed` loses chain outcome/hop count while `status` may still be `halted` from a prior fault.

### Missing guards

- `submit()` sets every agent `busy` without checking `roomStatus === "halted"`, `cwdFault`, or target set (`src/coordinator.ts:646-649`), overwriting a halted room back to `active`.
- `handleAgentError` sets room `halted` but never cancels or closes the chain (`src/coordinator.ts:993-1006`), and a later settle can flip the errored agent back to `idle`.
- `shutdown()` marks every agent `exited` regardless of whether it spawned or exited (`src/coordinator.ts:771-776`).
- `updateChainState` stores any chain passed to it with no chain-id compare against the current submit (`src/coordinator.ts:829-833`).
- `reconcileState` always resets `status: "idle"` and `chain: null` (`src/store.ts:139-145`), erasing a persisted `halted` reason.

### Cross-boundary risks

- `state.json` is persisted and read by the launcher to decide whether `_run/<slug>` is live (`src/launch.ts:82-123`).
- `messages.jsonl` carries `chainId`, `hop`, `kind` constructed from the same state (`src/turn-loop.ts:1288-1310`); `test/fixtures/run-snapshots/` encode expected state shapes.
- Agent status is also read by tests/UI panes.

### Risk

MEDIUM — persisted state crosses into launch gating and user-visible room status; contradictions mostly block or misreport rather than corrupt source code.

---

## 3. TurnLoop chain / turn / queue lifecycle — MEDIUM

### Fields and mutation sites

- `SubmitResult` (`src/turn-loop.ts:197-207`).
- Private state (`src/turn-loop.ts:255-299`): `trace`, `active`, `faulted`, `pendingInput`, `midWaveTurns`, `currentChain`, `ticketChain`, `pendingChainTurn`, `timeoutRetries`, `unattendedTurns`, `ceilingHit`, `lastReplies`, `isStoppingHook`.
- Mutations: `budget`/`interjecting`/`faulted` (`src/turn-loop.ts:360-386`); `takeIn` steer/queue/mid-wave dispatch (`src/turn-loop.ts:404-482`); `submit` creates chain `active` (`src/turn-loop.ts:495-509`); `runChain` sets/clears `currentChain`, clears `ceilingHit`/`timeoutRetries` (`src/turn-loop.ts:524-541`); `settleOrphanTurns` and `dropQueuedInput` (`src/turn-loop.ts:552-578`); wave loop (`src/turn-loop.ts:636-772`); `routeReply` ticket advance (`src/turn-loop.ts:866-892`); `wrapUp` (`src/turn-loop.ts:1008-1055`); `noteSilentReply` (`src/turn-loop.ts:1069-1077`); `dispatch`/`runTurn` hop and `active` (`src/turn-loop.ts:1093-1125`); `finish` (`src/turn-loop.ts:1240-1252`); chain notify (`src/turn-loop.ts:1225-1245`).

### Inferred states and transitions

```
idle (currentChain null)
  --submit/interject--> active (currentChain set, chain.status active)
  --max_hops--> wrap_up (nudgeIssued true)
  --ceilingReached/hop halt/DONE/aborted--> completed | halted | cancelled -> null
  interject: running turn -> steer (no settle replacement)
             non-running named agent -> midWaveTurns dispatch (counts hop)
             over budget/fault -> pendingInput
  faulted: stopDispatching at wave head -> finish halted
  ticketChain: nextIndex advances on closing report -> pendingChainTurn
```

### Contradictory combinations allowed by types

- `currentChain === null` while `active` non-empty or `midWaveTurns` non-empty: `finish` clears `currentChain` and notifies idle (`src/turn-loop.ts:1240-1244`) before `runChain`'s `finally` awaits orphan turns (`src/turn-loop.ts:536-545`); `active` is cleared only in `dispatch`'s `finally` (`src/turn-loop.ts:1110-1115`).
- `pendingChainTurn` can persist across an unrelated next submit (`src/turn-loop.ts:610-620`) after a halted chain; cleared only on dispatch (`src/turn-loop.ts:725-727`) or a new ticket-chain ask (`src/turn-loop.ts:1279-1281`).
- `ceilingHit` is cleared only at the next `runChain` start (`src/turn-loop.ts:532`); an aborted/throw path before `finish` leaves it stale.
- `faulted: true` with `finish(chain, "halted")` allowed; `resumeDispatching` clears it only from coordinator (`src/coordinator.ts:635-638`).
- `pendingInput` can remain with `currentChain === null` if `takeIn`'s awaited append/steer interleaves with `dropQueuedInput` (UNVERIFIED race; code paths at `src/turn-loop.ts:404-470` vs `571-577`).
- `lastReplies` is keyed per `chainId` and never deleted (`src/turn-loop.ts:295,859-869`), so old chains accumulate by type.

### Missing guards

- `dispatch` itself does not check `isStopping()`, `faulted`, or whether the chain is still current (`src/turn-loop.ts:1093-1112`); only callers check some of these.
- `takeIn` checks `currentChain` after await (`src/turn-loop.ts:439-447`) but still appends the user message before the check; a line during shutdown can be recorded without a turn.
- `noteSilentReply` accepts any agent id (`src/turn-loop.ts:1069-1077`); nothing enforces membership in `dispatchedAgentIds`.
- `finish` is callable only from loop paths, but there is no guard against a second finish from a still-settling mid-wave turn.
- `routeReply` ticket closure matches only `ticketChain.tickets[nextIndex - 1]` and does not verify the ticket exists or that the chain is still active.

### Cross-boundary risks

- `onChainState` writes chain state into `state.json` through coordinator (`src/coordinator.ts:829-833`).
- Appends `chainId`/`hop` into `messages.jsonl` (`src/turn-loop.ts:1288-1310`).
- Emits `SubmitResult` to `src/index.ts` and round-close output (`src/coordinator.ts` / `src/index.ts:186-221`).
- Telemetry spans/counters (`src/turn-loop.ts:517-528,1124-1125`).

### Risk

MEDIUM — spending ceilings, DONE sign-off and orphan dispatch are integrity-sensitive.

---

## 4. `RealPiAgentClient` per-agent turn record — MEDIUM

### Fields and mutation sites

- `RealAgent` (`src/real/pi-agent-client-real.ts:26-57`): `child`, `sessionDir`, `pid`, `textBuffer`, `turnMessages`, `continued`, `preReminder`, `lastText`, `lastAborted`, `stopReason`, `providerError`, `pendingSettle`, `exited`, `shuttingDown`.
- Initialized in `register` (`src/real/pi-agent-client-real.ts:432-446`).
- Mutations: `prompt` resets buffers/verdict and sets/clears `pendingSettle` (`src/real/pi-agent-client-real.ts:289-333`); `waitForSettled` reads/clears/aborts (`src/real/pi-agent-client-real.ts:366-385`); child exit sets `exited` and rejects pending settle (`src/real/pi-agent-client-real.ts:472-490`); stream/message handlers fill `textBuffer`, `turnMessages`, `stopReason`, `providerError` (`src/real/pi-agent-client-real.ts:514-587`); `agent_settled` sets `lastText`, `lastAborted`, clears `pendingSettle` (`src/real/pi-agent-client-real.ts:588-612`); `continueAfterReminder` (`src/real/pi-agent-client-real.ts:647-654`); `settleText` (`src/real/pi-agent-client-real.ts:672-690`); `shutdown` sets `shuttingDown` (`src/real/pi-agent-client-real.ts:388-404`).

### Inferred states and transitions

```
idle (pendingSettle null)
  --prompt (not steer)--> prompting (pendingSettle set, buffers reset)
      --agent_settled--> settled (pendingSettle null, lastText/lastAborted set)
      --prompt command failure--> failed (pendingSettle null, settle rejected)
      --timeout--> timed out (pendingSettle null + abort command)
  --prompt (steer + pendingSettle)--> stays prompting, buffers kept
  any --child exit--> exited (pendingSettle rejected, no spec reset)
  any --shutdown--> shuttingDown -> exited
```

### Contradictory combinations allowed by types

- `exited: true` with `shuttingDown: false` (crash, `src/real/pi-agent-client-real.ts:472-475`); no transition back.
- `lastText` / `lastAborted` remain from the previous turn after a new non-steer prompt starts (prompt resets only `stopReason`/`providerError`, `src/real/pi-agent-client-real.ts:300-308`); `waitForSettled` with no `pendingSettle` returns them (`src/real/pi-agent-client-real.ts:370-380`).
- `continued: true` with `preReminder` empty or `turnMessages`/`textBuffer` reset on error; `settleText` resets `continued` only inside the `continued` branch (`src/real/pi-agent-client-real.ts:672-685`).
- `pendingSettle === null` after exit/timeout while `turnMessages`/`textBuffer`/`continued` still hold a partial turn.
- No type prevents `prompt` on an `exited` or `shuttingDown` agent; `requireAgent` checks map membership only (`src/real/pi-agent-client-real.ts:718-720`).

### Missing guards

- `prompt` does not reject `agent.exited` or `agent.shuttingDown`; it writes to a dead/closed child stdin and waits on `command` (`src/real/pi-agent-client-real.ts:289-333,695-712`).
- Timeout path clears `pendingSettle` and aborts, but a late `agent_settled` is dropped because `pendingSettle` is null (`src/real/pi-agent-client-real.ts:588-591`).
- Exit listener does not clear buffers/`continued`/`preReminder`; next turn reset happens only if a new non-steer prompt succeeds.
- `lastAborted` is not set on error/timeout paths, leaving a stale boolean readable via `waitForSettled`.
- `steersInFlight` (`src/seams/turn.ts:15-17`) treats a `steer` with no pending settle as a new turn; prompt then starts a new settle for a steer request.

### Cross-boundary risks

- JSONL RPC boundary to the `pi` child process in both directions (`src/real/pi-agent-client-real.ts:449-490,695-712`).
- Emitted `settled`/`error` events drive coordinator state and chat row (`src/coordinator.ts:447-493`).
- Session files/stats read from the child (`sessionStats`, `src/real/pi-agent-client-real.ts:338-357`); telemetry records provider errors.

### Risk

MEDIUM — can stall or misreport a turn, charge retries, and leave stale turn text.

---

## 5. Input strip / human-line lifecycle — LOW

### Fields and mutation sites

- Coordinator fields (`src/coordinator.ts:194-220`): `inputPaneId`, `roomPaneId`, `receipt`, `inputStatusPath`, `inputAckPath`, `inputAckCount`, `inputRelayPath`, `inputStripPath`, `inputWatch`, `restoreEcho`, `wantsInputStrip`.
- CLI lifecycle fields (`src/index.ts:136-157`): `stdinClosed`, `queued`, `closePromise`, `typed`.
- Mutations: `openInputPane` creates state/ack/relay/script files and takes pane (`src/coordinator.ts:1226-1303`); `watchInputPane` calls `inputPaneGone` (`src/coordinator.ts:1311-1353`); `noteHumanLine` increments ack count (`src/coordinator.ts:562-571`); `proveInput` sets `receipt` and waits (`src/coordinator.ts:580-613`); `handleHumanLine` sets `typed`/`closePromise` and routes (`src/index.ts:168-206`).
- `PaneInbox` offset/`stopped` state (`src/pane-inbox.ts:17-79`).

### Inferred states and transitions

```
input pane absent -> openInputPane writes files, opens pane -> watching
  watching --pane gone / strip false--> inputPaneGone (paneId/statusPath/stripPath = null, echo restored)
  watching --DONE line--> rl closed, closeRoom queued -> shutdown
  stdin close with no typed line -> silent-exit path
  receipt probe: pending -> hit/timeout (receipt kept)
```

### Contradictory combinations allowed by types

- `inputPaneId === null` after `inputPaneGone` while `inputAckPath`, `inputRelayPath`, `roomPaneId`, `inputAckCount` remain set (`src/coordinator.ts:1345-1353` clears only three fields); `inputRelay()` still returns a path and `noteHumanLine` still writes the ack file.
- `receipt` is intentionally retained after timeout (`src/coordinator.ts:605-607`), allowing a late probe to be swallowed under a stale nonce.
- `closePromise !== null` while `typed` can be true/false; `typed` is set before `closeRoom` (`src/index.ts:181-192`).
- `PaneInbox.stopped: true` while `track()` still accepts entries (no guard in `track`, `src/pane-inbox.ts:47-50`).

### Missing guards

- `noteHumanLine` writes the ack file after the strip is gone because `inputAckPath` is not cleared in `inputPaneGone`.
- `inputPaneGone` can be invoked from an interval callback after `stopInputWatch`; the callback does not re-check whether the pane is still the current one (`src/coordinator.ts:1315-1343`).
- `receiptLine` only matches the latest nonce; old probe lines stay swallowed forever as long as a room lives (`src/coordinator.ts:544-550`).
- `PaneInbox.pollOnce` has no in-flight guard; overlapping polls can report the same appended line twice if polling outlives the interval (UNVERIFIED, `src/pane-inbox.ts:52-70`).

### Cross-boundary risks

- Files shared with the bash strip: `input-status`, `input-ack`, `input-relay`, `input.sh` under the run dir (`src/coordinator.ts:1243-1287`).
- Herdr pane open/close and `stripAlive` probes (`src/coordinator.ts:1292-1333`).
- Human line delivery affects transcript and turn dispatch (`src/index.ts:168-206`).

### Risk

LOW — user-visible input loss/duplication; no money/auth/data-destructive boundary.

---

## Dispositions

All actions belong to the repo maintainer; none were performed in this audit.

### 1. Launch / run collateral lifecycle

- `LaunchFlags` fields: no action needed — flag surface is typed and parsed centrally (`parseLaunchFlags`).
- `Launch` fields: no action needed — in-memory value produced once by `launchOf`.
- `LaunchFacts` fields: no action needed — completed by the executor before the second plan.
- `Step` union / `planLaunch`: no action needed — explicit plan shape, tested.
- Executor facts mutations: no action needed — only the named cases write them.
- Partial cast / undefined `claimsStatus`: replace the cast at `src/launch-plan.ts:554-562` with explicit completion or default, or add a test that a step failure never reaches `planLaunch(facts)`; verify with the `planLaunch` test file.
- Mutable `Launch.template` / stale `name`: recompute `name` after `ask` reads the run file (`src/launch-plan.ts:399-403`), or test a run file whose `template:` differs from `--template`.
- `worktree` stdout cast: validate `action` against the four-value union before assigning `facts` (`src/launch-plan.ts:428-445`).
- No DB/HTTP boundary: no action needed — boundary is local files/git only.
- Cleanup preconditions: gate `case "cleanup"` on `facts.created` / not-`reuseLive` before deleting `runDir`, worktree and branch (`src/launch-plan.ts:456-467`).

### 2. Room / agent / chain lifecycle

- Room/agent state types: no action needed — type definitions are intentional.
- Persisted JSON store/reconcile: validate parsed `state.json` shape or document it as untrusted cache; add a corrupt-state test.
- Coordinator lifecycle fields: no action needed — funnel through `persistState`.
- Chain mutations in TurnLoop: no action needed — local to their methods.
- External `liveRoom` readers: add a regression test for damaged/missing `state.json` plus existing run directory (`src/launch.ts:82-123`).
- `exited` with `pid`/`paneId`: clear `pid`/`paneId` when setting `exited`, or document them as historical (`src/coordinator.ts:771-776,807-818`).
- `error` → `idle` on settle: guard the settle handler so it does not overwrite `error`/`exited` unless a new turn started (`src/coordinator.ts:472-475`).
- `halted` with null/active chain: set `chain.status = "halted"` (or persist an explicit fault state) in `appendRoomFault` / `handleAgentError` (`src/coordinator.ts:969-1006`).
- `wrap_up`/`nudgeIssued` mismatch: validate `state.json` on read or derive `nudgeIssued`.
- `chain === null` loses outcome: decide whether to persist last chain outcome; if intentional, document cache-only semantics.
- `submit()` sets all busy: refuse submission when `roomStatus === "halted"` or `cwdFault` is set, and mark only dispatched agents busy (`src/coordinator.ts:646-649`).
- `shutdown()` marks all exited: only set `exited` for agents with a spawned `pid` (`src/coordinator.ts:771-776`).
- `reconcileState` resets halted/idle: preserve a halted marker or document rebuild semantics.
- Agent status read by tests/UI: no action needed beyond the exit/error guards above.

### 3. TurnLoop chain / turn / queue lifecycle

- `SubmitResult`: no action needed — return shape is explicit.
- TurnLoop private state: no action needed — fields grouped in one class by design.
- `budget`/`interjecting`/`faulted` mutations: no action needed.
- `currentChain === null` with active/orphan turns: clear `currentChain` after `settleOrphanTurns`, or notify idle only after orphans settle (`src/turn-loop.ts:536-545,1240-1244`).
- `pendingChainTurn` across submits: clear it at chain finalization when unconsumed, or test halted-chain resume (`src/turn-loop.ts:610-620,725-727`).
- `ceilingHit` stale after throw: reset in `runChain`'s `finally` (`src/turn-loop.ts:532-545`).
- `faulted` with halted finish: no action needed — documented stop mechanism.
- `pendingInput` interleaving (UNVERIFIED): verify with a test/probe; if reachable, re-check `currentChain` in a synchronous section there (`src/turn-loop.ts:404-470` vs `571-577`).
- `dispatch` missing stopping/fault/current guards: add explicit guards in `dispatch` or document caller ownership (`src/turn-loop.ts:1093-1112`).
- `takeIn` appends before chain check: move `currentChain`/stopping guard before the user-message append (`src/turn-loop.ts:404-447`).
- `noteSilentReply` arbitrary agent id: verify membership in `dispatchedAgentIds` or document internal-only.
- `onChainState` persists chain: no action needed beyond dispositions for chain status consistency.
- `messages.jsonl` chainId/hop: no action needed — transcript record design.
- Telemetry spans/counters: no action needed.

### 4. `RealPiAgentClient` per-agent turn record

- `RealAgent` fields: no action needed — cohesive record.
- `register` init: no action needed.
- `prompt`/`waitForSettled` mutations: no action needed beyond the guards below.
- `exited` + `shuttingDown` false: no action needed — crash state is intentionally distinguishable.
- Stale `lastText`/`lastAborted`: clear both at non-steer prompt start, or only read them when the previous settle was observed (`src/real/pi-agent-client-real.ts:300-308,370-380`).
- `continued` / `preReminder` reset gap: reset in error/exit paths as well as `settleText` (`src/real/pi-agent-client-real.ts:472-490,672-690`).
- Partial turn buffers after exit/timeout: clear or mark the partial turn (`src/real/pi-agent-client-real.ts:376-385,472-490`).
- Prompt on exited/shuttingDown agent: reject before writing stdin (`src/real/pi-agent-client-real.ts:289-292`).
- Late `agent_settled` dropped after timeout: document as accepted, or track a per-turn settle token (`src/real/pi-agent-client-real.ts:588-591`).
- Exit listener leaves buffers: covered by the partial-buffer action above.
- `lastAborted` stale on error: set an explicit false/error marker on failure paths.
- `steersInFlight` treats orphan steer as new turn: verify callers only steer a pending settle; add a test (`src/seams/turn.ts:15-17`).
- JSONL RPC boundary: no action needed — covered by the prompt/exit guards above.
- Settled/error events: no action needed — covered by the `error` → `idle` guard in §2.
- Session stats: no action needed.

### 5. Input strip / human-line lifecycle

- `PaneInbox` offset/stopped: no action needed beyond the `track` and overlap items below.
- `inputPaneId` cleared while paths remain: clear `inputAckPath`, `inputRelayPath`, `roomPaneId`, `inputAckCount` in `inputPaneGone` (`src/coordinator.ts:1345-1353`).
- `receipt` retained: no action needed — intentional so late probes stay swallowed.
- `PaneInbox.track` after stop: make `track` return/no-op when `stopped`, or document.
- `inputPaneGone` from stale interval callback: verify the current `inputPaneId` inside the callback (`src/coordinator.ts:1311-1343`).
- `receiptLine` only latest nonce: keep a short bounded set of probe nonces if probes can overlap, or document single-probe invariant.
- `PaneInbox.pollOnce` overlap (UNVERIFIED): add a single-flight guard or a slow-read overlap test (`src/pane-inbox.ts:52-70`).
- Human line delivery affects transcript/dispatch: no action needed — covered by the guard items in §3 and §5.
