/**
 * Pane layout for a room: where the chat pane and each agent pane go.
 *
 * The numbers below are the only place they are defined. Change a floor here and every
 * consumer follows; nothing else in the code or the docs restates them.
 *
 * Measured inputs (pi-herdr-panes/SPEC.md, live probes): `herdr pane split --ratio r` means the
 * *existing* pane keeps `r`; equal slices of one base pane use `(n-k)/(n-k+1)`; splitting with a
 * flat 0.5 once per pane produces a staircase, not slices.
 */

/** A pane narrower than this is not a usable log tail: 64 columns fits 80-char lines wrapped once. */
export const MIN_PANE_COLS = 64;

/** Fewer rows than this and a turn cannot be read without scrolling. */
export const MIN_PANE_ROWS = 8;

/** The chat pane must stay wide enough for room messages; below this the room is unreadable. */
export const MIN_CHAT_COLS = 100;

/** Eight agent panes can stack above this many rows; below it the chat is a letterbox. */
export const MIN_CHAT_ROWS = 24;

/** Width over height, in cells, that reads well: 80x26 is about 3.0. */
export const TARGET_ASPECT = 3.0;

/** Share of the tab the chat pane keeps when the agent region is carved from it. */
export const CHAT_SHARE = 0.5;

/**
 * Rows reserved at the bottom of the chat pane for the line the human types (#108).
 *
 * Four: a banner, the status note that says what happened to the last line, and two rows for the line being
 * written — a wrapped sentence stays readable at one row, and two is where a real instruction fits (#113).
 * The banner and the status share the pane because a prompt with no instructions is the state this strip was
 * built to end.
 */
/**
 * Rows reserved at the bottom of the tab for the line the human types (#108).
 *
 * The strip is the last row of the tab, full width, under everything else, because that is where a chat input
 * belongs: the transcript and the agents keep the rows above it. `INPUT_ROWS` is what the strip's terminal gets;
 * the pane's rectangle is `STRIP_BORDER_ROWS` taller than that, so the carve asks for both, and the strip paints to
 * whatever its terminal reports anyway (D58, #125).
 */
export const INPUT_ROWS = 4;

/**
 * The rows a `pane split --direction down` costs the pane it creates before that pane's terminal begins.
 *
 * Measured against this herdr, twice: a split whose rectangle is 28 rows gives `tput lines` 26, and one at 21 gives
 * 19. `pane list` and `pane get` report `scroll.viewport_rows` as 26 and 19, so the terminal and the pane's own
 * viewport agree and only the rectangle carries the two border rows. Reserving `INPUT_ROWS` rectangles therefore
 * handed the strip two rows rather than four, and the boot notice about a short strip was true on every launch.
 */
export const STRIP_BORDER_ROWS = 2;

/**
 * The floors a tab gets when it cannot meet the readable ones (f8d273e).
 *
 * A terminal narrower than the readable floors was refused outright — "open the room in a bigger tab" — which is
 * an instruction a human on a fixed terminal cannot follow. A small room beats no room: the plan relaxes to these
 * and the room says once that its panes are below the readable size.
 */
export const SMALL_CHAT_COLS = 80;
export const SMALL_CHAT_ROWS = 12;
export const SMALL_PANE_COLS = 40;
export const SMALL_PANE_ROWS = 5;
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutPlan {
  orientation: "above" | "beside";
  chat: Rect;
  /** The strip inside the chat region where the human types, when one was asked for (#108). */
  input: Rect | null;
  panes: Rect[];
  columns: number;
  rows: number;
}

/** Equal slices of one base pane, as herdr spells them: ratio `(n-k)/(n-k+1)` for k = 1..n-1. */
export function sliceRatios(n: number): number[] {
  if (n < 1) return [];
  return Array.from({ length: n - 1 }, (_, i) => {
    const k = i + 1;
    return (n - k) / (n - k + 1);
  });
}

function aspect(rect: Rect): number {
  return rect.height === 0 ? Number.POSITIVE_INFINITY : rect.width / rect.height;
}

/** Lower is better: distance from the target aspect, plus a nudge for panes left empty. */
function score(rects: Rect[], slots: number): number {
  const worst = Math.max(...rects.map((r) => Math.abs(Math.log(aspect(r) / TARGET_ASPECT))));
  return worst + 0.02 * Math.max(0, slots - rects.length);
}

/**
 * Candidate grids for a region: `columns` panes across, last row stretched to the full width
 * when the count does not divide evenly, so no cell is left as a hole.
 */
function grid(
  region: Rect,
  columns: number,
  rows: number,
  count: number,
  minCols: number,
  minRows: number,
): Rect[] | null {
  if (columns < 1 || rows < 1) return null;
  const cellWidth = Math.floor(region.width / columns);
  const cellHeight = Math.floor(region.height / rows);
  if (columns > 1 && cellWidth < minCols) return null;
  if (rows > 1 && cellHeight < minRows) return null;
  if (columns === 1 && region.width < minCols) return null;
  if (rows === 1 && region.height < minRows) return null;

  const rects: Rect[] = [];
  for (let index = 0; index < count; index++) {
    const row = Math.floor(index / columns);
    const inRow = Math.min(columns, count - row * columns);
    const column = index % columns;
    const width = Math.floor(region.width / inRow);
    rects.push({
      x: region.x + column * width,
      y: region.y + row * cellHeight,
      width,
      height: cellHeight,
    });
  }
  return rects;
}

/**
 * Choose a layout for `count` agent panes in a `width` x `height` cell tab, or null when the tab
 * cannot give the chat and every pane their floors (the caller then degrades and says so).
 */
export function chooseLayout(input: {
  width: number;
  height: number;
  count: number;
  minPaneCols?: number;
  minPaneRows?: number;
  minChatCols?: number;
  minChatRows?: number;
  targetAspect?: number;
  chatShare?: number;
  /** Rows the chat region must give up for the human's input strip; 0 for a room with no panes. */
  inputRows?: number;
}): LayoutPlan | null {
  const width = input.width;
  const height = input.height;
  const count = input.count;
  const minChatCols = input.minChatCols ?? MIN_CHAT_COLS;
  const minChatRows = input.minChatRows ?? MIN_CHAT_ROWS;
  const minPaneCols = input.minPaneCols ?? MIN_PANE_COLS;
  const minPaneRows = input.minPaneRows ?? MIN_PANE_ROWS;
  const chatShare = input.chatShare ?? CHAT_SHARE;
  const inputRows = input.inputRows ?? 0;
  // The strip is a row of the tab, not a slice of the chat: what is left for the chat and the agents is the tab
  // with the strip's rows taken off the bottom.
  const usable = height - inputRows;

  let best: { plan: LayoutPlan; score: number } | null = null;

  for (const orientation of ["above", "beside"] as const) {
    const chatHeight = orientation === "above" ? Math.round(usable * chatShare) : usable;
    const chatWidth = orientation === "beside" ? Math.round(width * chatShare) : width;
    if (chatWidth < minChatCols || chatHeight < minChatRows) continue;

    const region: Rect =
      orientation === "above"
        ? { x: 0, y: chatHeight, width, height: usable - chatHeight }
        : { x: chatWidth, y: 0, width: width - chatWidth, height: usable };

    for (let columns = 1; columns <= count; columns++) {
      const rows = Math.ceil(count / columns);
      const rects = grid(region, columns, rows, count, minPaneCols, minPaneRows);
      if (rects === null) continue;
      const plan: LayoutPlan = {
        orientation,
        chat:
          orientation === "above"
            ? { x: 0, y: 0, width, height: chatHeight }
            : { x: 0, y: 0, width: chatWidth, height: usable },
        input:
          inputRows > 0
            ? // The bottom of the tab, full width, whatever side the agents are on: the strip is carved by splitting
              // the tab's root pane downwards, so a rect that described anything else would be geometry the carve
              // never makes (#108).
              { x: 0, y: usable, width, height: inputRows }
            : null,
        panes: rects,
        columns,
        rows,
      };
      const value = score(rects, count);
      if (best === null || value < best.score) best = { plan, score: value };
    }
  }

  return best?.plan ?? null;
}
