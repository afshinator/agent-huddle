/**
 * The input strip's state: what the human has typed, and whether it is one line or a block (#115).
 *
 * This module is pure and takes **one read at a time**, because that is the only signal this terminal gives:
 * a probe found no bracketed-paste markers, so a paste and N typed lines are the same bytes. What separates
 * them is the read boundary — a paste arrives as one chunk carrying its newlines, while typing arrives a
 * keystroke at a time. Nothing here looks at a clock.
 *
 * `send` is the only way text leaves: one action, so the caller has one place to deliver it and the room one
 * shape to receive.
 */
export type Action =
  | { kind: "send"; text: string; block: boolean }
  | { kind: "redraw" }
  | { kind: "discard" }
  | { kind: "quit" };

const ENTER = "\r";
const ENTER_LF = "\n";
const BACKSPACE = "\u007f";
const BACKSPACE_ALT = "\b";
const BLOCK_KEY = "\u0016"; // Ctrl-V: the paste-block key
const INTERRUPT = "\u0003"; // Ctrl-C
const EOT = "\u0004"; // Ctrl-D on an empty buffer ends the strip
const ESC = "\u001b";

/** Ctrl characters the reader ignores rather than inserting into the text. */
const IGNORED = new Set(["\u0001", "\u0002", "\u0005", "\u0006", "\u0007", "\u000b", "\u000c", "\u000e",
  "\u000f", "\u0010", "\u0011", "\u0012", "\u0013", "\u0014", "\u0015", "\u0017", "\u0018", "\u0019",
  "\u001a", "\u001c", "\u001d", "\u001e", "\u001f"]);

export class InputBuffer {
  /** What the human has, exactly as typed: newlines included, spaces kept. */
  buffer = "";
  /** True while a block is being built: Enter adds a line instead of sending. */
  block = false;

  /**
   * Feed one read.
   *
   * A chunk that carries more than one line is a paste: it becomes a block whether or not the block key was
   * pressed, because a human typing cannot deliver two lines in one read. That is the whole detection.
   */
  feed(chunk: string): Action[] {
    if (chunk === "") return [];
    const actions: Action[] = [];
    const pasted = this.isPaste(chunk);
    if (pasted && !this.block) {
      this.block = true;
      this.buffer = "";
    }
    for (const ch of chunk) {
      const action = this.one(ch);
      if (action !== null) actions.push(action);
      if (action?.kind === "send" || action?.kind === "quit") break;
    }
    const last = actions[actions.length - 1];
    // A send or a quit owes no repaint; a discard does, because the screen still shows the thrown block.
    if (last === undefined || (last.kind !== "send" && last.kind !== "quit")) actions.push({ kind: "redraw" });
    return actions;
  }

  /** 0: no sequence. 1: an ESC was just read. 2: inside a CSI/SS3 sequence, which ends at `@`-`~`. */
  private escape = 0;

  /** One key. Null when the key only changed the buffer and owes no action of its own. */
  private one(ch: string): Action | null {
    // A terminal sends arrows, Home, End and Delete as escape sequences, and this reader has no use for any of
    // them: without this they would be pasted into the message as raw control bytes. A CSI (`ESC [ ...`) or SS3
    // (`ESC O x`) sequence ends at its first byte in `@`-`~`; anything else after ESC is an Alt chord.
    if (this.escape === 2) {
      if (ch >= "@" && ch <= "~") this.escape = 0;
      return null;
    }
    if (this.escape === 1) {
      this.escape = ch === "[" || ch === "O" ? 2 : 0;
      return null;
    }
    if (ch === ESC) {
      this.escape = 1;
      return null;
    }
    if (ch === ENTER || ch === ENTER_LF) {
      // In a block Enter is a line break, because that is how the block is written; out of it, Enter sends.
      if (this.block) {
        this.buffer += "\n";
        return null;
      }
      const text = this.buffer;
      this.buffer = "";
      return { kind: "send", text, block: false };
    }
    if (ch === BLOCK_KEY) {
      if (!this.block) {
        this.block = true;
        return null;
      }
      const text = this.buffer;
      this.buffer = "";
      this.block = false;
      return { kind: "send", text, block: true };
    }
    if (ch === BACKSPACE || ch === BACKSPACE_ALT) {
      this.buffer = this.buffer.slice(0, -1);
      return null;
    }
    if (ch === INTERRUPT) {
      this.buffer = "";
      this.block = false;
      return { kind: "discard" };
    }
    // Ctrl-D ends the strip on an empty buffer and is ignored otherwise: it never becomes text.
    if (ch === EOT) return this.buffer === "" ? { kind: "quit" } : null;
    if (IGNORED.has(ch)) return null;
    this.buffer += ch;
    return null;
  }

  /**
   * One read carrying a newline and something after it is a paste.
   *
   * `already-blocked` is not a paste test: inside a block every read is the block's next key, and a second
   * Enter must not be mistaken for a second paste.
   */
  private isPaste(chunk: string): boolean {
    if (!chunk.includes(ENTER) && !chunk.includes(ENTER_LF)) return false;
    const firstBreak = chunk.search(/[\r\n]/);
    return firstBreak !== -1 && firstBreak < chunk.length - 1;
  }
}

/**
 * A block sent to the room as one line, so the room's own line reader cannot split it (#115).
 *
 * A plain line stays exactly what it was: the room trims it, and no marker is involved. Only a message whose
 * text contains a newline is framed, and the prefix is a control byte a human cannot type by accident.
 */
export const FRAME = "\u0001M";

export function frameMessage(text: string): string {
  if (!text.includes("\n")) return text;
  return FRAME + Buffer.from(text, "utf8").toString("base64");
}

/** The room side: a framed line back to its text, or null when the line is ordinary. */
export function unframeMessage(line: string): string | null {
  if (!line.startsWith(FRAME)) return null;
  return Buffer.from(line.slice(FRAME.length), "base64").toString("utf8");
}

/**
 * What the room does with one stdin line (#115).
 *
 * A typed line is trimmed exactly as it always was. A framed block keeps every byte, because the strip already
 * decided what the human meant and trimming it here would undo the fix that let the block cross as one line.
 */
export function messageText(line: string): string {
  return unframeMessage(line) ?? line.trim();
}
