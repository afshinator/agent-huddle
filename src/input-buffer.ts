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
const INTERRUPT = "\u0003"; // Ctrl-C
const EOT = "\u0004"; // Ctrl-D on an empty buffer ends the strip
const ERASE_LINE = "\u0015"; // Ctrl-U
const ERASE_WORD = "\u0017"; // Ctrl-W
const ESC = "\u001b";

/** Ctrl characters the reader ignores rather than inserting into the text. */
const IGNORED = new Set(["\u0001", "\u0002", "\u0005", "\u0006", "\u0007", "\u000b", "\u000c", "\u000e",
  "\u000f", "\u0010", "\u0011", "\u0012", "\u0013", "\u0014", "\u0016", "\u0018", "\u0019",
  "\u001a", "\u001c", "\u001d", "\u001e", "\u001f"]);

/** Readline's unix-word-rubout: erase the previous whitespace-delimited word, including trailing spaces (#162). */
function eraseWord(text: string): string {
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1]!)) end -= 1;
  while (end > 0 && !/\s/.test(text[end - 1]!)) end -= 1;
  return text.slice(0, end);
}

/** Readline's unix-line-discard: erase back to the start of the current line, keeping earlier lines (#162). */
function eraseLine(text: string): string {
  return text.slice(0, text.lastIndexOf("\n") + 1);
}

export class InputBuffer {
  /** What the human has, exactly as typed: newlines included, spaces kept. */
  buffer = "";
  /** True when the buffer holds a pasted block rather than a typed line. Enter sends either (#115). */
  block = false;

  /**
   * Feed one read.
   *
   * A chunk that carries more than one line is a paste, because a human typing cannot deliver two lines in one
   * read. That is the whole detection: the text fills the buffer with its newlines, nothing is sent, and the
   * human's own Enter sends it.
   */
  feed(chunk: string): Action[] {
    if (chunk === "") return [];
    const actions: Action[] = [];
    const pasted = this.isPaste(chunk);
    if (pasted && !this.block) {
      // What was typed stays: a human addresses someone and then pastes what they are on about, and clearing here
      // threw that address away with nobody dispatched (#145).
      this.block = true;
    }
    for (const ch of chunk) {
      // Inside a paste its newlines are content, not the Enter key: a block arrives whole and waits for the
      // human's own Enter, which comes as its own read.
      if (pasted && (ch === ENTER || ch === ENTER_LF)) {
        this.buffer += "\n";
        continue;
      }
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
  /** The bytes of the sequence in progress, including its `[` or `O` introducer. */
  private sequence = "";

  /** One key. Null when the key only changed the buffer and owes no action of its own. */
  private one(ch: string): Action | null {
    // A terminal sends arrows, Home, End and Delete as escape sequences, and this reader has no use for any of
    // them: without this they would be pasted into the message as raw control bytes. A CSI (`ESC [ ...`) or SS3
    // (`ESC O x`) sequence ends at its first byte in `@`-`~`; anything else after ESC is an Alt chord.
    if (this.escape === 2) {
      if (ch >= "@" && ch <= "~") {
        this.escape = 0;
        this.applySequence(this.sequence + ch);
        return null;
      }
      this.sequence += ch;
      return null;
    }
    if (this.escape === 1) {
      if (ch === BACKSPACE || ch === BACKSPACE_ALT) {
        this.escape = 0;
        this.buffer = eraseWord(this.buffer);
        return null;
      }
      if (ch === "[" || ch === "O") {
        this.escape = 2;
        this.sequence = ch;
        return null;
      }
      this.escape = 0;
      return null;
    }
    if (ch === ESC) {
      this.escape = 1;
      return null;
    }
    if (ch === ENTER || ch === ENTER_LF) {
      // Enter sends, always: a pasted block is sent by the same key that sends a typed line, because that is
      // what a text box does. The only way to get a newline into the buffer is to paste one (#115).
      const text = this.buffer;
      const block = this.block;
      this.buffer = "";
      this.block = false;
      return { kind: "send", text, block };
    }
    if (ch === BACKSPACE || ch === BACKSPACE_ALT) {
      this.buffer = this.buffer.slice(0, -1);
      return null;
    }
    if (ch === ERASE_WORD) {
      this.buffer = eraseWord(this.buffer);
      return null;
    }
    if (ch === ERASE_LINE) {
      this.buffer = eraseLine(this.buffer);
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
   * Decode the erase keys that arrive in CSI form; every other sequence is swallowed (#162).
   *
   * CSI-u Backspace (`ESC [ 127 ; mods u`) carries its modifier, so alt/ctrl erase a word while plain Backspace
   * still deletes one character. CSI `3~` Delete has no cursor to act forward on and the reopened reproduction
   * feeds it where a word erase is expected, so every `3;<mods>~` erases the previous word.
   */
  private applySequence(seq: string): void {
    if (!seq.startsWith("[")) return;
    const final = seq[seq.length - 1];
    const params = seq.slice(1, -1).split(";");
    if (final === "u") {
      const code = Number(params[0]);
      const mods = Number(params[1] ?? "1");
      const word = ((mods - 1) & 6) !== 0;
      if (code === 127 || code === 8) {
        this.buffer = word ? eraseWord(this.buffer) : this.buffer.slice(0, -1);
      } else if (code === 117 && ((mods - 1) & 4) !== 0) {
        this.buffer = eraseLine(this.buffer);
      } else if (code === 119 && ((mods - 1) & 4) !== 0) {
        this.buffer = eraseWord(this.buffer);
      }
      return;
    }
    if (final === "~" && Number(params[0]) === 3) this.buffer = eraseWord(this.buffer);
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

/**
 * A block crosses the room's line reader as one line, and that line carries the size it claims to be.
 *
 * The size is what makes a damaged block visible: base64 decodes whatever bytes it is given, so a line cut
 * short at the terminal's own buffer would arrive as a shorter message rather than as a failure. Framing
 * happens only on the wire, so there is nothing stored to migrate.
 */
export function frameMessage(text: string): string {
  if (!text.includes("\n")) return text;
  return `${FRAME}${Buffer.byteLength(text, "utf8")}:${Buffer.from(text, "utf8").toString("base64")}`;
}

/** A frame's text, why it is unreadable, or null when the line is not a frame at all. */
type FrameParse = { text: string } | { damage: string } | null;

function parseFrame(line: string): FrameParse {
  if (!line.startsWith(FRAME)) return null;
  const rest = line.slice(FRAME.length);
  const at = rest.indexOf(":");
  if (at === -1) return { damage: "the block arrived without its size" };
  const declared = Number(rest.slice(0, at));
  if (!Number.isInteger(declared) || declared < 1) return { damage: "the block arrived with an unreadable size" };
  const body = rest.slice(at + 1);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body)) return { damage: "the block arrived with characters base64 cannot carry" };
  const decoded = Buffer.from(body, "base64");
  if (decoded.length !== declared) {
    return { damage: `the block arrived short: ${decoded.length} of ${declared} bytes` };
  }
  return { text: decoded.toString("utf8") };
}

/** The room side: a framed line back to its text, or null when the line is ordinary or unreadable. */
export function unframeMessage(line: string): string | null {
  const parsed = parseFrame(line);
  return parsed === null || "damage" in parsed ? null : parsed.text;
}

/**
 * Why a line that looks like a block cannot be read, or null when it is fine or is not a block.
 *
 * The room asks this before deciding what to store: a block it cannot decode is announced, never kept as
 * text, because the base64 of a human's message stored in the transcript is worse than a notice (#126).
 */
export function damagedFrame(line: string): string | null {
  const parsed = parseFrame(line);
  return parsed !== null && "damage" in parsed ? parsed.damage : null;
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
