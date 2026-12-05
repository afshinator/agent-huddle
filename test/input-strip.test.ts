import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unframeMessage } from "../src/input-buffer";
import { Strip, herdrSend } from "../src/input-strip";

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
    fed("\r");
    expect(sent).toHaveLength(1);
    expect(unframeMessage(sent[0]!)).toBe("first\n\n    indented\nlast  ");
  });

  test("an empty buffer sends nothing, so a stray Enter is not a blank message", () => {
    const { sent, fed } = strip();
    fed("\r");
    fed("\r");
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

  test("the paint shows the block with the prompt in front of the line being typed", () => {
    const { fed, painted } = strip();
    fed("one\ntwo");
    expect(painted()).toContain("one");
    // The caret's row carries the prompt and the text it is typing, not the prompt alone.
    expect(painted()).toContain("> two");
  });

  test("a block taller than the pane shows its tail, and the prompt stays on screen", () => {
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
    expect(painted).toContain("> ");
  });
});

/** How many terminal rows one paint consumes: the clear-and-home rides on the first line. */
function rowsUsed(painted: string): number {
  return painted
    .replace(/\u001b\[2J\u001b\[H/, "")
    .split("\n")
    .filter((line) => line.trim() !== "").length;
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

  test("a paint leaves the cursor after what is being typed, on the prompt's own line", () => {
    // A trailing newline moves the cursor a row past the paint: in a pane the paint fills, the terminal scrolls on
    // every keystroke and the caret ends up below the visible area (#128). A prompt with a row to itself leaves the
    // caret on an empty line while the characters land above it.
    const one = paint(4, "hello");
    expect(one.endsWith("\n")).toBe(false);
    expect(one.endsWith("> hello")).toBe(true);
    const block = paint(4, "one\ntwo");
    expect(block.endsWith("\n")).toBe(false);
    expect(block.endsWith("> two")).toBe(true);
  });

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

  test("a two-row pane shows only the line being typed", () => {
    const typed = paint(2, "hello");
    expect(rowsUsed(typed)).toBeLessThanOrEqual(2);
    expect(typed).toContain("> hello");
    const block = paint(2, "one\ntwo");
    expect(rowsUsed(block)).toBeLessThanOrEqual(2);
    expect(block).toContain("> two");
    // No instruction row: in a two-row pane it would be half the pane, for keys the human reads once.
    expect(block).not.toContain("Enter sends");
    expect(block).not.toContain("type here");
  });

  test("an empty buffer paints the prompt and nothing else", () => {
    const empty = paint(2);
    expect(rowsUsed(empty)).toBeLessThanOrEqual(2);
    expect(empty).toContain(">");
    expect(empty).not.toContain("type here");
  });

  test("the paint is anchored to the pane's last row, where a chat input belongs", () => {
    // Painting from the top leaves the prompt floating at the top of a tall pane; newline padding to reach the
    // bottom scrolls the pane the moment the padding outruns its height.
    const tall = paint(9, "hello");
    expect(tall).toContain("\u001b[9;1H");
    expect(tall.endsWith("> hello")).toBe(true);
    const short = paint(1, "hello");
    expect(short).toContain("\u001b[1;1H");
  });

  test("a one-row pane paints the prompt line and nothing else", () => {
    const one = paint(1, "hello");
    expect(rowsUsed(one)).toBeLessThanOrEqual(1);
    expect(one).toContain("> hello");
    expect(one).not.toContain("type here");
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

describe("a send that fails says so, and the reader keeps reading (#126)", () => {
  /** A stand-in for `spawnSync`: the fields the strip reads, which is all this ever touches. */
  const fakeSpawn = (result: Record<string, unknown>): typeof import("node:child_process").spawnSync =>
    (() => result) as unknown as typeof import("node:child_process").spawnSync;

  test("a send that times out says the line may or may not have arrived", () => {
    const said: string[] = [];
    const send = herdrSend("w1:p1", {
      spawn: fakeSpawn({ status: null, signal: "SIGTERM", stderr: null, error: Object.assign(new Error("spawnSync herdr ETIMEDOUT"), { code: "ETIMEDOUT" }) }),
      timeoutMs: 50,
      write: (text) => void said.push(text),
    });
    send("hello");
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("may or may not have arrived");
  });

  test("a send that cannot start names the cause instead of a colon", () => {
    const said: string[] = [];
    const send = herdrSend("w1:p1", {
      spawn: fakeSpawn({
        status: null,
        signal: null,
        stderr: null,
        error: Object.assign(new Error("spawnSync herdr ENOENT"), { code: "ENOENT" }),
      }),
      write: (text) => void said.push(text),
    });
    send("hello");
    expect(said[0]).toContain("ENOENT");
  });

  test("a send herdr refuses quotes what herdr said", () => {
    const said: string[] = [];
    herdrSend("w1:p1", {
      spawn: fakeSpawn({ status: 1, signal: null, stderr: "pane not found" }),
      write: (text) => void said.push(text),
    })("hello");
    expect(said[0]).toContain("pane not found");
  });

  test("a successful send says nothing on stderr", () => {
    const said: string[] = [];
    herdrSend("w1:p1", { spawn: fakeSpawn({ status: 0, signal: null, stderr: "" }), write: (text) => void said.push(text) })(
      "hello",
    );
    expect(said).toEqual([]);
  });

  test("a herdr that ignores the soft kill still gives the reader its keys back", () => {
    // The default kill signal would make spawnSync wait for a child that ignores it — measured, the call
    // returned only when the child finished. A wedged herdr that traps TERM is the case the timeout exists
    // for, so this runs the real thing rather than a stand-in.
    const said: string[] = [];
    const started = Date.now();
    herdrSend("w1:p1", {
      // A real child that traps TERM and would outlive any short bound if the kill were soft.
      spawn: ((_cmd: string, _args: string[], opts: { timeout?: number }) => {
        const real = spawnSync("sh", ["-c", 'trap "" TERM; sleep 2'], {
          encoding: "utf8",
          timeout: opts.timeout,
          killSignal: "SIGKILL",
        });
        return real;
      }) as unknown as typeof spawnSync,
      timeoutMs: 300,
      write: (text) => void said.push(text),
    })("hello");
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(1500);
    expect(said[0]).toContain("may or may not have arrived");
  });

  test("the strip keeps taking keystrokes after a send fails", () => {
    let painted = "";
    const s = new Strip({
      roomPane: "w1:p1",
      status: null,
      rows: 6,
      sendOptions: { spawn: fakeSpawn({ status: null, signal: null, stderr: null, error: new Error("ENOENT") }), write: () => {} },
      out: (t) => void (painted = t),
    });
    for (const ch of "hello") s.feed(ch);
    expect(s.feed("\r")).toBe(false);
    s.feed("again");
    expect(painted).toContain("again");
  });
});

describe("a send that worked says nothing in the pane, because the transcript already shows the line (#126)", () => {
  test("a typed line and a block both leave the prompt clean", () => {
    let painted = "";
    const sent: string[] = [];
    const s = new Strip({ roomPane: "w1:p1", status: null, rows: 6, send: (line) => void sent.push(line), out: (t) => void (painted = t) });
    s.feed("hello\r");
    expect(sent).toHaveLength(1);
    expect(painted).not.toContain("sent");
    expect(painted.endsWith("> ")).toBe(true);
    s.feed("a\nb\nc");
    s.feed("\r");
    expect(sent).toHaveLength(2);
    expect(painted).not.toContain("sent");
  });

  test("an empty Enter still says nothing, and typing after a send paints only the text", () => {
    let painted = "";
    const s = new Strip({ roomPane: "w1:p1", status: null, rows: 6, send: () => {}, out: (t) => void (painted = t) });
    s.feed("one\ntwo");
    s.feed("\u0003");
    expect(painted).not.toContain("sent");
    s.feed("hello\r");
    expect(painted).not.toContain("sent");
    s.feed("x");
    expect(painted.endsWith("> x")).toBe(true);
  });
});
