export type PaneId = string;

export interface PaneSpec {
  id: PaneId;
  title: string;
  command?: string[];      // e.g. ["tail","-f", logPath]
  /** 1-based position among the agent panes, in the order the room declares them. */
  slot?: number;
  /** How many agent panes the room will open in total. */
  slots?: number;
}

export interface PaneBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The shape the tab actually gave, measured after the agent region was laid out (#59).
 * The room prints this before its first dispatch, so "the panes are unusable" is visible
 * instead of guessed at from a screenshot.
 */
export interface PaneLayoutReport {
  tab: { width: number; height: number };
  orientation: "above" | "beside";
  chat: PaneBox;
  panes: Array<{ slot: number; paneId: PaneId; box: PaneBox }>;
}

export interface HerdrPaneManager {
  openAgentPane(spec: PaneSpec): Promise<PaneId>;       // one per agent
  /** The strip the human types in (#108). Absent on a manager that has no room for one. */
  openInputPane?(spec: PaneSpec): Promise<PaneId>;
  /** Whether a pane this manager opened still exists (#109). Absent: the room cannot tell. */
  hasPane?(paneId: PaneId): Promise<boolean>;
  /**
   * Whether the process this pane was opened for is still running in it (#138).
   *
   * `hasPane` answers whether the pane is in the tab, and a strip that died inside a live pane is invisible to
   * it: the pane keeps its place, shows a shell, and every keystroke goes there. Three answers, and they are not
   * two — `true` the marker is a foreground process of the pane, `false` herdr answered and it is not, `null`
   * herdr could not be asked. "Could not be asked" must never read as death: one wedged CLI call would turn echo
   * back on over a live strip, which is the bug wearing the fix's face. Absent: the room cannot tell at all.
   */
  stripAlive?(paneId: PaneId, marker: string): Promise<boolean | null>;
  layoutReport?(): PaneLayoutReport | null;             // measured shape, once panes exist
  tailLog(paneId: PaneId, logFile: string): Promise<void>;
  readOutput(paneId: PaneId): Promise<string>;          // herdr pane read; tests assert
  close(paneId: PaneId): Promise<void>;                 // herdr pane close; hides pane, pi keeps running
}

export interface PaneCall {
  op: "open" | "input" | "tail" | "close" | "strip";
  paneId: PaneId;
  payload?: unknown;
}

interface FakePane {
  spec: PaneSpec;
  output: string;
  closed: boolean;
}

export type FakePaneOp = "open" | "input" | "tail" | "close" | "strip";

export class FakeHerdrPaneManager implements HerdrPaneManager {
  readonly calls: PaneCall[] = [];
  readonly panes = new Map<PaneId, FakePane>();
  private report: PaneLayoutReport | null = null;

  layoutReport(): PaneLayoutReport | null {
    return this.report;
  }

  /** Stand in for a real tab's measured geometry. */
  setLayoutReport(report: PaneLayoutReport | null): void {
    this.report = report;
  }
  private readonly failures = new Map<FakePaneOp, unknown[]>();

  /** Reject the next `times` calls to `op` after `skip` successful ones. */
  failOn(op: FakePaneOp, error: unknown, times = 1, skip = 0): void {
    for (let i = 0; i < skip; i += 1) this.failures.set(op, [...(this.failures.get(op) ?? []), undefined]);
    for (let i = 0; i < times; i += 1) this.failures.set(op, [...(this.failures.get(op) ?? []), error]);
  }

  private takeFailure(op: FakePaneOp): { error: unknown } | null {
    const queue = this.failures.get(op);
    if (!queue || queue.length === 0) return null;
    const error = queue.shift();
    return error === undefined ? null : { error };
  }

  async openAgentPane(spec: PaneSpec): Promise<PaneId> {
    const failure = this.takeFailure("open");
    if (failure) throw failure.error;
    this.panes.set(spec.id, { spec, output: "", closed: false });
    this.calls.push({ op: "open", paneId: spec.id, payload: spec });
    return spec.id;
  }

  /** The input strip (#108): same bookkeeping, its own op so a case can tell the two apart. */
  async openInputPane(spec: PaneSpec): Promise<PaneId> {
    const failure = this.takeFailure("input");
    if (failure) throw failure.error;
    this.panes.set(spec.id, { spec, output: "", closed: false });
    this.calls.push({ op: "input", paneId: spec.id, payload: spec });
    return spec.id;
  }

  async tailLog(paneId: PaneId, logFile: string): Promise<void> {
    const failure = this.takeFailure("tail");
    if (failure) throw failure.error;
    this.requirePane(paneId);
    this.calls.push({ op: "tail", paneId, payload: logFile });  }

  async readOutput(paneId: PaneId): Promise<string> {
    return this.requirePane(paneId).output;
  }

  /** A pane the fake closed is gone; nothing else ever removes one (#109). */
  async hasPane(paneId: PaneId): Promise<boolean> {
    const pane = this.panes.get(paneId);
    return pane !== undefined && !pane.closed;
  }

  /** The answer `stripAlive` gives per pane, when a case sets one. Unset: alive, as a fresh pane is. */
  private readonly stripAnswers = new Map<PaneId, boolean | null>();
  private readonly stripFailures: unknown[] = [];

  /** Model the strip *inside* a pane that stays in the tab — the silent shape #138 is about. */
  setStripAlive(paneId: PaneId, alive: boolean | null): void {
    this.stripAnswers.set(paneId, alive);
  }

  /** Make the next `stripAlive` reject, so a case can prove a wedged CLI does not fire the fallback. */
  failNextStripAlive(error: unknown): void {
    this.stripFailures.push(error);
  }

  async stripAlive(paneId: PaneId, marker: string): Promise<boolean | null> {
    const failure = this.stripFailures.shift();
    if (failure !== undefined) throw failure;
    this.calls.push({ op: "strip", paneId, payload: marker });
    // A pane that is gone answers no — herdr's `pane_not_found`, which is an answer, not an inability to ask.
    if (!(await this.hasPane(paneId))) return false;
    // `has` rather than a `??` default: `null` is a modelled answer ("cannot tell"), not an absent one, and a `??`
    // would quietly turn every modelled null into a live strip — the very confusion this seam exists to avoid.
    return this.stripAnswers.has(paneId) ? this.stripAnswers.get(paneId)! : true;
  }

  async close(paneId: PaneId): Promise<void> {
    const failure = this.takeFailure("close");
    if (failure) throw failure.error;
    this.requirePane(paneId).closed = true;
    this.calls.push({ op: "close", paneId });
  }

  // test helpers (not part of the seam interface)
  setOutput(paneId: PaneId, text: string): void {
    this.requirePane(paneId).output = text;
  }

  isClosed(paneId: PaneId): boolean {
    return this.requirePane(paneId).closed;
  }

  private requirePane(paneId: PaneId): FakePane {
    const p = this.panes.get(paneId);
    if (!p) throw new Error(`FakeHerdrPaneManager: unknown pane "${paneId}"`);
    return p;
  }
}
