import { test, expect, describe } from "bun:test";
import { ERASE, createTypingBand, typingLine } from "../src/typing-line";

const WIDE = 200;

describe("the typing line names who is composing (#133)", () => {
  test("one agent composing is named with the verb a reader expects", () => {
    expect(typingLine(["@dev1"], WIDE)).toBe("dev1 thinking…");
  });

  test("several agents composing share one row, each with its own verb", () => {
    // Never `are typing`: a shared verb is what the ticket rules out, and it also hides which of the two
    // names a cut row lost.
    const line = typingLine(["@dev1", "@dev2"], WIDE);
    expect(line).toBe("dev1 thinking… · dev2 thinking…");
    expect(line).not.toContain("are thinking");
    for (const name of ["dev1", "dev2"]) expect(line).toContain(`${name} thinking…`);
  });

  test("nobody composing is an empty row, not a row left claiming work", () => {
    expect(typingLine([], WIDE)).toBe("");
  });

  test("a narrow pane truncates the complete line to one ellipsis", () => {
    // The complete row does not fit, so it is cut rather than silently dropping the second composer.
    const line = typingLine(["@dev1", "@dev2"], 30);
    expect(line.length).toBeLessThanOrEqual(30);
    expect(line).toBe("dev1 thinking · dev2 thinkin…");
    expect(line.split("…")).toHaveLength(2);
  });

  test("with three composing, truncation retains the available prefix", () => {
    const line = typingLine(["@dev1", "@dev2", "@dev3"], 40);
    expect(line.length).toBeLessThanOrEqual(40);
    expect(line).toBe("dev1 thinking · dev2 thinking · dev3 …");
    expect(line.split("…")).toHaveLength(2);
  });

  test("a phrase too wide even alone is cut to one row with a single ellipsis", () => {
    const line = typingLine(["@developer-one"], 10);
    expect(line.length).toBeLessThanOrEqual(10);
    expect(line).toBe("developer…");
    // The cut adds no second ellipsis to the phrase's own punctuation.
    expect(line.split("…")).toHaveLength(2);
  });
});

/**
 * A band over the two sinks the room really has: a transcript sink that both prints and archives (`room.log`,
 * `src/room-log.ts`) and the terminal the row is painted on. They are read separately, because the whole
 * point of the split is that the archive never sees a control byte.
 */
function makeBand(opts: { tty?: boolean; columns?: () => number; color?: boolean } = {}) {
  const pane: string[] = [];
  const file: string[] = [];
  const terminal = { write: (s: string) => pane.push(s) };
  const sink = {
    write(s: string) {
      terminal.write(s);
      file.push(s);
    },
  };
  const band = createTypingBand({
    sink,
    paint: terminal,
    tty: opts.tty ?? true,
    color: opts.color ?? false,
    columns: opts.columns ?? (() => WIDE),
    handleOf: (id) => `@${id}`,
  });
  return {
    band,
    /** The raw sink, as `ChatStream` holds it: an agent's settled text never goes through the band. */
    sink,
    /** Everything the terminal received, control bytes included. */
    pane: () => pane.join(""),
    /** Everything the archive received: the messages, and nothing the band added. */
    log: () => file.join(""),
  };
}

/** The rows a pane was painted with, split on the erase that precedes each one. */
function rows(pane: string): string[] {
  return pane.split(ERASE).slice(1);
}

describe("the row is erased before a write and repainted after (#133)", () => {
  test("a held turn paints the row, and the message after it lands between an erase and a repaint", () => {
    const { band, sink, pane, log } = makeBand();
    band.composing("dev2");
    const mark = pane().length;
    const wrote = band.writeTurn("dev1", () => {
      sink.write("@dev1 answer\n");
      return true;
    });
    expect(wrote).toBe(true);
    // The exact bytes the write added: erase, message, repaint naming who is still composing.
    expect(pane().slice(mark)).toBe(`${ERASE}@dev1 answer\n${ERASE}dev2 thinking…`);
    // The archive is the message and nothing else: no erase, no row, no escape.
    expect(log()).toBe("@dev1 answer\n");
  });

  test("a sole turn settles as erase, message — no second erase left behind", () => {
    const { band, sink, pane, log } = makeBand();
    band.composing("dev1");
    const mark = pane().length;
    band.writeTurn("dev1", () => {
      sink.write("@dev1 the only answer\n");
      return true;
    });
    // Erase, message, and nothing to repaint: whoever came next read the row as empty rather than as a name.
    expect(pane().slice(mark)).toBe(`${ERASE}@dev1 the only answer\n${ERASE}`);
    expect(log()).toBe("@dev1 the only answer\n");
  });

  test("a turn that printed nothing still leaves the row, and types nothing", () => {
    const { band, pane, log } = makeBand();
    band.composing("dev1");
    const mark = pane().length;
    expect(band.writeTurn("dev1", () => false)).toBe(false);
    expect(pane().slice(mark)).toBe(`${ERASE}${ERASE}`);
    expect(log()).toBe("");
  });

  test("a failed message write still clears the composing row", () => {
    const pane: string[] = [];
    const terminal = { write: (s: string) => pane.push(s) };
    let failSink = true;
    const sink = {
      write(s: string) {
        if (failSink) {
          failSink = false;
          throw new Error("archive unavailable");
        }
        terminal.write(s);
      },
    };
    const band = createTypingBand({
      sink,
      paint: terminal,
      tty: true,
      columns: () => WIDE,
      handleOf: (id) => `@${id}`,
    });
    band.composing("dev1");
    expect(() => band.writeTurn("dev1", () => {
      sink.write("failed answer\n");
      return true;
    })).toThrow("archive unavailable");
    const mark = pane.length;
    band.write("next line\n");
    expect(pane.slice(mark).join("")).toBe(`${ERASE}next line\n${ERASE}`);
  });

  test("settling a turn that never reaches a write clears its name", () => {
    const { band, pane } = makeBand();
    band.composing("dev1");
    band.composing("dev2");
    band.settled("dev1");
    expect(rows(pane())).toEqual([
      "dev1 thinking…",
      "dev1 thinking… · dev2 thinking…",
      "dev2 thinking…",
    ]);
  });

  test("clear leaves no row behind", () => {
    const { band, pane } = makeBand();
    band.composing("dev1");
    band.clear();
    expect(pane().endsWith(ERASE)).toBe(true);
    // Nothing is composing after a clear, so the next write repaints no row: erase, the line, and the row
    // cleared again rather than a name painted back onto it.
    const mark = pane().length;
    band.write("[room] closing\n");
    expect(pane().slice(mark)).toBe(`${ERASE}[room] closing\n${ERASE}`);
  });
});

describe("output that is not a terminal gets no row and no escapes (#133)", () => {
  test("the same writes carry the messages and no control bytes", () => {
    const { band, sink, pane, log } = makeBand({ tty: false });
    band.composing("dev1");
    band.write("── room demo ──\n");
    band.writeTurn("dev1", () => {
      sink.write("@dev1 answer\n");
      return true;
    });
    band.clear();
    expect(log()).toBe("── room demo ──\n@dev1 answer\n");
    // Not a terminal: nothing is painted past the sink, so there is nowhere for a row or an escape to come from.
    expect(pane()).toBe(log());
    expect(log()).not.toContain("\u001b");
    expect(log()).not.toContain("\r");
    expect(log()).not.toContain("thinking");
  });
});

describe("the row is a status, so it is styled like one (#144)", () => {
  test("with colour on, the row is bold and italic and the escapes are not counted as width", () => {
    const { band, pane } = makeBand({ color: true, columns: () => 30 });
    band.composing("dev1");
    const row = rows(pane()).at(-1) ?? "";
    expect(row).toContain("\u001b[1m");
    expect(row).toContain("\u001b[3m");
    expect(row.endsWith("\u001b[0m")).toBe(true);
    // The fit ran on the visible text: strip the escapes and the row still fits the columns it was given.
    expect(row.replace(/\u001b\[[0-9;]*m/g, "").length).toBeLessThanOrEqual(30);
  });

  test("with colour off, the same row is plain", () => {
    const { band, pane } = makeBand({ color: false });
    band.composing("dev1");
    expect(rows(pane()).at(-1)).toBe("dev1 thinking…");
  });
});

describe("the row follows the terminal it is painted on (#133)", () => {
  test("a narrow column count keeps every row one wide", () => {
    const { band, pane } = makeBand({ columns: () => 30 });
    band.composing("dev1");
    band.composing("dev2");
    for (const row of rows(pane())) expect(row.length).toBeLessThanOrEqual(30);
    // Two phrases do not fit, so the row names the first and no half of the second.
    expect(rows(pane())).toEqual(["dev1 thinking…", "dev1 thinking · dev2 thinkin…"]);
  });

  test("a resize mid-turn is respected by the next paint", () => {
    let width = WIDE;
    const { band, pane } = makeBand({ columns: () => width });
    band.composing("dev1");
    band.composing("dev2");
    expect(rows(pane()).at(-1)).toBe("dev1 thinking… · dev2 thinking…");
    width = 30;
    band.settled("dev1");
    // The next paint reads the new width rather than reusing the one the row was first drawn at.
    expect(rows(pane()).at(-1)).toBe("dev2 thinking…");
  });
});
