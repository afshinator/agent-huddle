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
 * The script the input pane runs (#108).
 *
 * The human types here, not into the transcript: line editing is the shell's, and Enter hands the line to
 * the room pane's stdin — the same path a keystroke took before there were two panes — with `herdr pane
 * run`, which is send-text and Enter in one call (measured).
 *
 * The coordinator's status note arrives through a file tailed in the background, for the same reason the
 * agent panes tail theirs: what happened to a line is a fact the coordinator knows and this pane must not
 * infer from how long the transcript takes to change. `bash`, not `sh`: `read -e` is what makes the arrow
 * keys and history work.
 */
export function inputScript(opts: { roomPane: string; status: string }): string {
  const clear = `printf '\\033[2J\\033[H'`;
  const banner = `printf '%s\\n' 'type here - Enter sends it to the room'`;
  const status = `tail -f ${shellWord(opts.status)} &`;
  const reader = `while IFS= read -r -e -p '> ' line; do herdr pane run ${shellWord(opts.roomPane)} "$line"; done`;
  return `${clear}\n${banner}\n${status}\n${reader}\n`;
}
