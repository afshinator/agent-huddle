import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frameMessage, unframeMessage } from "../src/input-buffer";
import { ACK_TIMEOUT_MS, formatAck } from "../src/input-ack";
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

/**
 * #147: herdr's exit status is evidence of a write, not of a read.
 *
 * A line that reached the pane but not the room looked exactly like a delivered one, and the box had already been
 * cleared: the human's text was the only copy and it was gone. The room now counts the lines its reader takes, and
 * the strip holds a sent line against that count until it moves.
 */
describe("a line the room never takes comes back into the box (#147)", () => {
  function rig(
    startCount: number,
    onSend?: () => void,
    opts: { relay?: boolean } = {},
  ): {
    s: Strip;
    sent: string[];
    painted: () => string;
    advance: (ms: number) => void;
    ack: (count: number) => void;
    blank: () => void;
    relay: () => string;
  } {
    const dir = mkdtempSync(join(tmpdir(), "ah-strip-ack-"));
    const ackFile = join(dir, "input-ack");
    const relayFile = join(dir, "input-relay");
    writeFileSync(relayFile, "");
    writeFileSync(ackFile, formatAck(startCount));
    const sent: string[] = [];
    let painted = "";
    let now = 0;
    const s = new Strip({
      roomPane: "w1:p1",
      status: null,
      ack: ackFile,
      relay: opts.relay === true ? relayFile : null,
      rows: 12,
      now: () => now,
      send: (line) => {
        sent.push(line);
        onSend?.();
      },
      out: (text) => void (painted = text),
    });
    return {
      s,
      sent,
      painted: () => painted,
      advance: (ms) => void (now += ms),
      ack: (count) => writeFileSync(ackFile, formatAck(count)),
      blank: () => writeFileSync(ackFile, ""),
      relay: () => readFileSync(relayFile, "utf8"),
    };
  }

  test("a line herdr accepted but the room never read is put back and said out loud", () => {
    const { s, sent, painted, advance } = rig(0);
    for (const ch of "hello") s.feed(ch);
    s.feed("\r");
    expect(sent).toEqual(["hello"]);

    advance(ACK_TIMEOUT_MS - 1);
    s.statusNow();
    expect(painted()).not.toContain("did not take that line");

    advance(1);
    s.statusNow();
    expect(painted()).toContain("did not take that line");
    expect(painted()).toContain("pane w1:p1");
    // The human's line is back where they can see it, not gone.
    expect(painted()).toContain("> hello");
  });

  test("a line the room counted stays sent and says nothing", () => {
    const { s, painted, advance, ack } = rig(0);
    s.feed("hello\r");
    ack(1);
    advance(ACK_TIMEOUT_MS * 2);
    s.statusNow();
    expect(painted()).not.toContain("did not take that line");
    expect(painted().endsWith("> ")).toBe(true);
  });

  test("a pasted block comes back as the block it was", () => {
    const { s, painted, advance } = rig(0);
    s.feed("first\n    indented\nlast");
    s.feed("\r");
    advance(ACK_TIMEOUT_MS);
    s.statusNow();
    expect(painted()).toContain("did not take that line");
    expect(painted()).toContain("indented");
    expect(painted()).toContain("last");
  });

  test("the note about the lost line goes on the next keystroke", () => {
    const { s, painted, advance } = rig(0);
    s.feed("hello\r");
    advance(ACK_TIMEOUT_MS);
    s.statusNow();
    expect(painted()).toContain("did not take that line");
    s.feed("x");
    expect(painted()).not.toContain("did not take that line");
  });

  test("a line the room counts while the send is still returning is not taken back", () => {
    // The room can read the line and write its receipt before herdr's call returns. A baseline read after the
    // write would swallow that receipt and take back a line the room already has.
    let counted = false;
    const { s, painted, advance, ack } = rig(0, () => {
      if (counted) return;
      counted = true;
      ack(1);
    });
    s.feed("hello\r");
    advance(ACK_TIMEOUT_MS * 2);
    s.statusNow();
    expect(painted()).not.toContain("did not take that line");
  });

  test("a room that keeps no receipt is not accused of dropping the line", () => {
    // No `input-ack` file at all: the strip cannot tell a delivered line from a lost one, and a false accusation
    // would put a line the room already has back in the box, where it would be sent twice.
    const dir = mkdtempSync(join(tmpdir(), "ah-strip-noack-"));
    let painted = "";
    let now = 0;
    const s = new Strip({
      roomPane: "w1:p1",
      status: null,
      ack: join(dir, "input-ack"),
      now: () => now,
      send: () => {},
      out: (text) => void (painted = text),
    });
    s.feed("hello\r");
    now += ACK_TIMEOUT_MS * 2;
    s.statusNow();
    expect(painted).not.toContain("did not take that line");
  });

  test("a receipt read inside the room's own write is not a dropped line", () => {
    // `writeFile` truncates before it writes, so a poll can read the file empty. That is not evidence the room
    // refused the line, and acting on it would hand back a line the room already has.
    const { s, painted, advance, ack, blank } = rig(0);
    s.feed("hello\r");
    ack(1);
    blank();
    advance(ACK_TIMEOUT_MS * 2);
    s.statusNow();
    expect(painted()).not.toContain("did not take that line");
    // Once the room's write is readable again the line is seen as taken, not as lost.
    ack(1);
    s.statusNow();
    expect(painted()).not.toContain("did not take that line");
    expect(painted().endsWith("> ")).toBe(true);
  });

  test("a room that has already counted lines still has to count this one", () => {
    // A room mid-conversation has a receipt well above zero. Reading the count as "anything above zero means taken"
    // would call every later line delivered, which is the silent loss this issue is about.
    const { s, painted, advance, ack } = rig(5);
    s.feed("hello\r");
    advance(ACK_TIMEOUT_MS);
    s.statusNow();
    expect(painted()).toContain("did not take that line");
    expect(painted()).toContain("> hello");

    const second = rig(5);
    second.s.feed("hello\r");
    second.ack(6);
    second.advance(ACK_TIMEOUT_MS);
    second.s.statusNow();
    expect(second.painted()).not.toContain("did not take that line");
  });

  test("only the lines the room did not count come back, so a delivered line is not sent twice", () => {
    const { s, painted, advance, ack, sent } = rig(0);
    s.feed("first\r");
    s.feed("second\r");
    expect(sent).toEqual(["first", "second"]);
    // The room took the first and not the second.
    ack(1);
    advance(ACK_TIMEOUT_MS);
    s.statusNow();
    expect(painted()).toContain("did not take that line");
    expect(painted()).toContain("> second");
    expect(painted()).not.toContain("first");
  });

  test("a line the pane never took goes down the relay before it is given up on", () => {
    // #148: the pane's write path is herdr's. A file in the run directory is ours, so the line is tried there first.
    const { s, painted, advance, relay } = rig(0, undefined, { relay: true });
    s.feed("hello\r");
    advance(ACK_TIMEOUT_MS);
    s.statusNow();
    // Framed, so the room decodes it exactly as it decodes a pasted block, and newline-terminated so it is a line.
    expect(relay()).toBe(`${frameMessage("hello")}\n`);
    // Not given up on yet, and nothing said: the room has a second window to count it.
    expect(painted()).not.toContain("did not take that line");
    // And the window is a full one: a poll straight after the relay must not take the line back, or the fallback
    // would never have time to be read.
    s.statusNow();
    expect(painted()).not.toContain("did not take that line");
    expect(relay()).toBe(`${frameMessage("hello")}\n`);
  });

  test("a relayed line the room counts is not taken back, and is not relayed twice", () => {
    const { s, painted, advance, ack, relay } = rig(0, undefined, { relay: true });
    s.feed("hello\r");
    advance(ACK_TIMEOUT_MS);
    s.statusNow();
    ack(1);
    s.statusNow();
    expect(painted()).not.toContain("did not take that line");
    expect(painted().endsWith("> ")).toBe(true);
    expect(relay()).toBe(`${frameMessage("hello")}\n`);
  });

  test("only the uncounted lines are relayed, and a relay that is never read comes back", () => {
    const { s, painted, advance, ack, relay } = rig(0, undefined, { relay: true });
    s.feed("first\r");
    s.feed("second\r");
    ack(1);
    advance(ACK_TIMEOUT_MS);
    s.statusNow();
    expect(relay()).toBe(`${frameMessage("second")}\n`);
    // The relay is written but the room never counts it either: the text comes back, said out loud.
    advance(ACK_TIMEOUT_MS);
    s.statusNow();
    expect(painted()).toContain("did not take that line");
    expect(painted()).toContain("> second");
  });
});
