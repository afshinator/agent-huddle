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
const HINT = "Enter sends · Ctrl-V: paste block (Enter=line, Ctrl-V sends) · Ctrl-C: discard";

export interface StripOptions {
  roomPane: string;
  status: string | null;
  /** How tall the pane is, so a tall block is windowed instead of scrolled (#115). */
  rows?: number;
  /** How this program hands a finished message to the room pane. Injected so a test can watch it. */
  send?: (line: string) => void;
  out?: (text: string) => void;
}

function herdrSend(roomPane: string): (line: string) => void {
  return (line) => {
    // `pane run` is send-text and Enter in one call: the room reads a line and trims it, as it always has.
    const result = spawnSync("herdr", ["pane", "run", roomPane, line], { encoding: "utf8" });
    if (result.status !== 0) {
      process.stderr.write(`input strip: herdr refused the line: ${result.stderr ?? ""}\n`);
    }
  };
}

export class Strip {
  private readonly input = new InputBuffer();
  private statusText = "";

  constructor(private readonly opts: StripOptions) {}

  /** One read of bytes. Returns true when the strip should end. */
  feed(chunk: string): boolean {
    for (const action of this.input.feed(chunk)) {
      if (this.apply(action)) return true;
    }
    return false;
  }

  private apply(action: Action): boolean {
    switch (action.kind) {
      case "send": {
        const text = action.text;
        // A block is framed; a plain line is what it was. A block with nothing in it is not worth a message.
        if (action.block && text.trim() === "") {
          this.render();
          return false;
        }
        this.deliver(frameMessage(text));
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
    (this.opts.send ?? herdrSend(this.opts.roomPane))(line);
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
    const status = this.status();
    // The strip is `INPUT_ROWS` tall, so a block taller than the pane must show its tail rather than scroll
    // the banner and the prompt out of sight: a paste of ten lines would otherwise paint the pane away. The
    // banner and the footer are the only fixed lines; the status note costs two when the room wrote one.
    const rows = this.opts.rows ?? INPUT_ROWS;
    const chrome = status === "" ? 2 : 4;
    const visible = Math.max(1, rows - chrome);
    const all = this.input.buffer.split("\n");
    const head = all.length > visible ? [`… ${all.length - visible} earlier line(s)`] : [];
    const body = [...head, ...all.slice(-visible)].join("\n");
    const lines = [
      CLEAR,
      `type here — ${HINT}`,
      ...(status === "" ? [] : ["", status.trimEnd()]),
      body,
      this.input.block ? "── Ctrl-V sends · Ctrl-C discards ──" : ">",
    ];
    (this.opts.out ?? ((text: string) => process.stdout.write(text)))(`${lines.join("\n")}\n`);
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
