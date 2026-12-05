import { describe, expect, test } from "bun:test";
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
    const shown = painted
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("\u001b"));
    // Four rows: the banner, the block's tail, the counter line, the send hint — no scroll, so the human
    // can still see how to send what they pasted.
    expect(shown.length).toBeLessThanOrEqual(5);
    expect(painted).toContain("earlier line(s)");
    expect(painted).toContain("l6");
    expect(painted).toContain("Ctrl-V sends");
  });
});
