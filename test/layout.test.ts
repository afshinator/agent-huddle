import { test, expect, describe } from "bun:test";
import {
  chooseLayout,
  sliceRatios,
  INPUT_ROWS,
  MIN_CHAT_COLS,
  MIN_CHAT_ROWS,
  MIN_PANE_COLS,
  MIN_PANE_ROWS,
  SMALL_CHAT_COLS,
  SMALL_CHAT_ROWS,
  SMALL_PANE_COLS,
  SMALL_PANE_ROWS,
  TARGET_ASPECT,
} from "../src/layout";

/**
 * The numbers are the decision. This test pins them so changing one is a visible choice rather
 * than a silent edit, and it is the only place outside src/layout.ts that repeats their values.
 */
describe("layout constants", () => {
  test("the floors this repo ships", () => {
    expect({ MIN_PANE_COLS, MIN_PANE_ROWS, MIN_CHAT_COLS, MIN_CHAT_ROWS, TARGET_ASPECT }).toEqual({
      MIN_PANE_COLS: 64,
      MIN_PANE_ROWS: 8,
      MIN_CHAT_COLS: 100,
      MIN_CHAT_ROWS: 24,
      TARGET_ASPECT: 3.0,
    });
  });
});

describe("sliceRatios (herdr F6)", () => {
  test("three equal slices are 2/3 then 1/2, because the existing pane keeps the ratio", () => {
    expect(sliceRatios(3)).toEqual([2 / 3, 1 / 2]);
  });

  test("six equal slices count down to 1/2", () => {
    expect(sliceRatios(6).map((r) => Number(r.toFixed(3)))).toEqual([0.833, 0.8, 0.75, 0.667, 0.5]);
  });

  test("one pane needs no split", () => {
    expect(sliceRatios(1)).toEqual([]);
  });
});

describe("chooseLayout", () => {
  test("at 176x49 with three agents the chat stays wide on top and panes go two across", () => {
    const plan = chooseLayout({ width: 176, height: 49, count: 3 })!;
    expect(plan.orientation).toBe("above");
    expect(plan.chat).toEqual({ x: 0, y: 0, width: 176, height: 25 });
    expect(plan.columns).toBe(2);
    expect(plan.rows).toBe(2);
    // two panes in the first row, the third stretched across the full width below
    expect(plan.panes.map((p) => [p.width, p.height])).toEqual([
      [88, 12],
      [88, 12],
      [176, 12],
    ]);
    // three across would give 58 columns, under the 64 floor
    expect(plan.panes.every((p, i) => i === 2 || p.width >= MIN_PANE_COLS)).toBe(true);
  });

  test("a wide tab goes three across", () => {
    const plan = chooseLayout({ width: 260, height: 60, count: 3 })!;
    expect(plan.orientation).toBe("above");
    expect(plan.columns).toBe(3);
    expect(plan.panes.map((p) => p.height)).toEqual([30, 30, 30]);
    expect(plan.panes[0]!.width).toBeGreaterThanOrEqual(MIN_PANE_COLS);
  });

  test("the strip is the tab's own bottom row, full width, in either layout (#108)", () => {
    // The strip is carved from the tab's root pane downwards before anything else is laid out, so its rect is the
    // last rows of the tab and nothing sits under it.
    for (const height of [40, 60]) {
      const plan = chooseLayout({ width: 220, height, count: 2, inputRows: INPUT_ROWS })!;
      expect(plan.input).not.toBeNull();
      expect(plan.input!.height).toBe(INPUT_ROWS);
      expect(plan.input!.width).toBe(220);
      expect(plan.input!.y + plan.input!.height).toBe(height);
      for (const pane of [plan.chat, ...plan.panes]) {
        expect(pane.y + pane.height).toBeLessThanOrEqual(plan.input!.y);
      }
    }
  });

  test("a short wide tab puts the agents beside the chat, because a top chat would be a letterbox", () => {
    // 30 rows cannot give the chat 24 rows and leave usable panes below it, so the chat
    // moves to the left and keeps its full height
    const plan = chooseLayout({ width: 220, height: 30, count: 2 })!;
    expect(plan.orientation).toBe("beside");
    expect(plan.chat).toEqual({ x: 0, y: 0, width: 110, height: 30 });
    expect(plan.panes.map((p) => [p.width, p.height])).toEqual([
      [110, 15],
      [110, 15],
    ]);
    expect(plan.chat.width).toBeGreaterThanOrEqual(MIN_CHAT_COLS);
  });

  test("a tab that cannot give both a chat and unusable panes returns null instead of guessing", () => {
    expect(chooseLayout({ width: 120, height: 30, count: 4 })).toBeNull();
    expect(chooseLayout({ width: 60, height: 20, count: 2 })).toBeNull();
  });

  test("every pane a plan produces clears both floors", () => {
    for (const [width, height, count] of [
      [176, 49, 3],
      [260, 60, 6],
      [200, 45, 4],
      [320, 70, 8],
    ] as const) {
      const plan = chooseLayout({ width, height, count });
      if (plan === null) continue;
      for (const pane of plan.panes) {
        expect(pane.width).toBeGreaterThanOrEqual(MIN_PANE_COLS);
        expect(pane.height).toBeGreaterThanOrEqual(MIN_PANE_ROWS);
      }
      expect(plan.chat.width).toBeGreaterThanOrEqual(MIN_CHAT_COLS);
      expect(plan.chat.height).toBeGreaterThanOrEqual(MIN_CHAT_ROWS);
      expect(plan.panes).toHaveLength(count);
    }
  });

  test("an input strip sits at the bottom of the tab and costs the tab its rows (#108)", () => {
    const wide = chooseLayout({ width: 181, height: 57, count: 3, inputRows: INPUT_ROWS });
    expect(wide).not.toBeNull();
    const plan = wide!;
    expect(plan.input).not.toBeNull();
    // The tab's last rows, full width, exactly the rows asked for.
    expect(plan.input!.height).toBe(INPUT_ROWS);
    expect(plan.input!.y + plan.input!.height).toBe(57);
    expect(plan.input!.width).toBe(181);
    // The transcript keeps its floor above it.
    expect(plan.chat.height).toBeGreaterThanOrEqual(MIN_CHAT_ROWS);
  });

  test("a tab too short for the strip and a readable transcript has no strip rather than a squeezed one", () => {
    // No answer at all is the honest reply: the caller then says the tab is too small.
    expect(chooseLayout({ width: 181, height: 40, count: 3, inputRows: INPUT_ROWS, minChatRows: 40 })).toBeNull();
  });

  test("the small floors are what let an ordinary terminal host a room at all (f8d273e)", () => {
    // 120x40 is the size of a laptop terminal, and the readable floors have no plan for it: the room refused to
    // boot with "open the room in a bigger tab". The relaxed floors give a chat pane across the full width and the
    // agents below it, which is what the manager asks for when the readable plan is null.
    expect(chooseLayout({ width: 120, height: 40 - INPUT_ROWS, count: 3 })).toBeNull();
    const small = chooseLayout({
      width: 120,
      height: 40 - INPUT_ROWS,
      count: 3,
      minChatCols: SMALL_CHAT_COLS,
      minChatRows: SMALL_CHAT_ROWS,
      minPaneCols: SMALL_PANE_COLS,
      minPaneRows: SMALL_PANE_ROWS,
    });
    expect(small).not.toBeNull();
    expect(small!.orientation).toBe("above");
    expect(small!.chat.width).toBe(120);
    expect(small!.panes).toHaveLength(3);
    for (const pane of small!.panes) {
      expect(pane.width).toBeGreaterThanOrEqual(SMALL_PANE_COLS);
      expect(pane.height).toBeGreaterThanOrEqual(SMALL_PANE_ROWS);
    }
    // The floors still refuse a tab that cannot give the chat its own minimum.
    expect(
      chooseLayout({
        width: 120,
        height: 20,
        count: 3,
        minChatCols: SMALL_CHAT_COLS,
        minChatRows: SMALL_CHAT_ROWS,
        minPaneCols: SMALL_PANE_COLS,
        minPaneRows: SMALL_PANE_ROWS,
      }),
    ).toBeNull();
  });
});
