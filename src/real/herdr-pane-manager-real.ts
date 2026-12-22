import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HerdrPaneManager, PaneId, PaneLayoutReport, PaneSpec } from "../seams/herdr-pane-manager";
import { errorMessage } from "../errors";
import {
  chooseLayout,
  sliceRatios,
  INPUT_ROWS,
  MIN_CHAT_ROWS,
  STRIP_BORDER_ROWS,
  SMALL_CHAT_COLS,
  SMALL_CHAT_ROWS,
  SMALL_PANE_COLS,
  SMALL_PANE_ROWS,
} from "../layout";

const execFileP = promisify(execFile);

/** Focus moves tried when walking down to the strip: a tab has fewer panes than this, so it is a bound, not a plan. */
const FOCUS_STEPS = 16;

/**
 * Drives agent panes through the `herdr pane` CLI (D1/§8).
 *
 * Each pane is an ordinary `tail -f` log follower. The room pane (coordinator
 * terminal) is NOT managed here — the human launches the coordinator in it; the
 * manager finds it as the focused pane and carves the agent region from it once.
 * `close` hides the pane; the coordinator's own child processes (e.g. `pi`)
 * are unaffected because they are not pane processes.
 *
 * Geometry comes from `herdr pane layout` (cells) and `src/layout.ts` decides the
 * shape, so the room pane keeps its floor and the agent panes are equal bands rather
 * than the staircase that repeated 0.5 splits produce (#56).
 */
export class HerdrPaneManagerReal implements HerdrPaneManager {
  constructor(
    private readonly opts: {
      herdrBin?: string;
      cwd?: string;
      direction?: "right" | "down";
      /**
       * Whether the room will ask for the human's input strip (#108). The plan reserves its rows, so a
       * tab that has room for the agents but not for the strip is refused at layout rather than carved
       * into a strip that eats the transcript.
       */
      inputStrip?: boolean;
      /** One line the room should say out loud, used when what herdr granted is not what the plan asked. */
      notice?: (text: string) => void;
    } = {},
  ) {}

  /** Agent panes assigned to slots 1..n, in geometric order, once the region is laid out. */
  private assignment: PaneId[] | null = null;
  private inputPaneId: PaneId | null = null;
  /** The pane the tab was created with: the room, and the first thing every split measures from. */
  private chatPaneId: PaneId | null = null;
  /** The strip's pane, carved from the tab's bottom before the agent region is laid out (#108). */
  private reservedInputPaneId: PaneId | null = null;
  /** What the tab gave, for the room's banner (#59). */
  private report: PaneLayoutReport | null = null;

  private get bin(): string {
    return this.opts.herdrBin ?? "herdr";
  }
  private get direction(): "right" | "down" {
    return this.opts.direction ?? "down";
  }
  private get cwd(): string {
    return this.opts.cwd ?? process.cwd();
  }

  /**
   * The strip the human types in (#108).
   *
   * The pane itself is carved earlier, in `layoutAgentPanes`, because the strip is the tab's bottom row and a
   * pane created afterwards can only be split out of a sibling — which put it mid-screen, between the transcript
   * and the agents. This only starts the strip's reader in it and names it.
   */
  async openInputPane(spec: PaneSpec): Promise<PaneId> {
    const reserved = this.reservedInputPaneId ?? (await this.carveInputPane());
    const paneId = reserved;
    // The ratio is a request, not the result: herdr gave two rows where four were asked for, and the strip then
    // painted into a pane it could not fit (#125). Say so once instead of inferring it from a scrollback.
    // The ratio is a request, not the result: it is computed over rectangles, and the rectangle of a split pane
    // carries the border rows its terminal does not (STRIP_BORDER_ROWS). Ask for those too, so a healthy launch
    // leaves nothing to report.
    // `pane get` reports the rows the terminal actually has; the layout rectangle is `STRIP_BORDER_ROWS` larger, so
    // a check against the rectangle found them equal and stayed silent exactly when the strip was short (#128).
    try {
      const rows = await this.paneRows(paneId);
      if (rows !== null && rows !== INPUT_ROWS) {
        this.opts.notice?.(
          `input pane ${paneId}: asked for ${INPUT_ROWS} rows, herdr gave ${rows} — the strip paints to the ` +
            "rows it actually has",
        );
      }
    } catch {
      // The measurement is a courtesy; a strip that exists is worth more than a height it could not read.
    }
    try {
      if (spec.command && spec.command.length > 0) await this.run(paneId, spec.command);
      await this.rename(paneId, spec.title);
      // herdr cannot focus a named pane, only move focus one pane in a direction, and an unfocused strip is a room
      // whose keystrokes land in a pane with echo off: nothing appears (#112, measured in a live room).
      await this.focusStrip(paneId);
      this.inputPaneId = paneId;
      return paneId;
    } catch (e) {
      await this.tryClose(paneId);
      throw e;
    }
  }

  /**
   * Split the tab's bottom rows off for the strip, and remember them.
   *
   * Refused rather than squeezed when the transcript would lose its floor: an input strip is worth having, not
   * worth a room that cannot be read.
   */
  private async carveInputPane(): Promise<PaneId> {
    const before = await this.readLayout();
    const height = before.area.height;
    const reserved = INPUT_ROWS + STRIP_BORDER_ROWS;
    if (height - reserved < MIN_CHAT_ROWS) {
      throw new Error(
        `herdr pane layout: the tab is ${height} rows; an input strip of ${INPUT_ROWS} rows, plus the ` +
          `${STRIP_BORDER_ROWS} a split spends on its border, leaves fewer than the ${MIN_CHAT_ROWS} a readable ` +
          "transcript needs",
      );
    }
    const paneId = await this.splitPane(before.chatPaneId, "down", (height - reserved) / height, true);
    this.reservedInputPaneId = paneId;
    return paneId;
  }

  async openAgentPane(spec: PaneSpec): Promise<PaneId> {    const paneId = await this.paneFor(spec.slot ?? 1, spec.slots ?? 1);
    try {
      if (spec.command && spec.command.length > 0) {
        await this.run(paneId, spec.command);
      }
      await this.rename(paneId, spec.title);
      return paneId;
    } catch (e) {
      await this.tryClose(paneId);
      throw e;
    }
  }

  async tailLog(paneId: PaneId, logFile: string): Promise<void> {    await this.run(paneId, ["tail", "-f", logFile]);
  }

  async readOutput(paneId: PaneId): Promise<string> {
    const stdout = await this.exec(["pane", "read", paneId, "--source", "recent-unwrapped"]);
    return stdout;
  }

  async close(paneId: PaneId): Promise<void> {
    await this.exec(["pane", "close", paneId]);
  }

  /**
   * Whether the pane still exists (#109). `pane layout --pane` refuses for an id herdr no longer has, which
   * is the cheapest question the CLI answers about a single pane — `pane read` on a dead id also fails, but
   * reading a pane to ask whether it exists is a side effect this does not need.
   */
  async hasPane(paneId: PaneId): Promise<boolean> {
    try {
      await this.exec(["pane", "layout", "--pane", paneId]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Whether the process this pane was opened for still runs in it (#138).
   *
   * `pane layout --pane` (what `hasPane` asks) only says the pane is in the tab, and a strip that died inside a
   * live pane leaves the pane holding a shell: the room then watches a pane, not a strip, and its fallback never
   * fires. `pane process-info` is the one herdr surface that answers with argv — `pane get` has no process field
   * and `pane list` carries no foreground argv.
   *
   * Three answers, not two. `true` when some foreground process's argv *element* is the marker (an exact argv
   * element, never a substring: `argv[0]` is the interpreter, and the strip's own path is what the room generated).
   * `false` when herdr answered and nothing matched, and also for `pane_not_found` — the pane went between the two
   * calls, which is the pane-gone shape arriving one tick late. `null` for anything else: a timeout, another
   * non-zero, an unparseable body, an empty process list. Those mean "could not ask", and reading them as death
   * would restore echo over a live strip, which is the failure this whole watch exists to prevent.
   */
  async stripAlive(paneId: PaneId, marker: string): Promise<boolean | null> {
    // herdr carries its error in the JSON body, and it writes that body to stderr when it exits non-zero — so
    // `exec` throwing and `exec` succeeding are two routes to the same response, and both are read here.
    let body: string;
    let failed = false;
    try {
      body = await this.exec(["pane", "process-info", "--pane", paneId]);
    } catch (e) {
      body = (e as { message?: string }).message ?? "";
      failed = true;
    }
    type Response = {
      error?: { code?: unknown };
      result?: { process_info?: { foreground_processes?: Array<{ argv?: unknown }> } };
    };
    let parsed: Response;
    try {
      // `exec` wraps a non-zero exit as `herdr …: <stderr>`, so the body is the tail after the last `: `.
      const json = body.slice(body.indexOf("{"));
      parsed = JSON.parse(json) as Response;
    } catch {
      return null;
    }
    // Asked first, because it is the one error that is evidence: the pane was reaped between the two calls, which
    // is the pane-gone shape arriving a tick late. Every other error is "could not ask".
    if (parsed.error?.code === "pane_not_found") return false;
    if (failed || parsed.error !== undefined) return null;
    const running = parsed.result?.process_info?.foreground_processes;
    if (!Array.isArray(running)) return null;
    if (running.some((proc) => Array.isArray(proc.argv) && proc.argv.includes(marker))) return true;
    // An empty list is not evidence of a dead strip: it is a pane the query could not read.
    return running.length === 0 ? null : false;
  }

  /** The pane this slot occupies, laying the agent region out on first use. */
  private async paneFor(slot: number, slots: number): Promise<PaneId> {
    if (this.assignment === null) await this.layoutAgentPanes(slots);
    const paneId = this.assignment?.[slot - 1];
    if (paneId === undefined) {
      throw new Error(`herdr pane layout: slot ${slot} of ${slots} was never created`);
    }
    return paneId;
  }

  /**
   * Carve the agent region from the room pane once, split it into the plan's bands, then
   * assign slots by measured position. Sorting by (y, x) means the design does not depend
   * on which end a split lands on, which the `herdr` probes never established.
   */
  private async layoutAgentPanes(count: number): Promise<void> {
    const before = await this.readLayout();
    const area = before.area;
    const stripRows = this.opts.inputStrip === true ? INPUT_ROWS + STRIP_BORDER_ROWS : 0;
    // The strip is the tab's last rows, so it is carved first: a pane created after the agents can only be their
    // sibling, which put the input mid-screen between the transcript and the agents.
    if (stripRows > 0 && this.reservedInputPaneId === null) {
      if (area.height - stripRows < MIN_CHAT_ROWS) {
        throw new Error(
          `herdr pane layout: ${area.width}x${area.height} cannot hold ${count} agent panes, a readable ` +
            "transcript and an input strip; open the room in a bigger tab",
        );
      }
      await this.carveInputPane();
    }
    const regionHeight = stripRows > 0 ? area.height - stripRows : area.height;
    const readable = chooseLayout({
      width: area.width,
      height: regionHeight,
      count,
      inputRows: 0,
    });
    // A tab narrower than the readable floors was refused outright, which asks a human on a fixed terminal to do
    // something they cannot (f8d273e). Small panes beat no room; the room says once that it settled for them.
    const small =
      readable === null
        ? chooseLayout({
            width: area.width,
            height: regionHeight,
            count,
            inputRows: 0,
            minChatCols: SMALL_CHAT_COLS,
            minChatRows: SMALL_CHAT_ROWS,
            minPaneCols: SMALL_PANE_COLS,
            minPaneRows: SMALL_PANE_ROWS,
          })
        : null;
    const plan = readable ?? small;
    if (plan === null) {
      throw new Error(
        `herdr pane layout: ${before.area.width}x${before.area.height} cannot hold ${count} agent ` +
          `panes beside a chat pane; open the room in a bigger tab`,
      );
    }
    if (readable === null) {
      this.opts.notice?.(
        `layout: the tab is ${area.width}x${area.height} — below the size a chat pane and ${count} agent panes ` +
          `read well at; several panes are smaller than a page of text and will wrap`,
      );
    }

    const stacked = plan.orientation === "above";
    const bandDirection = stacked ? "down" : "right";
    const chatShare = stacked ? plan.chat.height / regionHeight : plan.chat.width / area.width;

    const host = await this.splitPane(before.chatPaneId, bandDirection, chatShare);

    // Bands (rows when the chat is on top, columns when it is beside), then the panes in
    // each band. Every split targets the band it subdivides, and the ratios come from the
    // measured rule: the pane being split keeps (n-k)/(n-k+1) of itself.
    const perBand: number[] = [];
    for (let placed = 0; placed < count; placed += plan.columns) {
      perBand.push(Math.min(plan.columns, count - placed));
    }
    const bands = [host];
    const bandRatios = sliceRatios(perBand.length);
    for (let index = 1; index < perBand.length; index++) {
      bands.push(await this.splitPane(host, bandDirection, bandRatios[index - 1]!));
    }
    for (let index = 0; index < perBand.length; index++) {
      const band = bands[index]!;
      const across = stacked ? "right" : "down";
      const ratios = sliceRatios(perBand[index]!);
      for (let k = 1; k < perBand[index]!; k++) {
        await this.splitPane(band, across, ratios[k - 1]!);
      }
    }

    const after = await this.readLayout();
    const agentPanes = after.panes
      .filter((pane) => pane.paneId !== after.chatPaneId && pane.paneId !== this.reservedInputPaneId)
      .sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
    if (agentPanes.length !== count) {
      const seen = after.panes
        .map((pane) => `${pane.paneId}@y${pane.rect.y}h${pane.rect.height}`)
        .join(" ");
      throw new Error(
        `herdr pane layout: expected ${count} agent panes, herdr reports ${agentPanes.length} ` +
          `(room ${after.chatPaneId}, strip ${this.reservedInputPaneId ?? "none"}; tab has ${seen})`,
      );
    }
    this.assignment = agentPanes.map((pane) => pane.paneId);
    this.report = {
      tab: before.area,
      orientation: plan.orientation,
      chat: plan.chat,
      panes: agentPanes.map((pane, index) => ({ slot: index + 1, paneId: pane.paneId, box: pane.rect })),
    };
  }

  layoutReport(): PaneLayoutReport | null {
    return this.report;
  }

  private async readLayout(): Promise<{
    area: { width: number; height: number };
    chatPaneId: PaneId;
    panes: Array<{ paneId: PaneId; rect: { x: number; y: number; width: number; height: number } }>;
  }> {
    // Measure the pane the room lives in, not "whatever is focused": a room launched from a tab that is not the
    // focused one otherwise lays itself out in somebody else's tab, and the pane count it then sees is not its own.
    // Without this pane's id there is no safe target to split (#173).
    const own = process.env.HERDR_PANE_ID ?? "";
    if (own === "") {
      throw new Error(
        "herdr pane layout: HERDR_PANE_ID is not set; refusing to target the focused pane (launch from inside a herdr pane, or set HERDR_ENV=0)",
      );
    }
    const stdout = await this.exec(["pane", "layout", "--pane", own]);
    let rec: unknown;
    try {
      rec = JSON.parse(stdout);
    } catch (error: unknown) {
      throw new Error(`herdr pane layout returned invalid JSON: ${errorMessage(error)}`);
    }
    const layout = (rec as { result?: { layout?: Record<string, unknown> } })?.result?.layout;
    const area = layout?.area as { width?: unknown; height?: unknown } | undefined;
    const chatPaneId = layout?.focused_pane_id;
    const panes = layout?.panes;
    if (
      typeof area?.width !== "number" ||
      typeof area?.height !== "number" ||
      typeof chatPaneId !== "string" ||
      !Array.isArray(panes)
    ) {
      throw new Error("herdr pane layout: response has no area, focused pane or pane list");
    }
    return {
      area: { width: area.width, height: area.height },
      // The room pane is the one the tab was created with, remembered once: focus moves afterwards (the strip takes
      // it, because that is where the human types), so reading it from `focused_pane_id` again would name whatever
      // happens to be focused instead.
      chatPaneId: (this.chatPaneId ??= chatPaneId),
      panes: (panes as Array<{ pane_id?: unknown; rect?: Record<string, unknown> }>).map((pane) => {
        const rect = pane.rect ?? {};
        return {
          paneId: String(pane.pane_id),
          rect: {
            x: Number(rect.x ?? 0),
            y: Number(rect.y ?? 0),
            width: Number(rect.width ?? 0),
            height: Number(rect.height ?? 0),
          },
        };
      }),
    };
  }

  /** The rows the pane's terminal has, or null when herdr will not say. */
  private async paneRows(paneId: PaneId): Promise<number | null> {
    const stdout = await this.exec(["pane", "get", paneId]);
    const rows = (JSON.parse(stdout) as { result?: { pane?: { scroll?: { viewport_rows?: unknown } } } })?.result
      ?.pane?.scroll?.viewport_rows;
    return typeof rows === "number" && Number.isFinite(rows) ? rows : null;
  }

  /** Split `target`; the ratio is what that pane keeps. */
  private async splitPane(
    target: PaneId,
    direction: "down" | "right",
    ratio: number,
    // Only the input strip takes focus: it is where the human types, and the room pane's echo is off by the
    // time it exists. An agent pane that takes focus moves the cursor out of the strip mid-sentence (#112).
    focus = false,
  ): Promise<PaneId> {
    const stdout = await this.exec([
      "pane", "split", target,
      "--direction", direction,
      "--ratio", ratio.toFixed(4),
      "--cwd", this.cwd,
      ...(focus ? [] : ["--no-focus"]),
    ]);
    let rec: unknown;
    try {
      rec = JSON.parse(stdout);
    } catch (error: unknown) {
      throw new Error(`herdr pane split returned invalid JSON: ${errorMessage(error)}`);
    }
    const paneId = (rec as { result?: { pane?: { pane_id?: unknown } } })?.result?.pane?.pane_id;
    if (typeof paneId !== "string" || paneId.length === 0) throw new Error(`herdr pane split: no pane_id in response`);
    return paneId;
  }

  // shortcut: command args are passed verbatim; a log path with spaces would
  // be split by the pane shell. Upgrade when room_dir may contain spaces.
  /** The pane herdr would send a keystroke to, in the tab the CLI is reporting on. */
  private async currentPane(): Promise<{ paneId: PaneId; tabId: string } | null> {
    try {
      const record = JSON.parse(await this.exec(["pane", "current"])) as {
        result?: { pane?: { pane_id?: unknown; tab_id?: unknown } };
      };
      const pane = record.result?.pane;
      if (typeof pane?.pane_id !== "string" || typeof pane.tab_id !== "string") return null;
      return { paneId: pane.pane_id, tabId: pane.tab_id };
    } catch {
      return null;
    }
  }

  /**
   * Put the caret in the strip.
   *
   * The strip spans the tab's width on its last rows, so walking down from whatever has focus lands on it. The walk
   * is bounded and stops on the first refusal: a tab whose geometry does not lead there is left as it was, which is
   * better than focusing an agent's pane.
   */
  private async focusStrip(paneId: PaneId): Promise<void> {
    let targetTab: unknown;
    try {
      const record = JSON.parse(await this.exec(["pane", "get", paneId])) as {
        result?: { pane?: { tab_id?: unknown } };
      };
      targetTab = record.result?.pane?.tab_id;
    } catch {
      return;
    }
    for (let step = 0; step < FOCUS_STEPS; step++) {
      const current = await this.currentPane();
      if (current === null) return;
      // A CLI report from another tab would move that tab's focus and leave the strip where it is.
      if (current.tabId !== targetTab) return;
      if (current.paneId === paneId) return;
      try {
        await this.exec(["pane", "focus", "--pane", current.paneId, "--direction", "down"]);
      } catch {
        return;
      }
      const next = await this.currentPane();
      if (next === null || next.paneId === current.paneId) return;
    }
  }

  private async run(paneId: PaneId, command: string[]): Promise<void> {
    await this.exec(["pane", "run", paneId, ...command]);
  }

  private async rename(paneId: PaneId, title: string): Promise<void> {
    await this.exec(["pane", "rename", paneId, title]);
  }

  private async tryClose(paneId: PaneId): Promise<void> {
    try {
      await this.close(paneId);
    } catch {
      // best-effort cleanup on partial open
    }
  }

  private async exec(args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileP(this.bin, args, { maxBuffer: 16 * 1024 * 1024 });
      return stdout;
    } catch (e) {
      const err = e as { stderr?: string; message?: string };
      throw new Error(`herdr ${args.join(" ")}: ${err.stderr ?? err.message}`);
    }
  }
}
