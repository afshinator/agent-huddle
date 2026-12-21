/**
 * Prints an agent's reply into the room, once, when the turn that produced it has settled.
 *
 * The room used to print every delta as it arrived (#63). With two agents working at once that is a wall of prose
 * from two pens, a line each, alternating — and no way to tell who is still writing. A chat room shows a finished
 * statement under its speaker and marks the ones still composing somewhere else, so this prints the settled
 * message and nothing else: one block per turn, under the handle, in the order the turns settled (#131).
 *
 * The liveness #63 was for has not gone away — the chat pane's own last row carries it, one phrase per agent
 * whose turn is dispatched and not yet settled (#133, D63). What went away is a second, partial copy of the same
 * sentence in the room.
 */
import { paintStamp, paintTag } from "./colors";

export interface ChatSink {
  write(s: string): void;
}

import { stampNow } from "./stamp";

/** How far a continuation line is indented: fixed, so a long handle does not push the text right (#T18). */
const CONTINUATION_INDENT = 4;

/**
 * One room line: the clock, then the tag, then the text, with every continuation line indented four
 * spaces. The clock comes first so a column of times reads top-down, and the handle is not padded —
 * padding it made the text column jump with the roster's longest handle (#T18).
 */
export function roomLine(
  handle: string,
  stamp: string,
  text: string,
  colour: (handle: string) => string | null = () => null,
): string {
  const trailing = text.endsWith("\n");
  const [first = "", ...rest] = (trailing ? text.slice(0, -1) : text).split("\n");
  const body = [first, ...rest.map((line) => (line === "" ? "" : " ".repeat(CONTINUATION_INDENT) + line))].join("\n");
  // The clock takes its own colour, and follows the same switch as the tag: no colour means no escapes
  // anywhere on the line, so `room.log` stays plain.
  const clock = colour(handle) === null ? stamp : paintStamp(stamp);
  return `${clock} ${paintTag(handle, colour)} ${body}${trailing ? "\n" : ""}`;
}

/** A continuation inside one burst: every line starts four spaces in, none carries a tag. */
/**
 * A failure notice's visible text: its first line, bounded to the room's width (#116).
 *
 * The two notice builders in the coordinator are the only callers, and only because those failures already
 * write their whole reason to the agent's pane and `log.jsonl` first — the notice is the one copy the room
 * can afford to shorten. The budget comes from the same `roomLine` the printer uses, so the test asserts
 * the line the human sees rather than a substring of the text. `…` appears only when something was lost, and a
 * line over budget keeps both its head and its tail so the end of a failure survives the cut.
 *
 * Deliberately not applied to every notice: the room-fault and hop-limit notices end on the instruction
 * that is the reason they exist, so shortening them would delete what they were for.
 */
export function noticeSummary(text: string, width: number): string {
  const first = text.split("\n")[0] ?? "";
  const multiline = text.includes("\n");
  const budget = Math.max(1, width - roomLine("room", stampNow(), "· ").length);
  if (!multiline && first.length <= budget) return first;
  if (first.length > budget) {
    if (budget <= 1) return "…";
    const head = Math.ceil((budget - 1) * 0.6);
    const tail = budget - 1 - head;
    return `${first.slice(0, head)}…${tail > 0 ? first.slice(-tail) : ""}`;
  }
  return `${first.slice(0, Math.max(0, budget - 1))}…`;
}

export class ChatStream {
  constructor(
    private readonly sink: ChatSink,
    private readonly handleOf: (agentId: string) => string,
    /** SGR payload for a handle, or null when colour is off: only the prefix is painted (#70). */
    private readonly colourOf: (handle: string) => string | null = () => null,
    /** Styling for a finished line: mentions are marked there, not in the prefix (#77). */
    private readonly styleOf: (text: string) => string = (text) => text,
    /** The clock printed beside a speaker: a room with three agents needs the times (T17). */
    private readonly stamp: () => string = stampNow,
  ) {}

  /**
   * An agent's settled text, from the transcript record that follows every turn.
   *
   * The only place agent prose reaches the room. A turn that produced no text prints nothing, and a message
   * is never printed twice: the record is appended once per turn, and this is called from that append.
   *
   * The line is terminated here. `roomLine` adds a newline only when the text already ends with one, because the
   * streaming path always handed it lines; a settled message is the provider's text as it stands, so without this
   * three agents answering one question printed as one line (`@dev1 answer one@dev2 answer two…`) — the defect this
   * shape of the room made visible (#131).
   */
  record(agentId: string, text: string | null): boolean {
    const body = text ?? "";
    if (body.trim() === "") return false;
    const line = body.endsWith("\n") ? body : `${body}\n`;
    this.sink.write(roomLine(this.handleOf(agentId), this.stamp(), this.styleOf(line), this.colourOf));
    return true;
  }
}
