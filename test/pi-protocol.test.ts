import { test, expect, describe } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealPiAgentClient } from "../src/real/pi-agent-client-real";
import { waitUntil } from "./helpers";
import type { AgentSpec } from "../src/config";
import type { AgentEvent } from "../src/seams/pi-agent-client";

/**
 * The real client's record mapping, driven by a stub that speaks pi's RPC framing.
 *
 * This proves the protocol half without a model: `tool_execution_start` in, `tool`
 * event out. Whether real `pi` emits that record is documented in the pi package
 * (`docs/json.md`, "Tool execution events"); whether a model chooses to call a tool
 * is a model question, not a client question.
 */
const STUB = `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (o: unknown): void => {
  process.stdout.write(JSON.stringify(o) + "\\n");
};
createInterface({ input: process.stdin }).on("line", (line: string) => {
  if (line.trim() === "") return;
  const cmd = JSON.parse(line) as { id?: string; type?: string };
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", success: true, data: {} });
    out({ type: "agent_start" });
    out({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } });
    out({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: {}, isError: false, durationMs: 1 });
    out({ type: "agent_settled" });
    return;
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", success: true, data: { text: "stub done" } });
    return;
  }
  if (cmd.id) out({ id: cmd.id, type: "response", success: true, data: {} });
});
`;

const dev1: AgentSpec = { id: "dev1", handle: "@dev1", role: "dev" };

describe("RealPiAgentClient (stub pi, protocol level)", () => {
  // #210: a prompt after the child has exited must reject before creating a settle or writing a command.
  test("a prompt after the child exits is rejected and writes no prompt command (#210)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-exited-"));
    const stub = join(dir, "fake-pi");
    const log = join(dir, "commands.jsonl");
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = ${JSON.stringify(log)};
createInterface({ input: process.stdin }).on("line", (line) => appendFileSync(log, line + "\\n"));
setTimeout(() => process.exit(0), 50);
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    let sawExit = false;
    try {
      await client.spawn(dev1, { cwd: dir });
      client.subscribe("dev1", (e) => {
        if (e.type === "error" && /exited unexpectedly/.test(e.error.message)) sawExit = true;
      });
      await waitUntil(() => sawExit, 2000);

      await expect(client.prompt("dev1", { message: "go" })).rejects.toThrow(/has exited/);
      const written = await readFile(log, "utf8").catch(() => "");
      expect(written).not.toContain('"type":"prompt"');
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 10_000);

  test("a tool_execution_start record becomes one tool event, and the turn still settles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-"));
    const stub = join(dir, "fake-pi");
    await writeFile(stub, STUB, "utf8");
    await chmod(stub, 0o755);

    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub });
    const tools: Array<{ name: string; args: unknown }> = [];
    try {
      await client.spawn(dev1, { cwd: dir });
      client.subscribe("dev1", (e) => {
        if (e.type === "tool") tools.push({ name: e.name, args: e.args });
      });

      await client.prompt("dev1", { message: "look at the files" });
      const settled = await client.waitForSettled("dev1", 5000);

      expect(tools).toEqual([{ name: "bash", args: { command: "ls" } }]);
      expect(settled.lastText).toBe("stub done");
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a guard reminder with no reply after it does not fall back to the session's stale text (#168)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-continuation-empty-"));
    const stub = join(dir, "fake-pi");
    const stale = "@dev2 stale blocking defect";
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "entry_appended", entry: { type: "custom_message", customType: "room-mention-reminder" } });
    out({ type: "agent_start" });
    out({ type: "agent_settled", aborted: false });
    return;
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: ${JSON.stringify(stale)} } });
    return;
  }
  if (cmd.id) out({ id: cmd.id, type: "response", success: true, data: {} });
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    try {
      await client.spawn({ id: "dev2", handle: "@dev2", role: "dev" }, { cwd: dir });
      await client.prompt("dev2", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev2", 10_000);
      expect(settled.lastText).toBeNull();
      expect(settled.lastText ?? "").not.toContain("@dev2");
    } finally {
      await client.shutdown("dev2").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a guard continuation with no reply keeps the addressed pre-reminder report (#184)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-continuation-keep-empty-"));
    const stub = join(dir, "fake-pi");
    const proposal = "@dev2 Ticket #184 design proposal";
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ${JSON.stringify(proposal)} } });
    out({ type: "entry_appended", entry: { type: "custom_message", customType: "room-mention-reminder" } });
    out({ type: "agent_start" });
    out({ type: "agent_settled", aborted: false });
    return;
  }
  if (cmd.id) out({ id: cmd.id, type: "response", success: true, data: {} });
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    try {
      await client.spawn({ id: "dev1", handle: "@dev1", role: "dev" }, { cwd: dir });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev1", 10_000);
      expect(settled.lastText).toBe(proposal);
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a handle-less continuation after an addressed pre-reminder keeps the addressed report (#184)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-continuation-keep-status-"));
    const stub = join(dir, "fake-pi");
    const proposal = "@dev2 Ticket #184 design proposal";
    const status = "Waiting on dev2's design verdict.";
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ${JSON.stringify(proposal)} } });
    out({ type: "entry_appended", entry: { type: "custom_message", customType: "room-mention-reminder" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ${JSON.stringify(status)} } });
    out({ type: "agent_settled", aborted: false });
    return;
  }
  if (cmd.id) out({ id: cmd.id, type: "response", success: true, data: {} });
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    try {
      await client.spawn({ id: "dev1", handle: "@dev1", role: "dev" }, { cwd: dir });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev1", 10_000);
      expect(settled.lastText).toBe(proposal);
      expect(settled.lastText ?? "").not.toContain(status);
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a later reminder boundary does not overwrite the first addressed pre-reminder report (#184)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-continuation-first-"));
    const stub = join(dir, "fake-pi");
    const proposal = "@dev2 Ticket #184 design proposal";
    const status = "Waiting on dev2's design verdict.";
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ${JSON.stringify(proposal)} } });
    out({ type: "entry_appended", entry: { type: "custom_message", customType: "room-mention-reminder" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ${JSON.stringify(status)} } });
    out({ type: "entry_appended", entry: { type: "custom_message", customType: "room-mention-reminder" } });
    out({ type: "agent_start" });
    out({ type: "agent_settled", aborted: false });
    return;
  }
  if (cmd.id) out({ id: cmd.id, type: "response", success: true, data: {} });
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    try {
      await client.spawn({ id: "dev1", handle: "@dev1", role: "dev" }, { cwd: dir });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev1", 10_000);
      expect(settled.lastText).toBe(proposal);
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a guard reminder continuation settles only the corrected reply (#168)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-continuation-"));
    const stub = join(dir, "fake-pi");
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "@dev2 stale blocking defect" } });
    out({ type: "message_start", message: { role: "custom", customType: "room-mention-reminder" } });
    out({ type: "message_end", message: { role: "custom", customType: "room-mention-reminder" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "@dev1 corrected blocking defect" } });
    out({ type: "agent_settled", aborted: false });
    return;
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: "@dev1 corrected blocking defect" } });
    return;
  }
  if (cmd.id) out({ id: cmd.id, type: "response", success: true, data: {} });
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    let continuations = 0;
    let settles = 0;
    try {
      await client.spawn({ id: "dev2", handle: "@dev2", role: "dev" }, { cwd: dir });
      client.subscribe("dev2", (e) => {
        if (e.type === "continuation") continuations += 1;
        if (e.type === "settled") settles += 1;
      });
      await client.prompt("dev2", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev2", 10_000);
      expect(continuations).toBe(1);
      expect(settles).toBe(1);
      expect(settled.lastText).toBe("@dev1 corrected blocking defect");
      expect(settled.lastText).not.toContain("@dev2");
      expect(settled.lastText).not.toContain("stale");
    } finally {
      await client.shutdown("dev2").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  /**
   * #168's first fix keyed on a `message_end` with `role: "custom"`, a record pi emits only for
   * `sendCustomMessage`. A custom message returned from `agent_before_settle` reaches the room as
   * `entry_appended` instead, so that reset was dead in every live room and each continuation kept the
   * discarded reply. This case replays a captured record sequence (`test/fixtures/pi-rpc/settle-custom.jsonl`,
   * recapture with the command in `scripts/capture-pi-rpc.ts`) rather than a shape written from memory.
   */
  test("a guard continuation recorded from real pi settles only the corrected reply (#168)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-recorded-"));
    const stub = join(dir, "fake-pi");
    const fixture = join(import.meta.dir, "fixtures", "pi-rpc", "settle-custom.jsonl");
    const corrected = "Nothing to act on. Send the task or question.";
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const records = readFileSync(${JSON.stringify(fixture)}, "utf8").trim().split("\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    for (const record of records) process.stdout.write(record + "\\n");
    return;
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: ${JSON.stringify(corrected)} } });
    return;
  }
  if (cmd.id) out({ id: cmd.id, type: "response", success: true, data: {} });
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    let continuations = 0;
    try {
      await client.spawn({ id: "dev2", handle: "@dev2", role: "dev" }, { cwd: dir });
      client.subscribe("dev2", (e) => {
        if (e.type === "continuation") continuations += 1;
      });
      await client.prompt("dev2", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev2", 10_000);
      expect(continuations).toBe(1);
      expect(settled.lastText).toBe(corrected);
      expect(settled.lastText ?? "").not.toContain("OK");
    } finally {
      await client.shutdown("dev2").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  // #211: aborting a turn whose `agent_settled` text fallback is still in flight must not let that old
  // answer clear the settle a later turn already installed.
  test("an old settle-text fallback does not clear the next turn's pending settle (#211)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-old-settle-"));
    const stub = join(dir, "fake-pi");
    const heldMarker = join(dir, "text-in-flight");
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const out = (o: unknown): void => { process.stdout.write(JSON.stringify(o) + "\\n"); };
let turns = 0;
let heldTextId: string | null = null;
createInterface({ input: process.stdin }).on("line", (line: string) => {
  if (line.trim() === "") return;
  const cmd = JSON.parse(line) as { id?: string; type?: string };
  const ok = (data: unknown = {}): void => { if (cmd.id) out({ id: cmd.id, type: "response", success: true, data }); };
  if (cmd.type === "prompt") {
    turns += 1;
    ok();
    if (turns === 1) {
      out({ type: "agent_start" });
      out({ type: "agent_settled", aborted: false });
      return;
    }
    // The first turn's text read was held: release it now that a new turn is live, then settle late.
    if (heldTextId !== null) { out({ id: heldTextId, type: "response", success: true, data: { text: "OLD" } }); heldTextId = null; }
    out({ type: "agent_start" });
    setTimeout(() => {
      out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "NEW" } });
      out({ type: "agent_settled", aborted: false });
    }, 100);
    return;
  }
  if (cmd.type === "get_last_assistant_text") {
    if (turns === 1 && heldTextId === null) {
      heldTextId = cmd.id ?? null;
      writeFileSync(${JSON.stringify(heldMarker)}, "held");
      return;
    }
    ok({ text: "NEW" });
    return;
  }
  ok();
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    try {
      await client.spawn(dev1, { cwd: dir });
      await client.prompt(dev1.id, { message: "first" });
      await waitUntil(() => existsSync(heldMarker), 2000, "the first turn's text read");
      await client.abortTurn(dev1.id);
      await client.prompt(dev1.id, { message: "second" });
      const settled = await client.waitForSettled(dev1.id, 2_000);
      expect(settled.lastText).toBe("NEW");
    } finally {
      await client.shutdown(dev1.id).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

/**
 * A child's stderr belongs to the agent, not to the room (#50). The room's terminal is
 * the conversation; pi's runtime warnings go to that agent's own file, and reach the
 * terminal only when the operator asks for them.
 */
const NOISY_STUB = `#!/usr/bin/env bun
process.stderr.write("Warning: something the model process wants to say\\n");
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", () => {});
`;

describe("RealPiAgentClient lifecycle trace", () => {
  test("a spawn and the child's exit are traced with pid, code and signal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-trace-"));
    const stub = join(dir, "fake-pi");
    await writeFile(stub, STUB, "utf8");
    await chmod(stub, 0o755);

    const lines: string[] = [];
    const client = new RealPiAgentClient({
      roomDir: dir,
      piBin: stub,
      stderr: { write: () => {} },
      debug: (message) => lines.push(message),
    });
    try {
      await client.spawn(dev1, { cwd: dir });
      await client.shutdown("dev1");
      await waitUntil(() => lines.some((line) => line.startsWith("child exit")), 5000);

      expect(lines.filter((line) => line.startsWith("child spawn"))).toHaveLength(1);
      expect(lines.find((line) => line.startsWith("child exit"))).toMatch(/^child exit dev1 code=0 signal=null$/);
      // the exit is traced after the spawn, never before it
      expect(lines.findIndex((line) => line.startsWith("child spawn"))).toBeLessThan(
        lines.findIndex((line) => line.startsWith("child exit")),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("RealPiAgentClient child stderr", () => {
  async function withStub(
    env: string | undefined,
    fn: (h: { dir: string; client: RealPiAgentClient; said: string[] }) => Promise<void>,
  ): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "ah-stderr-"));
    const stub = join(dir, "fake-pi");
    await writeFile(stub, NOISY_STUB, "utf8");
    await chmod(stub, 0o755);
    const said: string[] = [];
    const client = new RealPiAgentClient({
      roomDir: dir,
      piBin: stub,
      stderr: { write: (s: string) => said.push(s) },
    });
    const previous = process.env.PI_STDERR;
    if (env === undefined) delete process.env.PI_STDERR;
    else process.env.PI_STDERR = env;
    try {
      await client.spawn(dev1, { cwd: dir });
      const log = join(dir, "agents", "dev1", "stderr.log");
      await waitUntil(() => said.length > 0 || Bun.file(log).size > 0, 5000);
      await fn({ dir, client, said });
    } finally {
      if (previous === undefined) delete process.env.PI_STDERR;
      else process.env.PI_STDERR = previous;
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }

  test("a warning goes to the agent's own file and not to the room's terminal", async () => {
    await withStub(undefined, async ({ dir, said }) => {
      expect(said).toEqual([]);
      const log = await readFile(join(dir, "agents", "dev1", "stderr.log"), "utf8");
      expect(log).toContain("Warning: something the model process wants to say");
    });
  }, 20_000);

  test("PI_STDERR=1 passes it through, prefixed with the agent", async () => {
    await withStub("1", async ({ said }) => {
      expect(said.join("")).toContain("[pi:dev1] Warning: something the model process wants to say");
    });
  }, 20_000);
});

describe("RealPiAgentClient child environment", () => {
  test("a room child cannot reach the live adapters, whatever the coordinator's own env says", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-child-env-"));
    const dump = join(dir, "child-env.txt");
    const stub = join(dir, "fake-pi");
    // dump the environment this child was actually given, then linger so the spawn settles
    await writeFile(stub, `#!/bin/sh\nenv > '${dump}'\nexec cat\n`, "utf8");
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    const saved = { integration: process.env.PI_TEST_INTEGRATION, herdr: process.env.HERDR_ENV };
    process.env.PI_TEST_INTEGRATION = "1";
    process.env.HERDR_ENV = "1";
    try {
      await client.spawn(dev1, { cwd: dir });
      await waitUntil(() => Bun.file(dump).size > 0, 5000);
      const env = await Bun.file(dump).text();
      // the live adapter tests open real panes; a room's agent must never reach them
      expect(env).toContain("PI_TEST_INTEGRATION=0");
      // #141: the room's own switch does not pass through. `HERDR_ENV` is read by this repo and never by
      // `pi`, so a child holding `1` could be taken as licence to open panes from inside an agent.
      expect(env).not.toContain("HERDR_ENV=");
      // #104: a scoped config of its own, and that config carries no extensions — operator extensions are
      // settings-configured, so `--no-extensions` alone left one of them refusing a room agent's tool call.
      const scoped = /PI_CODING_AGENT_DIR=(.*)/.exec(env)?.[1]?.trim();
      expect(scoped).toBeDefined();
      const settings = JSON.parse(await Bun.file(join(scoped!, "settings.json")).text()) as Record<string, unknown>;
      expect(settings.extensions).toBeUndefined();
      expect(settings.packages).toBeUndefined();
    } finally {
      if (saved.integration === undefined) delete process.env.PI_TEST_INTEGRATION;
      else process.env.PI_TEST_INTEGRATION = saved.integration;
      if (saved.herdr === undefined) delete process.env.HERDR_ENV;
      else process.env.HERDR_ENV = saved.herdr;
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("RealPiAgentClient settled text", () => {
  test("the turn's own text is what settles, not the last message the provider reports", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-turn-text-"));
    const stub = join(dir, "fake-pi");
    // A multi-message turn: the acknowledgement streams first, the provider's "last assistant
    // text" is only the final message. The record must be the turn (#64).
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (v) => console.log(JSON.stringify(v));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Got it: check the footer\\n" } });
    out({ type: "agent_settled", aborted: false });
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: "only the last message" } });
  }
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    try {
      await client.spawn(dev1, { cwd: dir });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev1", 10_000);
      expect(settled.lastText).toContain("Got it: check the footer");
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("every message of a turn is the settle, not only the last one (§T11)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-turn-multi-"));
    const stub = join(dir, "fake-pi");
    // pi emits `agent_start` per assistant message, and a real turn wrote an acknowledgement in
    // one message and `go` in the next: the room saw only `go` and called the ack missing.
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (v) => console.log(JSON.stringify(v));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Got it: verify the tally" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "go" } });
    out({ type: "agent_settled", aborted: false });
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: "go" } });
  }
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    const streamed: string[] = [];
    try {
      await client.spawn(dev1, { cwd: dir });
      // After spawn: registering the agent resets its listener list.
      client.subscribe("dev1", (e) => {
        if (e.type === "stream") streamed.push(e.delta);
      });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev1", 10_000);
      // Both messages, each on its own line, in the order they were written.
      expect(settled.lastText).toBe("Got it: verify the tally\ngo");
      // And the room is not fed a run-on: the message boundary is a newline, because the model
      // wrote no trailing one and the live run showed `…their files.go`.
      expect(streamed.join("")).toBe("Got it: verify the tally\ngo");
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a tool's own duration reaches the room, so a pause is attributable (§76)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-tool-end-"));
    const stub = join(dir, "fake-pi");
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (v) => console.log(JSON.stringify(v));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } });
    out({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false, durationMs: 1234 });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "done" } });
    out({ type: "agent_settled", aborted: false });
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: "done" } });
  }
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    const ends: Array<Extract<AgentEvent, { type: "tool_end" }>> = [];
    try {
      await client.spawn(dev1, { cwd: dir });
      client.subscribe("dev1", (e) => {
        if (e.type === "tool_end") ends.push(e);
      });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      await client.waitForSettled("dev1", 10_000);
      // The seam now hands over what the harness sent: the verdict and the call id cross too (#81).
      expect(ends).toEqual([{ type: "tool_end", name: "bash", isError: false, toolCallId: "c1", durationMs: 1234 }]);
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a refused tool call reaches the room with its verdict and its reason (#81)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-refused-"));
    const stub = join(dir, "fake-pi");
    // The shape the shipped bundle emits from `failToolCallsFromTruncatedMessage`: the tool never ran,
    // so there is no duration, the verdict is `isError: true`, and the reason is the result text.
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (v) => console.log(JSON.stringify(v));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "tool_execution_start", toolCallId: "c9", toolName: "write", args: { path: "a.ts" } });
    out({ type: "tool_execution_end", toolCallId: "c9", toolName: "write", isError: true, result: { content: [{ type: "text", text: "Tool call \\"write\\" was not executed: the response hit the output token limit" }], details: {} } });
    out({ type: "agent_settled", aborted: false });
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: "gave up" } });
  }
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    const ends: unknown[] = [];
    try {
      await client.spawn(dev1, { cwd: dir });
      client.subscribe("dev1", (e) => {
        if (e.type === "tool_end") ends.push(e);
      });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      await client.waitForSettled("dev1", 10_000);
      expect(ends).toEqual([
        {
          type: "tool_end",
          name: "write",
          isError: true,
          toolCallId: "c9",
          result: 'Tool call "write" was not executed: the response hit the output token limit',
        },
      ]);
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a tool end with no duration is distinguishable from one that took no measurable time (#81)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-neverran-"));
    const stub = join(dir, "fake-pi");
    // Two ends, same tool: one ran and took 0ms, one did not run at all. The harness documents the
    // missing field as "the tool did not run", so the seam must not coalesce them into 0.
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (v) => console.log(JSON.stringify(v));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false, durationMs: 0 });
    out({ type: "tool_execution_end", toolCallId: "c2", toolName: "bash", isError: false });
    out({ type: "agent_settled", aborted: false });
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: "done" } });
  }
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    const ends: Array<Extract<AgentEvent, { type: "tool_end" }>> = [];
    try {
      await client.spawn(dev1, { cwd: dir });
      client.subscribe("dev1", (e) => {
        if (e.type === "tool_end") ends.push(e);
      });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      await client.waitForSettled("dev1", 10_000);
      expect(ends[0]).toEqual({ type: "tool_end", name: "bash", isError: false, toolCallId: "c1", durationMs: 0 });
      expect(ends[1]!.durationMs).toBeUndefined();
      expect("durationMs" in ends[1]!).toBe(false);
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a turn the provider cut off keeps its own stop reason in the settle (#81)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-stopreason-"));
    const stub = join(dir, "fake-pi");
    // `message_end` is the record that carries the verdict; it used to be dropped entirely, so a
    // `length` cut and a clean `stop` produced the same settle. Nothing prints it yet (#82).
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (v) => console.log(JSON.stringify(v));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "half a sen" } });
    out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "half a sen" }], stopReason: "length" } });
    out({ type: "agent_settled", aborted: false });
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: "half a sen" } });
  }
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    try {
      await client.spawn(dev1, { cwd: dir });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev1", 10_000);
      expect(settled.lastText).toBe("half a sen");
      expect(settled.stopReason).toBe("length");
      expect(settled.aborted).toBe(false);
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a recovered provider error does not leave the turn marked failed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-stub-recovered-error-"));
    const stub = join(dir, "fake-pi");
    // pi retries a provider error inside the same turn and removes the failed message with
    // `context_edit`; the later successful message is the turn's verdict, not the earlier error.
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (v) => console.log(JSON.stringify(v));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Connection error.: write EPIPE" } });
    out({ type: "context_edit", targetId: "failed", replacement: null });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "@dev2 the proposal reaches the room" } });
    out({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    out({ type: "agent_settled", aborted: false });
  }
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    try {
      await client.spawn(dev1, { cwd: dir });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev1", 10_000);
      expect(settled.lastText).toBe("@dev2 the proposal reaches the room");
      expect(settled.stopReason).toBe("stop");
      expect(settled.errorMessage).toBeUndefined();
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a text_end carrying only the last message does not discard the earlier one (§T11)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-turn-end2-"));
    const stub = join(dir, "fake-pi");
    // The live shape: deltas stream the acknowledgement and the report glued together, then a
    // single text_end restates the report alone. Replacing the buffer lost the acknowledgement,
    // so the room published "answered without Got it" for a message that began with it.
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (v) => console.log(JSON.stringify(v));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Got it: tally the docs." } });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "@lead 28 rows written." } });
    out({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "@lead 28 rows written." } });
    out({ type: "agent_settled", aborted: false });
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: "@lead 28 rows written." } });
  }
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    const streamed: string[] = [];
    const boundaries: string[] = [];
    try {
      await client.spawn(dev1, { cwd: dir });
      client.subscribe("dev1", (e) => {
        if (e.type === "stream") streamed.push(e.delta);
        if (e.type === "message_end") boundaries.push(e.text);
      });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev1", 10_000);

      // The record — what the ack check, DONE detection and messages.jsonl all read — keeps both
      // messages on their own lines.
      expect(settled.lastText).toBe("Got it: tally the docs.\n@lead 28 rows written.");
      // The deltas themselves arrive glued; the room is told where the second message starts so it
      // can split the line it is still holding (#73).
      expect(streamed.join("")).toBe("Got it: tally the docs.@lead 28 rows written.");
      expect(boundaries).toEqual(["@lead 28 rows written."]);
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a text_end that repeats a streamed message does not duplicate it (§T11)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-turn-end-"));
    const stub = join(dir, "fake-pi");
    // Some providers stream deltas and then restate the message with text_end; the restatement
    // completes the current message, it does not add a second copy.
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (v) => console.log(JSON.stringify(v));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Got it: a" } });
    out({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "Got it: a" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "done" } });
    out({ type: "agent_settled", aborted: false });
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: "done" } });
  }
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    try {
      await client.spawn(dev1, { cwd: dir });
      await client.prompt("dev1", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev1", 10_000);
      expect(settled.lastText).toBe("Got it: a\ndone");
    } finally {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

/** A stub whose one turn streams a sentence, so a listener can be watched across the spawn. */
const STREAM_STUB = `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (o: unknown): void => { process.stdout.write(JSON.stringify(o) + "\\n"); };
createInterface({ input: process.stdin }).on("line", (line: string) => {
  if (line.trim() === "") return;
  const cmd = JSON.parse(line) as { id?: string; type?: string };
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", success: true, data: {} });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello from " } });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "the stub" } });
    out({ type: "agent_settled" });
    return;
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", success: true, data: { text: "hello from the stub" } });
    return;
  }
  if (cmd.id) out({ id: cmd.id, type: "response", success: true, data: {} });
});
`;

describe("RealPiAgentClient (stub pi, the room's subscription order)", () => {
  // The room builds TurnLoop — which subscribes — before bootRoom spawns (#T13). A spawn that
  // clears its agent's listeners therefore silences the room's own copy of the stream, and D20's
  // "hand on what it wrote" can never fire. The fake client never reset, so no test saw it.
  test("a listener registered before spawn still receives the stream", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-order-"));
    const stub = join(dir, "fake-pi");
    await writeFile(stub, STREAM_STUB, "utf8");
    await chmod(stub, 0o755);

    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub });
    const deltas: string[] = [];
    client.subscribe("dev1", (e) => {
      if (e.type === "stream") deltas.push(e.delta);
    });

    try {
      await client.spawn(dev1, { cwd: dir });
      await client.prompt("dev1", { message: "say something" });
      const settled = await client.waitForSettled("dev1", 5000);
      expect(settled.lastText).toBe("hello from the stub");
      expect(deltas.join("")).toBe("hello from the stub");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
