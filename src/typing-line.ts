/**
 * The room's typing line: who is composing, painted on the last row of the chat pane (#133).
 *
 * The room prints a finished turn once, when it settles, and nothing while a turn runs (D59) — so the
 * transcript alone cannot tell "thinking" from "stuck". Every chat client answers this where the messages
 * are (Matrix's `m.typing`, Discord's `Typing Start`, Slack's "X is typing"), and #131 put the room's
 * version in the input strip, which is where a reader types rather than where a reader reads.
 *
 * A line a chat client paints this way is not a message: it is never archived, never stored, and never
 * survives the turn that produced it. That is why this module owns a *row* rather than a line of output —
 * the erase before a write and the repaint after it are the whole contract.
 */

import { plainName } from "./colors";

/** Erase the current row and return to its start: the one sequence this module paints. */
export const ERASE = "\r\u001b[2K";

/**
 * What one composing agent says about itself.
 *
 * A phrase per agent, never a shared verb: `dev1 and dev2 are thinking…` is the form the ticket rules out, and its
 * plural verb also hides which of the two is which when the line is cut. The word is `thinking`, not `typing`: the
 * row is painted at dispatch, before the model has produced a token (#144).
 */
const PHRASE = " thinking…";

/** Bold and italic: the row is a status, not a message somebody said (#144). */
const STYLE = "\u001b[1m\u001b[3m";
const RESET = "\u001b[0m";

/** Between two phrases: a separator that cannot be read as part of a handle. */
const SEPARATOR = " · ";

/**
 * The one row: a phrase per composing agent, joined, and fitted to the width it has.
 *
 * The complete line keeps each phrase's punctuation. If it does not fit, truncate that complete line to the
 * available width and retain one final ellipsis as the truncation marker; removing the phrase punctuation first
 * prevents a narrowed row from carrying both a dropped-text marker and a phrase's own ellipsis.
 *
 * The names carry no `@`: this row addresses nobody, and `@` is the mark of an address (#144). Styling is added
 * after the fit, so the escapes are not counted as width.
 */
export function typingLine(handles: readonly string[], width: number, styled = false): string {
  const phrases = handles.map((handle) => `${plainName(handle)}${PHRASE}`);
  if (phrases.length === 0 || width <= 0) return "";
  const complete = phrases.join(SEPARATOR);
  const plain = complete.length <= width ? complete : truncate(complete, width);
  return styled ? `${STYLE}${plain}${RESET}` : plain;
}

function truncate(complete: string, width: number): string {
  const prefix = complete.slice(0, Math.max(0, width - 1)).replaceAll("…", "");
  return `${prefix}…`;
}

export interface TypingSink {
  write(s: string): void;
}

export interface TypingBandOptions {
  /** Where messages go: the room's transcript sink, which is also the archive. Never sees an escape. */
  sink: TypingSink;
  /** Where the row is painted. Defaults to `sink`; the room passes the terminal, so `room.log` stays plain. */
  paint?: TypingSink;
  /** Decided by the caller, like `color`: a wrapped sink cannot be asked whether it is a terminal (#67). */
  tty: boolean;
  /** The colour switch the rest of the room obeys; the row is bold and italic only when it is on (#144). */
  color?: boolean;
  /** The width the row is fitted to, read on every paint so a resize lands on the next write. */
  columns: () => number;
  handleOf: (agentId: string) => string;
}

export interface TypingBand extends TypingSink {
  /**
   * One write to the chat pane, with the row out of its way: erased before, repainted after.
   *
   * A write with no newline is still on screen when it returns, and a row painted into it would be the row
   * a message shares with the line — so the repaint happens only after a line has ended.
   */
  write(s: string): void;
  /**
   * One agent's settled reply: erase, the message, and the row repainted without that agent.
   *
   * The settle happens *here*, not on the client's `settled` event, because the message is written by the
   * caller inside this call. Clearing the row before the append (the event fires before the turn loop
   * appends the record) left the message with nothing to repaint onto, so a sole turn settled as
   * erase-then-erase and the message appeared on the row the line had been on.
   *
   * `paint` returns whether it wrote anything: a turn that produced no text still ends, so the agent leaves
   * the row either way.
   */
  writeTurn(agentId: string, paint: () => boolean): boolean;
  composing(agentId: string): void;
  settled(agentId: string): void;
  /** Erase the row and forget everyone: nothing may be left claiming work when the room stops. */
  clear(): void;
}

export function createTypingBand(opts: TypingBandOptions): TypingBand {
  const paint = opts.paint ?? opts.sink;
  const composingIds = new Set<string>();
  const row = (): string => typingLine([...composingIds].map(opts.handleOf), opts.columns(), opts.color === true);
  // Not a terminal: no escapes at all, and no row — the words would be scrollback the room never said.
  const repaint = (text: string): void => {
    if (opts.tty) paint.write(ERASE + text);
  };
  const erase = (): void => {
    if (opts.tty) paint.write(ERASE);
  };
  return {
    write(s: string): void {
      erase();
      opts.sink.write(s);
      if (s.endsWith("\n")) repaint(row());
    },
    writeTurn(agentId: string, write: () => boolean): boolean {
      erase();
      try {
        return write();
      } finally {
        // A transcript sink can fail after the row was erased. The turn still settled from the
        // coordinator's point of view, so never leave its name painted (or leave the row erased).
        composingIds.delete(agentId);
        repaint(row());
      }
    },
    composing(agentId: string): void {
      composingIds.add(agentId);
      repaint(row());
    },
    settled(agentId: string): void {
      composingIds.delete(agentId);
      repaint(row());
    },
    clear(): void {
      composingIds.clear();
      erase();
    },
  };
}
