import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSpec, LoadedConfig } from "../src/config";
import { RealPiAgentClient } from "../src/real/pi-agent-client-real";
import { RoomStore } from "../src/store";
import { NoopTelemetry } from "../src/telemetry";
import { TurnLoop } from "../src/turn-loop";

// Models what pi 1.5.2 and 1.12.0 do: a prompt sent during a run is queued behind it, and `abort` answers
// only after the aborted run has emitted `agent_settled`.
const STUB = `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const RETURNS_LATE = false;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const queue = [];
let running = false;
const finish = (text) => {
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  queue.shift();
  running = false;
  if (queue.length > 0) next(); else out({ type: "agent_settled", aborted: false });
};
const next = () => {
  running = true;
  out({ type: "agent_start" });
  if (!queue[0].includes("first")) finish("NEW");
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  const ok = (data = {}) => out({ id: cmd.id, type: "response", success: true, data });
  if (cmd.type === "prompt") {
    ok();
    queue.push(cmd.message);
    if (!running) next();
    else if (RETURNS_LATE) finish("OLD"); // the stalled answer arrives once a new prompt is waiting
    return;
  }
  if (cmd.type === "abort") {
    if (running) { running = false; queue.length = 0; out({ type: "agent_settled", aborted: true }); }
    ok();
    return;
  }
  ok({ text: null });
});
`;

test.each([["returns late", true], ["never returns", false]])(
  "a stalled turn that %s does not reach the agent's next turn",
  async (_name, returnsLate) => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stall-"));
    const piBin = join(dir, "pi");
    await writeFile(piBin, STUB.replace("RETURNS_LATE = false", `RETURNS_LATE = ${returnsLate}`), "utf8");
    await chmod(piBin, 0o755);
    const dev1: AgentSpec = { id: "dev1", handle: "@dev1", role: "dev" };
    const config = {
      config: { name: "r", room_dir: dir, max_hops: 9, turn_timeout_ms: 60_000, ack_scope: "off", dispatch_scope: "anyone", agents: [dev1] },
      sourcePath: join(dir, "room.yaml"), allAgents: [dev1], agentById: new Map([["dev1", dev1]]),
    } as LoadedConfig;
    const pi = new RealPiAgentClient({ roomDir: dir, piBin, operatorAgentDir: dir });
    const store = new RoomStore(dir);
    const loop = new TurnLoop({ config, store, pi, telemetry: new NoopTelemetry(), stallMs: 300, nudgeCheckMs: 20, idleNudgeMs: 99_999 });
    try {
      await pi.spawn(dev1, { cwd: dir });
      expect((await loop.submit("@dev1 first")).status).toBe("halted");
      const second = await loop.submit("@dev1 second");
      const replies = (await store.readMessages()).messages.filter((m) => m.kind === "agent").map((m) => m.text);
      expect(replies).toEqual(["", "NEW"]);
      expect(second.status).toBe("completed");
    } finally {
      await pi.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
  10_000,
);
