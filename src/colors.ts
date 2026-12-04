/**
 * Agent colours: the one file to edit.
 *
 * Each agent gets an RGB triple, and the `[handle]` prefix of its messages is printed in that
 * colour, so a reader can tell who is speaking without parsing the prefix. A handle named inside
 * somebody's text stays plain: colour marks the speaker, never the subject (#70). Nothing else in
 * the repo restates these values.
 *
 * RGB rather than the 16-colour names on purpose: a named colour resolves against the reader's
 * terminal theme, so `red` is one thing in a light theme and another in a dark one. A 24-bit
 * triple looks the same everywhere herdr is running with truecolor.
 */
export type Rgb = [number, number, number];

/** agent id → colour. Edit freely; an agent you remove falls back to the list below. */
export const AGENT_RGB: Record<string, Rgb> = {
  lead: [238, 180, 0], // 🟨, sampled from the system emoji font
  dev1: [5, 93, 242], // 🟦
  dev2: [212, 33, 17], // 🟥, named so the slot cannot decide it (#114)
  reviewer: [185, 49, 255], // 🟪
};

/**
 * Pane-title marks: a title cannot carry an escape (herdr prints it as text), but it can carry a
 * coloured square. Same file as the colour so the two stay edited together.
 */
export const AGENT_MARK: Record<string, string> = {
  lead: "🟨",
  dev1: "🟦",
  dev2: "🟥",
  reviewer: "🟪",
};

/** Marks for agents the table does not name, in slot order. */
export const FALLBACK_MARKS = ["🟩", "🟥", "🟧"];

/** The mark a pane title starts with, so a tab bar tells agents apart at a glance (#72). */
export function markOf(id: string, slot: number): string {
  return AGENT_MARK[id] ?? FALLBACK_MARKS[slot % FALLBACK_MARKS.length]!;
}

/**
 * Agents the table does not name take these in slot order, wrapping around. Sampled the same way,
 * so a fallback agent's text matches the mark in its pane title.
 */
export const FALLBACK_RGB: Rgb[] = [
  [0, 177, 0], // 🟩
  [212, 33, 17], // 🟥
  [255, 138, 4], // 🟧
];

/** `"rgb"` is 24-bit truecolor; `"256"` uses the 256-colour cube when a terminal lacks it. */
export const PALETTE_MODE: "rgb" | "256" = "rgb";

/**
 * The `HH:MM:SS` clock beside a line. Its own colour, in this same file, so a reader can tell the time
 * from the speaker at a glance: it is not an agent's colour, and plain text is what it was before.
 */
export const STAMP_RGB: Rgb = [120, 120, 132];

/**
 * The line an agent's pane carries when a turn finishes cleanly (#113).
 *
 * Bold, because the pane is a log: a state change has to look unlike one more `[tool]` line. It lives here
 * with the other payloads so the escape is named once and tweaked in one place.
 */
export const TURN_DONE_LINE = "\u001b[1mTurn done.\u001b[0m";

const RESET = "\u001b[0m";

/** `r;g;b` in the form the escape needs, or `38;5;n` in 256-colour mode. */
function fg(rgb: Rgb): string {
  if (PALETTE_MODE === "256") return `38;5;${toAnsi256(rgb)}`;
  return `38;2;${rgb[0]};${rgb[1]};${rgb[2]}`;
}

/** The clock, painted in `STAMP_RGB` with the same escape form an agent's tag uses. */
export function paintStamp(stamp: string): string {
  return `\u001b[${fg(STAMP_RGB)}m${stamp}${RESET}`;
}

/** The SGR payload for an agent, or for a fallback slot. */
export function colorOf(id: string, slot: number, table: Record<string, Rgb> = AGENT_RGB): string {
  return fg(table[id] ?? FALLBACK_RGB[slot % FALLBACK_RGB.length]!);
}

/**
 * The speakers that are not agents: the human and the room itself (#114).
 *
 * Fixed by name, never by a roster slot: `supervisor` is the human's line and `room` is the room's own
 * notice. The payload is the whole SGR body for the tag, so bold and colour stay one decision in one file.
 */
export const SPEAKER_STYLE: Record<string, { bold?: boolean; rgb?: Rgb }> = {
  supervisor: { bold: true, rgb: [0, 168, 168] }, // teal, and no agent or fallback is that colour
  room: { bold: true },
};

/** The SGR payload for a speaker that is not an agent, or null when the name is nobody's. */
export function speakerStyle(handle: string): string | null {
  const style = SPEAKER_STYLE[plainName(handle)];
  if (style === undefined) return null;
  const parts: string[] = [];
  if (style.bold === true) parts.push("1");
  if (style.rgb !== undefined) parts.push(fg(style.rgb));
  return parts.join(";");
}

/** Rough 6x6x6 cube mapping, only used when `PALETTE_MODE` is `"256"`. */
function toAnsi256([r, g, b]: Rgb): number {
  const q = (v: number): number => Math.round((v / 255) * 5);
  return 16 + 36 * q(r) + 6 * q(g) + q(b);
}

/**
 * Invert every mention of an agent inside a line of text.
 *
 * Colour marks who is speaking, so a name inside a sentence stays uncoloured (#70); inverse video marks
 * the name as an address rather than a word — `@reviewer verify this` reads as a hand-off (#77). Italic
 * was too quiet to find in a wall of prose, so the mark is a solid block (1715407).
 * Only handles the room knows, and only where the `@` starts a word, so `a@dev1.com` and `@dev12`
 * are left alone.
 */
export function markMentions(text: string, known: (handle: string) => boolean): string {
  return text.replace(/(^|[^\w@])(@[A-Za-z0-9_-]+)/g, (match, lead: string, handle: string) => {
    return known(handle) ? `${lead}\u001b[7m${handle}${RESET}` : match;
  });
}

/** The `[handle]` prefix a room message carries, coloured. The `@` is mention syntax, not the name. */
export function paintTag(handle: string, colour: (handle: string) => string | null): string {
  const code = colour(handle);
  const name = plainName(handle);
  return code === null ? `[${name}]` : `\u001b[${code}m[${name}]${RESET}`;
}

/**
 * The name with the sigil dropped, for anywhere nothing is being addressed: a chat tag, a pane title,
 * the pane's own `working` line. `@` marks an address, so it cannot appear where there is no recipient.
 */
export function plainName(handle: string): string {
  return handle.replace(/^@/, "");
}

/** Drop every escape sequence: `room.log` is meant to be greppable. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

/** `AH_COLOR=1` forces colour, `AH_COLOR=0` or `NO_COLOR` kills it, else the terminal decides. */
export function colorEnabled(env: Record<string, string | undefined>, isTty: boolean): boolean {
  if (env.AH_COLOR === "1") return true;
  if (env.AH_COLOR === "0") return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  return isTty;
}
