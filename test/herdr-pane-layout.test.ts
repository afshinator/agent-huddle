import { test, expect, describe } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HerdrPaneManagerReal } from "../src/real/herdr-pane-manager-real";
import { chooseLayout, INPUT_ROWS, sliceRatios, STRIP_BORDER_ROWS } from "../src/layout";

/**
 * The manager decides geometry from `herdr pane layout` and must execute the plan with the
 * ratios herdr actually implements (the pane being split keeps the ratio). A stub `herdr`
 * records the argv, so the assertion is on the command sequence, not on internals.
 */
const STUB = `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const [log, counter] = [process.env.STUB_LOG!, process.env.STUB_COUNTER!];
appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\\n");
const args = process.argv.slice(2);
const next = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 1;
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
if (args[0] === "pane" && args[1] === "layout") {
  // Fabricate geometry: the chat plus one pane per split so far, stacked in creation order.
  const panes = [{ pane_id: "chat", rect: { x: 0, y: 0, width: __AREA_WIDTH__, height: __CHAT_HEIGHT__ } }];
  for (let i = 1; i < next; i++) {
    panes.push({ pane_id: "p" + i, rect: { x: 0, y: 25 + (i - 1) * 12, width: 88, height: __SPLIT_HEIGHT__ } });
  }
  // herdr does not promise list order; report it reversed so assignment cannot lean on it
  panes.reverse();
  out({ id: "cli:pane:layout", result: { layout: {
    area: { x: 0, y: 0, width: __AREA_WIDTH__, height: __AREA_HEIGHT__ },
    focused_pane_id: "chat",
    panes,
    splits: [],
  } } });
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "process-info") {
  // #138: the foreground processes a pane reports, spliced in as a JSON literal. The string ERROR answers the way
  // herdr does when it cannot serve the query at all: non-zero, with the error in the body.
  const shaped = __STRIP_ARGV__;
  const NL = String.fromCharCode(10);
  if (shaped === "ERROR") {
    process.stderr.write(JSON.stringify({ error: { code: "herdr_unavailable", message: "timed out" } }) + NL);
    process.exit(1);
  }
  if (shaped === "NOT_FOUND") {
    // Measured: herdr writes this to stderr and exits 1, which the manager's exec wraps into its message.
    process.stderr.write(JSON.stringify({ error: { code: "pane_not_found", message: "pane not found" } }) + NL);
    process.exit(1);
  }
  if (shaped === "NOT_FOUND_STDOUT") {
    // The same error response on stdout with a zero exit — a shape the CLI's own transport permits, and the one a
    // status-only reader would take for a body it could not understand.
    out({ error: { code: "pane_not_found", message: "pane not found" }, id: "cli:pane:process_info" });
    process.exit(0);
  }
  out({ id: "cli:pane:process_info", result: { process_info: { foreground_processes: shaped } } });
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "get") {
  // The height a pane's terminal actually has, which herdr reports apart from the layout's rectangles.
  const scroll = { viewport_rows: Number("__VIEWPORT_ROWS__") };
  out({ id: "cli:pane:get", result: { pane: { pane_id: args[2], scroll } } });
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "split") {
  writeFileSync(counter, String(next + 1));
  out({ id: "cli:pane:split", result: { pane: { pane_id: "p" + next } } });
  process.exit(0);
}
out({ id: "cli:ok", result: {} });
`;

async function withStub(
  fn: (h: { manager: HerdrPaneManagerReal; log: () => Promise<string[][]>; stub: string; dir: string }) => Promise<void>,
  chatHeight = "25",
  onNotice?: (text: string) => void,
  size: { width: number; height: number; inputStrip?: boolean } = { width: 176, height: 49 },
  heights: { split?: number; viewport?: number } = {},
  /** #138: the `foreground_processes` a stub answers `pane process-info` with. */
  stripArgv: unknown = [{ argv: ["bash", "/tmp/input.sh"] }],
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ah-pane-"));
  const stub = join(dir, "herdr");
  const log = join(dir, "argv.log");
  const counter = join(dir, "counter");
  await writeFile(
    stub,
    STUB.replaceAll("__CHAT_HEIGHT__", chatHeight)
      .replaceAll("__AREA_WIDTH__", String(size.width))
      .replaceAll("__AREA_HEIGHT__", String(size.height))
      // What `pane layout` claims each split pane is, and what `pane list` says its terminal has. They disagree
      // by default, as they did in a live room (128).
      .replaceAll("__SPLIT_HEIGHT__", String(heights.split ?? 12))
      .replaceAll("__VIEWPORT_ROWS__", String(heights.viewport ?? (heights.split ?? 12)))
      .replaceAll("__STRIP_ARGV__", JSON.stringify(stripArgv)),
    "utf8",
  );
  await chmod(stub, 0o755);
  await writeFile(log, "", "utf8");
  const prevPaneId = process.env.HERDR_PANE_ID;
  process.env.STUB_LOG = log;
  process.env.STUB_COUNTER = counter;
  process.env.HERDR_PANE_ID = "chat";
  const manager = new HerdrPaneManagerReal({
    herdrBin: stub,
    cwd: dir,
    ...(onNotice !== undefined ? { notice: onNotice } : {}),
    ...(size.inputStrip === true ? { inputStrip: true } : {}),
  });
  try {
    await fn({
      manager,
      stub,
      dir,
      log: async () =>
        (await readFile(log, "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[]),
    });
  } finally {
    delete process.env.STUB_LOG;
    delete process.env.STUB_COUNTER;
    if (prevPaneId === undefined) delete process.env.HERDR_PANE_ID;
    else process.env.HERDR_PANE_ID = prevPaneId;
    await rm(dir, { recursive: true, force: true });
  }
}

describe("HerdrPaneManagerReal layout", () => {
  test("it reads the tab, carves the chat once, then splits the host with the plan's ratios", async () => {
    await withStub(async ({ manager, log }) => {
      const first = await manager.openAgentPane({ id: "a-lead", title: "@lead", slot: 1, slots: 3 });
      const second = await manager.openAgentPane({ id: "a-dev1", title: "@dev1", slot: 2, slots: 3 });
      const third = await manager.openAgentPane({ id: "a-reviewer", title: "@reviewer", slot: 3, slots: 3 });

      const calls = await log();
      const splits = calls.filter((c) => c[0] === "pane" && c[1] === "split");
      const plan = chooseLayout({ width: 176, height: 49, count: 3 })!;

      // one layout read up front, one after splitting to assign by measured position
      expect(calls.filter((c) => c[0] === "pane" && c[1] === "layout")).toHaveLength(2);
      expect(plan.orientation).toBe("above");
      expect(plan.columns).toBe(2);

      // carve the room pane once, keeping the chat's share
      expect(splits[0]!.slice(0, 7)).toEqual([
        "pane", "split", "chat",
        "--direction", "down",
        "--ratio", (plan.chat.height / 49).toFixed(4),
      ]);
      expect(splits[0]).toContain("--no-focus");
      // then the bands and the panes inside them, ratios from the measured rule
      const ratios = splits.slice(1).map((c) => c[c.indexOf("--ratio") + 1]);
      expect(ratios).toEqual([
        sliceRatios(2)[0]!.toFixed(4), // host → two rows
        sliceRatios(2)[0]!.toFixed(4), // first row → two panes
      ]);
      // three distinct panes, assigned by measured position even though herdr listed them reversed
      expect(new Set([first, second, third]).size).toBe(3);
      expect([first, second, third]).toEqual(["p1", "p2", "p3"]);
    });
  }, 20_000);

  test("each slot is renamed and has its command run", async () => {
    await withStub(async ({ manager, log }) => {
      await manager.openAgentPane({ id: "a-lead", title: "@lead", command: ["sh", "pane.sh"], slot: 1, slots: 2 });
      const calls = await log();
      expect(calls.some((c) => c[0] === "pane" && c[1] === "run")).toBe(true);
      expect(calls.some((c) => c[0] === "pane" && c[1] === "rename" && c[3] === "@lead")).toBe(true);
    });
  }, 20_000);

  test("panes smaller than the readable floor are used and said out loud, not refused (f8d273e)", async () => {
    // A 120x40 terminal is an ordinary laptop size, and the readable floors refused it outright: "open the room in a
    // bigger tab" is an instruction a human on a fixed terminal cannot follow. Twelve panes in 176x49 are below
    // those floors too, and that is the case this pins.
    const said: string[] = [];
    await withStub(
      async ({ manager }) => {
        const panes: string[] = [];
        for (let i = 0; i < 12; i += 1) {
          panes.push(await manager.openAgentPane({ id: `a${i}`, title: `@a${i}`, slot: i + 1, slots: 12 }));
        }
        expect(new Set(panes).size).toBe(12);
      },
      "49",
      (text) => void said.push(text),
    );
    expect(said.some((line) => line.includes("below the size"))).toBe(true);
  }, 20_000);

  test("a tab too small even for the small floors fails, and names what it cannot hold", async () => {
    await withStub(async ({ manager }) => {
      await expect(
        manager.openAgentPane({ id: "a", title: "@a", slot: 1, slots: 12 }),
      ).rejects.toThrow(/cannot hold 12 agent panes/);
    }, "25", undefined, { width: 60, height: 20 });
  }, 20_000);

  test("an input pane that is not the height the plan asked for is said out loud, once (#125)", async () => {
    // The split ratio is a request. The stub reports every split pane at a height the plan did not ask for,
    // which is what herdr did in room 017: four rows asked, two granted, and the strip painted into neither.
    const said: string[] = [];
    await withStub(
      async ({ manager }) => {
        await manager.openInputPane({ id: "input", title: "› input", command: ["bash", "/tmp/input.sh"] });
      },
      "49",
      (text) => void said.push(text),
    );
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("asked for");
    expect(said[0]).toContain("herdr gave");
  }, 20_000);

  test("the strip's height notice reads the pane's own height, not the layout's rectangle (#128)", async () => {
    // Measured against this herdr: a split's rectangle is `STRIP_BORDER_ROWS` taller than its terminal, so a pane
    // whose rectangle is INPUT_ROWS has a terminal INPUT_ROWS short of the border — two rows, not four. The old
    // check compared the rectangle to INPUT_ROWS, found them equal and said nothing.
    const said: string[] = [];
    await withStub(
      async ({ manager }) => {
        const pane = await manager.openInputPane({ id: "input", title: "› input" });
        expect(pane).toBe("p1");
      },
      "49",
      (text) => void said.push(text),
      { width: 176, height: 49, inputStrip: true },
      { split: INPUT_ROWS, viewport: INPUT_ROWS - STRIP_BORDER_ROWS },
    );
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("p1");
    expect(said[0]).toContain(`asked for ${INPUT_ROWS} rows`);
    expect(said[0]).toContain(`herdr gave ${INPUT_ROWS - STRIP_BORDER_ROWS}`);
  }, 20_000);

  test("a strip that did get its rows says nothing, even when asked twice (#128)", async () => {
    const said: string[] = [];
    await withStub(
      async ({ manager }) => {
        await manager.openInputPane({ id: "input", title: "› input" });
        // A second call reuses the remembered pane; the courtesy must not repeat itself.
        await manager.openInputPane({ id: "input", title: "› input" });
      },
      "49",
      (text) => void said.push(text),
      { width: 176, height: 49, inputStrip: true },
      // What a healthy launch produces: six rectangles, four rows of terminal.
      { split: INPUT_ROWS + STRIP_BORDER_ROWS, viewport: INPUT_ROWS },
    );
    expect(said).toHaveLength(0);
  }, 20_000);

  test("the carve reserves the border rows, so a healthy strip gets all of INPUT_ROWS (517eaaa, #128)", async () => {
    // A split's rectangle carries two rows its terminal does not: measured 28 against `tput lines` 26, and 21
    // against 19. Reserving INPUT_ROWS rectangles handed the strip INPUT_ROWS - STRIP_BORDER_ROWS, which made the
    // boot notice true on every launch.
    await withStub(
      async ({ manager, log }) => {
        await manager.openInputPane({ id: "input", title: "› input" });
        const split = (await log()).find((c) => c[0] === "pane" && c[1] === "split")!;
        const ratio = Number(split[split.indexOf("--ratio") + 1]);
        expect(ratio).toBeCloseTo((49 - (INPUT_ROWS + STRIP_BORDER_ROWS)) / 49, 4);
      },
      "49",
      undefined,
      { width: 176, height: 49, inputStrip: true },
      { split: INPUT_ROWS + STRIP_BORDER_ROWS, viewport: INPUT_ROWS },
    );
  }, 20_000);

  test("with a strip, the tab's bottom rows are carved before any agent pane (#152)", async () => {
    // Measured in run 007: agents laid out first over the whole tab, the strip carved afterwards out of the
    // shrunken transcript, and the human's input landed between the transcript and the agents. The carve has to
    // come first, against the tab's root pane, so the strip owns the last rows.
    await withStub(
      async ({ manager, log }) => {
        await manager.openAgentPane({ id: "a", title: "@a", slot: 1, slots: 2 });
        const splits = (await log()).filter((c) => c[0] === "pane" && c[1] === "split");
        const first = splits[0]!;
        expect(first[2]).toBe("chat");
        expect(first[first.indexOf("--direction") + 1]).toBe("down");
        // The strip is the one split that keeps focus (#112), which is what tells it apart from a band carve.
        expect(first).not.toContain("--no-focus");
        expect(Number(first[first.indexOf("--ratio") + 1])).toBeCloseTo(
          (49 - (INPUT_ROWS + STRIP_BORDER_ROWS)) / 49,
          4,
        );
      },
      "49",
      undefined,
      { width: 176, height: 49, inputStrip: true },
      { split: INPUT_ROWS + STRIP_BORDER_ROWS, viewport: INPUT_ROWS },
    );
  }, 20_000);

  test("the input strip is the one split that keeps focus (#112)", async () => {
    // The room pane's echo is off by the time the strip exists, so a strip that does not hold focus is a
    // room whose keystrokes land in a pane that prints nothing. Every other split must stay unfocused, or
    // the agents' panes steal the cursor while the human reads.
    await withStub(async ({ manager, log }) => {
      await manager.openInputPane({ id: "input", title: "› input", command: ["bash", "/tmp/input.sh"] });
      const strip = (await log()).find((c) => c[0] === "pane" && c[1] === "split");
      expect(strip).not.toContain("--no-focus");
    }, "49");
    await withStub(async ({ manager, log }) => {
      await manager.openAgentPane({ id: "a", title: "@a", slot: 1, slots: 2 });
      const agent = (await log()).find((c) => c[0] === "pane" && c[1] === "split");
      expect(agent).toContain("--no-focus");
    }, "49");
  }, 20_000);

  test("missing HERDR_PANE_ID refuses instead of splitting the focused pane (#173)", async () => {
    await withStub(async ({ manager, log, stub, dir }) => {
      const prev = process.env.HERDR_PANE_ID;
      delete process.env.HERDR_PANE_ID;
      const noPane = new HerdrPaneManagerReal({ herdrBin: stub, cwd: dir });
      try {
        await expect(
          noPane.openAgentPane({ id: "a", title: "@a", slot: 1, slots: 1 }),
        ).rejects.toThrow(/HERDR_PANE_ID/);
      } finally {
        if (prev === undefined) delete process.env.HERDR_PANE_ID;
        else process.env.HERDR_PANE_ID = prev;
      }
      const calls = await log();
      expect(calls.some((c) => c.includes("--current"))).toBe(false);
      expect(calls.some((c) => c[0] === "pane" && c[1] === "split")).toBe(false);
    });
  }, 20_000);
});

// #138: the room must be able to tell a strip that is running from a pane that merely exists, and must never read
// "could not ask" as "dead" — that would restore echo over a live strip, the failure the watch exists to prevent.
describe("HerdrPaneManagerReal strip liveness (#138)", () => {
  const STRIP = "/repo/src/input-strip.ts";

  test("a foreground process whose argv element is the strip path is a live strip", async () => {
    await withStub(
      async ({ manager, log }) => {
        expect(await manager.stripAlive("w1:p1", STRIP)).toBe(true);
        const call = (await log()).find((c) => c[0] === "pane" && c[1] === "process-info");
        expect(call).toEqual(["pane", "process-info", "--pane", "w1:p1"]);
      },
      "49",
      undefined,
      { width: 176, height: 49 },
      {},
      [{ argv: ["bash", "/repo/_run/x/input.sh"] }, { argv: ["/usr/bin/bun", STRIP, "--room", "w1:p1"] }],
    );
  }, 20_000);

  test("a live pane holding only a shell is a dead strip, not an unreadable one", async () => {
    await withStub(
      async ({ manager }) => {
        // The shape the ticket describes: the pane is in the tab, a shell has the typing, no strip runs.
        expect(await manager.stripAlive("w1:p1", STRIP)).toBe(false);
      },
      "49",
      undefined,
      { width: 176, height: 49 },
      {},
      [{ argv: ["-zsh"] }],
    );
  }, 20_000);

  test("the marker is matched as an argv element, never as a substring", async () => {
    await withStub(
      async ({ manager }) => {
        // argv[1] is a different file whose *name* mentions the strip: a substring test would call this alive.
        expect(await manager.stripAlive("w1:p1", STRIP)).toBe(false);
      },
      "49",
      undefined,
      { width: 176, height: 49 },
      {},
      [{ argv: ["bun", "/repo/src/input-strip.ts.bak"] }],
    );
  }, 20_000);

  test("an answer with no process list, or an error, is cannot-tell rather than dead", async () => {
    for (const answer of [[], "ERROR"] as const) {
      await withStub(
        async ({ manager }) => {
          expect(await manager.stripAlive("w1:p1", STRIP)).toBeNull();
        },
        "49",
        undefined,
        { width: 176, height: 49 },
        {},
        answer,
      );
    }
  }, 20_000);

  test("a pane_not_found response on stdout is the same answer as one on stderr", async () => {
    await withStub(
      async ({ manager }) => {
        // The body, not the exit status, is what says which error this is: reading only the status (or only the
        // process list) files this as "could not ask" and delays the fallback by a tick.
        expect(await manager.stripAlive("gone:p1", STRIP)).toBe(false);
      },
      "49",
      undefined,
      { width: 176, height: 49 },
      {},
      "NOT_FOUND_STDOUT",
    );
  }, 20_000);

  test("pane_not_found is an answer — the pane went between the two calls — not cannot-tell", async () => {
    await withStub(
      async ({ manager }) => {
        // The shape a reaped pane gives: herdr writes the error to stderr and exits 1. It is evidence the pane is
        // gone, which is the #109 fallback arriving one tick late, so it must not be filed as "could not ask".
        expect(await manager.stripAlive("gone:p1", STRIP)).toBe(false);
      },
      "49",
      undefined,
      { width: 176, height: 49 },
      {},
      "NOT_FOUND",
    );
  }, 20_000);
});
