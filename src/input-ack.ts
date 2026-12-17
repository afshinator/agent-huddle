/**
 * The room's receipt for a line the human typed (#147).
 *
 * `herdr pane run` answers 0 once it has written the keystrokes, which is not the same as the room having read
 * them: a line written into a pane the room no longer reads looks exactly like a delivered one, and the strip
 * used to clear the box on that answer. So the room counts the human lines that reach its reader and writes the
 * count here, and the strip holds a sent line until the count moves past the value it saw when it sent.
 */

/** How long a sent line may go unacknowledged before the strip takes it back out of the room's hands. */
export const ACK_TIMEOUT_MS = 4000;

/** The count in a receipt file. A missing, empty or unreadable file is zero, not an error. */
export function parseAck(text: string): number {
  const count = Number.parseInt(text.trim(), 10);
  return Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
}

/** What the room writes: the running count of human lines it has read. */
export function formatAck(count: number): string {
  return `${count}\n`;
}
