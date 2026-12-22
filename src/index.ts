#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { loadConfig } from "./config";
import { damagedFrame, messageText } from "./input-buffer";
import { RoomStore } from "./store";
import { JsonlTelemetry } from "./telemetry";
import { RealPiAgentClient } from "./real/pi-agent-client-real";
import { HerdrPaneManagerReal } from "./real/herdr-pane-manager-real";
import { silenceEcho } from "./terminal";
import { Coordinator } from "./coordinator";
import { PaneInbox } from "./pane-inbox";
import { createShutdown } from "./shutdown";
import { LaunchGuardError } from "./launch-guard";
import { createDebug, debugEnabled } from "./debug";
import { createRoomLog } from "./room-log";
import { colorEnabled } from "./colors";

async function main(): Promise<void> {
  const yamlPath = process.argv[2];
  if (!yamlPath) {
    console.error("usage: bun src/index.ts <config.yaml>");
    process.exit(2);
  }

  // AH_DEBUG=1 traces the room's own lifecycle to stderr: the signal, each stop, each
  // child's exit. Without it, "did the handler run before the exit callback" was only
  // answerable by patching source (#55).
  const debug = createDebug({ enabled: debugEnabled(), write: (s) => process.stderr.write(s) });

  const config = await loadConfig(yamlPath);
  const store = new RoomStore(config.config.room_dir);
  const telemetry = new JsonlTelemetry(join(config.config.room_dir, "telemetry.jsonl"));
  const pi = new RealPiAgentClient({ roomDir: config.config.room_dir, debug });
  // The strip is only planned when one will actually be opened: a TTY in a herdr pane, where the human's
  // keystrokes have a pane of their own to live in (#108). Without HERDR_PANE_ID there is no safe pane to
  // split — falling back to the focused tab would mutate another room (#173).
  const ownPaneId = (process.env.HERDR_PANE_ID ?? "") !== "";
  const wantsInputStrip = process.stdin.isTTY === true && ownPaneId;
  const panes =
    process.env.HERDR_ENV === "1" && ownPaneId
      ? new HerdrPaneManagerReal({
          cwd: process.cwd(),
          inputStrip: wantsInputStrip,
          // A pane that is not the height the plan asked for is a fact about this terminal, said once (#125).
          notice: (text) => {
            process.stderr.write(`launch: ${text}\n`);
            telemetry.log("error", "input pane height", { text });
          },
        })
      : null;
  // A room with no strip reads this pane's own stdin, which is only an input surface when it is a terminal: a room
  // whose stdin is not one boots, draws its panes and closes again with nothing typed, which reads as the room
  // simply not working. Say which of the two it is, once, before the room starts (ab7bc45).
  const noStripBecause =
    process.env.HERDR_ENV === "1" && !ownPaneId
      ? "no HERDR_PANE_ID in this pane; running headless so the focused herdr tab is not split"
      : panes !== null && !wantsInputStrip
        ? "stdin is not a terminal, so there is nowhere to type"
        : null;
  // Typing moved to the input strip, so this pane is output only: its echo is what printed the human's
  // line a second time (#108). Restored on every exit path, including the Ctrl-C one, because a terminal
  // left silent is a terminal whose next command nobody can see.
  const restoreEcho =
    panes !== null && wantsInputStrip
      ? silenceEcho((args) => {
          try {
            execFileSync("stty", args, { stdio: [process.stdin, "ignore", "ignore"] });
          } catch {
            // Not every terminal answers stty; the room runs either way.
          }
        })
      : null;
  if (restoreEcho !== null) process.on("exit", restoreEcho);
  // The room's transcript, beside the JSONL record: the pane's scrollback is not a record
  // and closing the pane used to lose the run (#59).
  const roomLog = createRoomLog(join(config.config.room_dir, "room.log"));
  let relay: PaneInbox | null = null;
  const coordinator = new Coordinator({
    config,
    store,
    pi,
    telemetry,
    panes,
    debug,
    // If the strip dies under a live room, echo comes back so the transcript can take typing again (#109).
    ...(restoreEcho !== null ? { restoreEcho } : {}),
    stdout: roomLog,
    // The typing row is painted on the terminal and never archived (#133): `stdout` is both the transcript
    // and `room.log`, so the row gets the terminal itself, and whether it is one is the caller's answer.
    paneOut: process.stdout,
    tty: process.stdout.isTTY === true,
    // Typing width follows the live terminal rather than the pane manager's boot-time layout report (#133).
    typingColumns: () => process.stdout.columns ?? 80,
    // The coordinator cannot see a terminal through a wrapped stdout, so the caller decides (#67).
    color: colorEnabled(process.env, process.stdout.isTTY === true),
    // #152: the strip is only ours to open when this room has a terminal to read it from.
    inputStrip: wantsInputStrip,
    // #167: the relay is tracked after `openInputPane()` truncates it and before it opens the strip, so stale
    // content from a prior run is never tracked as consumed and a boot-window line is not dropped.
    inputRelayReady: async (path) => {
      if (relay === null) return;
      await relay.track("relay", path);
      relay.start();
    },
    roomLogPath: roomLog.path,
  });

  const shutdown = createShutdown({
    shutdown: () => coordinator.shutdown(),
    flush: () => telemetry.flush(),
    exit: (code) => process.exit(code),
  });
  process.once("SIGINT", () => {
    debug("signal SIGINT");
    // Echo comes back before anything is awaited: a shutdown that stalls must not leave the terminal
    // silent while the human is still looking at it (#108).
    restoreEcho?.();
    void shutdown();
  });
  process.once("SIGTERM", () => {
    debug("signal SIGTERM");
    restoreEcho?.();
    void shutdown();
  });

  // #152: the reader is created before the room boots and attached one line later, with no `await` in between, so
  // nothing can arrive before the handler exists. `boot()` runs the startup chain to completion, so a reader created
  // after it does not exist for the room's first minutes: every line typed in the strip during that chain went to a
  // pane with nobody listening, and the strip held it until it gave up — measured on a prep room, where the human
  // typed three times and the room took none of them.
  const rl = createInterface({ input: process.stdin });
  // A reader created before the room boots can see its close during the chain — a headless room gets EOF at once —
  // and a listener attached after that never fires. Remember it here, so the wait below cannot miss it.
  let stdinClosed = false;
  rl.once("close", () => {
    stdinClosed = true;
  });
  if (noStripBecause !== null) {
    process.stderr.write(`launch: input — ${noStripBecause}\n`);
    process.stderr.write(
      "launch: input — a room launched from a herdr pane gets a strip of its own; from anywhere else the keys\n" +
        "launch: input — have no pane, and a stdin that is not a terminal closes the room as soon as boot ends\n",
    );
    telemetry.log("warn", "no input strip", { reason: noStripBecause });
  }

  // Event-driven, not `for await`: a line typed while a chain runs has to be delivered *during* that
  // chain (#100), and awaiting each submit holds the next line back until the chain it was typed into
  // has already ended — which is the behaviour the queue notice describes.
  let queued: Promise<unknown> = Promise.resolve();
  // Held so the close can be awaited before `shutdown` runs: `closeRoom` prints the spend block, and a
  // stop that overtook it would read stats from children that are already gone.
  let closePromise: Promise<void> | null = null;
  /** Whether the human typed anything at all: a reader that closes on an empty hand is the silent exit. */
  let typed = false;
  const failed = (e: unknown): void => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  };
  /**
   * One human line, from wherever it arrived: this room's own stdin, or the relay file the strip falls back to
   * when the pane's write path is dead (#148). Both go through here so a relayed line keeps the semantics of a
   * typed one — `DONE`, interjection, the damage check, the queue.
   */
  const handleHumanLine = (line: string): void => {
    // #124: the boot probe comes back through this reader like any other line; it is the room checking that
    // typing here can reach it, so it is swallowed rather than submitted.
    if (coordinator.receiptLine(line)) return;
    // #147: the room has this line, and says so before anything else can drop it. The strip holds the text until
    // this count moves, because `herdr pane run` answering zero is evidence of a write, not of a read.
    coordinator.noteHumanLine();
    // #115: a pasted block crosses this reader as one framed line, so it is decoded before the trim that
    // exists for typed lines. A block keeps its leading spaces, its blank lines and its trailing spaces; a
    // typed line is trimmed exactly as it always was, and `DONE` still means DONE either way.
    // #126: a block that arrived damaged is said in the room and never stored as text — the base64 of a
    // human's message looks like a message, which is the one outcome worth ruling out.
    const damage = damagedFrame(line);
    if (damage !== null) {
      coordinator.undeliverableBlock(damage);
      return;
    }
    const text = messageText(line);
    if (text === "" || closePromise !== null) return;
    typed = true;
    // The human's `DONE` ends a room with no lead (#99). `closeRoom` waits for the wave in flight, so a
    // `DONE` typed mid-turn closes after that turn's reply is recorded. A room with a lead never reaches
    // this branch, because there `DONE` belongs to the agent (§6.5).
    if (coordinator.isDoneCommand(text)) {
      rl.close();
      closePromise = coordinator.closeRoom(text).catch(failed);
      return;
    }
    // A room that asks for it lets the line join the wave it was typed during (#100), uncounted.
    if (coordinator.interjectsIntoRunningChain()) {
      void coordinator.interject(text).catch(failed);
      return;
    }
    // Everything else keeps the old contract: it starts a chain when the room is idle, and waits behind
    // a running one when it is not.
    queued = queued.then(() => coordinator.submit(text)).catch(failed);
  };
  rl.on("line", handleHumanLine);
  // #148/#167: the relay handler exists before boot; `inputRelayReady` tracks the file after `openInputPane()`
  // truncates it and before the strip opens, so a kickoff block typed during the startup chain arrives whole.
  relay = new PaneInbox({ onLine: (_id, line) => handleHumanLine(line) });
  // #152: the reader is attached before the room boots, because `boot()` runs the startup chain to completion and a
  // reader created after it does not exist for the room's first minutes. Measured on a prep room: three lines typed
  // in the strip during that chain, and the room took none of them — the strip held each one and then gave up.
  debug("boot start");
  await coordinator.boot();
  debug("boot done");
  // #124: the reader is listening, so ask the room to hear itself once. A hop that cannot deliver is said
  // here, at boot, instead of being discovered later by an empty transcript.
  void coordinator.proveInput().catch(failed);
  if (!stdinClosed) {
    await new Promise<void>((resolve) => {
      rl.once("close", () => resolve());
    });
  }
  // The relay's poll is a timer of its own: a room that stopped listening would otherwise stay up on it.
  relay?.stop();
  // A reader that closed before the human typed anything is the silent-exit case: say it here, above the spend
  // block, so a room that vanished has a reason in its own output (ab7bc45).
  if (closePromise === null && !typed) {
    process.stderr.write("launch: input — stdin closed before anything was typed; the room is closing\n");
  }
  await queued;
  if (closePromise !== null) await closePromise;
  await shutdown();
}

main().catch((e) => {
  // A guard refusal is a decision, not a crash: one line, no stack trace.
  console.error(e instanceof LaunchGuardError ? e.message : e);
  process.exit(1);
});
