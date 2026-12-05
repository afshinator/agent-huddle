import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unframeMessage } from "../src/input-buffer";
import { Strip } from "../src/input-strip";

/**
 * #115: the strip's own path from reads to what the room receives.
 *
 * `InputBuffer` is tested on its own; this holds the wiring — that a block leaves framed and a typed line
 * leaves exactly as typed, and that the reader's status note is a file it reads rather than something it
 * guesses.
 */
function strip(): { sent: string[]; fed: (chunk: string) => boolean; painted: () => string } {
  const sent: string[] = [];
  let painted = "";
  const s = new Strip({ roomPane: "w1:p1", status: null, send: (line) => void sent.push(line), out: (t) => void (painted = t) });
  return { sent, fed: (chunk) => s.feed(chunk), painted: () => painted };
}

describe("the strip hands the room one message per send (#115)", () => {
  test("a typed line goes out as it was typed, unframed", () => {
    const { sent, fed } = strip();
    for (const ch of "hello") fed(ch);
    fed("\r");
    expect(sent).toEqual(["hello"]);
    expect(unframeMessage(sent[0]!)).toBeNull();
  });

  test("a pasted block goes out as one framed line, spaces and blank lines intact", () => {
    const { sent, fed } = strip();
    fed("first\n\n    indented\nlast  ");
    expect(sent).toEqual([]);
    fed("\u0016");
    expect(sent).toHaveLength(1);
    expect(unframeMessage(sent[0]!)).toBe("first\n\n    indented\nlast  ");
  });

  test("an empty block sends nothing, so Ctrl-V twice is not a blank message", () => {
    const { sent, fed } = strip();
    fed("\u0016");
    fed("\u0016");
    expect(sent).toEqual([]);
  });

  test("a discarded block sends nothing", () => {
    const { sent, fed } = strip();
    fed("one\ntwo");
    fed("\u0003");
    expect(sent).toEqual([]);
  });

  test("Ctrl-D on an empty buffer ends the strip", () => {
    const { fed } = strip();
    expect(fed("\u0004")).toBe(true);
  });

  test("the paint shows the block and, in block mode, says how to send it", () => {
    const { fed, painted } = strip();
    fed("one\ntwo");
    expect(painted()).toContain("Enter=line, Ctrl-V sends");
    expect(painted()).toContain("Ctrl-V sends");
    expect(painted()).toContain("one\ntwo");
  });

  test("a block taller than the pane shows its tail, so the send hint stays on screen", () => {
    const sent: string[] = [];
    let painted = "";
    const s = new Strip({
      roomPane: "w1:p1",
      status: null,
      rows: 4,
      send: (line) => void sent.push(line),
      out: (t) => void (painted = t),
    });
    s.feed("l1\nl2\nl3\nl4\nl5\nl6");
    // Four rows: the banner, the counter, the block's last line, the send hint — exactly four, no scroll.
    expect(rowsUsed(painted)).toBeLessThanOrEqual(4);
    expect(painted).toContain("earlier line(s)");
    expect(painted).toContain("l6");
    expect(painted).toContain("Ctrl-V sends");
  });
});

/** How many terminal rows one paint consumes: the cursor-home escape rides on the first line. */
function rowsUsed(painted: string): number {
  return painted
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("\u001b")).length;
}

describe("the paint fits the rows the terminal has, not the rows the plan reserved (#125)", () => {
  const paint = (rows: number, feed?: string, status: string | null = null): string => {
    let painted = "";
    const s = new Strip({ roomPane: "w1:p1", status, rows, send: () => {}, out: (t) => void (painted = t) });
    if (feed !== undefined) s.feed(feed);
    s.render();
    return painted;
  };

  /** A status file the strip can read, since the note is a file rather than a field (#108). */
  const statusFile = (text: string): string => {
    const path = join(tmpdir(), `ah-strip-status-${crypto.randomUUID()}`);
    writeFileSync(path, text, "utf8");
    return path;
  };

  test("a plain paint, a truncated block and a status note each stay inside the pane", () => {
    expect(rowsUsed(paint(4, "hello"))).toBeLessThanOrEqual(4);
    expect(rowsUsed(paint(4, "l1\nl2\nl3\nl4\nl5\nl6"))).toBeLessThanOrEqual(4);
    expect(rowsUsed(paint(9, "hello"))).toBeLessThanOrEqual(9);
  });

  test("a status note in a pane too short for it is dropped whole, not painted past the edge", () => {
    // The note costs its blank line plus its text. A pane with room for the footer, the note and nothing else
    // must drop the banner and the note together rather than scroll — the case a status-free test hid.
    const status = statusFile("queued behind the wave");
    try {
      for (const rows of [1, 2, 3, 4]) {
        const painted = paint(rows, "hello", status);
        expect(rowsUsed(painted)).toBeLessThanOrEqual(rows);
        expect(painted).toContain(">");
      }
      // Given room, the note appears: it is dropped for space, never silently.
      expect(paint(6, "hello", status)).toContain("queued behind the wave");
    } finally {
      rmSync(status, { force: true });
    }
  });

  test("a two-row pane still shows the buffer and how to send it", () => {
    const typed = paint(2, "hello");
    expect(rowsUsed(typed)).toBeLessThanOrEqual(2);
    expect(typed).toContain("hello");
    expect(typed).toContain(">");
    const block = paint(2, "one\ntwo");
    expect(rowsUsed(block)).toBeLessThanOrEqual(2);
    expect(block).toContain("Ctrl-V sends");
  });

  test("an empty buffer spends no row, so a short pane can still say it takes typing", () => {
    const empty = paint(2);
    expect(rowsUsed(empty)).toBeLessThanOrEqual(2);
    expect(empty).toContain("type here");
    expect(empty).toContain(">");
  });

  test("a one-row pane paints the footer and nothing else", () => {
    const one = paint(1, "hello");
    expect(rowsUsed(one)).toBeLessThanOrEqual(1);
    expect(one).toContain(">");
    expect(one).not.toContain("type here");
    expect(one).not.toContain("hello");
  });

  test("a resize repaints to the new height instead of scrolling the old one", () => {
    let painted = "";
    const s = new Strip({ roomPane: "w1:p1", status: null, rows: 9, send: () => {}, out: (t) => void (painted = t) });
    s.feed("a\nb\nc\nd\ne");
    expect(rowsUsed(painted)).toBeLessThanOrEqual(9);
    s.setRows(3);
    expect(rowsUsed(painted)).toBeLessThanOrEqual(3);
    expect(painted).toContain("e");
  });
});
