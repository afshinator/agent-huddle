import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Coordinator, FAILURE_LEVEL, roomStatusOf, type FailureOp } from "../src/coordinator";
import { parseAck } from "../src/input-ack";
import { PaneInbox } from "../src/pane-inbox";
import { frameMessage } from "../src/input-buffer";
import { colorOf, STAMP_RGB, stripAnsi, TURN_DONE_LINE } from "../src/colors";import { RoomStore } from "../src/store";import { turnTimings } from "../src/timings";
import { RecordingTelemetry } from "./recording-telemetry";
import { FakePiAgentClient } from "../src/seams/pi-agent-client";
import { FakeHerdrPaneManager } from "../src/seams/herdr-pane-manager";
import { createShutdown } from "../src/shutdown";
import { AgentStream } from "../src/agent-stream";
import { gitRepo, resolvesWithin, waitForMessage, waitForText, waitUntil } from "./helpers";
import type { AgentSpec, LoadedConfig } from "../src/config";
import type { ChainState } from "../src/state";
import { ERASE } from "../src/typing-line";

/** The rows a pane was painted with: everything after an erase, in paint order. */
function typingRows(pane: string): string[] {
  return pane.split(ERASE).slice(1).filter((row) => row !== "");
}

const lead: AgentSpec = { id: "lead", handle: "@lead", role: "lead" };
const dev1: AgentSpec = { id: "dev1", handle: "@dev1", role: "dev" };
const dev2: AgentSpec = { id: "dev2", handle: "@dev2", role: "dev" };

function makeConfig(
  roomDir: string,
  opts?: { maxHops?: number; task?: string; dev1Writable?: boolean; launchGuard?: "refuse" | "warn" | "off"; leadless?: boolean; debate?: boolean },
): LoadedConfig {
  const agent: AgentSpec = opts?.dev1Writable === false ? { ...dev1, pane_writable: false } : dev1;
  const agents = opts?.debate === true ? [agent, dev2] : [agent];
  const allAgents = opts?.leadless === true ? agents : [lead, ...agents];
  return {
    config: {
      name: "room",
      room_dir: roomDir,
      ...(opts?.task !== undefined ? { task: opts.task } : {}),
      definition_of_done: "done",
      max_hops: opts?.maxHops ?? 12,
      turn_timeout_ms: 300_000,
      ack_scope: "lead",
    dispatch_scope: "anyone",
      ...(opts?.launchGuard ? { launch_guard: opts.launchGuard } : {}),
      ...(opts?.leadless === true ? {} : { lead }),
      agents,
    },
    sourcePath: join(roomDir, "team.yaml"),
    allAgents,
    agentById: new Map(allAgents.map((a) => [a.id, a])),
  };
}

interface Harness {
  dir: string;
  err: string[];
  coordinator: Coordinator;
  store: RoomStore;
  pi: FakePiAgentClient;
  panes: FakeHerdrPaneManager;
  telemetry: RecordingTelemetry;
  out: string[];
}

async function harness(
  opts: {
    maxHops?: number;
    task?: string;
    now?: () => string;
    dev1Writable?: boolean;
    cwd?: string;
    launchGuard?: "refuse" | "warn" | "off";
    agentStream?: AgentStream;
    inboxRead?: (path: string) => Promise<string>;
    roomLogPath?: string;
    turnTimeoutMs?: number;
    color?: boolean;
    /** #133: paint the typing row, on a sink the test can read. `tty` alone is off in this harness. */
    typingRow?: { paneOut: { write(s: string): void }; tty: boolean; columns?: () => number };
    /** #133: the transcript sink itself, for a test that mirrors `roomLog` — it prints *and* archives. */
    stdout?: { write(s: string): void };
    debug?: (message: string) => void;
    leadless?: boolean;
    /** #138: hand the room a manager with no `stripAlive`, so the pane-only watch is what it has. */
    noStripAlive?: boolean;
    unattendedTurns?: number;
    debate?: boolean;
    interject?: boolean;
    restoreEcho?: () => void;
    /** #116: the transcript width a notice is bounded to, supplied so the test does not need a terminal.
     *  `"derived"` passes no width, so the room derives it (pane geometry, terminal, or fallback). */
    noticeWidth?: number | "derived";
    /** #124: how the boot probe's line is sent, and how long it waits to hear it. */
    relayInput?: (pane: string, text: string) => void;
    /** #152: whether the launch gave the room a terminal of its own, which a strip needs. */
    inputStrip?: boolean;
    /** #167: called after the relay is truncated and before the strip opens. */
    inputRelayReady?: (path: string) => Promise<void> | void;
    probeTimeoutMs?: number;
  },
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ah-coord-"));
  let leaked: string | null = null;
  let coordinator: Coordinator | null = null;
  try {
    const config = makeConfig(dir, opts);
    if (opts.unattendedTurns !== undefined) config.config.unattended_turns = opts.unattendedTurns;
    if (opts.interject === true) config.config.interject = true;
    if (opts.turnTimeoutMs !== undefined) config.config.turn_timeout_ms = opts.turnTimeoutMs;
    const store = new RoomStore(dir);
    const pi = new FakePiAgentClient();
    const panes = new FakeHerdrPaneManager();
    if (opts.noStripAlive === true) {
      // A manager that predates the seam: the room must keep the pane-only watch rather than refuse to start.
      // Assigned rather than deleted: the method lives on the prototype, so `delete` on the instance would do nothing.
      (panes as { stripAlive?: unknown }).stripAlive = undefined;
    }
    const out: string[] = [];
    const err: string[] = [];
    const telemetry = new RecordingTelemetry();
    coordinator = new Coordinator({
      config,
      store,
      pi,
      telemetry,
      panes,
      ...(opts.stdout ? { stdout: opts.stdout } : { stdout: { write: (s) => out.push(s) } }),
      stderr: { write: (s) => err.push(s) },
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : { cwd: dir }),
      inboxPollMs: 5,
      // The strip watcher runs on a timer; tests drive it fast and supply the echo restore they can see.
      inputWatchMs: 5,
      ...(opts.relayInput ? { relayInput: opts.relayInput } : {}),
      ...(opts.inputStrip !== undefined ? { inputStrip: opts.inputStrip } : {}),
      ...(opts.inputRelayReady ? { inputRelayReady: opts.inputRelayReady } : {}),
      ...(opts.probeTimeoutMs !== undefined ? { probeTimeoutMs: opts.probeTimeoutMs } : {}),
      ...(opts.restoreEcho ? { restoreEcho: opts.restoreEcho } : {}),
      // A test room has no terminal: unless the test names a width, the width is infinite — which still
      // reduces a multiline notice to its first line, so a test about multiline text names a width.
      ...(opts.noticeWidth === undefined
        ? { noticeWidth: Number.POSITIVE_INFINITY }
        : opts.noticeWidth === "derived"
          ? {}
          : { noticeWidth: opts.noticeWidth }),
      ...(opts.agentStream ? { agentStream: opts.agentStream } : {}),
      ...(opts.inboxRead ? { inboxRead: opts.inboxRead } : {}),
      ...(opts.roomLogPath ? { roomLogPath: opts.roomLogPath } : {}),
      color: opts.color ?? false,
      ...(opts.typingRow
        ? {
            paneOut: opts.typingRow.paneOut,
            tty: opts.typingRow.tty,
            ...(opts.typingRow.columns !== undefined ? { typingColumns: opts.typingRow.columns } : {}),
          }
        : {}),
      ...(opts.debug ? { debug: opts.debug } : {}),
    });
    // Narrowed non-null locally: the `let` above exists only for the finally block, and a
    // closure passed to waitUntil cannot narrow it.
    const room = coordinator;
    await fn({ dir, err, coordinator: room, store, pi, panes, telemetry, out });

    // A test that returns mid-chain leaves writes for whatever runs next: the room dir is
    // removed below, so the write lands as an ENOENT in a later test (#53). Drain first, so
    // nothing can write into a removed dir, then fail this test on what it left behind.
    //
    // Give the room a moment to quiesce: a submit the room started itself (a pane line, a
    // chain finishing) is not work the test leaked, and which of the two the counter shows is
    // a race. Work that never finishes — a held turn, a chain waiting on a model — stays and
    // fails, which is the case this guard exists for.
    await waitUntil(() => !room.workInFlight(), 2000).catch(() => undefined);
    if (room.workInFlight()) {
      const state = await store.readState().catch(() => null);
      const chain = state?.chain;
      leaked = chain
        ? `chain ${chain.chainId} (hop ${chain.hopCount}, ${chain.status}; dispatched ${chain.dispatchedAgentIds.join(", ") || "nobody yet"})`
        : "the boot run";
    }
  } finally {
    await coordinator?.shutdown().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
  if (leaked) {
    throw new Error(
      `harness: the test ended with ${leaked} still running. Await the chain or call ` +
        `shutdown() before returning — its writes would land in a room dir this harness removes.`,
    );
  }
}

describe("Coordinator chat stream (#63)", () => {
  test("a line that has to wait is shown as queued, not silently swallowed (T18)", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, out }) => {
      // The first chain is still running when the second line arrives, so it waits in submitQueue.
      pi.script("lead", [{ hold: true }]);
      const boot = coordinator.boot();
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

      const dev1Prompts = () => pi.calls.filter((call) => call.op === "prompt" && call.agentId === "dev1");
      const second = coordinator.submit("second line: check the footer", ["dev1"]);
      await waitUntil(() => out.join("").includes("queued behind"), 2000);
      await new Promise((resolve) => setTimeout(resolve, 25));
      // The notice is true only if the line has not dispatched while boot still holds the room (T18).
      expect(out.join("")).toContain("queued behind 1 run for @dev1");
      expect(dev1Prompts()).toEqual([]);

      pi.release("lead", "Got it: start\nDONE");
      pi.script("dev1", [{ lastText: "Got it: checked\nDONE" }]);
      await boot.catch(() => undefined);
      await waitUntil(() => dev1Prompts().length === 1, 2000, "dev1's queued line dispatch after boot");
      expect((dev1Prompts()[0]?.payload as { message?: string })?.message).toContain("second line: check the footer");
      await second.catch(() => undefined);

      // Nothing waits now: a line that can start prints no queue notice.
      const before = out.join("").match(/queued behind/g)?.length ?? 0;
      pi.script("lead", [{ lastText: "Got it: third\nDONE" }]);
      await coordinator.submit("third line", ["lead"]).catch(() => undefined);
      const after = out.join("").match(/queued behind/g)?.length ?? 0;
      expect(after).toBe(before);

      await coordinator.shutdown();
    });
  }, 20_000);

  test("a line typed during boot waits behind the boot chain (#194)", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi }) => {
      pi.script("lead", [{ hold: true }]);
      pi.script("dev1", [{ hold: true }, { lastText: "Got it: second line\nDONE" }]);
      const boot = coordinator.boot();
      await waitUntil(
        () => pi.calls.some((call) => call.op === "prompt" && call.agentId === "lead"),
        2000,
        "boot's lead prompt",
      );

      const second = coordinator.submit("@dev1 second line: check the footer");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(pi.calls.filter((call) => call.op === "prompt" && call.agentId === "dev1")).toHaveLength(0);

      pi.release("lead", "Got it: start\n@dev1 check the footer from boot");
      await waitUntil(
        () => pi.calls.filter((call) => call.op === "prompt" && call.agentId === "dev1").length >= 1,
        2000,
        "dev1's boot-chain prompt",
      );
      expect(pi.release("dev1", "Got it: checked the footer")).toBe(true);
      await resolvesWithin(boot, "the boot chain to finish");

      await waitUntil(
        () => pi.calls.filter((call) => call.op === "prompt" && call.agentId === "dev1").length >= 2,
        2000,
        "dev1's queued submit prompt",
      );
      const prompts = pi.calls.filter((call) => call.op === "prompt" && call.agentId === "dev1");
      expect((prompts[0]?.payload as { message?: string })?.message).toContain("check the footer from boot");
      expect((prompts[1]?.payload as { message?: string })?.message).toContain("second line: check the footer");
      await resolvesWithin(second, "the queued submit chain to finish");
      await coordinator.shutdown();
    });
  }, 20_000);

  test("a running turn's prose reaches the room only when it settles (#131)", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, out }) => {
      // The first turn settles and hands off; the second is held open, which is the only shape a live turn has.
      // Not a byte of it may appear until it settles. The strip's note is its own case, under "the input strip".
      pi.script("lead", [{ deltas: ["Got it: start\n", "@dev1 check the footer\n"], lastText: "Got it: start\n@dev1 check the footer" }]);
      pi.script("dev1", [{ deltas: ["Got it: checking\n", "the footer now\n"], hold: true }]);

      // One chain only: the boot task's lead turn hands off to dev1. A second submit alongside boot prompts dev1
      // too and overwrites the held settle, so release settles nothing and the chain waits forever (#190).
      const boot = coordinator.boot();
      await waitUntil(
        () => pi.calls.some((call) => call.op === "prompt" && call.agentId === "dev1"),
        10_000,
        "dev1's prompt",
      );

      expect(out.join("")).not.toContain("the footer now");
      expect(out.join("")).not.toContain("Got it: checking");

      // A release that lands on no pending turn is a no-op and leaves the chain waiting on a turn that never
      // ends; assert it settled one, then bound the drain so a regression fails on a message, not the 20 s ceiling.
      expect(pi.release("dev1", "checked it")).toBe(true);
      await resolvesWithin(boot, "the boot chain to drain after dev1's release");
      expect(out.join("")).toContain("checked it");
      await coordinator.shutdown();
    });
  }, 20_000);

  test("a chain ask dispatches the next ticket after a closing report with no handle (#197)", async () => {
    await harness(
      { task: "@dev1 Work the ticket chain in this order: #190, #191", leadless: true },
      async ({ coordinator, pi, dir }) => {
        pi.script("dev1", [{ hold: true }, { hold: true }]);
        const boot = coordinator.boot();
        const prompts = () => pi.calls.filter((call) => call.op === "prompt" && call.agentId === "dev1");
        await waitUntil(() => prompts().length >= 1, 2000, "dev1's first ticket prompt");

        expect(pi.release("dev1", "Ticket #190 landed and closed.\n\n- Gate: `bun run check` exit 0.")).toBe(true);
        await waitUntil(() => prompts().length >= 2, 2000, "dev1's next ticket prompt");

        const second = prompts()[1]?.payload as { message?: string } | undefined;
        expect(second?.message).toContain("#191");
        const messages = readFileSync(join(dir, "messages.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { kind: string; from: string });
        expect(messages.filter((message) => message.kind === "user" && message.from === "supervisor")).toEqual([]);

        expect(pi.release("dev1", "Ticket #191 landed and closed.\n\n- Gate: `bun run check` exit 0.")).toBe(true);
        await resolvesWithin(boot, "the chain to finish after the last closing report");
        await coordinator.shutdown();
      },
    );
  }, 20_000);

  test("a ceiling stop preserves the pending ticket and the human line resumes it (#197)", async () => {
    await harness(
      { task: "@dev1 Work the ticket chain in this order: #190, #191", leadless: true, unattendedTurns: 1 },
      async ({ coordinator, pi }) => {
        pi.script("dev1", [{ hold: true }, { hold: true }]);
        const boot = coordinator.boot();
        const prompts = () => pi.calls.filter((call) => call.op === "prompt" && call.agentId === "dev1");
        await waitUntil(() => prompts().length >= 1, 2000, "dev1's first ticket prompt");

        expect(pi.release("dev1", "Ticket #190 landed and closed.\n\n- Gate: exit 0.")).toBe(true);
        const stopped = await resolvesWithin(boot, "the ceiling stop");
        expect(stopped?.ceiling).toEqual({ turns: 1, lastSpeakerId: "dev1" });
        expect(prompts()).toHaveLength(1);

        const resume = coordinator.submit("@dev1 continue");
        await waitUntil(() => prompts().length >= 2, 2000, "dev1's resumed ticket prompt");
        const second = prompts()[1]?.payload as { message?: string } | undefined;
        expect(second?.message).toContain("#191");
        pi.release("dev1", "Ticket #191 landed and closed.\n\n- Gate: exit 0.");
        await resolvesWithin(resume, "the resumed chain to finish");
        await coordinator.shutdown();
      },
    );
  }, 20_000);

  test("the settled text is not printed a second time", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, out }) => {
      pi.script("lead", [
        { deltas: ["Got it: start\n", "@dev1 go\n"], lastText: "Got it: start\n@dev1 go" },
        { deltas: ["done\n"], lastText: "done\nDONE" },
      ]);
      pi.script("dev1", [{ deltas: ["Got it: go\n", "worked\n"], lastText: "Got it: go\nworked" }]);

      await coordinator.boot();

      const text = out.join("");
      expect(text.split("@dev1 go").length - 1).toBe(1);
      expect(text.split("worked").length - 1).toBe(1);
    });
  }, 20_000);

  test("a turn with no deltas still lands in the room, once", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, out }) => {
      pi.script("lead", [{ lastText: "silent provider\nDONE" }]);

      await coordinator.boot();

      const text = out.join("");
      expect(text.split("silent provider").length - 1).toBe(1);
      expect(text).toMatch(/\d\d:\d\d:\d\d \[lead\] silent provider/);
    });
  }, 20_000);

  test("a settle with no text at all prints nothing (#87)", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, out }) => {
      // The third shape: no deltas and no settled text. Nothing to show, and no line invented for it.
      pi.script("lead", [{ lastText: null }]);

      await coordinator.boot();

      const text = out.join("");
      expect(text).not.toContain("[lead]");
      expect(text).not.toMatch(/\d\d:\d\d:\d\d \[lead\]/);
    });
  }, 20_000);

  test("a turn that dies mid-sentence shows no half line, and the text it had is kept whole", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, out }) => {
      pi.script("lead", [{ deltas: ["Got it: start\n", "@dev1 check\n"], lastText: "Got it: start\n@dev1 check" }]);
      // prose arrives, then the wait for the settle fails. A settle timeout salvages what the agent wrote as a
      // message (`src/turn-loop.ts`), so the room shows it — once, whole, as its own block (#131).
      pi.script("dev1", [{ deltas: ["reading the footer"], hold: true }]);
      pi.failOn("waitForSettled", new Error("settle timeout after 0.08s"), 1, 1);

      await coordinator.boot();

      const text = out.join("");
      expect(text.split("reading the footer").length - 1).toBe(1);
      expect(text).toMatch(/\d\d:\d\d:\d\d \[dev1\] reading the footer/);
      expect(text).toContain("settle timeout");
      expect(text).not.toContain("(interrupted)");
    });
  }, 20_000);
});

describe("A pane says whether its agent has been used (#62)", () => {
  test("a pane that has had no work carries nothing but its boot line", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, dir }) => {
      // the lead hands work to dev1 and finishes; nothing ever reaches anyone else
      pi.script("lead", [{ lastText: "Got it: start\n@dev1 go" }, { lastText: "verified\nDONE" }]);
      pi.script("dev1", [{ lastText: "Got it: go\nworked" }]);

      await coordinator.boot();

      const lead = await readFile(join(dir, "agents", "lead", "output.log"), "utf8");
      // A live run opened every pane with "@lead — idle, never dispatched · slot 1/3": an idle
      // nag as the first thing a human reads. The boot line is the only thing worth saying before
      // there is any work.
      expect(lead.trimStart().startsWith("[started] pid=")).toBe(true);
      expect(lead).not.toMatch(/never dispatched|\bidle\b/i);
    });
  }, 20_000);

  test("the pane says working when the work is handed over, not when the model first speaks", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, dir }) => {
      // A held turn says nothing: 43 s of a live lead turn passed between dispatch and the first
      // delta, and the pane called that "idle" — it was the provider's queue, not the agent.
      pi.script("lead", [{ hold: true }]);
      const booted = coordinator.boot();
      const pane = join(dir, "agents", "lead", "output.log");
      // Wait for the dispatch before releasing: a release that lands before the turn exists is a
      // no-op, the held turn never ends, and the boot hangs into the test's timeout.
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "lead"), 10_000);
      let sawWorking = false;
      try {
        await waitUntil(() => {
          try {
            // A pane addresses nobody, so the line carries the name without the sigil.
            return readFileSync(pane, "utf8").split("\n").includes("lead — working");
          } catch {
            return false;
          }
        }, 5_000);
        sawWorking = true;
      } catch {
        // Recorded below, after the turn is released: a failed assertion here would leave the boot
        // held and hang the harness's shutdown, which turns a 2 s failure into a 20 s timeout.
      }
      pi.release("lead", "Got it: start\nDONE");
      await booted;
      expect(sawWorking).toBe(true);
    });
  }, 20_000);

  test("each turn marks its own start, so an agent that runs twice says so twice", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, dir }) => {
      pi.script("lead", [
        { lastText: "Got it: start\n@dev1 first" },
        { lastText: "Got it: first is done\n@dev1 second" },
        { lastText: "verified\nDONE" },
      ]);
      pi.script("dev1", [
        { lastText: "Got it: first\none\n@lead first done" },
        { lastText: "Got it: second\ntwo\n@lead both done" },
      ]);

      await coordinator.boot();

      const dev1 = await readFile(join(dir, "agents", "dev1", "output.log"), "utf8");
      expect(dev1.split("\n").filter((line) => line === "dev1 — working")).toHaveLength(2);
    });
  }, 20_000);

  // #113: the pane's last line after a turn was `<agent> — working`, so a finished agent looked like
  // one still going. The completion line is the pane's, so the assertions read the pane stream itself.
  test("a turn that finishes says so in the pane, after the working line", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, dir }) => {
      pi.script("lead", [{ lastText: "Got it: start\n@dev1 go" }, { lastText: "verified\nDONE" }]);
      pi.script("dev1", [{ lastText: "Got it: go\nworked" }]);

      await coordinator.boot();

      const dev1 = await readFile(join(dir, "agents", "dev1", "output.log"), "utf8");
      const lines = dev1.split("\n");
      expect(lines).toContain("dev1 — working");
      expect(lines).toContain(TURN_DONE_LINE);
      expect(lines.indexOf("dev1 — working")).toBeLessThan(lines.indexOf(TURN_DONE_LINE));
      // The bold is the whole payload in one place, so this is the token the file defines (#114's rule).
      expect(TURN_DONE_LINE).toBe("\u001b[1mTurn done.\u001b[0m");
    });
  }, 20_000);

  test("a turn the provider cut twice is not marked done, and its error stays visible", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, dir }) => {
      // Two cuts: the room retries a cut turn once (#119), so one cut is a retry, not a failure.
      pi.script("lead", [
        { lastText: null, stopReason: "error", errorMessage: "529 overloaded" },
        { lastText: null, stopReason: "error", errorMessage: "529 overloaded" },
      ]);

      await coordinator.boot();

      const lead = await readFile(join(dir, "agents", "lead", "output.log"), "utf8");
      expect(lead).toContain("[error] turn ended on a provider error: 529 overloaded");
      expect(lead).not.toContain(TURN_DONE_LINE);
    });
  }, 20_000);

  test("an aborted turn is not marked done either", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, dir }) => {
      pi.script("lead", [{ aborted: true }]);

      await coordinator.boot();

      const lead = await readFile(join(dir, "agents", "lead", "output.log"), "utf8");
      expect(lead).not.toContain(TURN_DONE_LINE);
    });
  }, 20_000);

  test("the idle line gives way to a working line at the agent's first activity, once", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, dir }) => {
      pi.script("lead", [
        { deltas: ["Got it: start\n", "@dev1 go\n"], lastText: "Got it: start\n@dev1 go" },
        { lastText: "verified\nDONE" },
      ]);
      pi.script("dev1", [{ tools: [{ name: "bash", args: { command: "ls" } }, { name: "bash", args: { command: "pwd" } }], lastText: "Got it: go\nworked" }]);

      await coordinator.boot();

      const dev1 = await readFile(join(dir, "agents", "dev1", "output.log"), "utf8");
      expect(dev1.split("\n").filter((line) => line === "dev1 — working")).toHaveLength(1);
      expect(dev1.indexOf("dev1 — working")).toBeLessThan(dev1.indexOf("[tool] bash"));
    });
  }, 20_000);
});

describe("A boot's pane stream is its own (#61)", () => {
  test("output.log holds this boot's lifecycle lines and nothing older", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, dir }) => {
      pi.script("lead", [{ lastText: "done\nDONE" }]);
      await coordinator.boot();
      await coordinator.shutdown();

      const text = await readFile(join(dir, "agents", "lead", "output.log"), "utf8");
      // one start, and the exit this boot wrote: the header still comes after the truncation
      expect(text.split("[started]").length - 1).toBe(1);
      expect(text.startsWith("[started] pid=")).toBe(true);
      expect(text.split("[exited]").length - 1).toBe(1);
    });
  }, 20_000);
});

describe("The timing record (§76)", () => {
  test("a dispatch marks where the turn began, so the readout has a start", async () => {
    await harness({ task: "do the work", color: false }, async ({ coordinator, pi, dir }) => {
      pi.script("lead", [{ lastText: "Got it: start\nDONE" }]);
      await coordinator.boot();

      const events = (await readFile(join(dir, "agents", "lead", "log.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => (JSON.parse(l) as { event: string }).event);
      // Without this the readout has no turn boundaries and prints nothing at all.
      expect(events).toContain("turn_start");
    });
  }, 20_000);
});

describe("What one turn cost (§T12)", () => {
  test("a settled turn records the tokens it spent, before the settled line", async () => {
    await harness({ task: "do the work", color: false }, async ({ coordinator, pi, dir }) => {
      pi.script("lead", [{ lastText: "Got it: start\nDONE" }]);
      pi.setSessionStats("lead", {
        tokens: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, total: 1500 },
        cost: 0.12,
        toolCalls: 3,
      });
      await coordinator.boot();

      const lines = (await readFile(join(dir, "agents", "lead", "log.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { event: string; text?: string });
      const statsIndex = lines.findIndex((l) => l.event === "stats");
      const settledIndex = lines.findIndex((l) => l.event === "settled");
      expect(statsIndex).toBeGreaterThan(-1);
      // Order matters: the readout closes a turn at `settled`, so a stats line after it is lost.
      expect(statsIndex).toBeLessThan(settledIndex);
      expect(JSON.parse(lines[statsIndex]!.text!)).toEqual({ tokens: 1500, cost: 0.12, toolCalls: 3 });
    });
  }, 20_000);
});

// #122: `onDispatch` writes the `turn_start` the readout pairs with a `settled`, and a retry is a turn
// in fact. It has to be one in the record too — and the settle that ended attempt one has to be on disk
// before the retry's start, or the retry's start takes attempt one's window and the readout still loses it.
describe("A retried turn is a turn in the record (#122)", () => {
  test("a provider cut and its retry leave one start for each settle, and one row for each", async () => {
    await harness({ task: "do the work", color: false }, async ({ coordinator, pi, dir }) => {
      pi.script("lead", [
        { errorMessage: "Upstream stream ended before terminal chunk" },
        { hold: true },
      ]);
      // `appendTurnStats` writes nothing for an agent whose session total is zero, so seed a spend.
      pi.setSessionStats("lead", {
        tokens: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, total: 1500 },
        cost: 0.12,
        toolCalls: 3,
      });
      const run = coordinator.boot();

      type Line = { ts: string; event: string; text: string };
      const logPath = join(dir, "agents", "lead", "log.jsonl");
      const readLog = async (): Promise<Line[]> => {
        const out: Line[] = [];
        // The file does not exist until the agent is spawned, and a line mid-write is not a record yet.
        for (const raw of (await readFile(logPath, "utf8").catch(() => "")).split("\n")) {
          if (raw.trim() === "") continue;
          try {
            out.push(JSON.parse(raw) as Line);
          } catch {
            // a line still being written is not a record yet
          }
        }
        return out;
      };
      // The log writes are queued behind the turn, so wait for the record rather than reading once.
      const waitForSettles = async (count: number): Promise<Line[]> => {
        const deadline = Date.now() + 5000;
        for (;;) {
          const lines = await readLog();
          if (lines.filter((l) => l.event === "settled").length >= count || Date.now() > deadline) return lines;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };

      // Let attempt one's close land, then charge the retry a larger session total: with one total for both
      // attempts the second row would carry the delta of nothing, and "attributed to it" would be a sum.
      await waitForSettles(1);
      pi.setSessionStats("lead", {
        tokens: { input: 1400, output: 600, cacheRead: 0, cacheWrite: 0, total: 2000 },
        cost: 0.2,
        toolCalls: 4,
      });
      await waitUntil(() => pi.calls.filter((c) => c.op === "prompt").length >= 2, 2000);
      pi.release("lead", "done\nDONE");
      await run;

      const lines = await waitForSettles(2);
      const events = lines.map((l) => l.event);
      const firstTurn = events.indexOf("turn_start");
      // No `deltas` in the script: each streamed chunk would add a line to the window.
      expect(events.slice(firstTurn)).toEqual([
        "turn_start",
        "error",
        "stats",
        "settled",
        "turn_start",
        "stats",
        "settled",
      ]);

      // `turnTimings` closes a turn at `settled`, so one row per settle is what the readout needs — and each
      // row carries its own attempt's spend, compared line for line with the `stats` records.
      const rows = turnTimings("lead", lines);
      expect(rows).toHaveLength(lines.filter((l) => l.event === "settled").length);
      const recorded = lines
        .filter((l) => l.event === "stats")
        .map((l) => (JSON.parse(l.text) as { tokens: number }).tokens);
      expect(rows.map((r) => r.tokens)).toEqual(recorded);
      // The attempts were charged different totals, so the last row is the retry's own spend, not a neighbour's.
      expect(rows.at(-1)!.tokens).toBeGreaterThan(0);

      // One retried turn still posts one agent message: the room's contract does not change.
      const messages = (await readFile(join(dir, "messages.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { kind: string; from: string });
      expect(messages.filter((m) => m.kind === "agent" && m.from === "lead")).toHaveLength(1);
    });
  }, 20_000);

  test("the retry starts with a fresh record: attempt one's streamed text is not attempt two's reply", async () => {
    await harness({ task: "do the work", color: false, turnTimeoutMs: 250 }, async ({ coordinator, pi, dir }) => {
      // Attempt one says something and is cut; the retry never settles, so it ends on the turn timeout.
      pi.script("lead", [
        { deltas: ["attempt one's words"], errorMessage: "Upstream stream ended before terminal chunk" },
        { hold: true },
      ]);
      await coordinator.boot();

      const messages = (await readFile(join(dir, "messages.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { kind: string; from: string; text: string });
      // `trace.begin` before the retry prompt is what clears the streamed record: without it, the retry
      // times out holding attempt one's text, and posts it as its own reply (#119's guard, #122).
      expect(messages.filter((m) => m.kind === "agent" && m.text.includes("attempt one's words"))).toHaveLength(0);
    });
  }, 20_000);
});

describe("The run's cost summary (§76)", () => {
  test("a line that dispatches nobody prints its own line and no spend block (#102)", async () => {
    await harness({ leadless: true, color: false }, async ({ coordinator, pi, out }) => {
      pi.script("dev1", [{ lastText: "unused" }]);

      await coordinator.submit("ping");

      const printed = out.join("");
      // One record of what the human said, terminated: the echo used to glue the notice to it. The room then says
      // nothing about a line that named nobody (#129), so the line stands alone.
      expect(printed).toMatch(/\[supervisor\] ping\n/);
      expect(printed).not.toMatch(/\[room\] · brief/);
      // Nothing was bought, so there is no spend to report.
      expect(printed).not.toContain("── spend ──");
    });
  });

  test("the block is a stop-time snapshot, and says so when a turn was still running (#106)", async () => {
    await harness({ leadless: true, color: false }, async ({ coordinator, pi, out }) => {
      // A held turn: the agent RPC is alive and answering, and the turn has not settled, which is the only
      // shape a signal can arrive in.
      pi.script("dev1", [{ lastText: "still thinking", hold: true }]);
      pi.setSessionStats("dev1", {
        tokens: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10 },
        cost: null,
        toolCalls: 1,
      });
      const run = coordinator.submit("@dev1 go");
      await waitUntil(() => pi.calls.some((call) => call.op === "prompt"), 2000);

      await coordinator.shutdown();
      await run.catch(() => undefined);

      const printed = out.join("");
      expect(printed.match(/── spend ──/g) ?? []).toHaveLength(1);
      expect(printed).toContain("10 tokens");
      // The contract, stated where a human reads the number: it was taken while the agents could still answer.
      expect(printed).toContain("stopped with a turn in flight");
    });
  });

  test("two dispatching lines print no block between them, and one after them (#106)", async () => {
    await harness({ leadless: true, color: false }, async ({ coordinator, pi, out }) => {
      pi.script("dev1", [{ lastText: "first" }]);
      pi.setSessionStats("dev1", {
        tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, total: 100 },
        cost: null,
        toolCalls: 1,
      });
      await coordinator.submit("@dev1 one");

      pi.script("dev1", [{ lastText: "second" }]);
      pi.setSessionStats("dev1", {
        tokens: { input: 250, output: 0, cacheRead: 0, cacheWrite: 0, total: 250 },
        cost: null,
        toolCalls: 1,
      });
      await coordinator.submit("@dev1 two");

      // Nothing in the middle of the conversation: a cost report interrupts the reading it is meant to inform.
      expect(out.join("")).not.toContain("── spend ──");

      await coordinator.shutdown();
      const printed = out.join("");
      expect(printed.match(/── spend ──/g) ?? []).toHaveLength(1);
      // And it reports the session, not the last chain: the running total of both turns.
      expect(printed).toContain("total  250 tokens");
    });
  });
  test("each agent's tokens and cost are printed once the chain is done", async () => {
    await harness({ task: "do the work", color: false }, async ({ coordinator, pi, out, dir }) => {
      pi.script("lead", [{ lastText: "Got it: start\nDONE" }]);
      pi.setSessionStats("lead", {
        tokens: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, total: 1500 },
        cost: 0.12,
        toolCalls: 3,
      });

      await coordinator.boot();

      // The report is the end of the session's (#106): after boot there is no block yet.
      expect(out.join("")).not.toContain("── spend ──");
      await coordinator.shutdown();

      const text = out.join("");
      expect(text.match(/── spend ──/g) ?? []).toHaveLength(1);
      expect(text).toContain("1500 tokens");
      expect(text).toContain("$0.12");
      // and the same numbers land in a file, because a pane's scrollback is not a record
      const summary = JSON.parse(await readFile(join(dir, "summary.json"), "utf8")) as Array<{ agentId: string; tokens: number }>;
      expect(summary.find((s) => s.agentId === "lead")?.tokens).toBe(1500);
    });
  }, 20_000);

  test("a provider that reports no cost prints unknown, never zero", async () => {
    await harness({ task: "do the work", color: false }, async ({ coordinator, pi, out }) => {
      pi.script("lead", [{ lastText: "Got it: start\nDONE" }]);
      pi.setSessionStats("lead", {
        tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
        cost: null,
        toolCalls: 0,
      });

      await coordinator.boot();
      await coordinator.shutdown();

      expect(out.join("")).toContain("unknown");
    });
  }, 20_000);
});

describe("What a room message is allowed to look like (§room)", () => {
  test("the startup task is printed as background, not as somebody giving orders", async () => {
    await harness({ task: "Tally the docs and report the count." }, async ({ coordinator, out }) => {
      await coordinator.boot();
      const text = out.join("");
      expect(text).toContain("── brief");
      expect(text).toContain("background");
      // No pseudo-participant: nothing in the room is "speaking" the brief.
      expect(text).not.toContain("[room] Tally the docs");
    });
  }, 20_000);

  test("a room notice is marked as the room's own note, not a message from a participant", async () => {
    await harness({ task: undefined, color: true }, async ({ coordinator, out, pi }) => {
      // A notice arises here: a direct mention answered without an acknowledgement.
      pi.script("lead", [{ lastText: "working on it" }]);
      await coordinator.boot();
      await coordinator.submit("@lead go");

      const text = out.join("");
      // The room speaks as itself, with a clock and a `·` marker: attributable, and still not a
      // participant's message (#65). Styling is #114's business, so the claim is read off the plain text.
      const plain = stripAnsi(text);
      expect(plain).toMatch(/\d\d:\d\d:\d\d \[room\] · @lead answered a direct message without "Got it: …"/);
      expect(plain).not.toMatch(/\d\d:\d\d:\d\d \[lead\] @lead answered/);
    });
  }, 20_000);
});

describe("Agent colours in the room (#66)", () => {
  test("a mention and its prefix take the agent's colour when colour is on", async () => {
    await harness({ task: "do the work", color: true }, async ({ coordinator, pi, out }) => {
      // No DONE: the lead must actually dispatch dev1 for its prefix to appear.
      pi.script("lead", [{ lastText: "Got it: start\n@dev1 go" }]);
      pi.script("dev1", [{ lastText: "Got it: go\nwent" }]);

      await coordinator.boot();

      const text = out.join("");
      // the prefix of a message carries the sender's colour, which is its mark's colour
      expect(text).toContain(`\u001b[${colorOf("lead", 0)}m[lead]\u001b[0m`);
      expect(text).toContain(`\u001b[${colorOf("dev1", 1)}m[dev1]\u001b[0m`);
      // a handle named inside somebody's text stays uncoloured: colour marks who is speaking,
      // not who is being talked about (#70) — but it is inverted, so the address is visible (#77, 1715407)
      expect(text).not.toContain(`\u001b[${colorOf("dev1", 1)}m@dev1\u001b[0m go`);
      expect(text).toContain("\u001b[7m@dev1\u001b[0m go");
    });
  }, 20_000);

  // #114: the supervisor and the room are speakers too. Their styles are fixed by name, and the clock
  // beside each line keeps its own colour, so nothing about a speaker's style lands on the time.
  test("the supervisor and the room are styled by name, and dev2 by identity", async () => {
    await harness({ leadless: true, debate: true, color: true }, async ({ coordinator, pi, out }) => {
      pi.script("dev2", [{ lastText: "nothing to report" }]);
      await coordinator.boot();
      await coordinator.submit("@dev2 say hi");
      // A line that addresses nobody prints the room's own notice, the other speaker in the transcript.
      await coordinator.submit("just thinking out loud");

      const text = out.join("");
      const clock = `\\u001b\\[38;2;${STAMP_RGB.join(";")}m\\d{2}:\\d{2}:\\d{2}\\u001b\\[0m`;
      // Bold teal on the tag, the clock's own grey on the clock: the style is the speaker's, not the line's.
      expect(text).toMatch(new RegExp(`${clock} \\u001b\\[1;38;2;0;168;168m\\[supervisor\\]\\u001b\\[0m`));
      expect(text).toMatch(new RegExp(`${clock} \\u001b\\[1m\\[room\\]\\u001b\\[0m`));
      expect(text).toContain(`\u001b[${colorOf("dev2", 2)}m[dev2]\u001b[0m`);
    });
  }, 20_000);

  test("a pane title carries a coloured mark, since it cannot carry an escape", async () => {    await harness({ task: "do the work", color: true }, async ({ coordinator, pi, panes }) => {
      pi.script("lead", [{ lastText: "Got it: start\nDONE" }]);
      await coordinator.boot();

      const titles = panes.calls
        .filter((c) => c.op === "open")
        .map((c) => (c.payload as { title: string }).title);
      // A title is herdr's own text, so the colour travels as a mark. A title addresses nobody, so the
      // name carries no sigil; `@` is mention syntax and stays in the messages that use it.
      expect(titles).toEqual(["🟨 lead", "🟦 dev1"]);
    });
  });

  test("with colour off the room is plain text", async () => {
    await harness({ task: "do the work", color: false }, async ({ coordinator, pi, out }) => {
      pi.script("lead", [{ lastText: "Got it: start\n@dev1 go" }]);
      pi.script("dev1", [{ lastText: "Got it: go\nwent" }]);

      await coordinator.boot();

      expect(out.join("")).not.toContain("\u001b[");
    });
  }, 20_000);
});

describe("Coordinator boot banner (#59)", () => {
  test("boot names the room, its handles, the run dir, the ask and the transcript before any agent speaks", async () => {
    const logPath = join(tmpdir(), "ah-banner-room.log");
    await harness({ task: "audit the docs\n\nsecond line", roomLogPath: logPath }, async ({ coordinator, dir, out }) => {
      await coordinator.boot();

      const lines = out.join("").split("\n").filter((line) => line !== "");
      // headline first: a human watching the pane sees the room before it works
      expect(lines[0]).toContain("room room");
      expect(lines[0]).toContain("@lead");
      expect(lines[0]).toContain("@dev1");
      expect(lines[0]).toContain(dir);
      // the banner is what precedes the brief block, and nothing else
      const banner = lines.slice(0, lines.findIndex((line) => line.startsWith("── brief")));
      expect(banner.join("\n")).toContain("ask: audit the docs");
      expect(banner.join("\n")).not.toContain("second line");   // a pointer, not a transcript
      expect(banner.join("\n")).toContain(`transcript: ${logPath}`);
      expect(banner.join("\n")).toContain("layout: ");
    });
  });

  test("the banner reports the measured tab and the plan, and traces each pane's rect", async () => {
    const trace: string[] = [];
    await harness({ task: "do it", debug: (m) => trace.push(m) }, async ({ coordinator, panes, out }) => {
      // the report is measured after the region is laid out, so it is set before boot
      panes.setLayoutReport({
        tab: { width: 176, height: 49 },
        orientation: "above",
        chat: { x: 0, y: 0, width: 176, height: 25 },
        panes: [
          { slot: 1, paneId: "agent-lead", box: { x: 0, y: 25, width: 88, height: 24 } },
          { slot: 2, paneId: "agent-dev1", box: { x: 88, y: 25, width: 88, height: 24 } },
        ],
      });
      await coordinator.boot();

      const text = out.join("");
      expect(text).toContain("layout: tab 176x49 above · chat 176x25 · 2 panes 88x24");
      // and the per-pane rects are there when someone asks for the trace
      expect(trace.filter((line) => line.startsWith("pane agent-"))).toEqual([
        "pane agent-lead slot 1 88x24 @ 0,25",
        "pane agent-dev1 slot 2 88x24 @ 88,25",
      ]);
    });
  });

  test("a pane manager that reports no geometry says so, rather than printing nothing", async () => {
    await harness({ task: "do it" }, async ({ coordinator, out }) => {
      await coordinator.boot();
      expect(out.join("")).toContain("layout: the pane manager reported no geometry");
    });
  });
});

describe("Coordinator (fakes)", () => {
  test("boot: startup task → lead → specialist → DONE, persists state and opens panes", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, store, pi, panes, out }) => {
      pi.script("lead", [
        { lastText: "Got it: do the work\n@dev1 implement it" },
        { lastText: "Got it: dev1 is ready\nverified\nDONE" },
      ]);
      pi.script("dev1", [{ lastText: "Got it: implement it\n@lead ready" }]);

      const result = await coordinator.boot();

      expect(result!.status).toBe("completed");
      expect(result!.hopCount).toBe(3);

      const msgs = (await store.readMessages()).messages;
      expect(msgs.map((m) => `${m.kind}:${m.from}`)).toEqual([
        "startup_task:room",
        "agent:lead",
        "agent:dev1",
        "agent:lead",
      ]);

      const state = await store.readState();
      expect(state!.status).toBe("idle");
      expect(state!.name).toBe("room");
      expect(Object.keys(state!.agents).sort()).toEqual(["dev1", "lead"]);

      // per-agent panes opened on the readable stream
      expect(panes.calls.filter((c) => c.op === "open")).toHaveLength(2);
      for (const c of panes.calls.filter((c) => c.op === "open")) {
        const scriptPath = (c.payload as { command: string[] }).command[1];
        expect(await readFile(scriptPath, "utf8")).toContain("output.log");
      }

      // live room stream printed to stdout
      const stream = out.join("");
      // the startup task is printed as a framed brief, not as a participant's message
      expect(stream).toContain("── brief ── background: what this room was launched to do\n  do the work");
      expect(stream).toContain("[lead]");
      expect(stream).toContain("[dev1]");
    });
  });

  test("lastActivityAt moves only for agents that ran a turn", async () => {
    let tick = 0;
    const now = (): string => new Date(1_700_000_000_000 + tick++ * 1000).toISOString();
    await harness({ now }, async ({ coordinator, store, pi }) => {
      await coordinator.boot();
      const before = (await store.readState())!;

      // No mention: the lead answers alone, dev1 never runs.
      pi.script("lead", [{ lastText: "answered\nDONE" }]);
      await coordinator.submit("@lead just answer me");

      const after = (await store.readState())!;
      expect(after.agents.lead.lastActivityAt).not.toBe(before.agents.lead.lastActivityAt);
      expect(after.agents.dev1.lastActivityAt).toBe(before.agents.dev1.lastActivityAt);
    });
  });

  test("boot with no task starts idle and persists idle state", async () => {
    await harness({ task: undefined }, async ({ coordinator, store, pi }) => {
      const result = await coordinator.boot();
      expect(result).toBeNull();
      expect((await store.readMessages()).messages).toEqual([]);
      expect(pi.calls.filter((c) => c.op === "prompt")).toEqual([]);
      expect((await store.readState())!.status).toBe("idle");
    });
  });

  test("preserves one startedAt and live agent runtime across submit and shutdown", async () => {
    await harness({ task: undefined }, async ({ coordinator, store, pi, panes }) => {
      await coordinator.boot();
      const bootState = await store.readState();
      const startedAt = bootState!.startedAt;
      const bootPid = bootState!.agents.lead.pid;
      const bootPaneId = bootState!.agents.lead.paneId;
      expect(bootPid).toBeGreaterThan(0);
      expect(bootPaneId).toBe("agent-lead");

      pi.script("lead", [{ lastText: "ack\nDONE" }]);
      await coordinator.submit("@lead status");
      const submittedState = await store.readState();
      expect(submittedState!.startedAt).toBe(startedAt);
      expect(submittedState!.agents.lead.pid).toBe(bootPid);
      expect(submittedState!.agents.lead.paneId).toBe(bootPaneId);

      await coordinator.shutdown();
      const shutdownState = await store.readState();
      expect(shutdownState!.startedAt).toBe(startedAt);
      expect(shutdownState!.agents.lead.pid).toBe(bootPid);
      expect(panes.panes.has("agent-lead")).toBe(true);
    });
  });

  test("hop-cap halt persists halted state", async () => {
    await harness({ task: "do the work", maxHops: 2 }, async ({ coordinator, store, pi }) => {
      pi.script("lead", [{ lastText: "@dev1 go" }, { lastText: "@dev1 wrap" }]);
      pi.script("dev1", [{ lastText: "@lead ok" }, { lastText: "summary" }]);

      const result = await coordinator.boot();

      expect(result!.status).toBe("halted");
      expect((await store.readState())!.status).toBe("halted");
      const msgs = (await store.readMessages()).messages;
      expect(msgs.some((m) => m.kind === "hop_limit_reached")).toBe(true);
    });
  });

  test("a leadless wrap-up with every dispatched agent reported completes and persists idle (#198)", async () => {
    await harness({ leadless: true, debate: true, maxHops: 2 }, async ({ coordinator, store, pi }) => {
      pi.script("dev1", [{ lastText: "@dev2 go" }, { lastText: "dev1 report" }]);
      pi.script("dev2", [{ lastText: "@dev1 ok" }, { lastText: "dev2 report" }]);

      const result = await coordinator.submit("@dev1 @dev2 start");

      expect(result.status).toBe("completed");
      expect((await store.readState())!.status).toBe("idle");
      const msgs = (await store.readMessages()).messages;
      expect(msgs.some((m) => m.kind === "hop_limit_reached")).toBe(false);
    });
  });

  test("submit routes a user message and persists state", async () => {
    await harness({ task: undefined }, async ({ coordinator, store, pi }) => {
      await coordinator.boot();
      pi.script("lead", [{ lastText: "ack\nDONE" }]);

      const result = await coordinator.submit("@lead status please");
      expect(result.status).toBe("completed");

      const msgs = (await store.readMessages()).messages;
      expect(msgs[0].kind).toBe("user");
      expect(msgs[0].from).toBe("supervisor");
      expect(msgs[1].from).toBe("lead");
      expect((await store.readState())!.status).toBe("idle");
    });
  });

  test("concurrent submissions run FIFO without interleaving prompts", async () => {
    await harness({ task: undefined }, async ({ coordinator, pi, store }) => {
      pi.script("lead", [
        { lastText: "first\nDONE" },
        { lastText: "second\nDONE" },
      ]);
      await coordinator.boot();

      const first = coordinator.submit("@lead first");
      const second = coordinator.submit("@lead second");
      const results = await Promise.all([first, second]);

      expect(results.map((result) => result.status)).toEqual(["completed", "completed"]);
      expect(pi.calls.filter((call) => call.op === "prompt").map((call) => call.agentId)).toEqual(["lead", "lead"]);
      const messages = (await store.readMessages()).messages;
      expect(messages.filter((message) => message.kind === "user").map((message) => message.text)).toEqual(["@lead first", "@lead second"]);
      expect(messages.filter((message) => message.kind === "agent").map((message) => message.text)).toEqual(["first\nDONE", "second\nDONE"]);
    });
  });

  test("a pane is not opened until the stream file exists", async () => {
    // The [started] line is the first thing that creates output.log. If the pane
    // starts `tail -f` before it lands, tail exits and the pane is a dead shell.
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stream = new AgentStream(async (path, data) => {
      if (String(data).includes("[started]")) {
        events.push("started-pending");
        await gate;
        events.push("started-written");
      }
      await appendFile(path, String(data), "utf8");
    });

    await harness({ task: undefined, agentStream: stream }, async ({ dir, coordinator, pi, panes }) => {
      const open = panes.openAgentPane.bind(panes);
      panes.openAgentPane = async (spec) => {
        events.push("pane-open");
        return open(spec);
      };

      const booting = coordinator.boot();
      await waitUntil(() => events.includes("started-pending"));
      release();
      await booting;

      // The file must exist before the tail starts, for every agent, not once.
      expect(events.filter((e) => e === "started-written")).toHaveLength(2);
      expect(events.filter((e) => e === "pane-open")).toHaveLength(2);
      for (let i = 0; i < events.length; i += 1) {
        if (events[i] !== "pane-open") continue;
        const writtenBefore = events.slice(0, i).filter((e) => e === "started-written").length;
        expect(writtenBefore).toBeGreaterThan(0);
      }
      expect(await readFile(join(dir, "agents", "lead", "output.log"), "utf8")).toContain("[started]");
      void pi;
    });
  });

  test("a failed [started] write still opens the pane and reports once", async () => {
    const stream = new AgentStream(async (path, data) => {
      if (String(data).includes("[started]") && String(path).includes("lead")) {
        throw new Error("disk full");
      }
      await appendFile(path, String(data), "utf8");
    });

    await harness({ task: undefined, agentStream: stream }, async ({ coordinator, pi, panes, telemetry }) => {
      await coordinator.boot();

      // A missing header is not a reason to refuse the room.
      expect(pi.calls.filter((c) => c.op === "spawn")).toHaveLength(2);
      expect(panes.calls.filter((c) => c.op === "open")).toHaveLength(2);
      const failures = telemetry.errors.filter((e) => e.includes("agent pane write"));
      expect(failures).toHaveLength(1);
    });
  });

  test("launch_guard: refuse stops boot before any agent spawns or pane opens", async () => {
    const repo = await gitRepo();
    try {
      await harness({ task: undefined, cwd: repo, launchGuard: "refuse" }, async ({ dir, coordinator, pi, panes }) => {
        const resolved = await realpath(repo);
        await expect(coordinator.boot()).rejects.toThrow(
          new RegExp(`${resolved.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is the git repository root \\(branch (main|master)\\)`),
        );
        expect(pi.calls.filter((c) => c.op === "spawn")).toEqual([]);
        expect(panes.calls).toEqual([]);
        // A refusal leaves no room files behind either: nothing is written before the check.
        expect(await readFile(join(dir, "state.json"), "utf8").catch(() => null)).toBeNull();
        expect(await readFile(join(dir, "telemetry.jsonl"), "utf8").catch(() => null)).toBeNull();
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("a line queued during a refused boot writes nothing and dispatches nothing (#194)", async () => {
    const repo = await gitRepo();
    try {
      await harness({ task: undefined, cwd: repo, launchGuard: "refuse" }, async ({ dir, coordinator, pi, panes }) => {
        const boot = coordinator.boot();
        const queued = coordinator.submit("@dev1 queued after launch refusal");
        const refused = /is the git repository root \(branch (main|master)\)/;
        await expect(boot).rejects.toThrow(refused);
        await expect(queued).rejects.toThrow(refused);
        expect(pi.calls.filter((c) => c.op === "spawn" || c.op === "prompt")).toEqual([]);
        expect(panes.calls).toEqual([]);
        expect(await readFile(join(dir, "state.json"), "utf8").catch(() => null)).toBeNull();
        expect(await readFile(join(dir, "telemetry.jsonl"), "utf8").catch(() => null)).toBeNull();
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("the default launch_guard warns once, names the directory, and starts", async () => {
    const repo = await gitRepo();
    try {
      await harness({ task: undefined, cwd: repo }, async ({ coordinator, pi, telemetry, err }) => {
        await coordinator.boot();

        const guardWarns = telemetry.warns.filter((w) => w.msg.includes("git repository root"));
        expect(guardWarns).toHaveLength(1);
        // A warning only a JSONL file sees is one step from silence (#48).
        expect(err.filter((l) => l.includes("warning: agents will write real files"))).toHaveLength(1);
        expect(guardWarns[0].attrs?.dir).toBe(await realpath(repo));
        expect(guardWarns[0].attrs?.branch).toMatch(/^(main|master)$/);
        expect(pi.calls.filter((c) => c.op === "spawn")).toHaveLength(2);
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("a linked worktree root is not warned about, and refuse still starts there", async () => {
    // A worktree root is a git repository root, so the guard used to fire on exactly the
    // launch AGENTS.md recommends, making it useless as a warning (#48).
    const repo = await gitRepo();
    try {
      const wt = join(await mkdtemp(join(tmpdir(), "ah-wt-")), "wt");
      await execFile("git", ["-C", repo, "worktree", "add", wt, "-b", "throwaway"]);
      try {
        for (const launchGuard of ["warn", "refuse"] as const) {
          await harness({ task: undefined, cwd: wt, launchGuard }, async ({ coordinator, telemetry, err }) => {
            await coordinator.boot();
            expect(telemetry.warns.filter((w) => w.msg.includes("git repository root"))).toEqual([]);
            expect(err.filter((l) => l.includes("git repository root"))).toEqual([]);
          });
        }
      } finally {
        await rm(join(wt, ".."), { recursive: true, force: true });
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("launch_guard: off starts in a repo root with no record", async () => {
    const repo = await gitRepo();
    try {
      await harness({ task: undefined, cwd: repo, launchGuard: "off" }, async ({ coordinator, telemetry }) => {
        await coordinator.boot();
        expect(telemetry.warns.filter((w) => w.msg.includes("git repository root"))).toEqual([]);
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("boot outside a git repository is silent", async () => {
    await harness({ task: undefined }, async ({ coordinator, telemetry }) => {
      await coordinator.boot();
      expect(telemetry.warns.filter((w) => w.msg.includes("git repository root"))).toEqual([]);
    });
  });

  test("shutdown stops every agent and persists state", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, store, pi }) => {
      pi.script("lead", [{ lastText: "done\nDONE" }]);
      await coordinator.boot();
      await coordinator.shutdown();

      const shutdownCalls = pi.calls.filter((c) => c.op === "shutdown").map((c) => c.agentId);
      expect(shutdownCalls.sort()).toEqual(["dev1", "lead"]);
      expect((await store.readState())!.status).toBe("idle");
    });
  });

  test("shutdown starts every agent's stop before it waits for any of them", async () => {
    // Ctrl-C reaches the children as SIGINT too, and the coordinator's handler runs
    // first (measured: probes/sigint-order). A stop that is only flagged once the
    // previous agent finished leaves the later child to be reported as a crash (#51).
    await harness({ task: "do the work" }, async ({ coordinator, pi }) => {
      const started: string[] = [];
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stop = pi.shutdown.bind(pi);
      pi.shutdown = async (agentId: string) => {
        started.push(agentId);
        if (started.length === 1) await gate;
        return stop(agentId);
      };

      await coordinator.boot();
      const shuttingDown = coordinator.shutdown();
      await waitUntil(() => started.length === 2);
      release();
      await shuttingDown;

      expect(started.sort()).toEqual(["dev1", "lead"]);
    });
  });

  test("shutdown closes the panes it opened", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, panes }) => {
      pi.script("lead", [{ lastText: "done\nDONE" }]);
      await coordinator.boot();
      expect(panes.calls.filter((c) => c.op === "open")).toHaveLength(2);

      await coordinator.shutdown();

      const closed = panes.calls.filter((c) => c.op === "close").map((c) => c.paneId).sort();
      // Derived from what the room opened rather than listed: shutdown owes a close for every pane it
      // opened, and the strip (#108) is one of them.
      const opened = panes.calls
        .filter((c) => c.op === "open" || c.op === "input")
        .map((c) => c.paneId)
        .sort();
      expect(closed).toEqual(opened);
    });
  });

  test("a pane close that throws still flushes telemetry and exits 0", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, panes }) => {
      pi.script("lead", [{ lastText: "done\nDONE" }]);
      await coordinator.boot();
      panes.failOn("close", new Error("close boom"), 2);

      const order: string[] = [];
      const shutdown = createShutdown({
        shutdown: () => coordinator.shutdown(),
        flush: async () => {
          order.push("flush");
        },
        exit: (code) => order.push(`exit:${code}`),
      });
      await shutdown();

      expect(order).toEqual(["flush", "exit:0"]);
    });
  });

  test("shutdown during boot prevents its later inbox start from polling (#91)", async () => {
    let inboxReads = 0;
    await harness(
      { task: "do the work", inboxRead: async (path) => {
        inboxReads += 1;
        return readFile(path, "utf8");
      } },
      async ({ coordinator, pi }) => {
        pi.script("lead", [{ hold: true }]);
        void coordinator.boot();
        await waitUntil(() => pi.calls.some((call) => call.op === "waitForSettled"));

        await coordinator.shutdown();
        const readsAfterShutdown = inboxReads;
        await new Promise((resolve) => setTimeout(resolve, 30));

        // The baseline does one read per poll here: boot calls inbox.start after stop ran.
        expect(inboxReads).toBe(readsAfterShutdown);
      },
    );
  });

  test("shutdown during a running turn leaves a terminal status", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, store }) => {
      pi.script("lead", [{ hold: true }]);
      void coordinator.boot();
      // Wait for the lead's turn to be in flight; sleeping a fixed time races on a fast machine.
      for (let i = 0; i < 500 && !pi.calls.some((c) => c.op === "waitForSettled"); i++) await Bun.sleep(1);
      expect(pi.calls.some((c) => c.op === "waitForSettled")).toBe(true);

      await coordinator.shutdown();

      const state = await store.readState();
      expect(state!.status).not.toBe("active");
      expect(state!.status).toBe("idle");
    });
  });

  test("a stop during a turn cancels it instead of reporting a failure", async () => {
    await harness({ task: undefined }, async ({ coordinator, pi, store }) => {
      pi.script("lead", [{ hold: true }]);
      await coordinator.boot();
      const running = coordinator.submit("@lead start the work");
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"));

      let unwound = false;
      void running.then(() => {
        unwound = true;
      });

      await coordinator.shutdown();
      // Shutdown must not return leaving a chain to finish afterwards: that write lands
      // in a room the caller (and a test harness) already considers closed.
      expect(unwound).toBe(true);

      expect((await store.readMessages()).messages.filter((m) => m.text.includes("pi process for lead"))).toEqual([]);
      const state = await store.readState();
      expect(state!.status).toBe("idle");
      expect(state!.chain).toBeNull();
    });
  });

  test("a stop traces the room and each agent, so a signal can be placed against it", async () => {
    const lines: string[] = [];
    // The harness stops the room in its teardown (#53), so this trace is one shutdown.
    await harness({ debug: (message) => lines.push(message) }, async ({ coordinator }) => {
      await coordinator.boot();
    });

    const starts = lines.filter((line) => line.startsWith("agent stop start"));
    const ends = lines.filter((line) => line.startsWith("agent stop end"));
    expect(lines[0]).toBe("room stop start");
    expect(lines[lines.length - 1]).toBe("room stop end");
    expect(starts.sort()).toEqual(["agent stop start dev1", "agent stop start lead"]);
    expect(ends.sort()).toEqual(["agent stop end dev1", "agent stop end lead"]);
    // every stop is announced before any of them completes: the ordering #51 depended on
    expect(lines.lastIndexOf("room stop start")).toBeLessThan(lines.indexOf("agent stop end dev1"));
  });

  test("the room is quiet as soon as boot() resolves", async () => {
    // The counter has to settle with the promise a caller awaits, not one microtask later,
    // or a caller that asks "is it idle" right after boot() sees a phantom boot (#53, CI).
    await harness({ task: undefined }, async ({ coordinator }) => {
      await coordinator.boot();
      expect(coordinator.workInFlight()).toBe(false);
    });
  });

  test("the room is quiet as soon as submit() resolves", async () => {
    await harness({ task: undefined }, async ({ coordinator, pi }) => {
      await coordinator.boot();
      pi.script("lead", [{ lastText: "DONE" }]);
      await coordinator.submit("@lead wrap up");
      expect(coordinator.workInFlight()).toBe(false);
    });
  });

  test("the harness fails a test that ends with a chain still running", async () => {
    await expect(
      harness({}, async ({ coordinator, pi }) => {
        pi.script("lead", [{ hold: true }]);
        await coordinator.boot();
        void coordinator.submit("@lead start the work");
        await waitUntil(() => pi.calls.some((call) => call.op === "prompt"));
      }),
    ).rejects.toThrow(/harness: the test ended with chain .+ still running/);
  });

  test("shutdown keeps a halted room halted", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, store }) => {
      pi.script("lead", [{ error: new Error("turn boom") }]);
      await coordinator.boot();
      expect((await store.readState())!.status).toBe("halted");

      await coordinator.shutdown();
      expect((await store.readState())!.status).toBe("halted");
    });
  });

  test("a failed boot shuts down started agents and closes their panes", async () => {
    await harness({ task: undefined }, async ({ coordinator, store, pi, panes }) => {
      // The lead spawns; the second spawn rejects, via the fake's failure knob.
      pi.failOn("spawn", new Error("spawn boom"), 1, 1);
      await expect(coordinator.boot()).rejects.toThrow("spawn boom");

      // The agent that did start is shut down, and its pane is closed.
      expect(pi.calls.filter((c) => c.op === "shutdown").map((c) => c.agentId)).toEqual(["lead"]);
      expect(panes.calls.filter((c) => c.op === "close").map((c) => c.paneId)).toEqual(["agent-lead"]);
      expect(panes.isClosed("agent-lead")).toBe(true);

      // The failure is visible in the persisted state, not hidden.
      const state = await store.readState();
      expect(state!.agents.lead.status).toBe("exited");
      expect(state!.agents.dev1.status).toBe("error");
    });
  });

  test("the agent pane carries tools and lifecycle lines, never the agent's prose", async () => {
    await harness({ task: undefined }, async ({ dir, coordinator, pi, panes, out }) => {
      await coordinator.boot();
      // The pane must tail the readable file, not the JSON log.
      const opened = panes.calls.find((c) => c.op === "open");
      expect(await readFile((opened!.payload as { command: string[] }).command[1], "utf8")).toContain("output.log");
      pi.script("lead", [
        {
          tools: [{ name: "bash", args: { command: "ls" } }],
          deltas: ["Answered ", "in ", "prose."],
          lastText: "Answered in prose.\nDONE",
        },
      ]);
      await coordinator.submit("@lead go");

      // Prose belongs to the room (#65): the pane shows the machine-adjacent lines only.
      const stream = await waitForText(join(dir, "agents", "lead", "output.log"), "[tool] bash");
      expect(stream).not.toContain("Answered in prose.");
      expect(stream.split("\n")).toContain("lead — working");
      // The room got the prose instead.
      await waitUntil(() => out.join("").includes("Answered in prose."), 2000);
      // The machine record is unchanged: one JSON line per event, prose included.
      const log = await readFile(join(dir, "agents", "lead", "log.jsonl"), "utf8");
      expect(log.trim().split("\n")[0]).toStartWith('{"ts":');
      expect(log).toContain('"event":"delta"');
    });
  });

  test("a line typed in an agent pane becomes a public message to that agent", async () => {
    await harness({ task: undefined }, async ({ dir, coordinator, store, pi, panes }) => {
      await coordinator.boot();
      const inbox = join(dir, "agents", "dev1", "inbox");
      // The pane command the writable pane runs.
      const opened = panes.calls.filter((c) => c.op === "open");
      const scripts = await Promise.all(opened.map((c) => readFile((c.payload as { command: string[] }).command[1], "utf8")));
      expect(scripts.some((s) => s.includes(inbox) && s.includes("output.log"))).toBe(true);

      pi.script("dev1", [{ lastText: "looking now" }]);
      await appendFile(inbox, "check the parser\n", "utf8");

      const msg = await waitForMessage(store, (m) => m.text === "@dev1 check the parser");
      expect(msg.kind).toBe("user");
      expect(msg.from).toBe("supervisor");
      expect(msg.mentions).toEqual(["dev1"]);

      // The message is appended before dispatch, so wait for the turn it starts.
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"));
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["dev1"]);

      // Only the lead ingests it, and dev1's reply is pushed to the lead in turn.
      await waitUntil(() => pi.calls.some((c) => c.op === "pushContext"));
      const pushed = pi.calls.filter((c) => c.op === "pushContext").map((c) => c.agentId);
      expect(new Set(pushed)).toEqual(new Set(["lead"]));
    });
  });

  test("a no-mention message leaves the room idle with no chain", async () => {
    await harness({ task: undefined }, async ({ coordinator, store, pi }) => {
      await coordinator.boot();
      const result = await coordinator.submit("just a status update");

      expect(result.status).toBe("completed");
      expect(result.hopCount).toBe(0);
      const state = await store.readState();
      expect(state!.status).toBe("idle");
      expect(state!.chain).toBeNull();
      expect(pi.calls.filter((c) => c.op === "prompt")).toEqual([]);
    });
  });

  test("a handle typed into a pane does not dispatch that agent", async () => {
    await harness({ task: undefined }, async ({ dir, coordinator, store, pi }) => {
      await coordinator.boot();
      const inbox = join(dir, "agents", "dev1", "inbox");

      pi.script("dev1", [{ lastText: "on it" }]);
      // @lead exists in this room and is not the pane's agent: without the pin it runs.
      await appendFile(inbox, "@lead look at this\n", "utf8");

      // The text is recorded as typed, after the implied handle (#40).
      const msg = await waitForMessage(store, (m) => m.text === "@dev1 @lead look at this");
      expect(msg.from).toBe("supervisor");
      expect(msg.mentions).toEqual(["dev1", "lead"]);

      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"));
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["dev1"]);

      // Everyone else still sees it, as context: the lead is pushed before the turn runs.
      const pushes = (): string[] => pi.calls.filter((c) => c.op === "pushContext").map((c) => c.agentId);
      expect(pushes()[0]).toBe("lead");
    });
  });

  test("an unknown handle typed into a pane is still reported", async () => {
    await harness({ task: undefined }, async ({ dir, coordinator, store, pi }) => {
      await coordinator.boot();
      pi.script("dev1", [{ lastText: "ok" }]);
      await appendFile(join(dir, "agents", "dev1", "inbox"), "@nobody hi\n", "utf8");

      // The notice is appended before dispatch, so wait for the turn it starts.
      await waitForMessage(store, (m) => m.kind === "notice" && m.text.includes("@nobody"));
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"));
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["dev1"]);
    });
  });

  test("a failing inbox read is reported once and the room keeps working", async () => {
    let reads = 0;
    const read = async (path: string): Promise<string> => {
      reads += 1;
      if (String(path).includes("dev1")) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return readFile(path, "utf8");
    };

    await harness({ task: undefined, inboxRead: read }, async ({ coordinator, store, pi, telemetry }) => {
      await coordinator.boot();

      // Several polls must pass before the "once" claim means anything.
      await waitUntil(() => reads >= 6);
      const failures = telemetry.warns.filter((w) => w.msg.includes("pane inbox read"));
      expect(failures).toHaveLength(1);
      expect(failures[0].attrs?.agentId).toBe("dev1");
      expect(String(failures[0].attrs?.error)).toContain("permission denied");

      // A dead inbox is not a dead room: the chat pane still routes.
      pi.script("lead", [{ lastText: "still here\nDONE" }]);
      const result = await coordinator.submit("@lead ping");
      expect(result.status).toBe("completed");
      expect((await store.readMessages()).messages.some((m) => m.text === "still here\nDONE")).toBe(true);
    });
  });

  test("a missing inbox file produces no record", async () => {
    let reads = 0;
    const read = async (): Promise<string> => {
      reads += 1;
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    };
    await harness({ task: undefined, inboxRead: read }, async ({ coordinator, telemetry, err }) => {
      await coordinator.boot();
      // Proof that polls happened, rather than a sleep long enough to hope so.
      await waitUntil(() => reads >= 6);
      expect(telemetry.warns.filter((w) => w.msg.includes("pane inbox read"))).toEqual([]);
    });
  });

  test("pane_writable: false gives a read-only pane and ignores the inbox", async () => {
    let reads = 0;
    const read = async (path: string): Promise<string> => {
      reads += 1;
      return readFile(path, "utf8");
    };
    await harness({ task: undefined, dev1Writable: false, inboxRead: read }, async ({ dir, coordinator, store, pi, panes }) => {
      await coordinator.boot();
      const opened = panes.calls.filter((c) => c.op === "open");
      const scripts = await Promise.all(opened.map((c) => readFile((c.payload as { command: string[] }).command[1], "utf8")));
      expect(scripts.some((s) => s.includes("read-only - type in the chat pane"))).toBe(true);

      // Even if a line lands in the file, nothing is dispatched: wait for the
      // inbox to be polled at least once more, which is what a sleep was standing in for.
      const before = reads;
      await appendFile(join(dir, "agents", "dev1", "inbox"), "should be ignored\n", "utf8");
      await waitUntil(() => reads > before);
      expect((await store.readMessages()).messages.filter((m) => m.kind === "user")).toEqual([]);
      expect(pi.calls.filter((c) => c.op === "prompt")).toEqual([]);
    });
  });

  test("a tool call reaches the pane as one [tool] line", async () => {
    await harness({ task: undefined }, async ({ dir, coordinator, pi }) => {
      await coordinator.boot();
      pi.script("lead", [
        { tools: [{ name: "bash", args: { command: "ls" } }], lastText: "settled after the tool\nDONE" },
      ]);
      await coordinator.submit("@lead go");

      const stream = await waitForText(join(dir, "agents", "lead", "output.log"), "[tool] bash");
      expect(stream).toContain('[tool] bash {"command":"ls"}\n');
      expect(stream).not.toContain("tool_execution_start");
      // The pane never repeats the agent's words (#65).
      expect(stream).not.toContain("settled after the tool");
    });
  });

  test("an agent error reaches the pane as one line, not a JSON record", async () => {
    await harness({ task: undefined }, async ({ dir, coordinator, pi }) => {
      await coordinator.boot();
      pi.script("lead", [{ error: new Error("provider exploded") }]);
      await coordinator.submit("@lead go");

      const stream = await waitForText(join(dir, "agents", "lead", "output.log"), "[error] provider exploded");
      expect(stream).toContain("[error] provider exploded\n");
    });
  });

  test("a failing agent log write is reported once and does not crash the room", async () => {
    await harness({ task: undefined }, async ({ dir, coordinator, store, pi, telemetry }) => {
      await coordinator.boot();

      // Point the agent log at a directory so every append fails.
      const logPath = join(dir, "agents", "lead", "log.jsonl");
      await rm(logPath, { force: true });
      await mkdir(logPath, { recursive: true });

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        pi.script("lead", [{ deltas: ["a", "b", "c"], lastText: "done\nDONE" }]);
        const result = await coordinator.submit("@lead go");
        expect(result.status).toBe("completed");
        await coordinator.shutdown();
        await waitUntil(() => telemetry.errors.filter((m) => m === "agent log write failed").length === 1);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }

      expect(unhandled).toEqual([]);
      expect(telemetry.errors.filter((m) => m === "agent log write failed")).toHaveLength(1);
    });
  });

  test("persisting state does not re-read the message log", async () => {    await harness({ task: undefined }, async ({ coordinator, store, pi }) => {
      await coordinator.boot();
      pi.script("lead", [{ lastText: "@dev1 go" }, { lastText: "done\nDONE" }]);
      pi.script("dev1", [{ lastText: "@lead ok" }]);

      let reads = 0;
      const realRead = store.readMessages.bind(store);
      store.readMessages = async () => {
        reads += 1;
        return realRead();
      };

      await coordinator.submit("@lead build it");

      expect(reads).toBe(0);
    });
  });

  test("lastMessageId tracks the newest appended message", async () => {
    await harness({ task: undefined }, async ({ coordinator, store, pi }) => {
      await coordinator.boot();
      pi.script("lead", [{ lastText: "@dev1 go" }, { lastText: "done\nDONE" }]);
      pi.script("dev1", [{ lastText: "@lead ok" }]);

      await coordinator.submit("@lead build it");
      await coordinator.shutdown();

      const messages = (await store.readMessages()).messages;
      expect(messages.at(-1)!.id).toBe((await store.readState())!.lastMessageId!);
    });
  });
});

describe("a failure the harness reported reaches the room (#82)", () => {
  const REFUSAL = "Tool call was not executed: the response hit the output token limit";

  // pi's own sentence from `grep.js`/`find.js`, and the one the room matches to know a managed tool was
  // never resolved (#140). A change upstream must fall through to this same row unrewritten, which the
  // REFUSAL case above already holds.
  test("a managed tool pi could not resolve is reported with the cause the room measured", async () => {
    await harness({ task: "search the repo" }, async ({ coordinator, pi, out, dir }) => {
      // The state after a boot on a machine whose operator has no `~/.pi/agent/bin` copy: a scoped bin
      // with nothing in it and no binary on the PATH the child was given. PATH is emptied of tool
      // directories for the case, because the room reads the same PATH the child inherits (#141).
      await mkdir(join(dir, "agents", "pi-config", "bin"), { recursive: true });
      const savedPath = process.env.PATH;
      process.env.PATH = join(dir, "nothing-here");
      try {
        pi.script("lead", [{ hold: true }]);
        coordinator.boot();
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        pi.toolFailed("lead", "grep", "ripgrep (rg) is not available and could not be downloaded", { toolCallId: "c1" });
        await waitUntil(() => out.some((line) => line.includes("tool grep failed")), 5_000);
        const visible = out.find((line) => line.includes("tool grep failed"))!;
        // The old row was the one sentence pi sent; the room now says where it looked and what pi did. The
        // subject is the tool the agent called (`grep`) while the binary it needs is `rg`, which is the
        // distinction that makes the row actionable.
        expect(visible).toContain("tool grep failed: grep needs rg: nothing at");
        expect(visible).toContain(join(dir, "agents", "pi-config", "bin", "rg"));
        expect(visible).toContain("no rg on the agent's PATH");
        expect(visible).toContain("did not report why");
      } finally {
        process.env.PATH = savedPath;
      }
      await coordinator.shutdown();
    });
  });

  // pi accepts `1`, `true` and `yes`, case-insensitively, and reads everything else as online. The room's row
  // has to agree with pi about what happened, or it reports a download pi actually attempted as one it skipped
  // (#140) — a false cause in the one place the room speaks about the cause.
  test.each([
    ["1", true],
    ["TRUE", true],
    ["yes", true],
    ["Yes", true],
    ["0", false],
    ["false", false],
    ["no", false],
    ["", false],
  ])("PI_OFFLINE=%j is offline=%j to pi", async (value, skipped) => {
    await harness({ task: "search the repo" }, async ({ coordinator, pi, out, dir }) => {
      await mkdir(join(dir, "agents", "pi-config", "bin"), { recursive: true });
      const savedPath = process.env.PATH;
      const savedOffline = process.env.PI_OFFLINE;
      process.env.PATH = join(dir, "nothing-here");
      process.env.PI_OFFLINE = value;
      try {
        pi.script("lead", [{ hold: true }]);
        coordinator.boot();
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        pi.toolFailed("lead", "grep", "ripgrep (rg) is not available and could not be downloaded", { toolCallId: "c1" });
        await waitUntil(() => out.some((line) => line.includes("tool grep failed")), 5_000);
        const visible = out.find((line) => line.includes("tool grep failed"))!;
        if (skipped) {
          expect(visible).toContain("PI_OFFLINE is set, so pi skipped the download");
        } else {
          // The false claim this case exists for: `PI_OFFLINE=false` is online to pi, so the row must not say
          // the download was skipped.
          expect(visible).not.toContain("skipped the download");
          expect(visible).toContain("did not report why");
        }
      } finally {
        process.env.PATH = savedPath;
        if (savedOffline === undefined) delete process.env.PI_OFFLINE;
        else process.env.PI_OFFLINE = savedOffline;
      }
      await coordinator.shutdown();
    });
  });

  test("a refused tool end prints once per call, and a second call prints again", async () => {
    await harness({ task: "write the file" }, async ({ coordinator, pi, telemetry, out, store, dir }) => {
      pi.script("lead", [{ hold: true }]);
      const boot = coordinator.boot();
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
      const panePath = join(dir, "agents", "lead", "output.log");

      // The same call reported twice is one fact; a second call is another.
      pi.toolFailed("lead", "write", REFUSAL, { toolCallId: "c1" });
      pi.toolFailed("lead", "write", REFUSAL, { toolCallId: "c1" });
      pi.toolFailed("lead", "write", REFUSAL, { toolCallId: "c2" });

      const pane = await waitForText(panePath, "[error] tool write failed", 5_000);
      await waitUntil(
        () => (readFileSync(panePath, "utf8").match(/\[error\] tool write failed/g)?.length ?? 0) === 2,
        5_000,
      );
      const lines = (await readFile(panePath, "utf8")).split("\n").filter((l) => l.includes("[error] tool write failed"));

      expect(lines).toHaveLength(2);
      expect(pane).toContain(`[error] tool write failed: ${REFUSAL}`);
      // One telemetry error per printed failure, not one per record.
      expect(telemetry.errors).toEqual(["tool write failed", "tool write failed"]);
      // The lead sees it in the transcript it already watches.
      expect(out.join("")).toContain(`· agent lead: tool write failed: ${REFUSAL}`);
      await waitForMessage(store, (m) => m.kind === "notice" && m.text.includes("tool write failed"), 5_000);
      const notices = (await store.readMessages()).messages.filter(
        (m) => m.kind === "notice" && m.text.includes("tool write failed"),
      );
      expect(notices).toHaveLength(2);

      await coordinator.shutdown();
      await boot.catch(() => undefined);
    });
  }, 20_000);

  test("a turn the provider ended with an error shows the message, not an empty turn", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, out, telemetry }) => {
      pi.script("lead", [{ lastText: null, stopReason: "error", errorMessage: "529 overloaded" }]);
      await coordinator.boot();

      // Before #82 this settled with no text, and the room printed nothing at all.
      expect(out.join("")).toContain("· agent lead: turn ended on a provider error: 529 overloaded");
      expect(telemetry.errors).toEqual(["turn ended on a provider error"]);
    });
  }, 20_000);

  test("a tool end with no duration says it never ran, and 0ms says it ran", async () => {
    await harness({ task: "do the work" }, async ({ coordinator, pi, dir }) => {
      pi.script("lead", [{ hold: true }]);
      const boot = coordinator.boot();
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

      pi.toolNeverRan("lead", "grep");
      pi.toolFinished("lead", "bash", 0);

      const logPath = join(dir, "agents", "lead", "log.jsonl");
      // Two independent appends: the grep record and the bash record are separate `appendFile` calls, so
      // waiting for the first and then asserting the second races (CI failed here in 8ms). Wait for both.
      await waitForText(logPath, "grep never ran", 5_000);
      const log = await waitForText(logPath, "bash 0ms", 5_000);
      const lines = log.split("\n").filter((l) => l.includes('"tool_end"'));
      expect(lines.some((l) => l.includes("grep never ran"))).toBe(true);
      expect(lines.some((l) => l.includes("bash 0ms"))).toBe(true);
      expect(lines.some((l) => l.includes("grep 0ms"))).toBe(false);

      await coordinator.shutdown();
      await boot.catch(() => undefined);
    });
  }, 20_000);
});

describe("a failure notice is bounded to the room's width (#116)", () => {
  const WIDTH = 100;
  const DUMP =
    "Tool call was not executed: the response hit the output token limit while writing the file\n" +
    "second line that must not reach the room\n" +
    "third line that must not reach the room either";

  test("a multiline tool failure is one bounded notice, and the pane and log keep the whole reason", async () => {
    await harness({ task: "write the file", noticeWidth: WIDTH }, async ({ coordinator, pi, out, store, dir }) => {
      pi.script("lead", [{ hold: true }]);
      const boot = coordinator.boot();
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

      pi.toolFailed("lead", "write", DUMP, { toolCallId: "c116" });
      const notice = await waitForMessage(store, (m) => m.kind === "notice" && m.text.includes("tool write failed"), 5_000);
      expect(notice.text).not.toContain("second line");

      // The store write and its print are two steps: wait for the printed line, not just the record.
      await waitUntil(() => out.some((line) => line.includes("tool write failed")), 5_000);
      const printed = out.filter((line) => line.includes("tool write failed"));
      expect(printed).toHaveLength(1);
      const visible = printed[0]!.trimEnd();
      expect(visible.split("\n")).toHaveLength(1);
      expect(visible).toContain("…");
      expect(visible.length).toBeLessThanOrEqual(WIDTH);

      // The full reason stays where the ticket says it does: the agent's pane and its machine log.
      const pane = await waitForText(join(dir, "agents", "lead", "output.log"), "third line", 5_000);
      expect(pane).toContain(DUMP);
      const log = await waitForText(join(dir, "agents", "lead", "log.jsonl"), "third line", 5_000);
      expect(log).toContain("second line that must not reach the room");

      await coordinator.shutdown();
      await boot.catch(() => undefined);
    });
  }, 20_000);

  test("a multiline provider error uses the same summary rule", async () => {
    await harness({ task: "do the work", noticeWidth: WIDTH }, async ({ coordinator, pi, out, telemetry, dir }) => {
      pi.script("lead", [{ lastText: null, stopReason: "error", errorMessage: DUMP }]);
      await coordinator.boot();

      await waitUntil(() => out.some((line) => line.includes("turn ended on a provider error")), 5_000);
      const printed = out.filter((line) => line.includes("turn ended on a provider error"));
      expect(printed).toHaveLength(1);
      const visible = printed[0]!.trimEnd();
      expect(visible.split("\n")).toHaveLength(1);
      expect(visible).toContain("…");
      expect(visible.length).toBeLessThanOrEqual(WIDTH);

      const log = await waitForText(join(dir, "agents", "lead", "log.jsonl"), "third line", 5_000);
      expect(log).toContain("second line that must not reach the room");
      expect(telemetry.errors).toEqual(["turn ended on a provider error"]);
    });
  }, 20_000);

  test("an agent error's multiline message is bounded by the same rule, and the log keeps it whole", async () => {
    await harness({ task: undefined, noticeWidth: WIDTH }, async ({ coordinator, pi, out, store, dir }) => {
      await coordinator.boot();
      pi.script("lead", [{ hold: true }]);
      const submit = coordinator.submit("@lead go");
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

      // The second builder: the agent client's `error` event while the chain is still active, so
      // `handleAgentError` builds the notice. Scripting the error into the turn instead would reject the
      // settle first, the chain would halt, and the notice that lands is the turn loop's own (out of scope).
      pi.agentError("lead", new Error(DUMP));
      const notice = await waitForMessage(store, (m) => m.kind === "notice" && m.text.includes("Tool call was not executed"), 5_000);
      expect(notice.text).not.toContain("second line");

      await waitUntil(() => out.some((line) => line.includes("Tool call was not executed")), 5_000);
      const printed = out.filter((line) => line.includes("Tool call was not executed"));
      expect(printed).toHaveLength(1);
      const visible = printed[0]!.trimEnd();
      expect(visible.split("\n")).toHaveLength(1);
      expect(visible).toContain("…");
      expect(visible.length).toBeLessThanOrEqual(WIDTH);

      const pane = await waitForText(join(dir, "agents", "lead", "output.log"), "third line", 5_000);
      expect(pane).toContain(DUMP);
      const log = await waitForText(join(dir, "agents", "lead", "log.jsonl"), "third line", 5_000);
      expect(log).toContain("second line that must not reach the room");

      pi.release("lead");
      await submit.catch(() => undefined);
    });
  }, 20_000);

  test("the width comes from the pane manager's own chat pane when the room reports one", async () => {
    await harness({ task: "write the file", noticeWidth: "derived" }, async ({ coordinator, pi, out, panes }) => {
      // No noticeWidth: this is the derivation the ticket names, not the test seam.
      panes.setLayoutReport({
        tab: { width: 160, height: 40 },
        orientation: "beside",
        chat: { x: 0, y: 0, width: 70, height: 40 },
        panes: [],
      });
      pi.script("lead", [{ hold: true }]);
      const boot = coordinator.boot();
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

      pi.toolFailed("lead", "write", DUMP, { toolCallId: "c116c" });
      await waitUntil(() => out.some((line) => line.includes("tool write failed")), 5_000);
      const visible = out.find((line) => line.includes("tool write failed"))!.trimEnd();
      expect(visible).toContain("…");
      expect(visible.length).toBeLessThanOrEqual(70);

      await coordinator.shutdown();
      await boot.catch(() => undefined);
    });
  }, 20_000);

  test("a short reason is printed as it was said, with no ellipsis", async () => {
    const SHORT = "Tool call was not executed: the response hit the output token limit";
    // Wider than the short line: this case is about not truncating what fits, so the width must fit it.
    await harness({ task: "write the file", noticeWidth: 140 }, async ({ coordinator, pi, out }) => {
      pi.script("lead", [{ hold: true }]);
      const boot = coordinator.boot();
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

      pi.toolFailed("lead", "write", SHORT, { toolCallId: "c116b" });
      await waitUntil(() => out.some((line) => line.includes("tool write failed")), 5_000);
      const visible = out.find((line) => line.includes("tool write failed"))!.trimEnd();
      expect(visible.endsWith("…")).toBe(false);
      expect(visible).toContain(`agent lead: tool write failed: ${SHORT}`);
      expect(visible.length).toBeLessThanOrEqual(140);

      await coordinator.shutdown();
      await boot.catch(() => undefined);
    });
  }, 20_000);
});

describe("Room status is one mapping, not six decisions (#84)", () => {
  const running: ChainState = { chainId: "c", startedBy: "supervisor", hopCount: 1, nudgeIssued: false, status: "active", dispatchedAgentIds: [], unreportedAgentIds: [] };
  const halted: ChainState = { ...running, status: "halted" };

  test("no chain, completed, cancelled are idle; halted is halted", () => {
    expect(roomStatusOf(null, null)).toBe("idle");
    expect(roomStatusOf(null, "completed")).toBe("idle");
    expect(roomStatusOf(null, "cancelled")).toBe("idle");
    expect(roomStatusOf(null, "halted")).toBe("halted");
  });

  test("a chain still running is active, and a halted chain halts the room", () => {
    expect(roomStatusOf(running, null)).toBe("active");
    expect(roomStatusOf(halted, null)).toBe("halted");
  });
});

describe("A failure's severity is a table, not a spelling (#85)", () => {
  const source = readFileSync(join(import.meta.dir, "..", "src", "coordinator.ts"), "utf8");

  test("every name in the table is used at a call site, so a rename leaves no dead key", () => {
    // Counting the literal is not enough: the union and the table both spell it, so `>= 2` is satisfied by
    // the declaration alone. Ask the question that matters: is it the first argument of a call?
    const atCallSite = (op: FailureOp): boolean => {
      const quoted = op.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:watchFailure|reportFailure)\\(\\s*"${quoted}"`).test(source);
    };
    expect((Object.keys(FAILURE_LEVEL) as FailureOp[]).filter((op) => !atCallSite(op))).toEqual([]);
  });

  test("the only warning is the inbox read, and every other name is an error", () => {
    const warn = (Object.entries(FAILURE_LEVEL) as Array<[FailureOp, string]>)
      .filter(([, level]) => level === "warn")
      .map(([op]) => op);
    expect(warn).toEqual(["pane inbox read"]);
  });
});

describe("the human's DONE closes a room with no lead (#99)", () => {
  test("the close waits for the wave in flight, so the reply is recorded before the room stops", async () => {
    await harness({ leadless: true }, async ({ coordinator, store, pi }) => {
      pi.script("dev1", [{ lastText: "sketching, one moment" }]);

      const submit = coordinator.submit("@dev1 sketch it");
      const close = coordinator.closeRoom();
      await Promise.all([submit, close]);

      const { messages } = await store.readMessages();
      expect(messages.filter((m) => m.kind === "agent").map((m) => m.text)).toEqual(["sketching, one moment"]);

      // The close itself only prints; stopping is `shutdown`, which is what the CLI runs next and what
      // Ctrl-C runs. The terminal state is asserted where it is written, not inferred from the close.
      await coordinator.shutdown();
      const state = await store.readState();
      expect(state?.status).toBe("idle");
      for (const agent of Object.values(state?.agents ?? {})) expect(agent.status).toBe("exited");
    });
  });

  test("the close records the line that closed the room, and the session's cost prints once at the end (#106)", async () => {
    await harness({ leadless: true }, async ({ coordinator, pi, out, store }) => {
      pi.script("dev1", [{ lastText: "done" }]);
      pi.setSessionStats("dev1", {
        tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
        cost: null,
        toolCalls: 1,
      });
      await coordinator.submit("@dev1 go");

      await coordinator.closeRoom("DONE");
      // The close queues; the report belongs to the shutdown both ways of ending a room go through.
      expect(out.join("")).not.toContain("── spend ──");
      await coordinator.shutdown();

      const printed = out.join("");
      expect(printed.match(/── spend ──/g) ?? []).toHaveLength(1);
      expect(printed).toContain("cost unknown");
      expect(printed).toMatch(/\[supervisor\] DONE\n/);

      // And the transcript says what ended it — the log alone cannot be the evidence for that rule.
      const { messages } = await store.readMessages();
      expect(messages.filter((m) => m.kind === "user" && m.text === "DONE")).toHaveLength(1);
      expect(messages[messages.length - 1]?.text).toBe("DONE");
    });
  });

  test("a room with a lead never closes this way: DONE there is the agent's sign-off", async () => {
    await harness({}, async ({ coordinator, pi }) => {
      expect(coordinator.closesOnDone()).toBe(false);

      await coordinator.closeRoom();

      // Nothing stopped: the agents are still running and no state was written as terminal.
      expect(pi.calls.filter((c) => c.op === "shutdown")).toEqual([]);
    });
  });

  test("a room with no lead stays open after an agent error, and takes the next instruction", async () => {
    await harness({ leadless: true }, async ({ coordinator, pi }) => {
      pi.script("dev1", [{ error: new Error("boom") }]);
      await coordinator.submit("@dev1 go");

      pi.script("dev1", [{ lastText: "works now" }]);
      await coordinator.submit("@dev1 again");

      const prompts = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
      expect(prompts).toEqual(["dev1", "dev1"]);
      expect(pi.calls.filter((c) => c.op === "shutdown")).toEqual([]);
    });
  });

  test("the close command tolerates how a person types it, and nothing looser", async () => {
    await harness({ leadless: true }, async ({ coordinator }) => {
      // The room closes only this way, so a `Done` that did nothing would read as being ignored.
      for (const typed of ["DONE", "Done", "done", "  done  "]) expect(coordinator.isDoneCommand(typed)).toBe(true);
      // A sentence that happens to start with it is a message, not the command.
      for (const typed of ["done with that", "undone", "DONE?", ""]) expect(coordinator.isDoneCommand(typed)).toBe(false);
    });
  });

  test("no room with a lead treats a typed DONE as the close command", async () => {
    await harness({}, async ({ coordinator }) => {
      expect(coordinator.isDoneCommand("DONE")).toBe(false);
      expect(coordinator.isDoneCommand("done")).toBe(false);
    });
  });
});

describe("the unattended ceiling in a room (#101)", () => {
  test("prints one round line naming the last word, and no cost block mid-conversation (#106)", async () => {
    await harness({ leadless: true, unattendedTurns: 2, debate: true }, async ({ coordinator, pi, out }) => {
      pi.script("dev1", [{ lastText: "@dev2 what do you think" }]);
      pi.script("dev2", [{ lastText: "@dev1 I disagree" }]);
      pi.setSessionStats("dev1", {
        tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
        cost: null,
        toolCalls: 1,
      });

      await coordinator.submit("@dev1 decide whether the cache ships");

      const printed = out.join("");
      // Clocked like every other room line: printed bare it was the one line in the pane without a time (#102).
      expect(printed).toMatch(/\d\d:\d\d:\d\d \[room\] · round closed after \d+ turns · last word @dev2/);
      // The ceiling stops the room; the cost of the session is a separate event, at the end (#106).
      expect(printed).not.toContain("── spend ──");
    });
  });

  test("the room stays open: the notice prints and nothing is bought after it", async () => {
    await harness({ leadless: true, unattendedTurns: 2, debate: true }, async ({ coordinator, pi, store }) => {
      pi.script("dev1", [{ lastText: "@dev2 what do you think" }]);
      pi.script("dev2", [{ lastText: "@dev1 I disagree" }]);

      await coordinator.submit("@dev1 decide");

      const { messages } = await store.readMessages();
      expect(messages.some((m) => m.kind === "notice" && /turns since you last spoke/.test(m.text))).toBe(true);
      // Stays open: no hop_limit_reached, no agent shut down, and the next line dispatches again.
      expect(messages.some((m) => m.kind === "hop_limit_reached")).toBe(false);
      expect(pi.calls.filter((c) => c.op === "shutdown")).toEqual([]);
      pi.script("dev1", [{ lastText: "carrying on" }]);
      await coordinator.submit("@dev1 again");
      expect(pi.calls.filter((c) => c.op === "prompt").length).toBeGreaterThan(2);    });
  });
});

describe("the input strip (#108)", () => {
  test("the chat pane names the agents still writing, and stops when their turns end (#133)", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    const pane: string[] = [];
    const file: string[] = [];
    // The terminal, as `room.log` sees it: the transcript sink prints to it and archives the same line, and the
    // row is painted on it alone. Two sinks, one screen — exactly the wiring `src/index.ts` does.
    const terminal = { write: (s: string) => pane.push(s) };
    const sink = {
      write(s: string) {
        terminal.write(s);
        file.push(s);
      },
    };
    try {
      await harness(
        {
          leadless: true,
          debate: true,
          stdout: sink,
          typingRow: { paneOut: terminal, tty: true },
        },
        async ({ coordinator, pi, dir }) => {
          pi.script("dev1", [{ lastText: "one", hold: true }]);
          pi.script("dev2", [{ lastText: "two", hold: true }]);
          await coordinator.boot();
          void coordinator.submit("@dev1 @dev2 go");

          // A loaded machine runs this suite in parallel with forty others; the wait is for a state, not a
          // duration. Both composing is one row, with a verb each and no shared verb.
          await waitUntil(() => pane.join("").includes("dev1 thinking… · dev2 thinking…"), 10_000);
          const row = typingRows(pane.join("")).at(-1)!;
          expect(row).toBe("dev1 thinking… · dev2 thinking…");

          // The row paints at hand-off, which runs before the prompt lands: wait for the turn itself so the
          // release below settles a real turn and not nothing.
          await waitUntil(() => pi.calls.filter((c) => c.op === "prompt").length >= 2, 5000);

          // Settle one: its reply lands, and the row goes back naming only the other.
          pi.release("dev1", "one done");
          await waitForText(join(dir, "messages.jsonl"), "one done", 10_000);
          await waitUntil(() => typingRows(pane.join("")).at(-1) === "dev2 thinking…", 10_000);
          // The exact bytes around that reply: the row is out of its way before it, and back after it. Each
          // segment here is what followed one erase, so a reply that shared its row with the typing line, or
          // a settle that cleared the row before the append, splits differently.
          const segments = pane.join("").split(ERASE);
          const said = segments.findIndex((segment) => segment.includes("one done"));
          expect(said).toBeGreaterThan(0);
          expect(segments[said]!.endsWith("\n")).toBe(true);
          expect(segments[said]!.startsWith("dev1 thinking…")).toBe(false);
          expect(segments[said + 1]).toBe("dev2 thinking…");

          pi.release("dev2", "two done");
          await waitForText(join(dir, "messages.jsonl"), "two done", 10_000);
          // The last turn settles with nobody left to paint: the row is erased, not left naming a finished
          // agent, and the erase comes after the message rather than before it.
          await waitUntil(() => typingRows(pane.join("").slice(pane.join("").lastIndexOf(ERASE))).length === 0, 10_000);
          await coordinator.shutdown();

          // Nobody said the row, so nobody's record holds it: not the archive, not the machine record. And the
          // archive holds no control byte the terminal was given — the erase lives on the paint sink alone.
          expect(await readFile(join(dir, "messages.jsonl"), "utf8")).not.toContain("thinking");
          const transcript = file.join("");
          expect(transcript).toContain("one done");
          expect(transcript).not.toContain("thinking…");
          expect(transcript).not.toContain("\u001b");
          expect(transcript).not.toContain("\r");
        },
      );
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  }, 20_000);

  test("output that is not a terminal gets no typing row and no escape codes (#133)", async () => {
    // The pane is not a TTY: the same held turn produces the messages and no control bytes anywhere.
    await harness({ leadless: true, debate: true }, async ({ coordinator, pi, out }) => {
      pi.script("dev1", [{ lastText: "answer", hold: true }]);
      await coordinator.boot();
      void coordinator.submit("@dev1 go");
      // The turn is in flight before anything can be released.
      await waitUntil(() => pi.calls.some((call) => call.op === "prompt"), 10_000);
      pi.release("dev1", "the answer");
      await waitUntil(() => out.join("").includes("the answer"), 10_000);
      const printed = out.join("");
      expect(printed).toContain("the answer");
      expect(printed).not.toContain("thinking…");
      expect(printed).not.toContain("\u001b");
      expect(printed).not.toContain("\r");
    });
  }, 20_000);

  test("the typing row is fitted to the terminal's width now, not the width the tab was laid out at (#133)", async () => {
    // The pane manager's report is the shape it *planned*, assigned at boot and returned unchanged afterwards
    // (`HerdrPaneManagerReal.layoutReport`). A row fitted to it stays at the boot width for the whole run, so a
    // tab that shrank repaints a row that wraps onto a second line — the failure the narrow-pane rule forbids.
    const pane: string[] = [];
    const savedColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", { value: 200, configurable: true, writable: true });
    try {
      await harness(
        {
          leadless: true,
          debate: true,
          noticeWidth: "derived",
          typingRow: { paneOut: { write: (s) => pane.push(s) }, tty: true },
        },
        async ({ coordinator, pi, panes }) => {
          panes.setLayoutReport({
            tab: { width: 200, height: 50 },
            orientation: "above",
            chat: { x: 0, y: 0, width: 200, height: 25 },
            panes: [],
          });
          pi.script("dev1", [{ lastText: "one", hold: true }]);
          pi.script("dev2", [{ lastText: "two", hold: true }]);
          await coordinator.boot();
          void coordinator.submit("@dev1 @dev2 go");
          await waitUntil(() => pane.join("").includes("dev1 thinking… · dev2 thinking…"), 10_000);

          // The tab narrows mid-turn. Nothing tells the pane manager: only the terminal knows.
          Object.defineProperty(process.stdout, "columns", { value: 30, configurable: true, writable: true });
          const mark = pane.join("").length;
          // Anything the room says repaints the row, and both are still composing. A second line queued behind
          // the run is that write, and it costs no turn.
          void coordinator.submit("@dev1 @dev2 again");
          await waitUntil(() => typingRows(pane.join().slice(mark)).length > 0, 10_000);
          const repainted = typingRows(pane.join()).at(-1)!;
          // Both names, one ellipsis, one row: the width the terminal reports now, not the 200 the tab was
          // laid out at — which would have fitted two phrases and produced no truncation at all.
          expect(repainted).toBe("dev1 thinking · dev2 thinkin…");
          expect(repainted.length).toBeLessThanOrEqual(30);
          // The row paints before the prompt lands; wait for both turns so the releases below settle real ones.
          await waitUntil(() => pi.calls.filter((c) => c.op === "prompt").length >= 2, 5000);
          pi.release("dev1", "one done");
          pi.release("dev2", "two done");
          await coordinator.shutdown();
        },
      );
    } finally {
      if (savedColumns === undefined) delete (process.stdout as { columns?: number }).columns;
      else Object.defineProperty(process.stdout, "columns", savedColumns);
    }
  }, 20_000);

  test("the room opens one strip, runs the relay into its own pane, and closes it on stop", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      await harness({ leadless: true }, async ({ coordinator, panes, dir }) => {
        await coordinator.boot();

        const inputs = panes.calls.filter((call) => call.op === "input");
        expect(inputs).toHaveLength(1);
        const spec = inputs[0]!.payload as { id: string; title: string; command: string[] };
        expect(spec.title).toContain("input");
        // bash, because the script that clears and execs the strip is written for bash.
        expect(spec.command[0]).toBe("bash");
        // #115: the reader is this repo's program, so the script's job is only to clear and exec it, naming
        // the pane the coordinator runs in rather than a guessed one.
        const script = await readFile(join(dir, "input.sh"), "utf8");
        expect(script).toContain("exec ");
        expect(script).toContain("input-strip.ts");
        expect(script).toContain("--room 'w1:p1'");
        // #147: the strip is given the receipt the room keeps, so a line it hands over is held until the room
        // counts it — and comes back into the box if it never does.
        expect(script).toContain(`--ack '${join(dir, "input-ack")}'`);
        expect(parseAck(await readFile(join(dir, "input-ack"), "utf8"))).toBe(0);
        coordinator.noteHumanLine();
        await Bun.sleep(20);
        expect(parseAck(await readFile(join(dir, "input-ack"), "utf8"))).toBe(1);
        // #148: the fallback channel is created empty at boot and handed to the strip, so a line the pane never
        // takes has somewhere of the room's own to go.
        const relayPath = coordinator.inputRelay();
        expect(relayPath).toBe(join(dir, "input-relay"));
        expect(await readFile(relayPath!, "utf8")).toBe("");
        expect(script).toContain(`--relay '${relayPath}'`);

        await coordinator.shutdown();
        expect(panes.calls.filter((call) => call.op === "close").map((call) => call.paneId)).toContain("input");
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  test("the relay is truncated before it is tracked, so stale content cannot eat a new frame (#167)", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    const seen: string[] = [];
    const watcher = new PaneInbox({ onLine: (_id, line) => void seen.push(line) });
    let sawTruncated = false;
    try {
      const block = `Kickoff\n${"A".repeat(2000)}`;
      const frame = frameMessage(block);
      // The stale file from a prior run starts with the same prefix as the new frame, the case a content check
      // cannot distinguish from an append.
      const stale = frame.slice(0, 19);
      await harness(
        {
          leadless: true,
          inputRelayReady: async (path) => {
            sawTruncated = (await readFile(path, "utf8")) === "";
            await watcher.track("relay", path);
          },
        },
        async ({ coordinator, dir }) => {
          const relayPath = join(dir, "input-relay");
          await writeFile(relayPath, stale, "utf8");
          await coordinator.boot();
          expect(sawTruncated).toBe(true);
          await appendFile(relayPath, `${frame}\n`, "utf8");
          await watcher.pollOnce();
          expect(seen).toEqual([frame]);
        },
      );
    } finally {
      watcher.stop();
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  test("a room whose stdin is not a terminal opens no strip, and says why (#152)", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      // Measured in run 007: the prep re-ask spawned the room with `stdin: "ignore"`, so `wantsInputStrip` was false
      // and the strip was opened anyway — a pane that took keystrokes and handed them to the shell behind it.
      await harness({ leadless: true, inputStrip: false }, async ({ coordinator, panes, err }) => {
        await coordinator.boot();
        expect(panes.calls.filter((call) => call.op === "input")).toEqual([]);
        expect(err.join("")).toContain("no terminal on this room's stdin");
        await coordinator.shutdown();
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  test("a line typed while a run is in flight says so in the strip, from state not timing", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      await harness({ leadless: true }, async ({ coordinator, pi, dir }) => {
        pi.script("dev1", [{ lastText: "working" }]);
        await coordinator.boot();
        const first = coordinator.submit("@dev1 go");
        const second = coordinator.submit("@dev1 and then this");
        // The note is state, so it is read while it is the current one: the strip paints what the room last said,
        // and the next thing it says (the settled turn) replaces it.
        await waitForText(join(dir, "input-status"), "queued behind 1 run", 2000);
        await Promise.all([first, second]);
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  test("a strip that cannot open fails the boot instead of leaving a silent input surface", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      await harness({ leadless: true }, async ({ coordinator, panes }) => {
        panes.failOn("input", new Error("no room for a strip"));
        // Echo is already off in the room pane when this runs, so a fallback that says "type here" would be
        // asking the human to type where nothing shows (#108).
        await expect(coordinator.boot()).rejects.toThrow(/input pane unavailable/);
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  test("a strip that dies under a live room gives typing back to the transcript (#109)", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      let restored = 0;
      await harness({ leadless: true, restoreEcho: () => void (restored += 1) }, async ({ coordinator, panes, out }) => {
        await coordinator.boot();
        // The pane goes away the way a killed shell takes it: closed, with the room still running.
        await panes.close("input");
        await waitUntil(() => out.join("").includes("type in this pane"), 2000);

        expect(restored).toBe(1);
        expect(out.join("")).toContain("the strip is gone");
        // And the room is still a room: the next line dispatches.
        expect(coordinator.workInFlight()).toBe(false);
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  // #210: once the strip is gone, its relay path, ack file and probe are gone with it.
  test("a gone strip leaves no relay path, ack writer or input probe (#210)", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      await harness({ leadless: true }, async ({ coordinator, panes, dir, out }) => {
        await coordinator.boot();
        await panes.close("input");
        await waitUntil(() => out.join("").includes("type in this pane"), 2000);

        expect(coordinator.inputRelay()).toBeNull();
        const before = await readFile(join(dir, "input-ack"), "utf8");
        coordinator.noteHumanLine();
        await Bun.sleep(20);
        expect(await readFile(join(dir, "input-ack"), "utf8")).toBe(before);

        const printed = out.join("");
        await coordinator.proveInput();
        expect(out.join("")).toBe(printed);
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  // #138: the watch asked whether the strip's *pane* existed, so a strip that died inside a live pane was silent —
  // the pane kept its place in the tab, a shell took the typing, and no fallback line was ever printed. All four
  // shapes below go through the same `watchInputPane`; the pane-only case above is the unchanged fifth.
  test("a strip that dies inside a live pane restores echo, once, and says so (#138)", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      let restored = 0;
      await harness({ leadless: true, restoreEcho: () => void (restored += 1) }, async ({ coordinator, panes, out }) => {
        await coordinator.boot();
        // The pane stays in the tab; the process inside it is gone. This is the shape the watch could not see.
        panes.setStripAlive("input", false);
        await waitUntil(() => out.join("").includes("type in this pane"), 2000);

        expect(restored).toBe(1);
        expect(out.join("")).toContain("the strip is gone");
        expect(await panes.hasPane("input")).toBe(true); // the pane was never closed: the strip was what died
        expect(coordinator.workInFlight()).toBe(false);
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
    void 0;
  });

  test("the fallback line appears once, not on every tick of the watch (#138)", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      let restored = 0;
      await harness({ leadless: true, restoreEcho: () => void (restored += 1) }, async ({ coordinator, panes, out }) => {
        await coordinator.boot();
        panes.setStripAlive("input", false);
        await waitUntil(() => out.join("").includes("type in this pane"), 2000);
        // Several watcher intervals with the strip still dead: the watch stops itself, so the line cannot repeat.
        await new Promise((resolve) => setTimeout(resolve, 60));
        const lines = out.join("").split("\n").filter((line) => line.includes("the strip is gone"));
        expect(lines).toHaveLength(1);
        expect(restored).toBe(1);
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  test("a herdr that cannot answer does not fire the fallback, and a later dead strip still does (#138)", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      let restored = 0;
      await harness({ leadless: true, restoreEcho: () => void (restored += 1) }, async ({ coordinator, panes, out }) => {
        await coordinator.boot();
        // A wedged CLI: the question could not be asked. Reading that as death would restore echo over a live strip,
        // which is the bug this whole watch exists to prevent, so nothing may happen here.
        panes.failNextStripAlive(new Error("herdr pane process-info: timed out"));
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(restored).toBe(0);
        expect(out.join("")).not.toContain("the strip is gone");

        // And the watch is not latched off: the next tick that gets a real answer still fires.
        panes.setStripAlive("input", false);
        await waitUntil(() => out.join("").includes("type in this pane"), 2000);
        expect(restored).toBe(1);
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  test("a strip the manager cannot vouch for is not a dead strip (#138)", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      let restored = 0;
      await harness({ leadless: true, restoreEcho: () => void (restored += 1) }, async ({ coordinator, panes, out }) => {
        await coordinator.boot();
        // The third answer: herdr answered, but with nothing it can read as a process list. Echoing death here would
        // restore echo and silence the strip over a live process, so the watch must treat it as "no news".
        panes.setStripAlive("input", null);
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(restored).toBe(0);
        expect(out.join("")).not.toContain("the strip is gone");

        // Still watching: a later definite answer fires the one fallback.
        panes.setStripAlive("input", false);
        await waitUntil(() => out.join("").includes("type in this pane"), 2000);
        expect(restored).toBe(1);
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  test("a manager that cannot report process state keeps the pane-only watch (#138)", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      let restored = 0;
      await harness(
        { leadless: true, restoreEcho: () => void (restored += 1), noStripAlive: true },
        async ({ coordinator, panes, out }) => {
          await coordinator.boot();
          // No method to ask: today's behaviour, unchanged — a live pane is all the room can know.
          panes.setStripAlive("input", false);
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(restored).toBe(0);
          // The pane-only fallback still works for that manager.
          await panes.close("input");
          await waitUntil(() => out.join("").includes("type in this pane"), 2000);
          expect(restored).toBe(1);
        },
      );
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });

  test("a line that joins the running wave says nothing in the strip", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      await harness({ leadless: true, interject: true }, async ({ coordinator, pi, dir }) => {
        // A reply that names the peer keeps the wave open long enough to steer it.
        // A held turn keeps the chain open, so the steer has something to join and the case does not depend
        // on how fast the fake settles.
        pi.script("dev1", [{ lastText: "@dev1 still working on it", hold: true }]);
        await coordinator.boot();
        const run = coordinator.submit("@dev1 start");
        await waitUntil(() => pi.calls.some((call) => call.op === "prompt"), 2000);
        // While the turn is in flight, the human's next line is a steer, not a new chain.
        const joined = await coordinator.interject("@dev1 and check the second case");
        expect(joined).toBe(true);
        pi.release("dev1", "both cases checked");
        await run;

        // A room does not announce that a message was delivered: the steer's effect is the agent's reply. The
        // strip speaks only when something failed, so a successful routing leaves it as it was.
        const status = await readFile(join(dir, "input-status"), "utf8");
        expect(status).not.toContain("joined");
        expect(status).not.toContain("nothing running");
      });
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  });
});

// #117: an agent whose tool call cannot find the room's own directory is not making an agent mistake. The
// room cannot dispatch, cannot push context, cannot report; it can only spend turns printing failures, and
// the human has to notice. One notice, then no more dispatch until the directory is back.
describe("the boot probe for a room's own input (#124)", () => {
  test("a room that cannot hear its own probe says so once, naming the pane", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      await harness(
        {
          leadless: true,
          probeTimeoutMs: 20,
          // The relay accepts the line and nothing reads it: the state a room looked alive in.
          relayInput: () => {},
        },
        async ({ coordinator, out, store }) => {
          await coordinator.boot();
          const before = out.length;
          await coordinator.proveInput();
          const said = out.slice(before).join("");
          expect(said).toContain("input is not reaching this room");
          expect(said).toContain("w1:p1");
          // A probe is not a message.
          expect((await store.readMessages()).messages).toEqual([]);
          await coordinator.shutdown();
        },
      );
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  }, 20_000);

  test("a room that hears its probe says nothing, and the probe is swallowed", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    let deliver: ((text: string) => void) | null = null;
    try {
      await harness(
        {
          leadless: true,
          probeTimeoutMs: 2000,
          relayInput: (_pane, text) => void deliver?.(text),
        },
        async ({ coordinator, out, store }) => {
          await coordinator.boot();
          deliver = (text) => void coordinator.receiptLine(text);
          const before = out.length;
          await coordinator.proveInput();
          expect(out.slice(before).join("")).not.toContain("not reaching");
          expect((await store.readMessages()).messages).toEqual([]);
          // A human line still gets through afterwards: swallowing is for the probe only.
          expect(coordinator.receiptLine("a real line")).toBe(false);
          await coordinator.shutdown();
        },
      );
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  }, 20_000);
});

  test("a room with no pane has nothing to probe, and says nothing", async () => {
    const saved = process.env.HERDR_PANE_ID;
    delete process.env.HERDR_PANE_ID;
    let relayed = 0;
    try {
      await harness(
        { leadless: true, probeTimeoutMs: 10, relayInput: () => void (relayed += 1) },
        async ({ coordinator, out }) => {
          await coordinator.boot();
          const before = out.length;
          await coordinator.proveInput();
          expect(relayed).toBe(0);
          expect(out.slice(before).join("")).toBe("");
          await coordinator.shutdown();
        },
      );
    } finally {
      if (saved !== undefined) process.env.HERDR_PANE_ID = saved;
    }
  }, 20_000);

  test("a probe that arrives after the wait is still swallowed, not stored as a line", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    let sent: string | null = null;
    try {
      await harness(
        {
          leadless: true,
          probeTimeoutMs: 10,
          relayInput: (_pane, text) => void (sent = text),
        },
        async ({ coordinator, store }) => {
          await coordinator.boot();
          await coordinator.proveInput();
          expect(sent).not.toBeNull();
          // The relay is slow: the line turns up after the room stopped waiting for it.
          expect(coordinator.receiptLine(sent!)).toBe(true);
          expect((await store.readMessages()).messages).toEqual([]);
          await coordinator.shutdown();
        },
      );
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  }, 20_000);

  test("the probe line is safe to type into a shell, since that is where a wrong pane number sends it", async () => {
    const saved = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    let sent: string | null = null;
    try {
      await harness(
        { leadless: true, probeTimeoutMs: 5, relayInput: (_pane, text) => void (sent = text) },
        async ({ coordinator }) => {
          await coordinator.boot();
          await coordinator.proveInput();
          // No shell metacharacters: the relay hands this to whatever is in the pane, and a shell would read
          // `<…>` as a redirect — measured against zsh, which printed a parse error.
          expect(sent).toMatch(/^[A-Za-z0-9-]+$/);
          await coordinator.shutdown();
        },
      );
    } finally {
      if (saved === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = saved;
    }
  }, 20_000);

describe("a block that arrived damaged is announced, never stored (#126)", () => {
  test("the room says one line and records nothing", async () => {
    await harness({}, async ({ coordinator, out, store }) => {
      coordinator.undeliverableBlock("the block arrived short: 8 of 40 bytes");
      expect(out.join("")).toContain("a pasted block was not delivered");
      expect(out.join("")).toContain("short");
      // Nothing reaches the transcript: a stored base64 payload would look exactly like a message.
      expect((await store.readMessages()).messages).toEqual([]);
    });
  });
});

describe("a room whose working directory is gone (#117)", () => {
  const GONE = (dir: string) => `Working directory does not exist: ${dir} Cannot execute bash commands.`;

  async function withWorkDir(fn: (work: string) => Promise<void>): Promise<void> {
    const work = await mkdtemp(join(tmpdir(), "ah-work-"));
    try {
      await fn(work);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  test("a tool failure on the vanished directory says so once and stops dispatching", async () => {
    await withWorkDir(async (work) => {
      await harness({ task: "do the work", cwd: work }, async ({ coordinator, pi, store }) => {
        pi.script("lead", [{ hold: true }]);
        pi.script("dev1", [{ lastText: "Got it: taking it" }]);
        const boot = coordinator.boot();
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        await rm(work, { recursive: true, force: true });
        pi.toolFailed("lead", "bash", GONE(work));
        // The turn still ends, and it names dev1: nothing may be dispatched to it.
        pi.release("lead", "@dev1 take it from here");
        await boot;

        const msgs = (await store.readMessages()).messages;
        const gone = msgs.filter((m) => m.text.includes("working directory is gone"));
        expect(gone).toHaveLength(1);
        expect(gone[0]!.text).toContain(work);
        expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead"]);
      });
    });
  }, 20_000);

  test("the notice appears once, not once per failing call", async () => {
    await withWorkDir(async (work) => {
      await harness({ task: "do the work", cwd: work }, async ({ coordinator, pi, store }) => {
        pi.script("lead", [{ hold: true }]);
        const boot = coordinator.boot();
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        await rm(work, { recursive: true, force: true });
        pi.toolFailed("lead", "bash", GONE(work), { toolCallId: "call-a" });
        pi.toolFailed("lead", "bash", GONE(work), { toolCallId: "call-b" });
        // An ordinary failure afterwards must not add a second room-level line either.
        pi.toolFailed("lead", "grep", GONE(work), { toolCallId: "call-c" });
        pi.release("lead", "nothing to report");
        await boot;

        const msgs = (await store.readMessages()).messages;
        expect(msgs.filter((m) => m.text.includes("working directory is gone"))).toHaveLength(1);
      });
    });
  }, 20_000);

  test("a room whose directory exists is untouched by the same message", async () => {
    await withWorkDir(async (work) => {
      await harness({ task: "do the work", cwd: work }, async ({ coordinator, pi, store }) => {
        pi.script("lead", [{ hold: true }]);
        pi.script("dev1", [{ lastText: "Got it: done" }]);
        const boot = coordinator.boot();
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        // The message without the condition: an agent's own cwd, or a stale path in its text.
        pi.toolFailed("lead", "bash", GONE(work));
        pi.release("lead", "@dev1 take it from here");
        await boot;

        const msgs = (await store.readMessages()).messages;
        expect(msgs.filter((m) => m.text.includes("working directory is gone"))).toHaveLength(0);
        expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "dev1"]);
      });
    });
  }, 20_000);

  test("a vanished directory does not make an ordinary tool failure a room fault", async () => {
    await withWorkDir(async (work) => {
      await harness({ task: "do the work", cwd: work }, async ({ coordinator, pi, store }) => {
        pi.script("lead", [{ hold: true }]);
        pi.script("dev1", [{ lastText: "Got it: done" }]);
        const boot = coordinator.boot();
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        await rm(work, { recursive: true, force: true });
        pi.toolFailed("lead", "bash", "the tool call was not executed");
        pi.release("lead", "@dev1 take it from here");
        await boot;

        const msgs = (await store.readMessages()).messages;
        expect(msgs.filter((m) => m.text.includes("working directory is gone"))).toHaveLength(0);
        expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "dev1"]);
      });
    });
  }, 20_000);

  test("the next human line reports the directory again, and resumes once it is back", async () => {
    await withWorkDir(async (work) => {
      await harness({ task: "do the work", cwd: work }, async ({ coordinator, pi, store }) => {
        pi.script("lead", [{ hold: true }, { lastText: "back at work" }]);
        const boot = coordinator.boot();
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        await rm(work, { recursive: true, force: true });
        pi.toolFailed("lead", "bash", GONE(work));
        pi.release("lead", "nothing to report");
        await boot;

        // Still gone: the human is told again, and nothing is dispatched.
        const before = pi.calls.filter((c) => c.op === "prompt").length;
        const stuck = await coordinator.submit("@lead try again");
        expect(stuck.status).toBe("halted");
        expect(pi.calls.filter((c) => c.op === "prompt")).toHaveLength(before);
        expect((await store.readMessages()).messages.filter((m) => m.text.includes("working directory is gone"))).toHaveLength(2);

        // Back: the room resumes without a restart.
        await mkdir(work, { recursive: true });
        const resumed = await coordinator.submit("@lead try again");
        expect(resumed.status).toBe("completed");
        expect(pi.calls.filter((c) => c.op === "prompt").length).toBeGreaterThan(before);
      });
    });
  }, 20_000);
});

test("every dispatch carries the worktree's HEAD on its label (D67)", async () => {
  const repo = await gitRepo();
  await writeFile(join(repo, "a.txt"), "hi\n", "utf8");
  spawnSync("git", ["-C", repo, "add", "a.txt"]);
  spawnSync("git", ["-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", "init"]);
  const sha = spawnSync("git", ["-C", repo, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim();
  try {
    await harness({ leadless: true, cwd: repo }, async ({ coordinator, pi }) => {
      pi.script("dev1", [{ lastText: "done" }]);
      await coordinator.submit("@dev1 go");
      const sent = pi.calls.find((c) => c.op === "prompt")!.payload as { message: string };
      expect(sent.message).toMatch(new RegExp(`^lead \\(\\d\\d:\\d\\d:\\d\\d · HEAD ${sha}\\): @dev1 go$`));
    });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
