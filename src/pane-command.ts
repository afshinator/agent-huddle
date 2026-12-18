import { shellWord } from "./shell";

/**
 * The script a pane runs (D7, §9.2).
 *
 * A pane cannot tail a file and read a keyboard at once, so a writable pane runs
 * the tail in the background and a reader in the foreground. The order matters: a
 * POSIX background job gets its stdin from /dev/null, so a backgrounded reader never
 * sees a keystroke — measured, not assumed.
 *
 * A read-only pane runs the tail alone behind a banner: without it, typing looks
 * accepted and is silently dropped.
 *
 * The script goes to a file and the pane runs `sh <file>`. `herdr pane run` types its
 * arguments into the pane shell one word per argument, so an inline `sh -c '...'`
 * loses its quoting and the pane runs garbage — measured, not assumed.
 */
export function paneScript(opts: { stream: string; inbox: string | null }): string {
  // herdr restores a pane's terminal session, so without clearing, the previous boot's lines
  // sit above this one's and a fresh pane looks busy (#61).
  const clear = `printf '\\033[2J\\033[H'`;
  const tail = `exec tail -f ${shellWord(opts.stream)}`;
  if (opts.inbox === null) {
    return `${clear}\nprintf '%s\\n' 'read-only - type in the chat pane'\n${tail}\n`;
  }
  const follower = `tail -f ${shellWord(opts.stream)} &`;
  const reader = `while IFS= read -r line; do printf '%s\\n' "$line" >> ${shellWord(opts.inbox)}; done`;
  return `${clear}\n${follower}\n${reader}\n`;
}

/**
 * The script the input pane runs (#108, #115).
 *
 * The human types here, not into the transcript: a keystroke becomes one room message, and a pasted block is
 * held until the human sends it. The reader moved from `read -e` to `src/input-strip.ts` because readline
 * accepts on every newline, which is what split a paste into one message per line (#115). The script is now
 * two lines: clear the pane, then exec the reader in this terminal with the room pane's id.
 *
 * The coordinator's status note is read by the reader itself rather than tailed here, because in raw mode a
 * background tail would draw into the line the human is editing.
 */
export function inputScript(opts: {
  roomPane: string;
  status: string;
  ack: string;
  relay: string;
  bun: string;
  strip: string;
}): string {
  const clear = `printf '\\033[2J\\033[H'`;
  const exec = `exec ${shellWord(opts.bun)} ${shellWord(opts.strip)} --room ${shellWord(opts.roomPane)} --status ${shellWord(opts.status)} --ack ${shellWord(opts.ack)} --relay ${shellWord(opts.relay)}`;
  return `${clear}\n${exec}\n`;
}
