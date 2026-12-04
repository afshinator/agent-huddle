import { test, expect, describe } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRoom } from "../src/startup";
import { TurnLoop } from "../src/turn-loop";
import { RoomStore } from "../src/store";
import { NoopTelemetry } from "../src/telemetry";
import { FakePiAgentClient } from "../src/seams/pi-agent-client";
import type { AgentSpec, LoadedConfig } from "../src/config";

const lead: AgentSpec = { id: "lead", handle: "@lead", role: "lead" };
const dev1: AgentSpec = { id: "dev1", handle: "@dev1", role: "dev" };

function makeConfig(opts?: { task?: string; leadless?: boolean }): LoadedConfig {
  const roster = opts?.leadless === true ? [dev1] : [lead, dev1];
  return {
    config: {
      name: "room",
      room_dir: "/r",
      ...(opts?.task !== undefined ? { task: opts.task } : {}),
      max_hops: 12,
      turn_timeout_ms: 300_000,
      ack_scope: "lead",
      dispatch_scope: "anyone",
      ...(opts?.leadless === true ? {} : { lead }),
      agents: [dev1],
    },
    sourcePath: "/r/team.yaml",
    allAgents: roster,
    agentById: new Map(roster.map((a) => [a.id, a])),
  };
}

async function harness(
  fn: (h: { loop: TurnLoop; store: RoomStore; pi: FakePiAgentClient }) => Promise<void>,
  overrides?: { task?: string; leadless?: boolean },
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ah-start-"));
  try {
    const config = makeConfig({ task: "build the thing", ...overrides });
    const store = new RoomStore(dir);
    const pi = new FakePiAgentClient();
    const loop = new TurnLoop({ config, store, pi, telemetry: new NoopTelemetry() });
    for (const a of config.allAgents) await pi.spawn(a, { cwd: dir });
    await fn({ loop, store, pi });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("startRoom", () => {
  test("task present → posts startup_task and dispatches the lead first", async () => {
    await harness(async ({ loop, store, pi }) => {
      pi.script("lead", [{ lastText: "done\nDONE" }]);
      const result = await startRoom(makeConfig({ task: "build the thing" }), loop);

      expect(result).not.toBeNull();
      expect(result!.status).toBe("completed");

      const msgs = (await store.readMessages()).messages;
      expect(msgs[0].kind).toBe("startup_task");
      expect(msgs[0].from).toBe("room");
      expect(msgs[0].text).toBe("build the thing");

      const firstPrompt = pi.calls.find((c) => c.op === "prompt");
      expect(firstPrompt!.agentId).toBe("lead");
    });
  });

  test("task absent → idle: null result, no messages, no dispatch", async () => {
    await harness(async ({ loop, store, pi }) => {
      const result = await startRoom(makeConfig(), loop);
      expect(result).toBeNull();
      expect((await store.readMessages()).messages).toEqual([]);
      expect(pi.calls.filter((c) => c.op === "prompt")).toEqual([]);
      expect(pi.calls.filter((c) => c.op === "pushContext")).toEqual([]);
    });
  });

  test("a room with no lead boots idle, because a boot directive has nobody to address (#98)", async () => {
    // `task:` without a lead is refused at load, so the only boot a leadless room can have is the
    // idle one: nothing dispatched, no context pushed, nothing written.
    await harness(
      async ({ loop, store, pi }) => {
        expect(await startRoom(makeConfig({ leadless: true }), loop)).toBeNull();
        expect((await store.readMessages()).messages).toEqual([]);
        expect(pi.calls.filter((c) => c.op === "prompt" || c.op === "pushContext")).toEqual([]);
      },
      { task: undefined, leadless: true },
    );
  });
});
