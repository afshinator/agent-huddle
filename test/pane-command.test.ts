import { test, expect, describe } from "bun:test";
import { paneScript, inputScript } from "../src/pane-command";

describe("paneCommand", () => {
  test("a writable pane runs the tail and a reader for typed lines", () => {
    const script = paneScript({ stream: "/r/agents/dev1/output.log", inbox: "/r/agents/dev1/inbox" });

    // The tail is backgrounded and the reader runs in the foreground: a background
    // job's stdin is /dev/null, so a backgrounded reader never gets a keystroke.
    expect(script).toContain("tail -f '/r/agents/dev1/output.log' &");
    expect(script.indexOf("tail -f")).toBeLessThan(script.indexOf("read -r line"));
    expect(script).toContain(">> '/r/agents/dev1/inbox'");
    expect(script).toContain("tail -f '/r/agents/dev1/output.log'");
  });

  test("a read-only pane runs the tail alone behind a banner", () => {
    const script = paneScript({ stream: "/r/agents/dev1/output.log", inbox: null });

    expect(script).toContain("read-only - type in the chat pane");
    expect(script).not.toContain("read -r line");
  });

  test("both scripts clear the pane first, so herdr's restored scrollback is gone", () => {
    // herdr restores a pane's terminal session: without this the previous boot's lines
    // sit above the live tail and a fresh pane looks busy (#61)
    for (const inbox of ["/r/agents/dev1/inbox", null]) {
      const script = paneScript({ stream: "/r/agents/dev1/output.log", inbox });
      expect(script.startsWith("printf '\\033[2J\\033[H'\n")).toBe(true);
    }
  });

  test("a path with a space or a quote cannot break out of the quotes", () => {
    const script = paneScript({ stream: "/r/a b/it's.log", inbox: "/r/a b/it's.inbox" });

    // Single-quote escaping: 'it'\''s' — each path stays one shell word.
    expect(script).toContain("/r/a b/it'\\''s.log");
    expect(script).toContain("/r/a b/it'\\''s.inbox");
  });

  test("the input pane runs this repo's reader, targeting the room pane (#108, #115)", () => {
    const script = inputScript({
      roomPane: "w1:p1",
      status: "/r/input-status",
      ack: "/r/input-ack",
      relay: "/r/input-relay",
      bun: "/bin/bun",
      strip: "/repo/src/input-strip.ts",
    });

    expect(script.startsWith("printf '\\033[2J\\033[H'\n")).toBe(true);
    // The reader is the repo's own program, not a `read -e` loop: readline accepts on every newline, which
    // is what split a paste into one message per line (#115).
    expect(script).toContain("exec '/bin/bun' '/repo/src/input-strip.ts'");
    expect(script).toContain("--room 'w1:p1'");
    expect(script).toContain("--status '/r/input-status'");
    // The receipt the strip holds a sent line against (#147).
    expect(script).toContain("--ack '/r/input-ack'");
    // The fallback the strip appends to when the pane never took the line (#148).
    expect(script).toContain("--relay '/r/input-relay'");
    // No line reader here any more, and no clock: a block's boundary is the read, not a wait.
    expect(script).not.toContain("read -r -e");
    expect(script).not.toMatch(/sleep|--timeout|wait-output/);
  });
});
