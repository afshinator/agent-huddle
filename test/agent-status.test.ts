import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSpec, LoadedConfig } from "../src/config";
import { Coordinator } from "../src/coordinator";
import { FakePiAgentClient } from "../src/seams/pi-agent-client";
import { RoomStore } from "../src/store";
import { NoopTelemetry } from "../src/telemetry";
import { waitUntil } from "./helpers";

const lead: AgentSpec = { id: "lead", handle: "@lead", role: "lead" };
const dev1: AgentSpec = { id: "dev1", handle: "@dev1", role: "dev" };
const dev2: AgentSpec = { id: "dev2", handle: "@dev2", role: "dev" };

async function room(
  fn: (r: { c: Coordinator; pi: FakePiAgentClient; status: () => Promise<Record<string, string>> }) => Promise<void>,
  opts: { interject?: boolean; agents?: AgentSpec[]; turnTimeoutMs?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "ah-status-"));
  const agents = opts.agents ?? [dev1];
  const allAgents = [lead, ...agents];
  const config = {
    config: {
      name: "r",
      room_dir: dir,
      max_hops: 9,
      turn_timeout_ms: opts.turnTimeoutMs ?? 5_000,
      ack_scope: "off",
      dispatch_scope: "anyone",
      launch_guard: "off",
      lead,
      agents,
      ...(opts.interject === true ? { interject: true } : {}),
    },
    sourcePath: join(dir, "room.yaml"),
    allAgents,
    agentById: new Map(allAgents.map((a) => [a.id, a])),
  } as LoadedConfig;
  const store = new RoomStore(dir);
  const pi = new FakePiAgentClient();
  const c = new Coordinator({ config, store, pi, telemetry: new NoopTelemetry(), color: false, cwd: dir, stdout: { write() {} }, stderr: { write() {} } });
  const status = async () => Object.fromEntries(Object.values((await store.readState())!.agents).map((a) => [a.id, a.status]));
  try {
    await c.boot();
    await fn({ c, pi, status });
  } finally {
    await c.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}

test("only the dispatched agent is busy on disk while its turn runs", async () => {
  await room(async ({ c, pi, status }) => {
    pi.script("lead", [{ hold: true }]);
    const run = c.submit("@lead go");
    await waitUntil(() => pi.calls.some((x) => x.op === "waitForSettled"), 2_000);
    const during = await status();
    pi.release("lead", "DONE");
    await run;
    expect(during).toEqual({ lead: "busy", dev1: "idle" });
  });
});

test("an errored agent stays error through a chain that never dispatched it, and recovers on its own settle", async () => {
  await room(async ({ c, pi, status }) => {
    pi.script("dev1", [{ error: new Error("pi process for dev1 exited unexpectedly") }]);
    await c.submit("@dev1 go");
    for (let i = 0; i < 200 && (await status()).dev1 !== "error"; i += 1) await Bun.sleep(10);
    expect((await status()).dev1).toBe("error");
    pi.script("lead", [{ lastText: "DONE" }]);
    await c.submit("@lead go");
    expect(await status()).toEqual({ lead: "idle", dev1: "error" });
    pi.script("dev1", [{ lastText: "back" }]);
    await c.submit("@dev1 go");
    expect((await status()).dev1).toBe("idle");
  });
});

test("an agent dispatched by an interjected line is busy while the wave's agent is still busy", async () => {
  await room(
    async ({ c, pi, status }) => {
      pi.script("lead", [{ hold: true }]);
      pi.script("dev1", [{ hold: true }]);
      const run = c.submit("@lead go");
      await waitUntil(() => pi.calls.some((x) => x.op === "prompt" && x.agentId === "lead"), 2_000);
      expect(await c.interject("@dev1 check the rows")).toBe(true);
      await waitUntil(() => pi.calls.some((x) => x.op === "prompt" && x.agentId === "dev1"), 2_000);
      expect(await status()).toEqual({ lead: "busy", dev1: "busy", dev2: "idle" });
      pi.release("dev1", "checked");
      pi.release("lead", "DONE");
      await run;
      expect(await status()).toEqual({ lead: "idle", dev1: "idle", dev2: "idle" });
    },
    { interject: true, agents: [dev1, dev2] },
  );
});

test("an agent whose turn times out is busy during the turn and idle after the chain", async () => {
  await room(
    async ({ c, pi, status }) => {
      pi.script("lead", [{ hold: true }, { hold: true }]);
      const run = c.submit("@lead go");
      await waitUntil(() => pi.calls.some((x) => x.op === "prompt" && x.agentId === "lead"), 2_000);
      expect(await status()).toEqual({ lead: "busy", dev1: "idle", dev2: "idle" });
      await run;
      expect(await status()).toEqual({ lead: "idle", dev1: "idle", dev2: "idle" });
    },
    { turnTimeoutMs: 80, agents: [dev1, dev2] },
  );
});
