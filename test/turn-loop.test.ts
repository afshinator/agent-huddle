import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TurnLoop, wrapUpPrompt, CONCLUDE_PROMPT, NUDGE_PROMPT, TIMEOUT_RETRY_PROMPT, hasDoneSignal, hasAck, mergeReplies, roomLabel, echoKey } from "../src/turn-loop";
import { frameMessage, messageText } from "../src/input-buffer";
import { stampOf } from "../src/stamp";
import { RoomStore } from "../src/store";
import type { Telemetry } from "../src/telemetry";
import { RecordingTelemetry } from "./recording-telemetry";
import { FakePiAgentClient } from "../src/seams/pi-agent-client";
import { waitUntil } from "./helpers";
import type { AgentSpec, LoadedConfig } from "../src/config";
import type { ChainState } from "../src/state";

const lead: AgentSpec = { id: "lead", handle: "@lead", role: "lead" };
const dev1: AgentSpec = { id: "dev1", handle: "@dev1", role: "dev" };
const dev2: AgentSpec = { id: "dev2", handle: "@dev2", role: "dev" };
const dev3: AgentSpec = { id: "dev3", handle: "@dev3", role: "dev" };
const reviewer: AgentSpec = { id: "reviewer", handle: "@reviewer", role: "review" };

function makeConfig(
  maxHops = 12,
  agents: AgentSpec[] = [dev1, dev2, reviewer],
  ackScope: "lead" | "anyone" | "off" = "lead",
  dispatchScope: "anyone" | "lead" = "anyone",
  leadless = false,
  interject = false,
): LoadedConfig {
  const roster = leadless ? agents : [lead, ...agents];
  return {
    config: {
      name: "room",
      room_dir: "/r",
      definition_of_done: "things done",
      max_hops: maxHops,
      turn_timeout_ms: 300_000,
      ack_scope: ackScope,
    dispatch_scope: dispatchScope,
      ...(interject ? { interject: true } : {}),
      ...(leadless ? {} : { lead }),
      agents,
    },
    sourcePath: "/r/team.yaml",
    allAgents: roster,
    agentById: new Map(roster.map((a) => [a.id, a])),
  };
}

interface Harness {
  loop: TurnLoop;
  store: RoomStore;
  pi: FakePiAgentClient;
  telemetry: RecordingTelemetry;
  msgs: () => Promise<Array<{ kind: string; from: string; text: string; hop: number; mentions: string[] }>>;
}

async function harness(
  fn: (h: Harness) => Promise<void>,
  opts?: {
    maxHops?: number;
    agents?: AgentSpec[];
    turnTimeoutMs?: number;
    ackScope?: "lead" | "anyone" | "off";
    dispatchScope?: "anyone" | "lead";
    leadless?: boolean;
    interject?: boolean;
    /** Delay a supervisor line's append, so the window where a line is in the room's hands is observable (#134). */
    appendDelayMs?: number;
    unattendedTurns?: number;
    idleNudgeMs?: number;
    nudgeCheckMs?: number;
    workNoticeMs?: number;
    nowMs?: () => number;
    stallMs?: number;
    /** D67: the worktree HEAD the dispatch label carries; absent leaves the bare stamp. */
    headSha?: () => string | null;
    /** Fixed clock for tests that need the room labels to change between waves (#182). */
    now?: () => string;
    onChainState?: (state: ChainState | null) => Promise<void> | void;
  },
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ah-loop-"));
  try {
    const config = makeConfig(opts?.maxHops, opts?.agents, opts?.ackScope, opts?.dispatchScope, opts?.leadless, opts?.interject);
    if (opts?.unattendedTurns !== undefined) config.config.unattended_turns = opts.unattendedTurns;
    const store = new RoomStore(dir);
    if (opts?.appendDelayMs !== undefined) {
      // A real append is I/O and can take a while. Delaying the *supervisor* append is what makes the window
      // reachable: `interject` yields there, so a wave that settles in that time is one the line has already
      // passed the liveness check for (#134).
      const append = store.appendMessage.bind(store);
      store.appendMessage = async (msg) => {
        if (msg.kind === "user") await new Promise((resolve) => setTimeout(resolve, opts.appendDelayMs));
        return append(msg);
      };
    }
    const pi = new FakePiAgentClient();
    const telemetry = new RecordingTelemetry();
    const loop = new TurnLoop({
      config,
      store,
      pi,
      telemetry,
      turnTimeoutMs: opts?.turnTimeoutMs,
      ...(opts?.idleNudgeMs !== undefined ? { idleNudgeMs: opts.idleNudgeMs } : {}),
      ...(opts?.nudgeCheckMs !== undefined ? { nudgeCheckMs: opts.nudgeCheckMs } : {}),
      ...(opts?.workNoticeMs !== undefined ? { workNoticeMs: opts.workNoticeMs } : {}),
      ...(opts?.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      ...(opts?.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
      ...(opts?.headSha !== undefined ? { headSha: opts.headSha } : {}),
      ...(opts?.now !== undefined ? { now: opts.now } : {}),
      ...(opts?.onChainState !== undefined ? { onChainState: opts.onChainState } : {}),
    });

    for (const a of config.allAgents) await pi.spawn(a, { cwd: dir });

    let n = 0;
    const h: Harness = {
      loop,
      store,
      pi,
      telemetry,
      msgs: async () =>
        (await store.readMessages()).messages.map((m) => ({
          kind: m.kind,
          from: m.from,
          text: m.text,
          hop: m.hop,
          mentions: m.mentions,
        })),
    };
    void n;
    await fn(h);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("hasDoneSignal", () => {
  test("matches a line that is exactly DONE after trimming", () => {
    expect(hasDoneSignal("all good\nDONE")).toBe(true);
    expect(hasDoneSignal("  DONE  ")).toBe(true);
    expect(hasDoneSignal("DONE.")).toBe(false);
    expect(hasDoneSignal("almost DONE")).toBe(false);
    expect(hasDoneSignal(null)).toBe(false);
  });
});

describe("TurnLoop", () => {
  // #207: a broadcast token in code or a quote dispatches nobody, and the notice is what says so; a
  // line with no dispatch token at all stays silent.
  test("a masked broadcast appends one notice and an unaddressed line appends none (#207)", async () => {
    await harness(async ({ loop, msgs }) => {
      const masked = await loop.submit("`@all` go");
      expect(masked.status).toBe("completed");
      expect(masked.hopCount).toBe(0);

      const afterMasked = (await msgs()).filter((m) => m.kind === "notice");
      expect(afterMasked).toHaveLength(1);
      expect(afterMasked[0]!.from).toBe("room");
      expect(afterMasked[0]!.text).toContain("@all");
      expect(afterMasked[0]!.text).toContain("addressed nobody");

      const plain = await loop.submit("just a status update");
      expect(plain.status).toBe("completed");
      expect((await msgs()).filter((m) => m.kind === "notice")).toHaveLength(1);
    });
  });

  test("no mention activates nobody; every agent gets the text as context, and nothing is appended after it (#129)", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      const result = await loop.submit("just a status update");

      expect(result.status).toBe("completed");
      expect(result.hopCount).toBe(0);
      expect(pi.calls.filter((c) => c.op === "prompt")).toEqual([]);
      expect(pi.calls.filter((c) => c.op === "pushContext").map((c) => c.agentId)).toEqual([
        "lead",
        "dev1",
        "dev2",
        "reviewer",
      ]);

      // One record, from the human, and nothing the room said about it: the push above is what the old notice
      // described, and it still happens (#129).
      const m = await msgs();
      expect(m.map((x) => `${x.kind}:${x.from}`)).toEqual(["user:supervisor"]);
      expect(m[0]!.text).toBe("just a status update");
      expect(m.filter((x) => x.kind === "notice" && /addressed/.test(x.text))).toEqual([]);
    });
  });

  // #115: the strip hands the room one framed line, and what the room stores must be the block the human
  // built — one message, every newline and trailing space kept — not one message per line. This is the
  // room's own end of that path: `messageText` decodes, `submit` records and dispatches once.
  test("a framed block reaches the room as one supervisor message, newlines and all", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      const block = "line one\nline two\n\n  indented tail  ";
      const result = await loop.submit(messageText(frameMessage(block)));

      expect(result.hopCount).toBe(0);
      const m = await msgs();
      expect(m.filter((x) => x.from === "supervisor")).toHaveLength(1);
      expect(m[0].text).toBe(block);
      // One decision, not one per line: a block that mentioned no handle dispatches nothing and pushes
      // once per agent, exactly as a typed line does.
      expect(pi.calls.filter((c) => c.op === "prompt")).toEqual([]);
      expect(pi.calls.filter((c) => c.op === "pushContext").map((c) => c.agentId)).toEqual([
        "lead",
        "dev1",
        "dev2",
        "reviewer",
      ]);
    });
  });

  test("explicit targets win over the text's mentions", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("dev1", [{ lastText: "handled" }]);

      // A pane line: the text keeps the handle the supervisor typed, routing ignores it.
      await loop.submit("@lead @dev1 please look", "user", ["dev1"]);

      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["dev1"]);
      const m = await msgs();
      expect(m[0].text).toBe("@lead @dev1 please look");
      expect(m[0].mentions).toEqual(["lead", "dev1"]);
    });
  });

  test("dispatch_scope: lead — a non-lead's mention is context, not a dispatch", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      // The live run: dev1's report said "@reviewer count is 28", and the reviewer started
      // verifying on its own initiative mid-report. A report is not an assignment.
      // dev1 reports and names the reviewer in the same message, exactly as the live run did.
      pi.script("dev1", [{ lastText: "Got it: tally\n@reviewer count is 28, ready\n@lead done" }]);
      pi.script("lead", [{ lastText: "Got it: ok\nDONE" }]);

      await loop.submit("@dev1 tally the docs", "user");

      const prompted = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
      // The report reaches the lead; the reviewer is named but not dispatched.
      expect(prompted).toEqual(["dev1", "lead"]);
      // The reviewer still sees it — as context, which is what a report is worth to it.
      expect(pi.calls.filter((c) => c.op === "pushContext").map((c) => c.agentId)).toContain("reviewer");
    }, { dispatchScope: "lead" });
  });

  test("dispatch_scope: anyone (the default) — a peer's mention still starts a turn", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("dev1", [{ lastText: "Got it: tally\n@reviewer count is 28, ready" }]);
      pi.script("reviewer", [{ lastText: "Got it: verify\ncount matches" }]);

      await loop.submit("@dev1 tally the docs", "user");

      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["dev1", "reviewer"]);
    });
  });

  test("dispatch_scope: lead — a report reaches the lead even with no mention at all", async () => {
    await harness(async ({ loop, pi }) => {
      // The live run: @reviewer replied with its evidence and "go" but never wrote "@lead", so
      // under `lead` nobody was dispatched and the room went quiet with no DONE.
      pi.script("dev1", [{ lastText: "Got it: tally\n28 rows\n@lead done" }]);
      pi.script("lead", [{ lastText: "Got it: check\n@reviewer verify the count" }, { lastText: "ok\nDONE" }]);
      pi.script("reviewer", [{ lastText: "Got it: verify\n28 rows, denominator 28; go" }]);

      await loop.submit("@dev1 tally the docs", "user");

      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual([
        "dev1",
        "lead",
        "reviewer",
        "lead",
      ]);
    }, { dispatchScope: "lead" });
  });

  test("the lead's mention dispatches the agent it names under either scope", async () => {
    for (const dispatchScope of ["anyone", "lead"] as const) {
      await harness(async ({ loop, pi }) => {
      pi.script("dev1", [{ lastText: "Got it: tally\n28 rows\n@lead done" }]);
      pi.script("lead", [{ lastText: "Got it: check\n@reviewer verify the count" }, { lastText: "count confirmed\nDONE" }]);
      pi.script("reviewer", [{ lastText: "Got it: verify\ncount is 28\n@lead go" }]);

      await loop.submit("@dev1 tally the docs", "user");

      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual([
        "dev1",
        "lead",
        "reviewer",
        "lead",
      ]);
      }, { dispatchScope });
    }
  });

  test("a startup task targets the lead even without a mention", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "all done\nDONE" }]);
      const result = await loop.submit("Design and document a small service.", "startup_task");

      expect(result.hopCount).toBe(1);
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead"]);
      const prompt = pi.calls.find((c) => c.op === "prompt");
      expect((prompt!.payload as { streamingBehavior: string }).streamingBehavior).toBe("followUp");
      const m = await msgs();
      expect(m.map((x) => `${x.kind}:${x.from}`)).toEqual(["startup_task:room", "agent:lead"]);
    });
  });

  test("a startup task that names agents dispatches the lead, and gives the named agents the text as context", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "understood\nDONE" }]);

      // A boot directive is about agents, so it names them. Naming them must not
      // dispatch them: the lead decides who works (#57).
      const result = await loop.submit("Dispatch @dev1 first, then @reviewer verifies.", "startup_task");

      expect(result.hopCount).toBe(1);
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead"]);
      // everyone who was not dispatched gets the directive as context (§6.6), named or not
      expect(pi.calls.filter((c) => c.op === "pushContext").map((c) => c.agentId).sort()).toEqual(["dev1", "dev2", "reviewer"]);
      const m = await msgs();
      expect(m[0].mentions).toEqual(["dev1", "reviewer"]);
      expect(m.map((x) => `${x.kind}:${x.from}`)).toEqual(["startup_task:room", "agent:lead"]);
    });
  });

  test("a direct message answered without an acknowledgement produces one notice naming the agent", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      // the human addresses the lead directly, so the lead acknowledges first: only dev1 skips it
      pi.script("lead", [{ lastText: "Got it: start\n@dev1 check the footer" }]);
      pi.script("dev1", [{ lastText: "checked the footer, it is stale" }]);

      await loop.submit("@lead start", "user");

      const m = await msgs();
      const notices = m.filter((x) => x.kind === "notice" && x.text.includes("Got it:"));
      expect(notices.length).toBe(1);
      expect(notices[0]!.text).toContain("@dev1");
    });
  });

  test("an acknowledgement is the reply's own first line, and silences the notice", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "Got it: start\n@dev1 check the footer" }]);
      pi.script("dev1", [{ lastText: "\nGot it: check the footer for staleness\nchecked, it is stale" }]);

      await loop.submit("@lead start", "user");

      const m = await msgs();
      expect(m.filter((x) => x.kind === "notice" && x.text.includes("Got it:")).length).toBe(0);
      expect(m.find((x) => x.kind === "agent" && x.from === "dev1")!.text).toContain("Got it: check the footer");
    });
  });

  test("a broadcast needs no acknowledgement, and a mention inside one still dispatches", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "Got it: start\n@all stand by" }]);
      pi.script("dev1", [{ lastText: "standing by" }]);
      pi.script("dev2", [{ lastText: "standing by too" }]);
      pi.script("reviewer", [{ lastText: "standing by as well" }]);

      await loop.submit("@lead start", "user");

      const m = await msgs();
      expect(m.filter((x) => x.kind === "notice" && x.text.includes("Got it:")).length).toBe(0);
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual([
        "lead",
        "dev1",
        "dev2",
        "reviewer",
      ]);
    });
  });

  test("naming two agents needs no acknowledgement from either", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "Got it: start\n@dev1 @dev2 compare notes" }]);
      pi.script("dev1", [{ lastText: "compared" }]);
      pi.script("dev2", [{ lastText: "compared too" }]);

      await loop.submit("@lead start", "user");

      expect((await msgs()).filter((x) => x.kind === "notice" && x.text.includes("Got it:")).length).toBe(0);
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "dev1", "dev2"]);
    });
  });

  test("the acknowledgement paragraph is required, and a mention inside it still dispatches", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "Got it: start\n@dev1 check it" }, { lastText: "noted\nDONE" }]);
      // quoting the sender in the acknowledgement is exactly what the contract forbids: the
      // router cannot tell a quotation from a hand-off, so it dispatches
      pi.script("dev1", [{ lastText: "Got it: @lead sent me the footer\nchecked" }]);

      await loop.submit("@lead start", "user");

      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "dev1", "lead"]);
      // the lead's second turn answers a peer's mention, which the default scope does not police
      expect((await msgs()).filter((x) => x.kind === "notice" && x.text.includes("Got it:")).length).toBe(0);
    });
  });

  test("dispatch_scope: lead — a peer mention is context, so no acknowledgement is owed", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "Got it: start\n@dev1 hand it on" }, { lastText: "ok\nDONE" }]);
      // dev1 mentions a peer; under `lead` that is a note to the room, not an assignment.
      pi.script("dev1", [{ lastText: "Got it: hand it on\n@dev2 take it" }]);

      await loop.submit("@lead start", "user");

      const ackNotices = (await msgs()).filter((x) => x.kind === "notice" && x.text.includes("Got it:"));
      expect(ackNotices.length).toBe(0);
      // the report goes back to the lead; @dev2 is never dispatched
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "dev1", "lead"]);
    }, { dispatchScope: "lead" });
  }, 20_000);

  test("ack_scope: anyone makes a peer mention owe an acknowledgement too", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ lastText: "Got it: start\n@dev1 hand it on" }, { lastText: "ok\nDONE" }]);
        // dev1 reports back to the lead without an acknowledgement line.
        pi.script("dev1", [{ lastText: "handed on\n@lead done" }]);

        await loop.submit("@lead start", "user");

        const ackNotices = (await msgs()).filter((x) => x.kind === "notice" && x.text.includes("Got it:"));
        // both edges are governed under `anyone`: the lead's assignment and dev1's report back
        expect(ackNotices.map((n) => n.text.split(" ")[0])).toEqual(["@dev1", "@lead"]);
        expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "dev1", "lead"]);
      },
      { ackScope: "anyone" },
    );
  }, 20_000);

  test("a DONE that ends the lead's last sentence still ends the chain", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      // The live run: the lead wrote "…said go with evidence. DONE" and the room kept going,
      // dispatching the agent it had just named, for a turn that had nothing left to do.
      pi.script("lead", [{ lastText: "Got it: check\nCount matches, @reviewer said go. DONE" }]);

      const result = await loop.submit("@lead start", "user");

      expect(result.status).toBe("completed");
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead"]);
    });
  });

  test("an empty reply owes no acknowledgement: there is nothing to miss", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      // A turn that settles with no text has said nothing, so "silent pickup" is not a diagnosis.
      pi.script("lead", [{ lastText: "" }]);

      await loop.submit("@lead go", "user");

      const notices = (await msgs()).filter((m) => m.kind === "notice" && m.text.includes("Got it:"));
      expect(notices).toEqual([]);
    });
  });

  test("a human's direct message to the lead needs an acknowledgement as well", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "working on it" }]);

      await loop.submit("@lead wire the layout", "user");

      const notices = (await msgs()).filter((x) => x.kind === "notice" && x.text.includes("Got it:"));
      expect(notices.length).toBe(1);
      expect(notices[0]!.text).toContain("@lead");
    });
  });

  test("the startup task is a boot directive, so the lead owes it no acknowledgement", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "on it\nDONE" }]);

      await loop.submit("audit the docs and reply DONE", "startup_task");

      expect((await msgs()).filter((x) => x.kind === "notice" && x.text.includes("Got it:")).length).toBe(0);
      expect(pi.calls.filter((c) => c.op === "prompt").length).toBe(1);
    });
  });

  test("a reply with no mention ends the chain idle rather than halting", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "@dev1 take a look" }]);
      pi.script("dev1", [{ lastText: "looked at it, nothing to report" }]);

      const result = await loop.submit("@lead start", "user");

      expect(result.status).toBe("completed");
      const kinds = (await msgs()).map((x) => x.kind);
      expect(kinds).not.toContain("hop_limit_reached");
    });
  });

  test("a mention-only reply is no report: one notice, and the lead is not told it answered (#94)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ lastText: "@dev1 go" }]);
        pi.script("dev1", [{ lastText: "@lead" }]);

        const result = await loop.submit("@lead start");

        const m = await msgs();
        const notices = m.filter((x) => x.kind === "notice" && x.text.includes("no report from"));
        expect(notices.map((x) => x.text)).toEqual(["no report from @dev1: the reply was mentions only"]);
        // One notice, not that plus an ack notice about a turn that had nothing to acknowledge.
        expect(m.filter((x) => x.kind === "notice" && x.text.includes("@dev1")).map((x) => x.text)).toEqual([
          "no report from @dev1: the reply was mentions only",
        ]);
        // The mention is not a report, so it never reaches the lead as one.
        expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "dev1"]);
        expect(result.status).toBe("halted");
      },
      { dispatchScope: "lead" },
    );
  });

  test("one real sentence before a mention is still a report (#94)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ lastText: "@dev1 go" }, { lastText: "closing\nDONE" }]);
        pi.script("dev1", [{ lastText: "Got it: go\n@lead count is 28 rows" }]);

        const result = await loop.submit("@lead start");

        expect((await msgs()).filter((x) => x.text.includes("no report from"))).toEqual([]);
        // The report still reports upward, so the lead gets its turn.
        expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "dev1", "lead"]);
        expect(result.status).toBe("completed");
      },
      { dispatchScope: "lead" },
    );
  });

  test("a chain whose only specialist turn was mention-only cannot complete (#94)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // The live shape: the specialist answers with a mention, the lead signs off anyway.
        pi.script("lead", [{ lastText: "@dev1 go" }, { lastText: "verified\nDONE" }]);
        pi.script("dev1", [{ lastText: "@lead" }]);

        const result = await loop.submit("@lead start");

        expect(result.status).not.toBe("completed");
        const halt = (await msgs()).find((x) => x.kind === "hop_limit_reached");
        expect(halt?.text).toContain("No report from @dev1");
      },
      { dispatchScope: "lead" },
    );
  });

  test("a concluding turn that says nothing cannot complete the wrap-up (#94)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // max_hops ends the wave loop with the lead still pending, so completion comes from `wrapUp`.
        // Its concluding turn is mention-only: the second place a sign-off could rest on no report.
        pi.script("lead", [{ lastText: "@dev1 go" }, { lastText: "wrapping up" }, { lastText: "final" }]);
        pi.script("dev1", [{ lastText: "@lead progress report" }, { lastText: "@lead" }]);

        const result = await loop.submit("@lead start");

        expect(result.status).not.toBe("completed");
        const halt = (await msgs()).find((x) => x.kind === "hop_limit_reached");
        expect(halt?.text).toContain("No report from @dev1");
      },
      { dispatchScope: "lead", maxHops: 2 },
    );
  });

  test("a lead room's hop-cap notice names the lead's DONE (#198)", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "@dev1 go" }, { lastText: "still working" }]);

      const result = await loop.submit("@lead start");

      expect(result.status).toBe("halted");
      const halt = (await msgs()).find((x) => x.kind === "hop_limit_reached");
      expect(halt?.text).toBe(
        "Hop limit reached (max_hops=1) without the lead signalling DONE. Automatic routing has stopped; waiting for human input.",
      );
    }, { maxHops: 1 });
  });

  test("a lead DONE in a wave with a silent peer does not complete (#94)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // One wave, human addresses both: the lead signs off while the peer's only text is a mention.
        // Breaking on the lead's DONE before routing the peer signed off a turn nobody had read.
        pi.script("lead", [{ lastText: "verified\nDONE" }]);
        pi.script("dev1", [{ lastText: "@lead" }]);

        const result = await loop.submit("@lead @dev1 go");

        expect(result.status).not.toBe("completed");
        expect((await msgs()).some((x) => x.text.includes("no report from @dev1"))).toBe(true);
      },
      { dispatchScope: "lead" },
    );
  });

  test("an empty reply is reported as empty, not as a mention (#94)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ lastText: "@dev1 go" }]);
        pi.script("dev1", [{ lastText: "" }]);

        await loop.submit("@lead start");

        const notices = (await msgs()).filter((x) => x.kind === "notice" && x.text.includes("@dev1"));
        expect(notices.map((x) => x.text)).toEqual(["no report from @dev1: the turn was empty"]);
      },
      { dispatchScope: "lead" },
    );
  });

  test("a non-Error rejection still produces a readable notice", async () => {
    await harness(async ({ loop, pi, msgs, telemetry }) => {
      pi.script("lead", [{ error: { code: 42 } as unknown as Error }]);
      await loop.submit("@lead go");

      const notice = (await msgs()).find((x) => x.kind === "notice")!;
      expect(notice.text).toContain('{"code":42}');
      expect(telemetry.errors).toContain("agent turn failed");
    });
  });

  test("mention propagation: lead hands off, dev replies, lead closes with DONE", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [
        { lastText: "Got it: build it\n@dev1 implement it" },
        { lastText: "Got it: verify dev1's report\nverified\nDONE" },
      ]);
      pi.script("dev1", [{ lastText: "Got it: implement it\n@lead done, please verify" }]);

      const result = await loop.submit("@lead build it");
      expect(result.status).toBe("completed");

      const m = await msgs();
      expect(m.map((x) => x.from)).toEqual(["supervisor", "lead", "dev1", "lead"]);
      expect(m.map((x) => x.hop)).toEqual([0, 1, 2, 3]);
      // hop 1 lead message routed to dev1
      expect(m[1].mentions).toEqual(["dev1"]);
      expect((await pi.calls.filter((c) => c.op === "prompt")).map((c) => c.agentId)).toEqual([
        "lead",
        "dev1",
        "lead",
      ]);
    });
  });

  test("a reply logs why it dispatched whom, so a double turn is attributable", async () => {
    await harness(async ({ loop, pi, telemetry }) => {
      pi.script("lead", [{ lastText: "Got it: start\n@dev1 and @reviewer both look" }]);

      await loop.submit("@lead start", "user");

      // The lead's reply is the one that names two agents; the record says so, with the queue.
      const dispatch = telemetry.infos.find((l) => l.msg === "dispatch" && l.attrs?.from === "lead");
      expect(dispatch?.attrs?.queued).toEqual(["dev1", "reviewer"]);
      expect(dispatch?.attrs?.targets).toEqual(["dev1", "reviewer"]);
    });
  });

  test("a self-mention does not re-queue the author", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("lead", [{ lastText: "@dev1 take it, report to @lead when green" }]);
      pi.script("dev1", [{ lastText: "finished, nothing to add" }]);

      const result = await loop.submit("@lead build it");
      expect(result.status).toBe("completed");
      // The lead's own handle is in the reply; that must not send the work back to it.
      const prompts = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
      expect(prompts).toEqual(["lead", "dev1"]);
    });
  });

  test("a reply that mentions only its own author queues nobody", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("lead", [{ lastText: "I will keep @lead posted" }]);

      const result = await loop.submit("@lead go");
      expect(result.status).toBe("completed");
      const prompts = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
      expect(prompts).toEqual(["lead"]);
    });
  });

  test("a turn that times out still hands on what it had written", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // The live failure: the lead printed its assignment, then hit the timeout, so the agent it
        // named was never dispatched and the room went quiet mid-chain.
        pi.script("lead", [{ deltas: ["Got it: start\n@dev1 tally the docs\n"], hold: true }]);
        // dev1 names nobody, so the chain ends after it and the test cannot hang on a loop.
        pi.script("dev1", [{ lastText: "Got it: tally\n28 rows" }]);

        await loop.submit("@lead start", "user");

        expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "dev1"]);
        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices).toContain("agent lead: settle timeout after 0.3s");
        expect(notices.some((n) => /retrying once/.test(n))).toBe(false);
        // the text that did stream is the record of the turn, not an empty message
        const leadMsg = (await msgs()).find((m) => m.kind === "agent" && m.from === "lead");
        expect(leadMsg?.text).toContain("@dev1 tally the docs");
      },
      { turnTimeoutMs: 300 },
    );
  }, 20_000);

  test("a timeout after a guard continuation hands on only the corrected partial (#168)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ hold: true }]);
        const running = loop.submit("@lead start", "user");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "lead"), 2000);
        pi.streamDelta("lead", "@dev2 stale blocking defect\n");
        pi.continuation("lead");
        pi.streamDelta("lead", "corrected blocking defect");
        await running;
        const leadMsg = (await msgs()).find((m) => m.kind === "agent" && m.from === "lead");
        expect(leadMsg?.text).toBe("corrected blocking defect");
        expect(leadMsg?.text).not.toContain("@dev2");
      },
      { turnTimeoutMs: 300 },
    );
  }, 20_000);

  test("a guard continuation that settles empty keeps the addressed pre-reminder report (#184)", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("dev1", [{ hold: true }]);
      pi.script("lead", [{ lastText: "ok\nDONE" }]);
      const running = loop.submit("@dev1 go", "user");
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "dev1"), 2000);
      pi.streamDelta("dev1", "@lead report from before the reminder");
      pi.continuation("dev1");
      pi.release("dev1", null);
      const result = await running;
      expect(result.status).toBe("completed");
      const m = await msgs();
      const replies = m.filter((x) => x.kind === "agent" && x.from === "dev1");
      expect(replies.map((x) => x.text)).toEqual(["@lead report from before the reminder"]);
      expect(m.some((x) => x.text.includes("no report from") || x.kind === "hop_limit_reached")).toBe(false);
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["dev1", "lead"]);
    });
  }, 20_000);

  test("a handle-less continuation after an addressed pre-reminder still dispatches the addressed report (#184)", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("dev1", [{ hold: true }]);
      pi.script("lead", [{ lastText: "ok\nDONE" }]);
      const running = loop.submit("@dev1 go", "user");
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "dev1"), 2000);
      pi.streamDelta("dev1", "@lead report from before the reminder");
      pi.continuation("dev1");
      pi.release("dev1", "Waiting on lead's verdict.");
      const result = await running;
      expect(result.status).toBe("completed");
      const replies = (await msgs()).filter((x) => x.kind === "agent" && x.from === "dev1");
      expect(replies.map((x) => x.text)).toEqual(["@lead report from before the reminder"]);
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["dev1", "lead"]);
    });
  }, 20_000);

  test("a corrected streamed continuation settles the corrected reply, not the pre-reminder report (#184)", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("dev1", [{ hold: true }]);
      pi.script("reviewer", [{ lastText: "reviewed" }]);
      const running = loop.submit("@dev1 go", "user");
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "dev1"), 2000);
      pi.streamDelta("dev1", "@lead original proposal");
      pi.continuation("dev1");
      pi.streamDelta("dev1", "@reviewer corrected proposal");
      pi.release("dev1");
      const result = await running;
      expect(result.status).toBe("completed");
      const replies = (await msgs()).filter((x) => x.kind === "agent" && x.from === "dev1");
      expect(replies.map((x) => x.text)).toEqual(["@reviewer corrected proposal"]);
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["dev1", "reviewer"]);
    });
  }, 20_000);

  test("a turn timeout is reported as a timeout, not a failure", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.failOn("waitForSettled", new Error("settle timeout after 5s"), 2);

      const result = await loop.submit("@lead go");
      expect(result.status).toBe("halted");
      const notice = (await msgs()).find((m) => m.kind === "notice")!;
      expect(notice.text).toBe("agent lead: settle timeout after 5s");
      expect(notice.text).not.toContain("failed");
    });
  });

  test("a no-text timeout retries once with a report-only prompt and adds no hop", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.failOn("waitForSettled", new Error("settle timeout after 5s"), 1);
      pi.script("lead", [{ lastText: "unused" }, { lastText: "recovered report" }]);

      const result = await loop.submit("@lead go");
      expect(result.status).toBe("completed");
      expect(result.hopCount).toBe(1);
      const prompts = pi.calls.filter((c) => c.op === "prompt");
      expect(prompts.map((c) => c.agentId)).toEqual(["lead", "lead"]);
      expect((prompts[1]!.payload as { message: string }).message).toBe(TIMEOUT_RETRY_PROMPT);
      const messages = await msgs();
      const notices = messages.filter((m) => m.kind === "notice").map((m) => m.text);
      expect(notices).toContain("agent lead: settle timeout after 5s");
      const retryLine = notices.find((n) => /automatic routing has stopped/.test(n))!;
      expect(retryLine).toContain("agent lead");
      expect(retryLine).toContain("settle timeout after 5s");
      expect(retryLine).toContain("retrying once");
      expect(messages.some((m) => m.kind === "agent" && m.from === "lead" && m.text === "recovered report")).toBe(true);
    });
  }, 20_000);

  test("a second consecutive timeout halts with the stop line and does not retry again", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.failOn("waitForSettled", new Error("settle timeout after 5s"), 2);

      const result = await loop.submit("@lead go");
      expect(result.status).toBe("halted");
      expect(result.hopCount).toBe(1);
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "lead"]);
      const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
      expect(notices.filter((n) => n === "agent lead: settle timeout after 5s")).toHaveLength(2);
      expect(notices.filter((n) => n.includes("retrying once"))).toHaveLength(1);
      expect(notices.at(-1)).toBe(
        "agent lead: settle timeout after 5s; automatic routing has stopped; waiting for human input",
      );
    });
  }, 20_000);

  test("the room's turn timeout reaches the client", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("lead", [{ lastText: "ok\nDONE" }]);
        await loop.submit("@lead go");
        expect(pi.calls.find((c) => c.op === "waitForSettled")!.payload).toBe(5000);
      },
      { turnTimeoutMs: 5000 },
    );
  });

  test("DONE from a non-lead agent does not complete the chain", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("dev1", [{ lastText: "DONE @lead" }]);
      pi.script("lead", [{ lastText: "not done yet\nDONE" }]);
      const result = await loop.submit("@dev1 go");
      expect(result.status).toBe("completed");
      // dev1's DONE did not end it: lead still ran (2 dispatches)
      const prompts = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
      expect(prompts).toEqual(["dev1", "lead"]);
    });
  });

  test("aborted turn halts with a notice and does not route partial mentions", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("dev1", [{ lastText: "@lead partial work", aborted: true }]);

      const result = await loop.submit("@dev1 work");

      expect(result.status).toBe("halted");
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["dev1"]);
      const messages = await msgs();
      expect(messages.some((m) => m.kind === "notice" && m.text.includes("aborted"))).toBe(true);
      expect(messages.some((m) => m.from === "lead")).toBe(false);
    });
  });

  test("unknown-only mention emits a notice without dispatching", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      const result = await loop.submit("@nobody do this");
      expect(result.status).toBe("completed");
      expect(pi.calls.filter((call) => call.op === "prompt")).toEqual([]);
      expect((await msgs()).some((message) => message.kind === "notice" && message.text.includes("@nobody"))).toBe(true);
    });
  });

  test("agent reply with no mention ends the chain", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("lead", [{ lastText: "@dev1 do it" }]);
      pi.script("dev1", [{ lastText: "finished, nothing else to say" }]);
      const result = await loop.submit("@lead go");
      expect(result.status).toBe("completed");
      expect(result.hopCount).toBe(2);
    });
  });

  test("max_hops: lead gets the wrap-up prompt, dispatched agents get one concluding turn, then halt", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ lastText: "@dev1 work" }, { lastText: "@dev1 wrap up" }]);
        pi.script("dev1", [{ lastText: "@lead check" }, { lastText: "summary of work" }]);

        const result = await loop.submit("@lead start");

        expect(result.status).toBe("halted");
        expect(result.hopCount).toBe(2);

        const prompts = pi.calls.filter((c) => c.op === "prompt").map((c) => ({
          agentId: c.agentId,
          message: (c.payload as { message: string }).message,
        }));

        // 2 counted hops, then lead wrap-up, then dev1 concluding turn
        expect(prompts.map((p) => p.agentId)).toEqual(["lead", "dev1", "lead", "dev1"]);
        expect(prompts[2].message).toBe(wrapUpPrompt(2));
        expect(prompts[3].message).toBe(CONCLUDE_PROMPT);

        const m = await msgs();
        const halt = m.find((x) => x.kind === "hop_limit_reached");
        expect(halt).toBeDefined();
        expect(halt!.from).toBe("room");
      },
      { maxHops: 2 },
    );
  });

  test("wrap-up does not increment hopCount", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("lead", [{ lastText: "@dev1 go" }, { lastText: "wrap" }]);
        pi.script("dev1", [{ lastText: "@lead ok" }, { lastText: "summary" }]);
        const result = await loop.submit("@lead start");
        expect(result.hopCount).toBe(2);
      },
      { maxHops: 2 },
    );
  });

  test("DONE in the wrap-up turn completes instead of halting", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ lastText: "@dev1 go" }, { lastText: "closing\nDONE" }]);
        pi.script("dev1", [{ lastText: "@lead ok" }]);

        const result = await loop.submit("@lead start");
        expect(result.status).toBe("completed");
        const m = await msgs();
        expect(m.find((x) => x.kind === "hop_limit_reached")).toBeUndefined();
      },
      { maxHops: 2 },
    );
  });

  test("unmentioned agents receive pushContext, targeted ones do not", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("dev1", [{ lastText: "no mentions here" }]);
      await loop.submit("@dev1 just this one");

      const pushed = pi.calls.filter((c) => c.op === "pushContext").map((c) => c.agentId);
      expect(pushed).toContain("lead");
      expect(pushed).toContain("dev2");
      expect(pushed).toContain("reviewer");
      expect(pushed).not.toContain("dev1");
    });
  });

  test("each context push leaves one trace record with the agent and the length", async () => {
    const dev1Reply = "no mentions here";
    await harness(async ({ loop, pi, telemetry }) => {
      pi.script("dev1", [{ lastText: dev1Reply }]);
      const text = "@dev1 just this one";

      await loop.submit(text);

      const pushes = pi.calls.filter((c) => c.op === "pushContext").map((c) => c.agentId);
      const traces = telemetry.infos.filter((i) => i.msg === "context.push");
      expect(pushes.length).toBeGreaterThan(0);
      expect(traces.map((t) => t.attrs?.agentId)).toEqual(pushes);
      // Two texts get pushed: the user's, then dev1's reply.
      expect([...new Set(traces.map((t) => t.attrs?.chars))].sort()).toEqual([dev1Reply.length, text.length].sort());
    });
  });

  test("human input starts a fresh chain each time", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("lead", [{ lastText: "one\nDONE" }, { lastText: "two\nDONE" }]);
      const first = await loop.submit("@lead first");
      const second = await loop.submit("@lead second");
      expect(first.chainId).not.toBe(second.chainId);
      expect(second.hopCount).toBe(1);
    });
  });

  test("@all dispatches every agent in order", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("lead", [{ lastText: "lead ack" }]);
      pi.script("dev1", [{ lastText: "dev1 ack" }]);
      pi.script("dev2", [{ lastText: "dev2 ack" }]);
      pi.script("reviewer", [{ lastText: "reviewer ack" }]);
      const result = await loop.submit("@all go");
      expect(result.status).toBe("completed");
      expect(result.hopCount).toBe(4);
      const prompts = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
      expect(prompts).toEqual(["lead", "dev1", "dev2", "reviewer"]);
    });
  });

  test("the status request asks for text, because the room cannot read a tool call", async () => {
    // The room records a turn's words (settled.lastText). An agent that answers by running a command
    // has said nothing to the room, which is exactly what the nudge exists to fix.
    expect(NUDGE_PROMPT).toContain("one line of text");
    expect(NUDGE_PROMPT).toContain("a tool call is not an answer");
  });

  test("replies that all address one agent arrive as one message, labelled and in order (T17)", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("lead", [
        { lastText: "Got it: start\n@dev1 @dev2 split it" },
        { lastText: "Got it: both reports in hand\nDONE" },
      ]);
      pi.script("dev1", [{ lastText: "Got it: part A done" }]);
      // No mention at all: under `lead` scope this still reports upward, which is how two replies end up
      // addressed to the same agent in one round (the live case that read as a stale answer).
      pi.script("dev2", [{ lastText: "Got it: part B done" }]);

      const result = await loop.submit("@lead build it", "user");
      expect(result.status).toBe("completed");

      const leadPrompts = pi.calls
        .filter((c) => c.op === "prompt" && c.agentId === "lead")
        .map((c) => (c.payload as { message?: string }).message ?? "");
      // One merged prompt, not one per report: answering them in turn is what let the lead answer the
      // older message after the newer had landed.
      expect(leadPrompts).toHaveLength(2);
      const merged = leadPrompts[1] ?? "";
      expect(merged).toMatch(/dev1 \(\d\d:\d\d:\d\d\): Got it: part A done/);
      expect(merged).toMatch(/dev2 \(\d\d:\d\d:\d\d\): Got it: part B done/);
      // No `@` on a label: an agent that echoed it would otherwise dispatch the agent it named.
      expect(merged).not.toContain("@dev1 (");
      expect(merged.indexOf("part A")).toBeLessThan(merged.indexOf("part B"));
      // lead, dev1, dev2, merged lead: four hops, where dispatching the reports separately cost five.
      expect(result.hopCount).toBe(4);
    }, { dispatchScope: "lead" });
  });

  test("an agent that goes quiet mid-turn is asked for status, in the room (T16)", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("lead", [{ hold: true }]);
        const running = loop.submit("@lead go");
        const steers = (): Array<{ agentId: string; payload: unknown }> =>
          pi.calls.filter(
            (c) =>
              c.op === "prompt" &&
              (c.payload as { streamingBehavior?: string } | undefined)?.streamingBehavior === "steer",
          );

        // Nothing has streamed and no tool ran: the room must ask, rather than wait out 30 minutes.
        await waitUntil(() => steers().length === 1, 4000);
        expect(steers()[0]?.agentId).toBe("lead");
        // A nudge is a question in the same turn, so it costs no hop.
        pi.release("lead", "Got it: half done, still on it\nDONE");
        const result = await running;
        expect(result.status).toBe("completed");
        expect(result.hopCount).toBe(1);
      },
      { idleNudgeMs: 60, nudgeCheckMs: 10 },
    );
  }, 20_000);

  test("a turn that keeps working is never asked", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("lead", [{ hold: true }]);
        const running = loop.submit("@lead go");
        // Keep emitting: a live agent shows a tool call or a sentence every few seconds, and only
        // silence past the idle window deserves a question.
        for (let i = 0; i < 12; i += 1) {
          pi.streamDelta("lead", `step ${i} `);
          await new Promise((r) => setTimeout(r, 25));
        }
        const steers = pi.calls.filter(
          (c) =>
            c.op === "prompt" &&
            (c.payload as { streamingBehavior?: string } | undefined)?.streamingBehavior === "steer",
        );
        expect(steers).toHaveLength(0);
        pi.release("lead", "Got it: done\nDONE");
        expect((await running).status).toBe("completed");
      },
      { idleNudgeMs: 150, nudgeCheckMs: 10 },
    );
  }, 20_000);

  test("a nudge that cannot be delivered is a notice, not a halt", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ hold: true }]);
        pi.failOn("prompt", new Error("cannot steer"), 1, 1);
        const running = loop.submit("@lead go");
        await waitUntil(
          () => true,
          50,
        );
        await new Promise((r) => setTimeout(r, 400));
        pi.release("lead", "Got it: finished\nDONE");
        const result = await running;
        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices.some((t) => t.includes("nudge failed"))).toBe(true);
        expect(result.status).toBe("completed");
      },
      { idleNudgeMs: 60, nudgeCheckMs: 10 },
    );
  }, 20_000);

  test("a long-running tool is not silence: no status request while one is in flight", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("lead", [{ hold: true }]);
        const running = loop.submit("@lead go");
        const steers = (): number =>
          pi.calls.filter(
            (c) =>
              c.op === "prompt" &&
              (c.payload as { streamingBehavior?: string } | undefined)?.streamingBehavior === "steer",
          ).length;

        // `npm run check` in a real repo takes minutes. A tool that is running is the agent working,
        // not the agent quiet — asking then would inject a question into a healthy turn.
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        pi.toolStarted("lead", "bash");
        await new Promise((r) => setTimeout(r, 400));
        expect(steers()).toBe(0);

        // The tool ends and nothing follows: now the silence is real.
        pi.toolFinished("lead", "bash", 400);
        await waitUntil(() => steers() === 1, 4000);
        pi.release("lead", "Got it: done\nDONE");
        expect((await running).status).toBe("completed");
      },
      { idleNudgeMs: 100, nudgeCheckMs: 10 },
    );
  }, 20_000);

  test("a turn that works without printing is reported as working, not as stuck (T19)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ hold: true }]);
        const running = loop.submit("@lead go");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        // The run-004 shape: the agent runs tool calls and emits no text at all. In the transcript that
        // was indistinguishable from a hung turn, so the room says it is alive.
        pi.toolStarted("lead", "bash");
        const beatsOf = async (): Promise<string[]> =>
          (await msgs()).filter((m) => m.kind === "notice" && m.text.includes("working —")).map((m) => m.text);
        const deadline = Date.now() + 4000;
        while ((await beatsOf()).length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const beats = await beatsOf();
        expect(beats[0]).toMatch(/agent lead: working — \d+s, 1 tool calls, no text yet/);

        // Once it speaks, the pane has its own words and the heartbeat stops.
        const beatsBefore = beats.length;
        pi.streamDelta("lead", "Got it: reading the parser\n");
        pi.toolFinished("lead", "bash", 50);
        await new Promise((r) => setTimeout(r, 300));
        const beatsAfter = (await msgs()).filter(
          (m) => m.kind === "notice" && m.text.includes("working —"),
        ).length;
        expect(beatsAfter).toBe(beatsBefore);

        pi.release("lead", "Got it: done\nDONE");
        expect((await running).status).toBe("completed");
      },
      { workNoticeMs: 60, nudgeCheckMs: 10, idleNudgeMs: 100_000 },
    );
  }, 20_000);

  test("a 400s turn is announced twice: at 120s and at 240s (#205)", async () => {
    let now = Date.now();
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ hold: true }]);
        const running = loop.submit("@lead go");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        const beatsOf = async (): Promise<string[]> =>
          (await msgs()).filter((m) => m.kind === "notice" && m.text.includes("working —")).map((m) => m.text);

        for (let elapsed = 0; elapsed < 400_000; elapsed += 10_000) {
          now += 10_000;
          await new Promise((r) => setTimeout(r, 10));
        }
        const beats = await beatsOf();
        expect(beats).toHaveLength(2);
        expect(beats[0]).toMatch(/^agent lead: working — 120s, /);
        expect(beats[1]).toMatch(/^agent lead: working — 240s, /);

        pi.release("lead", "Got it: done\nDONE");
        expect((await running).status).toBe("completed");
      },
      { nowMs: () => now, nudgeCheckMs: 1, idleNudgeMs: 10_000_000, turnTimeoutMs: 1_000_000 },
    );
  }, 20_000);

  test("a turn that never goes quiet is not asked twice", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("lead", [{ hold: true }]);
        const running = loop.submit("@lead go");
        // First silence: one steer. Then keep silent for longer than two more windows: still one.
        await waitUntil(
          () =>
            pi.calls.filter(
              (c) =>
                c.op === "prompt" &&
                (c.payload as { streamingBehavior?: string } | undefined)?.streamingBehavior === "steer",
            ).length === 1,
          4000,
        );
        await new Promise((r) => setTimeout(r, 300));
        const steers = pi.calls.filter(
          (c) =>
            c.op === "prompt" &&
            (c.payload as { streamingBehavior?: string } | undefined)?.streamingBehavior === "steer",
        );
        expect(steers).toHaveLength(1);
        pi.release("lead", "Got it: done\nDONE");
        await running;
      },
      { idleNudgeMs: 60, nudgeCheckMs: 10 },
    );
  }, 20_000);

  test("a second dispatch counts its own tool calls, not the previous turn's (#86)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // A mention of the author is a note, not a dispatch (D18), so the same agent is dispatched twice
        // through the lead: dev1 works, reports, and is handed a second turn.
        pi.script("lead", [
          { lastText: "Got it: start\n@dev1 first" },
          { lastText: "next\n@dev1 second" },
          { lastText: "verified\nDONE" },
        ]);
        pi.script("dev1", [{ hold: true }, { hold: true }]);
        const running = loop.submit("@lead go");
        const dev1Notices = async (): Promise<string[]> =>
          (await msgs())
            .filter((m) => m.kind === "notice" && m.text.startsWith("agent dev1: working —"))
            .map((m) => m.text);
        const waitForPrompts = (count: number): Promise<void> =>
          waitUntil(() => pi.calls.filter((c) => c.op === "prompt").length >= count, 4000);
        const waitForNotice = async (count: number): Promise<string[]> => {
          const deadline = Date.now() + 4000;
          while ((await dev1Notices()).length < count && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 10));
          }
          return dev1Notices();
        };

        await waitForPrompts(2);
        pi.toolStarted("dev1", "bash");
        pi.toolStarted("dev1", "bash");
        const first = await waitForNotice(1);
        expect(first[0]).toMatch(/agent dev1: working — \d+s, 2 tool calls, no text yet/);

        // The second turn is handed over after the first settles; if the counters survived it, this
        // notice would say four calls instead of the one this turn has made.
        pi.release("dev1", "Got it: first\n@lead first done");
        await waitForPrompts(4);
        pi.toolStarted("dev1", "bash");
        const second = await waitForNotice(2);
        expect(second[1]).toMatch(/agent dev1: working — \d+s, 1 tool calls, no text yet/);

        pi.release("dev1", "Got it: second\n@lead both done");
        expect((await running).status).toBe("completed");
      },
      { workNoticeMs: 60, nudgeCheckMs: 10, idleNudgeMs: 100_000 },
    );
  }, 20_000);

  test("two agents named in one message are in flight at the same time (#T14)", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("dev1", [{ deltas: ["dev1 on it"], hold: true }]);
      pi.script("dev2", [{ deltas: ["dev2 on it"], hold: true }]);
      const prompted = (): string[] => pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);

      const running = loop.submit("@dev1 @dev2 both go");
      // Both are handed the message before either settles. A room that makes dev2 wait for dev1 turns
      // one two-agent gate into two turns of wall clock, and the second agent sits idle throughout.
      await waitUntil(() => prompted().length === 2, 2000);
      expect(prompted()).toEqual(["dev1", "dev2"]);

      pi.release("dev1", "Got it: dev1\npart A");
      pi.release("dev2", "Got it: dev2\npart B");
      const result = await running;
      expect(result.status).toBe("completed");
      expect(result.hopCount).toBe(2);
    });
  });

  test("multiple @mentions in one message dispatch all named agents", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("dev1", [{ lastText: "dev1 ack" }]);
      pi.script("dev2", [{ lastText: "dev2 ack" }]);
      const result = await loop.submit("@dev1 @dev2 both go");
      expect(result.status).toBe("completed");
      expect(result.hopCount).toBe(2);
      const prompts = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
      expect(prompts).toEqual(["dev1", "dev2"]);
    });
  });

  test("lead delegating to two devs dispatches both", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("lead", [{ lastText: "@dev1 @dev2 split the work" }]);
      pi.script("dev1", [{ lastText: "part A done" }]);
      pi.script("dev2", [{ lastText: "part B done" }]);
      const result = await loop.submit("@lead build it");
      expect(result.status).toBe("completed");
      expect(result.hopCount).toBe(3);
      const prompts = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
      expect(prompts).toEqual(["lead", "dev1", "dev2"]);
    });
  });

  test("startup_task kind is recorded as startup_task from room", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ lastText: "ok\nDONE" }]);
      await loop.submit("mission", "startup_task");
      const m = await msgs();
      expect(m[0].kind).toBe("startup_task");
      expect(m[0].from).toBe("room");
    });
  });

  test("a failing agent halts the chain with a notice", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [{ error: new Error("pi exploded") }]);
      const result = await loop.submit("@lead go");
      expect(result.status).toBe("halted");
      const m = await msgs();
      const notice = m.find((x) => x.kind === "notice");
      expect(notice).toBeDefined();
      expect(notice!.text).toContain("pi exploded");
    });
  });

  test("a failed context push is a notice, not a chain failure", async () => {
    await harness(async ({ loop, pi, msgs, telemetry }) => {
      pi.failOn("pushContext", new Error("bash rpc failed"), 99);
      pi.script("lead", [
        { lastText: "Got it: build it\n@dev1 go" },
        { lastText: "Got it: dev1's ok\nverified\nDONE" },
      ]);
      pi.script("dev1", [{ lastText: "Got it: go\n@lead ok" }]);

      const result = await loop.submit("@lead build it");

      expect(result.status).toBe("completed");
      const m = await msgs();
      expect(m.map((x) => `${x.kind}:${x.from}`)).toEqual([
        "user:supervisor",
        "notice:room",
        "agent:lead",
        "agent:dev1",
        "agent:lead",
      ]);
      expect(m[1].text).toContain("dev1");
      expect(m[1].text).toContain("bash rpc failed");
      expect(telemetry.errors).toContain("context push failed");
    }, { agents: [dev1] });
  });

  test("the active_chains gauge is balanced when a chain throws", async () => {
    await harness(async ({ loop, store, telemetry }) => {
      store.appendMessage = async () => {
        throw new Error("disk full");
      };
      await expect(loop.submit("@lead go")).rejects.toThrow("disk full");
      expect(telemetry.chainDeltas).toEqual([1, -1]);
    });
  });
});

describe("hasAck", () => {
  test("only a first line that says what was understood counts", () => {
    expect(hasAck("Got it: check the footer")).toBe(true);
    expect(hasAck("\n\nGot it: check the footer\nworking")).toBe(true);
    expect(hasAck("Got it:")).toBe(false);
    expect(hasAck("Got it:\nworking")).toBe(false);
    expect(hasAck("Sure.\nGot it: check the footer")).toBe(false);
    expect(hasAck(null)).toBe(false);
  });
});

describe("a room with no lead (#98)", () => {
  const devs = [dev1, dev2];

  test("a message that addresses nobody starts no turn and appends no notice (#129)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        const result = await loop.submit("the goal is to decide whether the cache ships");

        expect(result.status).toBe("completed");
        expect(pi.calls.filter((c) => c.op === "prompt")).toEqual([]);
        // The leadless wording of the removed notice is gone, and what it described is not: the line is stored
        // once and every agent was pushed it as context.
        expect(pi.calls.filter((c) => c.op === "pushContext").map((c) => c.agentId)).toEqual(["dev1", "dev2"]);
        const m = await msgs();
        expect(m.map((x) => `${x.kind}:${x.from}`)).toEqual(["user:supervisor"]);
        expect(m.filter((x) => x.kind === "notice" && /addressed/.test(x.text))).toEqual([]);
      },
      { agents: devs, leadless: true },
    );
  });

  test("an agent's DONE is not a sign-off, because there is no lead to certify", async () => {
    await harness(
      async ({ loop, pi, store }) => {
        pi.script("dev1", [{ lastText: "Done.\nDONE" }]);

        await loop.submit("@dev1 is it decided?");

        const { messages } = await store.readMessages();
        // The line is recorded as an agent message like any other, and the room marks no sign-off:
        // the human's own DONE is a separate path, and an agent's would be self-certification.
        expect(messages.some((m) => m.doneSignal === true)).toBe(false);
        expect(messages.filter((m) => m.kind === "agent").map((m) => m.from)).toEqual(["dev1"]);
      },
      { agents: devs, leadless: true },
    );
  });

  test("ack_scope: off owes no acknowledgement notice", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [{ lastText: "two options, here they are" }]);

        await loop.submit("@dev1 sketch the two options");

        const m = await msgs();
        expect(m.filter((x) => x.kind === "notice").map((x) => x.text)).toEqual([]);
        expect(m.filter((x) => x.kind === "agent").map((x) => x.text)).toEqual(["two options, here they are"]);
      },
      { agents: devs, leadless: true, ackScope: "off" },
    );
  });

  test("the hop cap spends no wrap-up turn on a lead that does not exist", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [{ lastText: "@dev2 take it" }, { lastText: "nothing decided yet" }]);

        const result = await loop.submit("@dev1 start");

        const prompts = pi.calls
          .filter((c) => c.op === "prompt")
          .map((c) => `${c.agentId}:${(c.payload as { message: string }).message}`);
        // The first turn is a room message, so this room labels it (#97); the concluding turn is the
        // room's own prompt and carries no speaker. The assertion moved from `@dev1 start` because
        // #98 wrote it before a label existed, not because the hop cap changed.
        expect(prompts).toHaveLength(2);
        expect(prompts[0]).toMatch(/^dev1:lead \(\d\d:\d\d:\d\d\): @dev1 start$/);
        expect(prompts[1]).toBe(`dev1:${CONCLUDE_PROMPT}`);
        expect(prompts.some((p) => p.includes(wrapUpPrompt(1)))).toBe(false);
        // #198: dev2 was named but never dispatched, so the cap still halts and names the human's DONE (D48).
        expect(result.status).toBe("halted");
        const halt = (await msgs()).find((x) => x.kind === "hop_limit_reached");
        expect(halt?.text).toBe(
          "Hop limit reached (max_hops=1) without the human signalling DONE. Automatic routing has stopped; waiting for human input.",
        );
      },
      { agents: devs, maxHops: 1, leadless: true },
    );
  });

  test("a leadless wrap-up whose every dispatched agent reported completes (#198)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // Both agents are dispatched in the wave; the queued mentions only target already-dispatched agents,
        // so the concluding turns cover everyone the room dispatched.
        pi.script("dev1", [{ lastText: "@dev2 go" }, { lastText: "dev1 report" }]);
        pi.script("dev2", [{ lastText: "@dev1 ok" }, { lastText: "dev2 report" }]);

        const result = await loop.submit("@dev1 @dev2 start");

        expect(result.status).toBe("completed");
        expect((await msgs()).some((x) => x.kind === "hop_limit_reached")).toBe(false);
        const prompts = pi.calls.filter((c) => c.op === "prompt").map((c) => `${c.agentId}:${(c.payload as { message: string }).message}`);
        expect(prompts.filter((p) => p.endsWith(CONCLUDE_PROMPT)).map((p) => p.split(":")[0])).toEqual(["dev1", "dev2"]);
      },
      { agents: devs, maxHops: 2, leadless: true },
    );
  });
});

describe("a dispatched message says who said it (#97)", () => {
  const at = "2026-01-01T09:05:07.000Z";
  const devs = [dev1, dev2];

  test("the label and a merged reply go through one formatter, so a second shape cannot exist", () => {
    const merged = mergeReplies(
      [{ agentId: "dev1", text: "part A done", from: "dev1", ackRequired: false, at }],
      (id) => (id === "dev1" ? "@dev1" : id),
    );
    // The outputs agree...
    expect(merged).toBe(`${roomLabel("@dev1", stampOf(at))} part A done`);

    // ...but agreeing outputs are not the claim: an implementer who writes the same template twice
    // also passes that line, which was measured by inlining the string in `mergeReplies` and watching
    // this case stay green. The claim is one owner, so it is asserted structurally: both producers
    // call the formatter, and neither builds the prefix itself.
    const source = readFileSync(join(import.meta.dir, "..", "src", "turn-loop.ts"), "utf8");
    const bodyOf = (name: string): string => new RegExp(`export function ${name}[\\s\\S]*?\\n}`).exec(source)?.[0] ?? "";
    for (const producer of ["mergeReplies", "dispatchLabel"]) {
      const body = bodyOf(producer);
      expect(body).not.toBe("");
      // Load-bearing, not redundant with the template check below: that regex only sees a template
      // literal, so `handle + " (" + stamp + "):"` would slip past it. This line is what catches a
      // producer that builds the prefix by any means other than the shared formatter.
      expect(body).toContain("roomLabel(");
      // A second `(HH:MM:SS):` template inside a producer is the drift this removes.
      expect(body).not.toMatch(/\$\{[^}]*\} \(\$\{[^}]*\}\):/);
    }
  });

  test("a human line in a leadless room reaches the agent labelled with the speaker and the time", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "sketching" }]);

        await loop.submit("@dev1 sketch the two options");

        const sent = pi.calls.find((c) => c.op === "prompt")!.payload as { message: string };
        expect(sent.message).toMatch(/^lead \(\d\d:\d\d:\d\d\): @dev1 sketch the two options$/);
      },
      { agents: devs, leadless: true },
    );
  });

  test("the label carries the tree's HEAD when the room has one, so a reviewer knows which commit it is reading", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "sketching" }]);

        await loop.submit("@dev1 sketch the two options");

        const sent = pi.calls.find((c) => c.op === "prompt")!.payload as { message: string };
        expect(sent.message).toMatch(/^lead \(\d\d:\d\d:\d\d · HEAD 7abd9a3\): @dev1 sketch the two options$/);
      },
      { agents: devs, leadless: true, headSha: () => "7abd9a3" },
    );
  });

  test("a peer's message carries the HEAD it was dispatched against", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "@dev3 read the diff" }]);
        pi.script("dev3", [{ lastText: "looks fine" }]);

        await loop.submit("@dev1 go");

        const toDev3 = pi.calls.filter((c) => c.op === "prompt").map((c) => (c.payload as { message: string }).message);
        expect(toDev3.some((m) => /^dev1 \(\d\d:\d\d:\d\d · HEAD 7abd9a3\): @dev3 read the diff$/.test(m))).toBe(true);
      },
      { agents: [...devs, dev3], leadless: true, headSha: () => "7abd9a3" },
    );
  });

  test("a room with a lead dispatches the same line verbatim", async () => {
    await harness(async ({ loop, pi }) => {
      pi.script("dev1", [{ lastText: "sketching" }]);

      await loop.submit("@dev1 sketch the two options");

      const sent = pi.calls.find((c) => c.op === "prompt")!.payload as { message: string };
      expect(sent.message).toBe("@dev1 sketch the two options");
    });
  });

  test("the label's own line carries no @handle, even when the text it introduces does", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "@dev2 take it" }]);

        await loop.submit("@dev1 start, then hand over");

        const messages = pi.calls
          .filter((c) => c.op === "prompt")
          .map((c) => (c.payload as { message: string }).message);
        // Every dispatched line is labelled in this room, so every prefix is checked: the speaker's
        // name never carries the `@` that would dispatch them when the next agent quotes it.
        expect(messages.length).toBeGreaterThan(0);
        for (const message of messages) {
          const prefix = message.split(": ")[0] ?? "";
          expect(prefix).toMatch(/^lead|^dev[12]/);
          expect(prefix).not.toContain("@");
        }
      },
      { agents: devs, leadless: true },
    );
  });
});

describe("a human line joins the wave already running (#100)", () => {
  const devs = [dev1, dev2];

  test("mid-turn it is steered into that agent, labelled, and costs no hop", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "Got it: sketch in progress", hold: true }]);

        const chain = loop.submit("@dev1 sketch the two options");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        expect(await loop.interject("actually, start with option B")).toBe(true);
        pi.release("dev1", "option B sketched");
        const result = await chain;

        const steers = pi.calls
          .filter((c) => c.op === "prompt")
          .map((c) => c.payload as { message: string; streamingBehavior?: string })
          .filter((p) => p.streamingBehavior === "steer");
        expect(steers).toHaveLength(1);
        expect(steers[0]!.message).toMatch(/^lead \(\d\d:\d\d:\d\d\): actually, start with option B$/);
        // An interjection is not a turn: the hop count is the one dispatch it took to ask dev1.
        expect(result.hopCount).toBe(1);
        expect(result.status).toBe("completed");
      },
      { agents: devs, leadless: true, interject: true },
    );
  });

  // #207: a masked broadcast resolves to nobody even while a turn runs, and a successful steer does not hide it.
  test("a masked broadcast interjected mid-turn appends one notice, and a plain line appends none (#207)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [{ lastText: "working", hold: true }]);
        const chain = loop.submit("@dev1 sketch it");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        expect(await loop.interject("`@all` go")).toBe(true);
        const masked = (await msgs()).filter((m) => m.kind === "notice" && m.text.includes("@all"));
        expect(masked).toHaveLength(1);
        expect(masked[0]!.from).toBe("room");
        expect(masked[0]!.text).toContain("addressed nobody");

        expect(await loop.interject("just a note for everyone")).toBe(true);
        expect((await msgs()).filter((m) => m.kind === "notice" && m.text.includes("just a note"))).toEqual([]);

        pi.release("dev1", "done");
        await chain;
      },
      { agents: devs, leadless: true, interject: true },
    );
  });

  // #123: the line joins the wave, and the agents it did not reach get it as context. Before this the
  // interject path pushed nothing at all, so a line could be announced as context nobody received.
  test("an interjected line is context for every agent the steer did not reach", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "working", hold: true }]);
        const chain = loop.submit("@dev1 sketch it");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        const before = pi.calls.filter((c) => c.op === "pushContext").length;
        expect(await loop.interject("just a note for everyone")).toBe(true);

        // Only the pushes of this line count: the submit path pushes its own wave text, and after the turn
        // settles the wave pushes the reply, so a bare tail would mix three different lines together.
        const mine = pi.calls
          .slice(before)
          .filter((c) => c.op === "pushContext" && c.payload === "just a note for everyone")
          .map((c) => c.agentId);
        // dev1 holds the steer, so it is not pushed the same text twice; dev2 is the agent the line
        // otherwise never reaches, and the one the notice's "all agents" claim was about.
        expect(mine).toEqual(["dev2"]);

        pi.release("dev1", "sketched");
        await chain;
      },
      { agents: devs, leadless: true, interject: true },
    );
  });

  test("a steer that cannot be delivered is one notice, and the chain carries on", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [{ lastText: "working", hold: true }]);

        const chain = loop.submit("@dev1 sketch it");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        pi.failOn("prompt", new Error("steer refused"));

        expect(await loop.interject("one more thing")).toBe(true);
        pi.release("dev1", "sketched anyway");
        const result = await chain;

        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices.some((t) => /steer to dev1 failed/.test(t))).toBe(true);
        expect(result.status).toBe("completed");
      },
      { agents: devs, leadless: true, interject: true },
    );
  });

  // #127: a steer that throws leaves that agent with the line on neither route — it was counted as reached
  // because it was in flight, so the context push skipped it too. The push follows what was actually steered.
  test("an agent whose steer failed is pushed the line instead of losing it", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [{ lastText: "working", hold: true }]);
        pi.script("dev2", [{ lastText: "working too", hold: true }]);

        const chain = loop.submit("@dev1 @dev2 start");
        await waitUntil(() => pi.calls.filter((c) => c.op === "prompt").length >= 2, 2000);
        // The second steer throws; the first goes through. Running order is the order they were dispatched.
        pi.failOn("prompt", new Error("steer refused"), 1, 1);

        expect(await loop.interject("this only reached one of you")).toBe(true);

        const pushed = pi.calls
          .filter((c) => c.op === "pushContext" && c.payload === "this only reached one of you")
          .map((c) => c.agentId);
        // Exactly one route per agent: dev2 has the context push, dev1 has the steer.
        expect(pushed).toEqual(["dev2"]);

        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices.some((t) => /steer to dev2 failed/.test(t))).toBe(true);

        pi.release("dev1", "done");
        pi.release("dev2", "done too");
        await chain;
      },
      { agents: devs, leadless: true, interject: true },
    );
  });

  // #127: an agent that was named and is also in flight is in both lists, and the push must not deliver the
  // line a second time to an agent that already took the steer.
  test("an agent that was named and is already in flight gets the line once, as the steer", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "working", hold: true }]);
        const chain = loop.submit("@dev1 sketch it");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        expect(await loop.interject("@dev1 keep going")).toBe(true);

        const pushed = pi.calls
          .filter((c) => c.op === "pushContext" && c.payload === "@dev1 keep going")
          .map((c) => c.agentId);
        expect(pushed).toEqual(["dev2"]);

        pi.release("dev1", "kept going");
        await chain;
      },
      { agents: devs, leadless: true, interject: true },
    );
  });

  // #118: a steer reaches the turns in flight, and a mention of anyone else waits for the next wave.  // Before this, the resolved mention list was dropped: the room looked like it ignored the human.
  test("a mention of an idle agent is dispatched now, before the held turn is released (#134)", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "sketched A and B", hold: true }]);
        pi.script("reviewer", [{ lastText: "reviewed both" }]);

        const chain = loop.submit("@dev1 sketch the two options");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        expect(await loop.interject("@reviewer look at the sketch when it lands")).toBe(true);
        // The whole of the change: the named agent's turn exists while dev1's is still held. Asserted before
        // the release, because after it the two orderings look identical — that is why the old case passed.
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "reviewer"), 2000);
        const reviewerPrompt = pi.calls.find((c) => c.op === "prompt" && c.agentId === "reviewer");
        expect((reviewerPrompt!.payload as { streamingBehavior?: string }).streamingBehavior).toBe("followUp");
        // dev1 keeps the one dispatch it had plus the steer #100 already gave it: the named agent's new turn is
        // beside that, not instead of it.
        const dev1Shapes = pi.calls
          .filter((c) => c.op === "prompt" && c.agentId === "dev1")
          .map((c) => (c.payload as { streamingBehavior?: string }).streamingBehavior);
        expect(dev1Shapes).toEqual(["followUp", "steer"]);

        pi.release("dev1", "sketched A and B");
        const result = await chain;

        const toReviewer = pi.calls.filter((c) => c.op === "prompt" && c.agentId === "reviewer");
        expect(toReviewer).toHaveLength(1);
        expect((toReviewer[0]!.payload as { message: string }).message).toContain("look at the sketch when it lands");
        // Two dispatched turns: the original and the one the line started. The steer costs none.
        expect(result.hopCount).toBe(2);
        expect(result.status).toBe("completed");
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true },
    );
  });

  test("the agent in flight is steered, not dispatched a second time, by a line that also names an idle one (#134)", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "still sketching", hold: true }]);
        pi.script("reviewer", [{ lastText: "looked at it" }]);

        const chain = loop.submit("@dev1 sketch it");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
      before: expect(await loop.interject("@dev1 keep going, @reviewer take a look")).toBe(true);
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "reviewer"), 2000);
        pi.release("dev1", "still sketching");
        await chain;

        const forDev1 = pi.calls
          .filter((c) => c.op === "prompt" && c.agentId === "dev1")
          .map((c) => (c.payload as { streamingBehavior?: string }).streamingBehavior);
        // One dispatch and one steer: a second dispatch would be a third agent turn for one line.
        expect(forDev1).toEqual(["followUp", "steer"]);
        expect(pi.calls.filter((c) => c.op === "prompt" && c.agentId === "reviewer")).toHaveLength(1);
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true },
    );
  });

  test("a mention of an agent with no turn in flight is dispatched at the next wave head", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "sketched A and B", hold: true }]);
        pi.script("reviewer", [{ lastText: "reviewed both" }]);

        const chain = loop.submit("@dev1 sketch the two options");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        expect(await loop.interject("@reviewer look at the sketch when it lands")).toBe(true);
        pi.release("dev1", "sketched A and B");
        const result = await chain;

        const toReviewer = pi.calls
          .filter((c) => c.op === "prompt" && c.agentId === "reviewer")
          .map((c) => c.payload as { message: string; streamingBehavior?: string });
        expect(toReviewer).toHaveLength(1);
        expect(toReviewer[0]!.streamingBehavior).toBe("followUp");
        expect(toReviewer[0]!.message).toContain("look at the sketch when it lands");
        expect(result.status).toBe("completed");
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true },
    );
  });

  test("a line that names only agents already in flight is a steer and starts nothing", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "kept going", hold: true }]);

        const chain = loop.submit("@dev1 start");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        expect(await loop.interject("@dev1 keep going")).toBe(true);
        pi.release("dev1", "kept going");
        const result = await chain;

        const prompts = pi.calls
          .filter((c) => c.op === "prompt" && c.agentId === "dev1")
          .map((c) => c.payload as { streamingBehavior?: string });
        expect(prompts.filter((p) => p.streamingBehavior === "followUp")).toHaveLength(1);
        expect(prompts.filter((p) => p.streamingBehavior === "steer")).toHaveLength(1);
        expect(result.hopCount).toBe(1);
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true },
    );
  });

  test("a turn started mid-wave counts toward the ceiling, so the room stops on the configured count (#134)", async () => {
    const ceiling = 2;
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [{ lastText: "@dev2 take the second half", hold: true }]);
        pi.script("dev2", [{ lastText: "@reviewer look when you can", hold: true }]);
        pi.script("reviewer", [{ lastText: "@dev1 and @dev2 both?" }]);

        const chain = loop.submit("@dev1 start");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        // Mid-wave: the line resets the count because the human spoke, and the turn it starts is spent from it.
        expect(await loop.interject("@dev2 go")).toBe(true);
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "dev2"), 2000);

        pi.release("dev1", "@dev2 take the second half");
        pi.release("dev2", "@reviewer look when you can");
        const result = await chain;

        // Two dispatched turns after the human's line — dev2's mid-wave turn and the one dev2's reply opened —
        // and the room stops there. If the mid-wave turn did not count, the count would be one and the room
        // would take another wave instead of stopping.
        expect(result.ceiling).toEqual({ turns: ceiling, lastSpeakerId: "dev2" });
        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices).toContain(`${ceiling} turns since you last spoke (unattended_turns=${ceiling}) — waiting for you`);
        expect(pi.calls.filter((c) => c.op === "prompt" && c.agentId === "reviewer")).toHaveLength(0);
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true, unattendedTurns: ceiling },
    );
  });

  test("a turn started mid-wave is a dispatched turn: the hop count grows by it, and by nothing else (#134)", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "still going", hold: true }]);
        pi.script("dev2", [{ lastText: "done with that" }]);

        const chain = loop.submit("@dev1 start");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        await loop.interject("@dev2 take it");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "dev2"), 2000);
        pi.release("dev1", "still going");
        const result = await chain;

        // One dispatch for the submit, one for the mid-wave line; the steer dev1 also received costs none.
        const dispatched = pi.calls.filter(
          (c) => c.op === "prompt" && (c.payload as { streamingBehavior?: string }).streamingBehavior !== "steer",
        );
        expect(result.hopCount).toBe(dispatched.length);
        expect(result.hopCount).toBe(2);
      },
      { agents: [dev1, dev2], leadless: true, interject: true },
    );
  });

  test("a second line naming an agent that now runs is a steer, not a third turn (#134)", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "busy", hold: true }]);
        pi.script("dev2", [{ lastText: "handled", hold: true }]);

        const chain = loop.submit("@dev1 start");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        await loop.interject("@dev2 first ask");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "dev2"), 2000);
        await loop.interject("@dev2 second ask");

        pi.release("dev1", "busy");
        pi.release("dev2", "handled");
        const result = await chain;

        const forDev2 = pi.calls
          .filter((c) => c.op === "prompt" && c.agentId === "dev2")
          .map((c) => (c.payload as { streamingBehavior?: string }).streamingBehavior);
        // One dispatch, one steer: one agent still gets one turn at a time.
        expect(forDev2).toEqual(["followUp", "steer"]);
        expect(result.hopCount).toBe(2);
      },
      { agents: [dev1, dev2], leadless: true, interject: true },
    );
  });

  test("a mid-wave line naming more agents than a wave limit dispatches them all, as a wave does today (#134)", async () => {
    // The room has no wave-size setting of its own; the one bound is the ceiling, and the wave case above covers
    // it. What this pins is the parity: with no bound reached, every named agent is dispatched at once, exactly as
    // `@dev2 @reviewer` in one submit would be.
    await harness(
      async ({ loop, pi }) => {
        for (const a of [dev1, dev2, reviewer]) pi.script(a.id, [{ lastText: "ok", hold: true }]);

        const chain = loop.submit("@dev1 start");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        await loop.interject("@dev2 @reviewer both of you");
        await waitUntil(() => pi.calls.filter((c) => c.op === "prompt").length >= 4, 2000);

        // Dispatch calls only: dev1 also took a steer, which is not a turn.
        const dispatched = pi.calls
          .filter((c) => c.op === "prompt" && (c.payload as { streamingBehavior?: string }).streamingBehavior !== "steer")
          .map((c) => c.agentId)
          .sort();
        expect(dispatched).toEqual(["dev1", "dev2", "reviewer"]);

        for (const a of [dev1, dev2, reviewer]) pi.release(a.id, "ok");
        const result = await chain;
        expect(result.hopCount).toBe(3);
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true },
    );
  });

  test("a failed mid-wave turn does not abandon the others the same line started (#134)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // One line starts two turns; the first fails (an aborted turn settles `null`) while the second is still
        // in flight. The failure ends the chain, and the chain must still wait for the turn it started — the
        // batch was taken off `midWaveTurns` before the first result was read, so a bail-out here would leave the
        // second turn writing into a room that had reported the run over.
        pi.script("dev1", [{ lastText: "holding the floor", hold: true }]);
        pi.script("dev2", [{ lastText: "gone", aborted: true }]);
        pi.script("reviewer", [{ lastText: "my finding stands", hold: true }]);

        const chain = loop.submit("@dev1 start");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        expect(await loop.interject("@dev2 @reviewer inspect")).toBe(true);
        await waitUntil(
          () => pi.calls.filter((c) => c.op === "prompt" && c.agentId === "reviewer").length === 1,
          2000,
        );

        pi.release("dev1", "holding the floor");
        let settledEarly = false;
        void chain.then(() => { settledEarly = true; });
        await new Promise((r) => setTimeout(r, 50));
        // The aborted turn ended the chain; the held one is still writing, so the chain cannot be done yet.
        expect(settledEarly).toBe(false);

        pi.release("reviewer", "my finding stands");
        const result = await chain;
        expect(result.status).toBe("halted");
        const said = (await msgs()).filter((m) => m.kind === "agent" && m.from === "reviewer").map((m) => m.text);
        expect(said).toEqual(["my finding stands"]);
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true },
    );
  });

  test("a mid-wave dispatch that throws is not a silent loss (#134)", async () => {
    // `runTurn` notifies the chain state before its own try/catch, so a failure there rejects the dispatch. On the
    // wave path that rejection propagates through `Promise.all`; on the mid-wave path the loop awaits each settle
    // individually, and swallowing it outright would leave the room with no record that the agent never spoke.
    let armed = false;
    const dir = await mkdtemp(join(tmpdir(), "ah-134-throw-"));
    try {
      const config = makeConfig(12, [dev1, dev2], "lead", "anyone", true, true);
      const store = new RoomStore(dir);
      const pi = new FakePiAgentClient();
      const loop = new TurnLoop({
        config,
        store,
        pi,
        telemetry: new RecordingTelemetry(),
        onChainState: () => {
          // One shot: the failure this pins is the mid-wave dispatch's, not the room's later state writes.
          if (armed) {
            armed = false;
            throw new Error("state write failed");
          }
        },
      });
      for (const a of config.allAgents) await pi.spawn(a, { cwd: dir });
      pi.script("dev1", [{ lastText: "still working", hold: true }]);
      pi.script("dev2", [{ lastText: "never mind" }]);

      const chain = loop.submit("@dev1 start");
      await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
      armed = true; // the next dispatched turn fails before it is ever prompted
      expect(await loop.interject("@dev2 take it")).toBe(true);
      pi.release("dev1", "still working");
      const result = await chain;

      // Not an unhandled rejection (the test process would report it), and not a claim that dev2 reported.
      expect(result.status).toBe("halted");
      const said = (await store.readMessages()).messages.filter((m) => m.kind === "agent" && m.from === "dev2");
      expect(said).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a line arriving at the moment the wave finishes is never dispatched onto the finished chain (#134)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // A supervisor line's append is delayed here, so the line is genuinely mid-flight when the chain ends: it
        // has passed the liveness check and is inside its append. The room must not report done with that turn
        // unprompted-or-unrecorded — it either runs and its reply is recorded, or it is announced. The re-check
        // before the dispatch loop is what decides; without it, `prompted` here is 0 and nothing is announced.
        pi.script("lead", [{ lastText: "closing it out", hold: true }]);
        pi.script("reviewer", [{ lastText: "I inspected it" }]);

        const chain = loop.submit("@lead wrap up");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        pi.release("lead", "DONE");
        const joined = loop.interject("@reviewer inspect it");
        const result = await chain;

        // What the room claims is done at the moment it reports: every dispatch it started has its reply recorded.
        // A turn started after this point is one nothing awaits and nothing routes.
        const prompted = pi.calls.filter((c) => c.op === "prompt" && c.agentId === "reviewer").length;
        const said = (await msgs()).filter((m) => m.kind === "agent" && m.from === "reviewer").length;
        expect(said).toBe(prompted);

        const returned = await joined;
        expect(result.status).toBe("completed");
        // The line is accounted for one way or the other; silence is the failure this pins.
        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(prompted > 0 || notices.some((t) => t.includes("inspect it"))).toBe(true);
        expect(returned).toBe(true);
      },
      { agents: [dev1, dev2, reviewer], interject: true, appendDelayMs: 5 },
    );
  });

  test("a line that arrives as the wave finishes does not dispatch onto a chain already reporting done (#134)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // The room's own input path does not await `interject` (`src/index.ts`), and `interject` yields on its append
        // before it dispatches. Here the `DONE` settles during that yield, so the line's dispatch races the chain's
        // finish. The room must not report the chain over while a turn the line started is still writing: that is
        // the same guarantee the held-turn case pins, reached through the race instead of through a held wave.
        pi.script("lead", [{ lastText: "closing it out", hold: true }]);
        pi.script("reviewer", [{ lastText: "I inspected it", hold: true }]);

        const chain = loop.submit("@lead wrap up");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        // Released first, not awaited: the same order the terminal produces.
        pi.release("lead", "DONE");
        const joined = loop.interject("@reviewer inspect it");
        let finished = false;
        void chain.then(() => { finished = true; });
        await new Promise((r) => setTimeout(r, 50));
        // The line's turn is in flight and held: the chain cannot be done yet.
        expect(finished).toBe(false);

        pi.release("reviewer", "I inspected it");
        const result = await chain;
        await joined;

        expect(result.status).toBe("completed");
        // Recorded once, by `runTurn` when it settled — not a second time by whoever awaited it.
        const said = (await msgs()).filter((m) => m.kind === "agent" && m.from === "reviewer").map((m) => m.text);
        expect(said).toEqual(["I inspected it"]);
      },
      { agents: [dev1, dev2, reviewer], interject: true },
    );
  });

  test("a mid-wave turn still running when the chain ends is awaited before the room reports done (#134)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // The lead's `DONE` ends the chain while the mid-wave turn is still in flight. The room must not report
        // the chain finished while a turn it started is still writing: `runTurn` appends the reply on settle, so
        // a chain that returns first leaves a write arriving after it.
        pi.script("lead", [{ lastText: "closing it out", hold: true }]);
        pi.script("reviewer", [{ lastText: "my finding stands", hold: true }]);

        const chain = loop.submit("@lead wrap up");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        expect(await loop.interject("@reviewer anything to add?")).toBe(true);
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "reviewer"), 2000);

        pi.release("lead", "DONE");
        let settledEarly = false;
        void chain.then(() => { settledEarly = true; });
        // Long enough that a chain which abandoned the turn would have returned by now.
        await new Promise((r) => setTimeout(r, 50));
        expect(settledEarly).toBe(false);

        pi.release("reviewer", "my finding stands");
        const result = await chain;

        expect(result.status).toBe("completed");
        const said = (await msgs()).filter((m) => m.kind === "agent" && m.from === "reviewer").map((m) => m.text);
        expect(said).toEqual(["my finding stands"]);
      },
      { agents: [dev1, dev2, reviewer], interject: true },
    );
  });

  // #210: chain state must not report idle while an orphaned mid-wave turn is still settling.
  test("the room reports idle only after an orphaned mid-wave turn settles (#210)", async () => {
    let storeRef: RoomStore | undefined;
    const idleAt: number[] = [];
    await harness(
      async ({ loop, pi, msgs, store }) => {
        storeRef = store;
        pi.script("lead", [{ lastText: "closing it out", hold: true }]);
        pi.script("reviewer", [{ lastText: "my finding stands", hold: true }]);

        const chain = loop.submit("@lead wrap up");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        expect(await loop.interject("@reviewer anything to add?")).toBe(true);
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "reviewer"), 2000);

        pi.release("lead", "DONE");
        await new Promise((r) => setTimeout(r, 50));
        expect(idleAt).toEqual([]);
        expect(await loop.interject("@reviewer one more")).toBe(false);

        pi.release("reviewer", "my finding stands");
        const result = await chain;
        expect(result.status).toBe("completed");
        expect(idleAt).toHaveLength(1);
        const messages = await msgs();
        const orphan = messages.findIndex(
          (m) => m.kind === "agent" && m.from === "reviewer" && m.text === "my finding stands",
        );
        expect(orphan).toBeGreaterThanOrEqual(0);
        expect(orphan).toBeLessThan(idleAt[0]!);
      },
      {
        agents: [dev1, dev2, reviewer],
        interject: true,
        onChainState: async (state) => {
          if (state === null && storeRef !== undefined) idleAt.push((await storeRef.readMessages()).messages.length);
        },
      },
    );
  });

  test("a queued mention the chain ends before dispatching is one notice, not a silent drop", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // A room with a lead, because `DONE` is the lead's line (#98): only a lead's `DONE` can end a
        // chain before the queued mention gets its wave, which is the drop this notice speaks for.
        pi.script("lead", [{ lastText: "closing it out", hold: true }]);

        const chain = loop.submit("@lead wrap up");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        // A line longer than any clamp a notice might grow: the dropped words are quoted in full,
        // because the transcript holds no other copy of what the human typed.
        const long = `@reviewer ping — ${"detail ".repeat(30)}`;
        expect(await loop.interject(long)).toBe(true);
        pi.release("lead", "DONE");
        const result = await chain;

        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        const dropped = notices.filter((t) => t.includes("reviewer"));
        expect(dropped).toHaveLength(1);
        // The line itself, not only who it named: the human has to see which words went nowhere.
        expect(dropped[0]).toContain(long);
        expect(result.status).toBe("completed");
      },
      // The queue this notice speaks for is reachable one way since #134: a mid-wave line the room's brake
      // refuses, which is the hop cap here. A line that fits is dispatched now and nothing is ever dropped.
      { agents: [dev1, dev2, reviewer], interject: true, maxHops: 1 },
    );
  });

  test("a line that names one agent in flight and one idle steers the first and queues the second", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [{ lastText: "still sketching", hold: true }]);
        pi.script("reviewer", [{ lastText: "looked at it" }]);

        const chain = loop.submit("@dev1 sketch it");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        expect(await loop.interject("@dev1 keep going, @reviewer take a look")).toBe(true);
        pi.release("dev1", "still sketching");
        await chain;

        const byAgent = (id: string) =>
          pi.calls
            .filter((c) => c.op === "prompt" && c.agentId === id)
            .map((c) => c.payload as { message: string; streamingBehavior?: string });
        expect(byAgent("dev1").filter((p) => p.streamingBehavior === "steer")).toHaveLength(1);
        expect(byAgent("dev1").filter((p) => p.streamingBehavior === "followUp")).toHaveLength(1);
        expect(byAgent("reviewer").filter((p) => p.streamingBehavior === "followUp")).toHaveLength(1);
        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices.filter((t) => t.includes("addressed"))).toHaveLength(0);
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true },
    );
  });

  test("a line with no mention mid-wave stays a silent steer", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [{ lastText: "carrying on", hold: true }]);

        const chain = loop.submit("@dev1 sketch it");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        expect(await loop.interject("keep going, I am here")).toBe(true);
        pi.release("dev1", "carrying on");
        await chain;

        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices.filter((t) => t.includes("addressed"))).toHaveLength(0);
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true },
    );
  });

  test("a queued mention of one idle agent still owes its acknowledgement", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [{ lastText: "still sketching", hold: true }]);
        pi.script("reviewer", [{ lastText: "looked at it" }]);

        const chain = loop.submit("@dev1 sketch it");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);

        expect(await loop.interject("@reviewer take a look")).toBe(true);
        pi.release("dev1", "still sketching");
        await chain;

        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices.filter((t) => t.includes("reviewer") && t.includes("Got it"))).toHaveLength(1);
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true },
    );
  });

  test("a room fault blocks an immediate mid-wave dispatch (#134)", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [{ lastText: "still working", hold: true }]);
        pi.script("reviewer", [{ lastText: "should not start" }]);

        const chain = loop.submit("@dev1 start");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt" && c.agentId === "dev1"), 2000);
        loop.stopDispatching();
        expect(await loop.interject("@reviewer inspect")).toBe(true);
        pi.release("dev1", "still working");
        const result = await chain;

        expect(pi.calls.filter((c) => c.op === "prompt" && c.agentId === "reviewer")).toHaveLength(0);
        expect(result.status).toBe("halted");
      },
      { agents: [dev1, dev2, reviewer], leadless: true, interject: true },
    );
  });

  test("in a room without the key, the line is not interjected at all", async () => {
    await harness(async ({ loop }) => {
      expect(loop.interjecting()).toBe(false);
      // Nothing running, so there is nothing to join whether the key is set or not.
      expect(await loop.interject("anything")).toBe(false);
    }, { agents: devs, leadless: true });
  });
});

describe("the unattended ceiling (#101)", () => {
  const devs = [dev1, dev2];
  // A debate that keeps naming the other agent, so the room never runs out of work on its own. One
  // scripted turn each: the fake queues turns, so a spare one would be consumed by the next chain and
  // make the second half of a case assert against a reply it never intended.
  const debate = (pi: FakePiAgentClient): void => {
    pi.script("dev1", [{ lastText: "@dev2 what do you think" }]);
    pi.script("dev2", [{ lastText: "@dev1 I disagree" }]);
  };

  test("the ceiling wins over the hop cap when both are due, so no wrap-up turn is bought", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        debate(pi);

        const result = await loop.submit("@dev1 decide whether the cache ships");

        const kinds = (await msgs()).map((m) => m.kind);
        expect(kinds).not.toContain("hop_limit_reached");
        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices.some((t) => /turns since you last spoke/.test(t))).toBe(true);
        // No wrap-up: `hop_limit_reached` and its concluding turns are the other brake's signature.
        expect(pi.calls.some((c) => c.op === "prompt" && /max_hops/.test(JSON.stringify(c.payload)))).toBe(false);
        expect(result.ceiling).toBeDefined();
      },
      { agents: devs, leadless: true, maxHops: 2, unattendedTurns: 2 },
    );
  });

  test("a wave that does not fit is cut, so the count lands on the value rather than past it (#105)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        // One message naming both agents, with a ceiling of one turn: the wave is two, so one turn fits and
        // the other agent is never dispatched. Dispatching both would spend a turn the human did not budget.
        pi.script("dev1", [{ lastText: "@dev2 the ceiling is a budget, not a suggestion" }]);
        const result = await loop.submit("@dev1 @dev2 decide which of you is wrong");

        expect(result.ceiling).toBeDefined();
        expect(result.ceiling?.turns).toBe(1);
        const messages = await msgs();
        expect(messages.filter((m) => m.kind === "agent")).toHaveLength(1);
        // The dropped agent was never prompted. A reply count alone cannot show that: an implementation that
        // dispatched both and recorded one reply would pass it, so the calls themselves are the assertion.
        expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["dev1"]);
        // The number the notice carries is the number that was set: no overshoot, so the setting and the
        // report cannot disagree in front of the human.
        expect(messages.filter((m) => m.kind === "notice").map((m) => m.text)).toEqual([
          "1 turns since you last spoke (unattended_turns=1) — waiting for you",
        ]);
      },
      { agents: devs, leadless: true, unattendedTurns: 1 },
    );
  });

  test("a room without the key runs the same debate to max_hops, as today", async () => {
    await harness(
      async ({ loop, pi }) => {
        debate(pi);
        const result = await loop.submit("@dev1 go");
        expect(result.ceiling).toBeUndefined();
        expect(result.hopCount).toBe(2);
      },
      { agents: devs, leadless: true, maxHops: 2 },
    );
  });

  test("the human's next line resets the ceiling, so the room dispatches again", async () => {
    await harness(
      async ({ loop, pi }) => {
        debate(pi);
        const first = await loop.submit("@dev1 decide");
        expect(first.ceiling).toBeDefined();

        pi.script("dev1", [{ lastText: "got it" }]);
        const second = await loop.submit("@dev1 one more time");

        // Without the reset the second chain would stop before its first dispatch.
        expect(second.ceiling).toBeUndefined();
        expect(second.hopCount).toBe(1);
      },
      { agents: devs, leadless: true, maxHops: 2, unattendedTurns: 2 },
    );
  });

  test("a line that arrives through interject resets it, so the ceiling does not fire on the next wave", async () => {
    await harness(
      async ({ loop, pi }) => {
        // The ceiling is 2; the first turn runs, and the human speaks while dev2's turn is in flight.
        pi.script("dev1", [{ lastText: "@dev2 look" }]);
        pi.script("dev2", [{ lastText: "@dev1 more", hold: true }]);

        const chain = loop.submit("@dev1 decide");
        await waitUntil(() => pi.calls.filter((c) => c.op === "prompt").length >= 2, 2000);
        expect(await loop.interject("keep going, I am here")).toBe(true);
        pi.release("dev2", "@dev1 more");

        const result = await chain;

        // Two turns ran, then the line reset the count, so the wave after it dispatched instead of
        // stopping: the ceiling is asserted through the dispatch, not through a counter.
        expect(result.ceiling).toBeUndefined();
        expect(pi.calls.filter((c) => c.op === "prompt").length).toBeGreaterThan(2);
      },
      { agents: devs, leadless: true, interject: true, maxHops: 9, unattendedTurns: 2 },
    );
  });

  test("a pane line resets it too, because it reaches submit with its target pinned", async () => {
    await harness(
      async ({ loop, pi }) => {
        debate(pi);
        const first = await loop.submit("@dev1 decide");
        expect(first.ceiling).toBeDefined();

        pi.script("dev1", [{ lastText: "pane line handled" }]);
        const viaPane = await loop.submit("@dev1 look at this", "user", ["dev1"]);

        expect(viaPane.ceiling).toBeUndefined();
        expect(viaPane.hopCount).toBe(1);
      },
      { agents: devs, leadless: true, maxHops: 2, unattendedTurns: 2 },
    );
  });
});

// #119: a provider that cuts the stream is a transport event, not a report — the turn never got the
// chance to say anything, so the room asks once more before it treats the turn as silent. And a turn
// that stops moving had no rule at all: liveness notices named it and nothing acted on it.
describe("a turn the provider cut, and a turn that stops moving (#119)", () => {
  test("a turn the provider cut is retried once, and the retry's reply is what the chain sees", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [
        { errorMessage: "Upstream stream ended before terminal chunk" },
        { lastText: "Got it: assigned\n@dev1 tally the rows" },
      ]);
      pi.script("dev1", [{ lastText: "Got it: tallied\n28" }]);

      const result = await loop.submit("@lead go");

      expect(result.status).toBe("completed");
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "lead", "dev1"]);
      const leadMsg = (await msgs()).find((m) => m.kind === "agent" && m.from === "lead");
      expect(leadMsg?.text).toContain("tally the rows");
      // The retry's result is the record: no empty-turn notice for the turn the provider cut.
      expect((await msgs()).map((m) => m.text).some((t) => t.includes("the turn was empty"))).toBe(false);
    });
  });

  test("a turn the provider cuts twice is recorded as failed, exactly as an empty turn is today", async () => {
    await harness(async ({ loop, pi, msgs }) => {
      pi.script("lead", [
        { errorMessage: "503 Upstream model provider temporarily unavailable" },
        { errorMessage: "Upstream stream ended before terminal chunk" },
      ]);

      const result = await loop.submit("@lead go");

      // One retry, never a third attempt: a provider that cut twice is not asked a third time.
      expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead", "lead"]);
      expect(result.status).toBe("halted");
      const notices = (await msgs()).map((m) => m.text);
      expect(notices).toContain("no report from @lead: the turn was empty");
      expect(notices.some((t) => t.includes("Automatic routing has stopped"))).toBe(true);
    });
  });

  test("a turn that stops moving is ended by the stall bound instead of being waited out", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ hold: true }]);

        const started = Date.now();
        const result = await loop.submit("@lead go");

        expect(Date.now() - started).toBeLessThan(5000);
        expect(result.status).toBe("halted");
        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices.filter((t) => t.includes("stalled"))).toHaveLength(1);
        expect(notices.some((t) => t.includes("no report from @lead"))).toBe(true);
        // One turn, so the bound ended it rather than letting the room ask again.
        expect(pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId)).toEqual(["lead"]);
      },
      { stallMs: 200, nudgeCheckMs: 20, idleNudgeMs: 60_000, turnTimeoutMs: 60_000 },
    );
  }, 20_000);

  test("a turn that is slow with tool calls and no text is not ended by the stall bound", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("lead", [{ lastText: "Got it: tallied\n28 rows", hold: true }]);

        const chain = loop.submit("@lead go");
        await waitUntil(() => pi.calls.some((c) => c.op === "prompt"), 2000);
        // A tool in flight emits nothing while it runs: that is work, not a stall.
        pi.toolStarted("lead");
        await new Promise((resolve) => setTimeout(resolve, 500));
        pi.release("lead", "Got it: tallied\n28 rows");

        const result = await chain;
        expect(result.status).toBe("completed");
        const notices = (await msgs()).filter((m) => m.kind === "notice").map((m) => m.text);
        expect(notices.some((t) => t.includes("stalled"))).toBe(false);
      },
      { stallMs: 200, nudgeCheckMs: 20, idleNudgeMs: 60_000, turnTimeoutMs: 60_000 },
    );
  }, 20_000);
});

describe("an echo of an agent's own last reply does not dispatch again (D68)", () => {
  const pair = [dev1, dev2];

  test("an identical verdict answering a fresh design handoff still dispatches (#182)", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [
          { lastText: "@dev3 design one" },
          { lastText: "@dev3 revised design one" },
          { lastText: "landing" },
        ]);
        pi.script("dev3", [
          { lastText: "@dev1 design holds" },
          { lastText: "@dev1 design holds" },
        ]);

        const result = await loop.submit("@dev1 start");

        expect(result.status).toBe("completed");
        const prompted = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
        // The second `design holds` answers a fresh design, so it must reach dev1 rather than be called an echo.
        expect(prompted).toEqual(["dev1", "dev3", "dev1", "dev3", "dev1"]);
        const messages = await msgs();
        expect(messages.filter((m) => m.kind === "agent" && m.from === "dev3")).toHaveLength(2);
        expect(messages.some((m) => m.kind === "notice" && m.text.includes("repeated its previous reply"))).toBe(false);
      },
      { agents: [dev1, dev3], leadless: true },
    );
  });

  test("the same text repeated to the same incoming message in a ping-pong stops with one notice", async () => {
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [
          { lastText: "@dev2 check the parser" },
          { lastText: "@dev2 check the parser" },
        ]);
        pi.script("dev2", [
          { lastText: "@dev1 done" },
          { lastText: "@dev1 done" },
        ]);

        const result = await loop.submit("@dev1 start");

        expect(result.status).toBe("completed");
        const prompted = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
        // dev1, dev2, dev1, dev2 — dev2's second reply answers the same incoming text with the same words,
        // so D68 suppresses its mention and the ping-pong stops.
        expect(prompted).toEqual(["dev1", "dev2", "dev1", "dev2"]);
        const messages = await msgs();
        expect(messages.filter((m) => m.kind === "agent" && m.from === "dev1")).toHaveLength(2);
        expect(messages.filter((m) => m.kind === "agent" && m.from === "dev2")).toHaveLength(2);
        expect(messages.some((m) => m.kind === "notice" && m.text.includes("repeated its previous reply"))).toBe(true);
      },
      { agents: pair, leadless: true },
    );
  });

  test("a repeated reply to a re-merged wave is still an echo when timestamps differ (#182)", async () => {
    let tick = 0;
    const now = (): string => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
    await harness(
      async ({ loop, pi, msgs }) => {
        pi.script("dev1", [
          { lastText: "@dev2 check A" },
          { lastText: "@dev2 check A" },
        ]);
        pi.script("dev3", [
          { lastText: "@dev2 check A" },
          { lastText: "@dev2 check A" },
        ]);
        pi.script("dev2", [
          { lastText: "@dev1 @dev3 again" },
          { lastText: "@dev1 @dev3 again" },
        ]);

        const result = await loop.submit("@dev1 @dev3 go");

        expect(result.status).toBe("completed");
        const prompted = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
        // The merged wave's rendered text embeds fresh timestamps each time; the stable pre-merge key
        // still recognises dev2's repeated reply as an echo and stops the ping-pong.
        expect(prompted.filter((id) => id === "dev2")).toHaveLength(2);
        expect(prompted).toHaveLength(6);
        const messages = await msgs();
        expect(messages.some((m) => m.kind === "notice" && m.text.includes("repeated its previous reply"))).toBe(true);
      },
      { agents: [dev1, dev2, dev3], leadless: true, now },
    );
  });

  test("echoKey keeps distinct message multisets distinct when text contains separators (#182)", () => {
    const first = [
      { from: "a", text: "x\n\nb|y" },
      { from: "c", text: "z" },
    ];
    const second = [
      { from: "a", text: "x" },
      { from: "b", text: "y\n\nc|z" },
    ];
    expect(echoKey(first)).not.toBe(echoKey(second));
    expect(echoKey(first)).toBe(echoKey([...first].reverse()));
  });

  test("a different second reply still dispatches, and a repeat to a fresh message reaches dev1 too", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [
          { lastText: "@dev2 check the parser" },
          { lastText: "@dev2 check the lexer" },
          { lastText: "landed" },
        ]);
        pi.script("dev2", [{ lastText: "@dev1 done" }, { lastText: "@dev1 done" }]);

        await loop.submit("@dev1 start");

        const prompted = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
        // dev1's different second reply reaches dev2; dev2's repeat answers that fresh lexer message,
        // so it is not an echo and reaches dev1 for the final turn.
        expect(prompted).toEqual(["dev1", "dev2", "dev1", "dev2", "dev1"]);
      },
      { agents: pair, leadless: true },
    );
  });

  test("the same text in a new chain is a new answer, not an echo", async () => {
    await harness(
      async ({ loop, pi }) => {
        pi.script("dev1", [
          { lastText: "@dev2 look" },
          { lastText: "@dev2 look" },
        ]);
        pi.script("dev2", [
          { lastText: "noted" },
          { lastText: "noted" },
        ]);

        await loop.submit("@dev1 check readiness");
        await loop.submit("@dev1 check readiness");

        const prompted = pi.calls.filter((c) => c.op === "prompt").map((c) => c.agentId);
        // Both chains dispatch dev2; the guard is per chain, so a repeated answer to a new ask still goes out.
        expect(prompted).toEqual(["dev1", "dev2", "dev1", "dev2"]);
      },
      { agents: pair, leadless: true },
    );
  });
});
