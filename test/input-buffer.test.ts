import { describe, expect, test } from "bun:test";
import { damagedFrame, frameMessage, InputBuffer, messageText, unframeMessage, FRAME } from "../src/input-buffer";

/**
 * #115: the strip holds a block and sends it as one message, on a terminal that gives no paste markers.
 *
 * Every case feeds **reads**, not a keystroke stream flattened into a string: the read boundary is the only
 * paste signal this terminal provides, so a test that fed one big string would pass without the mechanism.
 */

describe("a typed line still sends on Enter (#115)", () => {
  test("one key per read, Enter sends the line as plain text", () => {
    const input = new InputBuffer();
    for (const ch of "hi") expect(input.feed(ch)).toEqual([{ kind: "redraw" }]);
    expect(input.feed("\r")).toEqual([{ kind: "send", text: "hi", block: false }]);
    expect(input.buffer).toBe("");
    expect(input.block).toBe(false);
  });

  test("a bare Enter sends an empty line, which the room already ignores", () => {
    expect(new InputBuffer().feed("\r")).toEqual([{ kind: "send", text: "", block: false }]);
  });

  test("backspace removes one character and nothing else", () => {
    const input = new InputBuffer();
    input.feed("hello");
    input.feed("\u007f");
    expect(input.buffer).toBe("hell");
  });
});

describe("erase chords remove words and the current line (#162)", () => {
  test("the reported erase chords send the retyped handle", () => {
    for (const [chunks, expected] of [
      [["@de", "\u001b\u007f", "@dev3", "\r"], "@dev3"],
      [["@", "\u0015", "@dev", "\r"], "@dev"],
      [["@", "\u0017", "@dev", "\r"], "@dev"],
    ] as const) {
      const input = new InputBuffer();
      let sent = "";
      for (const chunk of chunks) {
        for (const action of input.feed(chunk)) if (action.kind === "send") sent = action.text;
      }
      expect(sent).toBe(expected);
    }
  });

  test("ESC BS and Ctrl-W also delete the previous word, including a handle prefix", () => {
    for (const chord of ["\u001b\b", "\u0017"]) {
      const input = new InputBuffer();
      input.feed("@de");
      expect(input.feed(chord)).toEqual([{ kind: "redraw" }]);
      expect(input.buffer).toBe("");
    }
    const input = new InputBuffer();
    input.feed("hello @de there");
    input.feed("\u0017");
    expect(input.buffer).toBe("hello @de ");
    input.feed("\u0017");
    expect(input.buffer).toBe("hello ");
  });

  test("word erase uses whitespace as the boundary and drops trailing spaces", () => {
    const input = new InputBuffer();
    input.feed("hello   ");
    input.feed("\u0017");
    expect(input.buffer).toBe("");
  });

  test("a split ESC and DEL erases the word", () => {
    const input = new InputBuffer();
    input.feed("@de");
    input.feed("\u001b");
    expect(input.feed("\u007f")).toEqual([{ kind: "redraw" }]);
    expect(input.buffer).toBe("");
  });

  test("Ctrl-U clears a typed line and only the current line of a pasted block", () => {
    const typed = new InputBuffer();
    typed.feed("@de");
    expect(typed.feed("\u0015")).toEqual([{ kind: "redraw" }]);
    expect(typed.buffer).toBe("");

    const block = new InputBuffer();
    block.feed("first line\nsecond line");
    block.feed("\u0015");
    expect(block.buffer).toBe("first line\n");
    expect(block.block).toBe(true);
  });

  test("CSI-u Backspace and CSI Delete send the clean retyped line", () => {
    const target = "@dev1 dev2 said design holds";
    for (const erase of [
      "\u001b[127;3u",
      "\u001b[127;5u",
      "\u001b[3~",
      "\u001b[3;2~",
      "\u001b[3;3~",
      "\u001b[3;5~",
    ]) {
      const input = new InputBuffer();
      let sent = "";
      for (const chunk of ["@de", erase, target, "\r"]) {
        for (const action of input.feed(chunk)) if (action.kind === "send") sent = action.text;
      }
      expect(sent).toBe(target);
    }
  });

  test("a CSI-u erase split across reads erases when it completes, and plain Backspace deletes one character", () => {
    const split = new InputBuffer();
    split.feed("@de");
    split.feed("\u001b");
    split.feed("[127;");
    expect(split.feed("3u")).toEqual([{ kind: "redraw" }]);
    expect(split.buffer).toBe("");

    const plain = new InputBuffer();
    plain.feed("ab");
    plain.feed("\u001b[127;1u");
    expect(plain.buffer).toBe("a");
  });

  test("CSI-u Ctrl-U and Ctrl-W erase the line and the previous word", () => {
    const line = new InputBuffer();
    line.feed("@de");
    line.feed("\u001b[117;5u");
    expect(line.buffer).toBe("");

    const word = new InputBuffer();
    word.feed("hello @de");
    word.feed("\u001b[119;5u");
    expect(word.buffer).toBe("hello ");
  });
});

describe("a paste becomes one editable block (#115)", () => {
  test("a chunk carrying its own newlines is buffered, not sent", () => {
    const input = new InputBuffer();
    const actions = input.feed("one\ntwo\nthree");

    expect(actions.every((a) => a.kind !== "send")).toBe(true);
    expect(input.buffer).toBe("one\ntwo\nthree");
    expect(input.block).toBe(true);
  });

  test("blank lines and leading spaces survive the paste, which is the point", () => {
    const input = new InputBuffer();
    input.feed("first\n\n    indented\ntrailing  ");

    expect(input.buffer).toBe("first\n\n    indented\ntrailing  ");
  });

  test("the block key sends it, and the block is marked as one", () => {
    const input = new InputBuffer();
    input.feed("one\ntwo");
    expect(input.feed("\r")).toEqual([{ kind: "send", text: "one\ntwo", block: true }]);
    expect(input.buffer).toBe("");
    expect(input.block).toBe(false);
  });

  test("Enter sends the block, as a text box does (#115)", () => {
    const input = new InputBuffer();
    input.feed("one\ntwo");
    expect(input.feed("\r")).toEqual([{ kind: "send", text: "one\ntwo", block: true }]);
    expect(input.buffer).toBe("");
    expect(input.block).toBe(false);
  });

  test("the human can add to a pasted block before sending it", () => {
    const input = new InputBuffer();
    input.feed("one\ntwo");
    for (const ch of "three") input.feed(ch);
    expect(input.feed("\r")).toEqual([{ kind: "send", text: "one\ntwothree", block: true }]);
  });

  test("a line typed before a paste is kept, so the address typed first is not thrown away (#145)", () => {
    // The human's habit: address someone, then paste the thing they are on about. The typed text is the only copy
    // of that address, so the paste appends to it rather than replacing it.
    const input = new InputBuffer();
    input.feed("@dev1 look at this");
    input.feed("a line of the block\nanother line\n");
    expect(input.block).toBe(true);
    expect(input.feed("\r")).toEqual([
      { kind: "send", text: "@dev1 look at thisa line of the block\nanother line\n", block: true },
    ]);
  });

  test("Ctrl-C throws the block away and leaves block mode", () => {
    const input = new InputBuffer();
    input.feed("one\ntwo");
    expect(input.feed("\u0003")).toEqual([{ kind: "discard" }, { kind: "redraw" }]);
    expect(input.buffer).toBe("");
    expect(input.block).toBe(false);
  });

  test("a second chunk inside a block is more text, not a second paste", () => {
    const input = new InputBuffer();
    input.feed("one\ntwo");
    input.feed("three\nfour");
    expect(input.buffer).toBe("one\ntwothree\nfour");
    expect(input.feed("\r")).toEqual([{ kind: "send", text: "one\ntwothree\nfour", block: true }]);
  });

  test("Ctrl-V is not a key here any more: it is swallowed like any other control byte", () => {
    const input = new InputBuffer();
    input.feed("hi");
    expect(input.feed("\u0016")).toEqual([{ kind: "redraw" }]);
    expect(input.buffer).toBe("hi");
    expect(input.block).toBe(false);
  });

  test("Ctrl-D on an empty buffer ends the strip, and does nothing once there is text", () => {
    expect(new InputBuffer().feed("\u0004")).toEqual([{ kind: "quit" }]);
    const input = new InputBuffer();
    input.feed("x");
    expect(input.feed("\u0004")).toEqual([{ kind: "redraw" }]);
    expect(input.buffer).toBe("x");
  });

  test("an arrow key is swallowed, not pasted into the message as control bytes", () => {
    const input = new InputBuffer();
    input.feed("ab");
    // Up arrow, then Home: both arrive as ESC-prefixed sequences and neither is text.
    input.feed("\u001b[A");
    input.feed("\u001b[H");
    expect(input.buffer).toBe("ab");
    // A sequence split across two reads is still swallowed as one.
    input.feed("\u001b");
    input.feed("[2");
    input.feed("~");
    expect(input.buffer).toBe("ab");
    input.feed("c");
    expect(input.buffer).toBe("abc");
  });
});

describe("a block crosses the room's line reader in one piece (#115)", () => {
  test("a one-line message is untouched, so nothing changes for the common path", () => {
    expect(frameMessage("hello there")).toBe("hello there");
  });

  test("a block is one line carrying its own newlines", () => {
    const text = "first\n\n    indented\nlast  ";
    const framed = frameMessage(text);
    expect(framed.includes("\n")).toBe(false);
    expect(unframeMessage(framed)).toBe(text);
  });

  test("an ordinary line is not a frame, so the room's trim path is unchanged", () => {
    expect(unframeMessage("  hello  ")).toBeNull();
    expect(unframeMessage("")).toBeNull();
  });

  test("the frame is a control byte no human types by accident", () => {
    expect(frameMessage("a\nb").startsWith("\u0001M")).toBe(true);
  });

  test("the room trims a typed line and keeps a block whole", () => {
    // This is the wiring the room's stdin uses; without it a block would be trimmed back into a mess.
    expect(messageText("  hello  ")).toBe("hello");
    expect(messageText(frameMessage("  one\n\n  two  "))).toBe("  one\n\n  two  ");
  });
});

describe("a damaged block is a failure, not a shorter message (#126)", () => {
  const block = "first\nsecond";

  test("the frame carries the size it claims, in bytes rather than characters", () => {
    // A multi-byte character is where a character count would disagree with the bytes on the wire.
    const text = "héllo\nwörld";
    const framed = frameMessage(text);
    expect(framed.slice(FRAME.length).split(":")[0]).toBe(String(Buffer.byteLength(text, "utf8")));
    expect(unframeMessage(framed)).toBe(text);
    expect(damagedFrame(framed)).toBeNull();
  });

  test("a line cut short is refused, not decoded into a prefix of the text", () => {
    const framed = frameMessage(block);
    const cut = framed.slice(0, -4);
    expect(unframeMessage(cut)).toBeNull();
    expect(damagedFrame(cut)).toContain("short");
  });

  test("a prefix that lost the frame marker is not a frame at all", () => {
    const payload = frameMessage(block).slice(FRAME.length);
    expect(unframeMessage(payload)).toBeNull();
    expect(damagedFrame(payload)).toBeNull();
    // The room trims it as an ordinary line rather than treating it as a block.
    expect(messageText(payload)).toBe(payload.trim());
  });

  test("characters base64 cannot carry, and a missing size, are both damage", () => {
    expect(damagedFrame(`${FRAME}9:not base64!`)).toContain("base64");
    expect(damagedFrame(`${FRAME}not-a-size:YWJj`)).toContain("size");
    expect(unframeMessage(`${FRAME}9:not base64!`)).toBeNull();
  });
});
