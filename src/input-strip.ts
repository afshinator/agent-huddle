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
import { readFileSync } from "node:fs";
import { frameMessage, type Action, InputBuffer } from "./input-buffer";
import { INPUT_ROWS } from "./layout";

const CLEAR = "\u001b[2J\u001b[H";
const HINT = "Enter sends · paste fills the box, then Enter · Ctrl-C: discard";

/** How long a `herdr` call may take before the strip stops waiting for it and says so. */
export const SEND_TIMEOUT_MS = 5000;

/** What a send may be given, so a test can drive it without a herdr binary. */
export interface SendOptions {
  spawn?: typeof spawnSync;
  timeoutMs?: number;
  write?: (text: string) => void;
}

export interface StripOptions {
  roomPane: string;
  status: string | null;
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
          ? `input strip: herdr did not answer in ${timeout}ms — the line may or may not have arrived\n`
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
  /** The terminal's height. `INPUT_ROWS` is only the answer when the terminal cannot give one. */
  private height: number;
  /** What the last send handed over, painted where the room's own note goes until the next keystroke. */
  private sent: string | null = null;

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
    // A new keystroke is newer than the last send's confirmation.
    if (chunk !== "") this.sent = null;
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
        this.deliver(frameMessage(text));
        // One line saying what left this pane: a hop that goes nowhere is otherwise invisible to the human and
        // readable only by comparing the transcript with what they thought they typed (#126).
        const lines = text.split("\n").length;
        this.sent = lines === 1 ? "sent one line" : `sent ${lines} lines`;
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
    this.status();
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
    // The room's own note wins over this pane's confirmation: it says what became of the line.
    const status = fromRoom === "" ? (this.sent ?? "") : fromRoom;
    const rows = this.height;
    // The text being typed goes on the prompt's own line, after it, exactly as in any text box: a prompt with a row
    // to itself leaves the caret on an empty line while the characters appear above it, which reads as broken. The
    // paint fits the rows the terminal actually has, because the terminal decides and not the plan (#125): the
    // banner and the room's note are dropped whole when they do not fit, and the "… N earlier" counter counts as
    // one of the text's own rows.
    const banner = `type here — ${HINT}`;
    const prompt = "> ";
    const statusLines = status === "" ? [] : ["", status.trimEnd()];
    const shownBanner = rows >= 2 ? [banner] : [];
    let room = rows - shownBanner.length;
    const shownStatus = statusLines.length <= room - 1 ? statusLines : [];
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
    const lines = [...shownBanner, ...shownStatus, ...above, `${prompt}${current}`];
    // The clear goes before the first line rather than on one of its own: joined into the list it would spend a
    // newline, pushing every row down one and costing a row the pane may not have. And no trailing newline — it
    // moves the cursor a row past the paint, so a pane the paint fills scrolls on every keystroke and the caret
    // sits out of sight (#128).
    (this.opts.out ?? ((text: string) => process.stdout.write(text)))(`${CLEAR}${lines.join("\n")}`);
  }
}

/** Wire the strip to a real terminal. Kept out of `Strip` so tests drive reads without a tty. */
export function main(argv: readonly string[]): number {
  const roomPane = value(argv, "--room");
  if (roomPane === "") {
    process.stderr.write("input strip: --room <pane id> is required\n");
    return 1;
  }
  const strip = new Strip({ roomPane, status: value(argv, "--status") || null });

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
