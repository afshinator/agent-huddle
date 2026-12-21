/**
 * The input strip's program: the pty the human types in, one read at a time (#115).
 *
 * It replaces a `read -e` loop, because readline accepts a line the moment it sees a newline, so a pasted
 * block arrived as one message per line and every message lost its leading and trailing spaces. Here the
 * reader keeps the text as bytes until the human sends it, and a block leaves as one framed line so the
 * room's own line reader cannot split it again.
 *
 * What this program cannot do without a live terminal is verified by hand, not by the suite: raw mode,
 * echoing, and whether the bytes arrive in the chunks this relies on. `docs/runs/` holds that probe.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { frameMessage, type Action, InputBuffer } from "./input-buffer";
import { formatDuration } from "./duration";
import { ACK_TIMEOUT_MS, parseAck } from "./input-ack";
import { INPUT_ROWS } from "./layout";

const CLEAR = "\u001b[2J\u001b[H";
/** How long a `herdr` call may take before the strip stops waiting for it and says so. */export const SEND_TIMEOUT_MS = 5000;

/**
 * The longest serialized line the room pane's canonical tty can hold, newline included (#167).
 * macOS `MAX_CANON` is 1024 bytes; a line at or above it fills the tty input buffer and wedges the pane.
 */
export const PANE_LINE_LIMIT_BYTES = 1024;

/** True when a line plus the newline `herdr pane run` types fits the pane's canonical input buffer. */
export function fitsPaneLine(line: string): boolean {
  return Buffer.byteLength(line, "utf8") + 1 <= PANE_LINE_LIMIT_BYTES;
}

/** What a send may be given, so a test can drive it without a herdr binary. */
export interface SendOptions {
  spawn?: typeof spawnSync;
  timeoutMs?: number;
  write?: (text: string) => void;
}

export interface StripOptions {
  roomPane: string;
  status: string | null;
  /** The room's receipt file: the count of human lines its reader has taken (#147). */
  ack?: string | null;
  /** The file the room reads instead when the pane's write path is dead (#148). */
  relay?: string | null;
  /** How long an unacknowledged line is given before it is taken back. */
  ackTimeoutMs?: number;
  /** The clock the receipt wait reads, so a test does not sleep. */
  now?: () => number;
  /** The terminal's own height. Defaults to what this process's stdout reports (#125). */
  rows?: number;
  /** How this program hands a finished message to the room pane. Injected so a test can watch it. */
  send?: (line: string) => void;
  out?: (text: string) => void;
  /** What the send does while a test watches it: the real `herdr` call, or a stand-in (#126). */
  sendOptions?: SendOptions;
}

export function herdrSend(roomPane: string, opts: SendOptions = {}): (line: string) => void {
  const spawn = opts.spawn ?? spawnSync;
  const timeout = opts.timeoutMs ?? SEND_TIMEOUT_MS;
  const write = opts.write ?? ((text: string) => process.stderr.write(text));
  return (line) => {
    // `pane run` is send-text and Enter in one call: the room reads a line and trims it, as it always has.
    // The timeout is what keeps a wedged herdr from freezing the reader, which would also stop the repaint
    // and swallow Ctrl-C (#126). SIGKILL, not the default SIGTERM: a child that ignores TERM makes spawnSync
    // wait for it anyway — measured, the call returned only when the child finished (#126).
    const result = spawn("herdr", ["pane", "run", roomPane, line], {
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
    });
    if (result.status === 0) return;
    if (result.error?.message) {
      // A process that never started or was killed says why here; `stderr` is empty in exactly those cases.
      const timedOut = (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
      write(
        timedOut
          ? `input strip: herdr did not answer in ${formatDuration(timeout)} — the line may or may not have arrived\n`
          : `input strip: herdr did not take the line: ${result.error.message}\n`,
      );
      return;
    }
    if (result.signal !== null && result.signal !== undefined) {
      write(`input strip: herdr was killed by ${result.signal} — the line may or may not have arrived\n`);
      return;
    }
    write(`input strip: herdr exited ${result.status ?? "with no status"}: ${result.stderr ?? "no reason given"}\n`);
  };
}

export class Strip {
  private readonly input = new InputBuffer();
  private statusText = "";
  /** Lines handed to the room and not yet acknowledged by its reader (#147). */
  private pending: {
    texts: string[];
    block: boolean;
    baseline: number;
    at: number;
    /** The channel the batch is on; later lines join it so two channels cannot reorder the human's lines (#167). */
    channel: "pane" | "relay";
    /** Whether a relay attempt has happened, so a relayed line is never appended a second time (#148, #167). */
    relayAttempted: boolean;
  } | null = null;
  /** What the strip says above the prompt when a line did not arrive; cleared by the next keystroke. */
  private notice = "";
  /** Lines waiting behind a pane batch, so an oversized line does not overtake it on the relay (#167). */
  private deferred: { text: string; block: boolean }[] = [];
  /** The terminal's height. `INPUT_ROWS` is only the answer when the terminal cannot give one. */
  private height: number;

  constructor(private readonly opts: StripOptions) {
    this.height = opts.rows ?? process.stdout.rows ?? INPUT_ROWS;
  }

  /** The pane changed size (#125). A strip that keeps painting the old height scrolls itself away. */
  setRows(rows: number): void {
    if (rows === this.height) return;
    this.height = rows;
    this.render();
  }

  /** One read of bytes. Returns true when the strip should end. */
  feed(chunk: string): boolean {
    // The note about the last line goes on the first keystroke after it, like the room's own note.
    this.notice = "";
    for (const action of this.input.feed(chunk)) {
      if (this.apply(action)) return true;
    }
    return false;
  }

  private apply(action: Action): boolean {
    switch (action.kind) {
      case "send": {
        const text = action.text;
        // A block is framed; a plain line is what it was. Nothing at all is not worth a message: the room drops
        // an empty line anyway, so sending one would only paint a confirmation of nothing.
        if (text.trim() === "") {
          this.render();
          return false;
        }
        if (!this.clearAcked()) {
          // The deferred lines could not be relayed and are back in the box; keep this line behind them.
          this.input.buffer = this.input.buffer === "" ? text : `${this.input.buffer}\n${text}`;
          this.input.block = this.input.block || action.block;
          this.statusText = "";
          this.render();
          return false;
        }
        const line = frameMessage(text);
        // A pane batch still owns the pane channel: a relay-bound line waits behind it, and anything after that
        // waits behind the wait, so the room sees the human's lines in the order they were sent (#167).
        if (this.relayAvailable() && this.deferred.length > 0) {
          this.deferred.push({ text, block: action.block });
          this.statusText = "";
          this.render();
          return false;
        }
        const needsRelay = this.relayAvailable() && !fitsPaneLine(line);
        if (this.pending !== null) {
          if (this.pending.channel === "relay") {
            if (!this.appendRelay([text])) {
              this.restoreLine(text, action.block);
              return false;
            }
            this.pending = { ...this.pending, texts: [...this.pending.texts, text], block: this.pending.block || action.block };
          } else if (needsRelay) {
            this.deferred.push({ text, block: action.block });
          } else {
            this.deliver(line);
            this.pending = { ...this.pending, texts: [...this.pending.texts, text], block: this.pending.block || action.block };
          }
          this.statusText = "";
          this.render();
          return false;
        }
        // Read the receipt before the write, not after: the room can take the line and count it while herdr is
        // still returning, and a baseline read after the send would swallow that acknowledgement — the strip would
        // then take back a line the room already had.
        const baseline = this.ackNow();
        const at = this.clock();
        const viaRelay = needsRelay;
        if (viaRelay) {
          if (!this.appendRelay([text])) {
            this.restoreLine(text, action.block);
            return false;
          }
        } else {
          this.deliver(line);
        }
        // Nothing is painted for a send that worked: the room's transcript shows the line, which is how every chat
        // client confirms a message. Only a send that failed is said out loud (#126).
        // A send that herdr accepted is not a line the room read (#147): the text is held until the room's own
        // count moves, so a line written into a pane nobody reads comes back instead of vanishing. A second line
        // sent while the first is unacknowledged joins the same batch, so a fast typist loses neither.
        if (this.opts.ack !== null && this.opts.ack !== undefined && baseline !== null) {
          this.pending = {
            texts: [text],
            block: action.block,
            baseline,
            at,
            channel: viaRelay ? "relay" : "pane",
            relayAttempted: viaRelay,
          };
        }
        this.statusText = "";
        this.render();
        return false;
      }
      case "discard":
        // Ctrl-C throws the block away; the repaint below is what tells the human it went.
        return false;
      case "quit":
        return true;
      case "redraw":
        this.render();
        return false;
    }
  }

  /** Read the status note and repaint if it changed; the poll is the pane's paint, not a fact about the room. */
  statusNow(): void {
    this.checkAck();
    this.status();
  }

  /** The count of human lines the room has read, or null when it cannot say (#147). */
  private ackNow(): number | null {
    if (this.opts.ack === null || this.opts.ack === undefined) return null;
    try {
      const text = readFileSync(this.opts.ack, "utf8");
      // A missing file or an empty one is not a failed line: it is a room that keeps no receipt, or a read that
      // landed inside the room's own write. Claiming the room dropped the line on that evidence would take back a
      // line it may well have taken, which is worse than the silence.
      if (text.trim() === "") return null;
      return parseAck(text);
    } catch {
      return null;
    }
  }

  private clock(): number {
    return (this.opts.now ?? (() => performance.now()))();
  }

  private relayAvailable(): boolean {
    return this.opts.relay !== null && this.opts.relay !== undefined;
  }

  /** Append lines to the relay in order, saying so when the file cannot be written. */
  private appendRelay(texts: readonly string[]): boolean {
    const path = this.opts.relay;
    if (path === null || path === undefined) return false;
    try {
      appendFileSync(path, texts.map((text) => `${frameMessage(text)}\n`).join(""), "utf8");
      return true;
    } catch (error) {
      this.notice = `the relay could not take that line: ${error instanceof Error ? error.message : String(error)}`;
      return false;
    }
  }

  /** Put one line back in the box after a relay write failed. */
  private restoreLine(text: string, block: boolean): void {
    this.input.buffer = this.input.buffer === "" ? text : `${text}\n${this.input.buffer}`;
    this.input.block = this.input.block || block;
    this.statusText = "";
    this.render();
  }

  /** Clear a counted batch and flush anything that was waiting behind it on the pane channel. */
  private clearAcked(): boolean {
    const pending = this.pending;
    if (pending === null) return this.deferred.length === 0 ? true : this.flushDeferred();
    const counted = this.ackNow();
    if (counted === null) return true;
    if (counted - pending.baseline < pending.texts.length) return true;
    this.pending = null;
    return this.flushDeferred();
  }

  /** Send lines that waited behind a pane batch over the relay, now that the pane batch is settled. */
  private flushDeferred(): boolean {
    if (this.deferred.length === 0) return true;
    const items = this.deferred;
    const needsAck = this.opts.ack !== null && this.opts.ack !== undefined;
    const baseline = this.ackNow();
    // A receipt mid-write is not evidence: keep the queue and try again on the next poll.
    if (needsAck && baseline === null) return true;
    const at = this.clock();
    if (!this.appendRelay(items.map((item) => item.text))) {
      this.deferred = [];
      this.input.buffer = items.map((item) => item.text).join("\n");
      this.input.block = items.some((item) => item.block);
      return false;
    }
    this.deferred = [];
    if (needsAck && baseline !== null) {
      this.pending = {
        texts: items.map((item) => item.text),
        block: items.some((item) => item.block),
        baseline,
        at,
        channel: "relay",
        relayAttempted: true,
      };
    }
    return true;
  }

  /**
   * Take an unacknowledged line back out of the room's hands.
   *
   * The text goes back into the box rather than being lost, because a room that stopped reading its stdin cannot be
   * told apart from one that never saw the write: the human's line is the only copy, and the next attempt is theirs
   * to make once something is said (#147).
   */
  private checkAck(): void {
    const pending = this.pending;
    if (pending === null) {
      // Deferred lines can be waiting on a receipt that was mid-write when the pane batch cleared (#167).
      if (this.deferred.length > 0) this.flushDeferred();
      return;
    }
    // The receipt is a count, so it says how many of this batch the room took, not merely that something arrived.
    const counted = this.ackNow();
    if (counted === null) return;
    const taken = counted - pending.baseline;
    if (taken >= pending.texts.length) {
      this.pending = null;
      this.flushDeferred();
      return;
    }
    const waited = this.clock() - pending.at;
    if (waited < (this.opts.ackTimeoutMs ?? ACK_TIMEOUT_MS)) return;
    // The pane's write path answered and the room never counted the line, so the line goes down the one channel
    // that does not depend on herdr: a file the room reads. One attempt per batch, then the text comes back.
    const lost = pending.texts.slice(Math.max(0, taken));
    if (!pending.relayAttempted && this.relayAvailable() && lost.length > 0) {
      const waiting = this.deferred;
      if (this.appendRelay([...lost, ...waiting.map((item) => item.text)])) {
        this.deferred = [];
        this.pending = {
          ...pending,
          texts: [...pending.texts, ...waiting.map((item) => item.text)],
          block: pending.block || waiting.some((item) => item.block),
          channel: "relay",
          relayAttempted: true,
          at: this.clock(),
        };
        return;
      }
    }
    // Only the lines the room did not count come back: the ones it did take are already in the transcript, and a
    // restored copy of those would be the human sending them twice.
    const deferredTexts = this.deferred.map((item) => item.text);
    const deferredBlock = this.deferred.some((item) => item.block);
    this.deferred = [];
    this.pending = null;
    this.input.buffer = [...lost, ...deferredTexts].join("\n");
    this.input.block = pending.block || deferredBlock;
    this.notice = `the room did not take that line (pane ${this.opts.roomPane}) — it is back in the box`;
    this.render();
  }

  private deliver(line: string): void {
    (this.opts.send ?? herdrSend(this.opts.roomPane, this.opts.sendOptions ?? {}))(line);
  }

  /** The status note the room wrote, read at paint time: what happened to a line is not this pane's guess. */
  private status(): string {
    if (this.opts.status === null) return "";
    try {
      const text = readFileSync(this.opts.status, "utf8").trim();
      if (text !== this.statusText) {
        this.statusText = text;
        this.render();
      }
      return text;
    } catch {
      return "";
    }
  }

  render(): void {
    const fromRoom = this.status();
    // The room's own note is the only thing that goes above the prompt: it says what became of the last line when
    // something went wrong. A send that worked says nothing here — the transcript already has it. The strip's own
    // notice is what the room cannot say about itself: that it never took the line (#147).
    const status = this.notice !== "" ? this.notice : fromRoom;
    const rows = this.height;
    // Nothing permanent is painted but the prompt and what is being typed. A pane two rows tall spends half its
    // height on anything else, and a hint nobody can dismiss is text the human has already read: the keys are
    // printed in the transcript once, at boot, where they scroll away. The note from the room is transient — it
    // appears when there is something to say about the last line and goes on the next keystroke.
    const prompt = "> ";
    const statusLines = status === "" ? [] : ["", status.trimEnd()];
    let room = rows - statusLines.length;
    const shownStatus = room >= 1 ? statusLines : [];
    room -= shownStatus.length;
    // One row always belongs to the prompt line; what is left shows the earlier lines of a block.
    const available = Math.max(1, room);
    const all = this.input.buffer.split("\n");
    let shown = all;
    const head: string[] = [];
    if (all.length > available) {
      // The counter competes for the same rows as the lines it counts: with one row to spare there is room for a
      // line, not for a line and a count of the ones it replaced.
      const withCounter = available - 1 >= 1 ? 1 : 0;
      const keep = Math.max(1, available - withCounter);
      shown = all.slice(-keep);
      if (withCounter === 1) head.push(`… ${all.length - keep} earlier line(s)`);
    }
    const above = [...head, ...shown.slice(0, -1)];
    const current = shown[shown.length - 1] ?? "";
    const lines = [...shownStatus, ...above, `${prompt}${current}`];
    // The paint is bottom-anchored with an absolute move, not with newlines: a chat input belongs on the pane's last
    // row, and padding with newlines would scroll the pane the moment the padding outran its height (#128). No
    // trailing newline either — it moves the cursor a row past the paint, so the caret sits off screen.
    const top = Math.max(1, rows - (lines.length - 1));
    (this.opts.out ?? ((text: string) => process.stdout.write(text)))(
      `${CLEAR}\u001b[${top};1H${lines.join("\n")}`,
    );
  }
}

/** Wire the strip to a real terminal. Kept out of `Strip` so tests drive reads without a tty. */
export function main(argv: readonly string[]): number {
  const roomPane = value(argv, "--room");
  if (roomPane === "") {
    process.stderr.write("input strip: --room <pane id> is required\n");
    return 1;
  }
  const strip = new Strip({
    roomPane,
    status: value(argv, "--status") || null,
    ack: value(argv, "--ack") || null,
    relay: value(argv, "--relay") || null,
  });

  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  strip.render();
  process.stdin.on("data", (chunk: Buffer) => {
    if (strip.feed(chunk.toString("utf8"))) {
      process.stdin.setRawMode?.(false);
      process.stdin.pause();
      process.exit(0);
    }
  });
  // The pane can be resized under the strip (#125): repaint to the new height rather than scroll it.
  process.stdout.on("resize", () => strip.setRows(process.stdout.rows ?? INPUT_ROWS));
  // The room writes its note without telling this pane, so the paint is what goes and looks.
  const timer = setInterval(() => strip.statusNow(), 500);
  // A closed stdin is a closed room: the strip must not outlive the pane's input for ever.
  process.stdin.on("end", () => {
    process.stdin.setRawMode?.(false);
    process.exit(0);
  });
  process.on("exit", () => {
    clearInterval(timer);
    process.stdin.setRawMode?.(false);
  });
  return 0;
}

function value(argv: readonly string[], flag: string): string {
  const at = argv.indexOf(flag);
  return at === -1 ? "" : (argv[at + 1] ?? "");
}

// A non-zero answer is a refusal and exits; a zero one leaves the reader running, because its stdin listener
// and the status poll are what keep this process alive. Exiting here would close the strip before a keystroke.
if (import.meta.main) {
  const refused = main(process.argv.slice(2));
  if (refused !== 0) process.exit(refused);
}
