import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { reviewRun } from "../src/room-review";

const probes = join(import.meta.dir, "..", "probes");

function fixture(): string {
  mkdirSync(probes, { recursive: true });
  return mkdtempSync(join(probes, "room-review-test-"));
}

function write(root: string, path: string, content: string): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

describe("room review", () => {
  test("prints each section from its authoritative source and delegates spend", () => {
    const root = fixture();
    try {
      write(
        root,
        "messages.jsonl",
        [
          JSON.stringify({ ts: "2026-12-21T04:48:34.000Z", kind: "user", text: " @all work the open tickets" }),
          JSON.stringify({ ts: "2026-12-21T04:50:00.000Z", kind: "agent", from: "dev1", text: "done" }),
          JSON.stringify({ ts: "2026-12-21T05:27:45.000Z", kind: "notice", text: "agent dev1 ended" }),
        ].join("\n"),
      );
      write(
        root,
        "agents/dev1/sessions/s1.jsonl",
        [
          JSON.stringify({ type: "custom_message", customType: "room-mention-reminder", timestamp: "2026-12-21T04:50:01.000Z" }),
          JSON.stringify({ type: "custom_message", customType: "room-mention-reminder", timestamp: "2026-12-21T04:51:01.000Z" }),
        ].join("\n"),
      );
      write(
        root,
        "agents/dev1/log.jsonl",
        [
          JSON.stringify({ ts: "2026-12-21T04:50:00.000Z", event: "turn_start" }),
          JSON.stringify({ ts: "2026-12-21T04:50:01.000Z", event: "stats", text: JSON.stringify({ tokens: 100, cost: 0.25 }) }),
          JSON.stringify({ ts: "2026-12-21T04:50:02.000Z", event: "settled" }),
        ].join("\n"),
      );
      write(
        root,
        "room.log",
        [
          "05:27:45 [room] · agent dev1: turn ended on a provider error: Connection error.: write EPIPE",
          "19:13:24 [room] · @dev2 repeated its previous reply — its mentions were not dispatched",
        ].join("\n"),
      );
      write(
        root,
        "telemetry.jsonl",
        [
          JSON.stringify({
            kind: "log",
            level: "error",
            attributes: { agentId: "dev1", error: "Operator tool rule: use the read tool for file contents; refused" },
          }),
          JSON.stringify({ kind: "log", level: "error", attributes: { agentId: "dev2", error: "Bash is closed for the rest of this turn: repeated" } }),
        ].join("\n"),
      );
      write(root, "summary.json", JSON.stringify([{ agentId: "dev1", handle: "@dev1", tokens: 100, cost: 0.25 }]));
      const output = reviewRun(root);
      expect(output).toContain('messages (from messages.jsonl): {"user":1,"agent":1,"notice":1}');
      expect(output).toContain("user lines 1");
      expect(output).toContain('reminders (from agents/*/sessions): {"dev1":2}');
      expect(output).toContain('doubled replies (from room.log): {"dev1":0,"dev2":1}');
      expect(output).toContain("provider errors (from room.log): 1");
      expect(output).toContain('guard refusals (from telemetry.jsonl): {"dev1":1,"dev2":1}');
      expect(output).toContain("spend (from src/timings.ts):");
      expect(output).toContain("100 tokens");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("maps room.log handles to agent ids from summary.json", () => {
    const root = fixture();
    try {
      write(root, "agents/agent-2/sessions/s1.jsonl", "");
      write(root, "summary.json", JSON.stringify([{ agentId: "agent-2", handle: "@dev2" }]));
      write(root, "room.log", "19:13:24 [room] · @dev2 repeated its previous reply — its mentions were not dispatched");
      const output = reviewRun(root);
      const doubled = output.split("\n").find((line) => line.startsWith("doubled replies"));
      expect(doubled).toBe('doubled replies (from room.log): {"agent-2":1}');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps session agent ids when summary.json is partial", () => {
    const root = fixture();
    try {
      write(root, "agents/agent-2/sessions/s1.jsonl", "");
      write(root, "agents/dev1/sessions/s1.jsonl", "");
      write(root, "summary.json", JSON.stringify([{ agentId: "dev1", handle: "@dev1" }]));
      write(root, "room.log", "19:13:24 [room] · @dev2 repeated its previous reply — its mentions were not dispatched");
      const doubled = reviewRun(root)
        .split("\n")
        .find((line) => line.startsWith("doubled replies"));
      expect(doubled).toBe('doubled replies (from room.log): {"agent-2":1,"dev1":0}');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("maps handles from run.resolved.yaml when the id has no numeric suffix", () => {
    const root = fixture();
    try {
      write(root, "agents/worker-x/sessions/s1.jsonl", "");
      write(root, "run.resolved.yaml", 'agents:\n  - id: worker-x\n    handle: "@dev2"\n');
      write(root, "room.log", "19:13:24 [room] · @dev2 repeated its previous reply — its mentions were not dispatched");
      const doubled = reviewRun(root)
        .split("\n")
        .find((line) => line.startsWith("doubled replies"));
      expect(doubled).toBe('doubled replies (from room.log): {"worker-x":1}');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls back to messages.jsonl for provider errors and skips missing sources", () => {
    const root = fixture();
    try {
      write(
        root,
        "messages.jsonl",
        [
          JSON.stringify({ ts: "2026-12-04T01:00:00.000Z", kind: "notice", text: "agent dev1: turn ended on a provider error: boom" }),
          JSON.stringify({ ts: "2026-12-04T01:00:01.000Z", kind: "agent", from: "dev2", text: "review: provider errors 0" }),
        ].join("\n"),
      );
      const output = reviewRun(root);
      expect(output).toContain("provider errors (from messages.jsonl): 1");
      expect(output).toContain("reminders: skipped");
      expect(output).toContain("doubled replies: skipped (room.log not found)");
      expect(output).toContain("guard refusals: skipped");
      expect(output).toContain("spend: skipped");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("counts the real provider-error notice, not prose quoting the phrase (#200)", () => {
    const root = fixture();
    const proseOnly = fixture();
    try {
      write(
        root,
        "room.log",
        [
          "05:27:45 [room] · agent dev1: turn ended on a provider error: Connection error.: write EPIPE",
          "12:00:00 [room] · agent dev2: review: provider errors 0/doubled replies/reminders",
        ].join("\n"),
      );
      expect(reviewRun(root)).toContain("provider errors (from room.log): 1");

      write(proseOnly, "room.log", "12:00:00 [room] · agent dev2: review: provider errors 0/doubled replies/reminders");
      expect(reviewRun(proseOnly)).toContain("provider errors (from room.log): 0");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(proseOnly, { recursive: true, force: true });
    }
  });
});
