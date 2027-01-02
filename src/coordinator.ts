import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LAUNCH_GUARD } from "./config";
import type { AgentSpec, LoadedConfig } from "./config";
import { RoomStore, reconcileState } from "./store";
import { buildRolePrompt, buildSocialContract } from "./prompts";
import { TurnLoop, type ChainOutcome, type SubmitResult } from "./turn-loop";
import { startRoom } from "./startup";
import type { PiAgentClient, SessionStats } from "./seams/pi-agent-client";
import { AgentStream } from "./agent-stream";
import { herdrSend } from "./input-strip";
import { formatAck } from "./input-ack";
import { PaneInbox } from "./pane-inbox";
import { inputScript, paneScript } from "./pane-command";
import type { HerdrPaneManager } from "./seams/herdr-pane-manager";
import type { Telemetry } from "./telemetry";
import { errorMessage } from "./errors";
import type { Debug } from "./debug";
import { guardMessage, guardWarning, inspectLaunchDir, LaunchGuardError } from "./launch-guard";
import type { RoomMessage } from "./messages";
import type { ChainState, RoomState, RoomStatus } from "./state";
import { ChatStream, noticeSummary, roomLine } from "./chat-stream";
import { colorOf, markMentions, markOf, plainName, speakerStyle, TURN_DONE_LINE } from "./colors";
import { stampNow } from "./stamp";
import { TurnTrace } from "./turn-trace";
import { describeToolAbsence, offlineModeEnabled } from "./tool-availability";
import { createTypingBand, type TypingBand } from "./typing-line";

/** The banner shows the ask as a pointer, not a transcript: its first non-blank line. */
function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "";
}

/**
 * The width a failure notice is bounded to when nothing better is known (#116): a run whose output is not a
 * terminal and whose pane manager reports no geometry. Named here so no call site invents its own number.
 */
const NOTICE_WIDTH_FALLBACK = 80;

/**
 * The room status a chain implies: no chain is `idle`, `completed` and `cancelled` are `idle`, `halted`
 * is `halted`, and a chain still running is `active`.
 */
export function roomStatusOf(chain: ChainState | null, outcome: ChainOutcome | null): RoomStatus {
  if (outcome === "halted" || chain?.status === "halted") return "halted";
  if (outcome !== null) return "idle";
  return chain === null ? "idle" : "active";
}

/**
 * Every name a failed write can report under.
 *
 * Closed on purpose: the level is looked up by this name, so a typo has to be a compile error rather than a
 * silently different severity and a second de-duplication key (#85). The two names called directly on
 * `reportFailure` — `pane inbox read` and `harness failure` — are in the set too, because they are the ones
 * the old string comparison treated differently.
 */
export type FailureOp =
  | "agent log write"
  | "agent pane write"
  | "agent notice write"
  | "agent error handling"
  | "pane inbox read"
  | "harness failure";

/**
 * How loud each failure is.
 *
 * `pane inbox read` is the only warning: the inbox is an input channel, so a failed read degrades a feature
 * without losing anything already committed — unlike a failed log write. A table and not a comparison, so the
 * rule is visible where the names are.
 */
export const FAILURE_LEVEL: Record<FailureOp, "warn" | "error"> = {
  "agent log write": "error",
  "agent pane write": "error",
  "agent notice write": "error",
  "agent error handling": "error",
  "pane inbox read": "warn",
  "harness failure": "error",
};

export interface CoordinatorDeps {
  config: LoadedConfig;
  store: RoomStore;
  pi: PiAgentClient;
  telemetry: Telemetry;
  panes?: HerdrPaneManager | null;
  cwd?: string;
  stdout?: { write(s: string): void };
  /** Where the human-readable transcript lives, printed in the banner (#59). */
  roomLogPath?: string;
  /** Colour on or off, decided by the caller: the coordinator cannot see a terminal through a
   *  wrapped stdout, and guessing got it wrong (#67). */
  color: boolean;
  stderr?: { write(s: string): void };
  now?: () => string;
  inboxPollMs?: number;
  agentStream?: AgentStream;
  inboxRead?: (path: string) => Promise<string>;
  /** #152: whether this room was launched with a terminal of its own, so a strip has somewhere to read from. */
  inputStrip?: boolean;
  /** Lifecycle trace; `AH_DEBUG=1` in the CLI wires it (#55). Silent by default. */
  debug?: Debug;
  /** Puts the terminal back the way it was. Called when the input strip dies under the room (#109). */
  restoreEcho?: () => void;
  /** How often the room checks that the strip still exists. Tests drive it down; the room does not care. */
  inputWatchMs?: number;
  /** #116: the transcript width a failure notice is bounded to. Tests supply it; production derives it. */
  noticeWidth?: number;
  /**
   * The one call that types a line into the room's own pane (#124). Defaults to the same `herdr pane run` the
   * input strip uses, so the probe tests the hop the human's lines actually take.
   */
  relayInput?: (pane: string, text: string) => void;
  /**
   * Called after `openInputPane` truncates the relay file and before it opens the strip (#167): the input watcher
   * tracks the file there, so stale content from a prior run is never tracked and no boot-window line is dropped.
   */
  inputRelayReady?: (path: string) => Promise<void> | void;
  /** How long the input probe waits for its own line to come back. Tests drive it down. */
  probeTimeoutMs?: number;
  /**
   * Where the typing row is painted (#133). Defaults to `stdout`; production passes the terminal itself,
   * because `stdout` is the room's transcript *and* its archive, and an archive never holds an escape.
   */
  paneOut?: { write(s: string): void };
  /** Whether `paneOut` is a terminal, decided by the caller for the reason `color` is (#67). */
  tty?: boolean;
  /** Live width of the painted chat pane; unlike noticeWidth, this must observe terminal resizes (#133). */
  typingColumns?: () => number;
}

/**
 * Wires config → store → telemetry → prompts → turn loop → pi → panes.
 *
 * The room pane is the coordinator's terminal: `stdout` prints each appended
 * room message (§8); the human's stdin is read by the CLI (`src/index.ts`).
 * `state.json` is persisted on boot, after each chain, and on shutdown.
 */
export class Coordinator {
  private readonly config: LoadedConfig;
  private readonly store: RoomStore;
  private readonly pi: PiAgentClient;
  private readonly telemetry: Telemetry;
  private readonly loop: TurnLoop;
  private readonly panes: HerdrPaneManager | null;
  private readonly cwd: string;
  /** The directory the room lost, once it has lost one: it is named once and dispatch stays off (#117). */
  private cwdFault: string | null = null;
  /** Every chat-pane write, with the typing row erased before it and repainted after (#133). */
  private readonly stdout: TypingBand;
  private readonly roomLogPath?: string;
  /** Agent prose as it arrives, so the room reads like a chat rather than minutes (#63). */
  private readonly chat: ChatStream;
  /** What each agent's turn looks like: the record the turn loop keeps, so one turn has one answer (#86). */
  private readonly trace = new TurnTrace();
  /** Decided by the caller (#67): `AH_COLOR`, `NO_COLOR`, or "the output is a terminal". */
  private readonly color: boolean;
  private readonly stderr: { write(s: string): void };
  private readonly now: () => string;
  private persistQueue: Promise<void> = Promise.resolve();
  private submitQueue: Promise<unknown> = Promise.resolve();
  private readonly agentLogs = new Map<string, string>();
  /**
   * One agent's log writes, chained in the order the room decided them (#122).
   *
   * A settle is two lines — `stats` then `settled` — and the turn loop is free to dispatch the next turn
   * the moment the settle resolves. Written independently, the next turn's `turn_start` could land between
   * them, and the readout pairs a start with the next settle: the attempt whose start was overwritten is
   * then dropped along with its tokens.
   */
  private readonly agentLogQueue = new Map<string, Promise<void>>();
  /** Last spend snapshot per agent, so each turn records its own delta (#T12). */
  private readonly lastStats = new Map<string, { tokens: number; cost: number | null }>();
  private readonly agentStream: AgentStream;
  private readonly inbox: PaneInbox;
  private readonly reportedFailures = new Set<string>();
  /** Turns each agent has settled, so a provider error is reported once per turn, not once per run. */
  private readonly settledTurns = new Map<string, number>();
  private roomState: RoomState | null = null;
  private roomStatus: RoomStatus = "idle";
  /** Set the moment shutdown begins: a turn that dies after this was stopped, not failed. */
  private stopping = false;
  /** The boot-time chain, so a stop during boot waits for it like a supervisor turn. */
  private bootRun: Promise<unknown> = Promise.resolve();
  /** Set when boot failed, so a line queued behind it never runs against an unbooted room (#194). */
  private bootFailure: unknown = null;
  /** Chains and boot runs currently running, for a test that ends before its room does. */
  private inFlight = 0;
  /** The pane the human types in, when the room opened one (#108). Null means type in the transcript. */
  private inputPaneId: string | null = null;
  /** The pane the room's own stdin lives in, when the strip was opened (#124). */
  private roomPaneId: string | null = null;
  /** The probe line on its way back, while the room is waiting to hear itself (#124). */
  private receipt: { nonce: string; hit: () => void } | null = null;
  private readonly relayInput: (pane: string, text: string) => void;
  private readonly inputRelayReady: ((path: string) => Promise<void> | void) | null;
  private readonly probeTimeoutMs: number;
  /** Where the coordinator records what happened to a typed line, for the input pane to tail. */
  private inputStatusPath: string | null = null;
  /** Where the room writes the count of human lines its reader has taken (#147). */
  private inputAckPath: string | null = null;
  private inputAckCount = 0;
  /** The file the strip falls back to when a line it wrote to the pane is never counted (#148). */
  private inputRelayPath: string | null = null;
  /**
   * The strip program the pane was opened for, as the room generated it (#138).
   *
   * The watch asks whether *this* is running in the pane, and the marker is the same path `input.sh` execs, so the
   * question and the launch cannot drift.
   */
  private inputStripPath: string | null = null;
  /** The strip's note is written in order: dispatches in one wave arrive together (#131). */
  private statusWrite: Promise<void> = Promise.resolve();
  /** Watches the strip while the room runs: a pane that dies silently takes the human's only input (#109). */
  private inputWatch: ReturnType<typeof setInterval> | null = null;
  private readonly restoreEcho: (() => void) | null = null;
  private readonly inputWatchMs: number;
  /** #152: whether the launch gave this room a terminal, so a strip command has a pane to read from. */
  private readonly wantsInputStrip: boolean;
  /** The width the caller supplied for failure notices (#116), or undefined to derive it from the room. */
  private readonly widthForNotices: number | undefined;
  private readonly debug: Debug;

  constructor(deps: CoordinatorDeps) {
    this.config = deps.config;
    this.store = deps.store;
    this.pi = deps.pi;
    this.telemetry = deps.telemetry;
    this.panes = deps.panes ?? null;
    this.cwd = deps.cwd ?? process.cwd();
    const sink = deps.stdout ?? process.stdout;
    this.stdout = createTypingBand({
      sink,
      // The archive is separated here, not in the formatter: `room.log` writes what the terminal was given,
      // and a row or an erase reaching it would be a line nobody said, in a file the room calls its record.
      paint: deps.paneOut ?? sink,
      tty: deps.tty ?? false,
      // The row is a status, so it is styled like one — but only where colour is on, and after the width fit, so
      // the escapes never enter the arithmetic (#144).
      color: deps.color,
      // Read on every paint, and prefer the live terminal width: noticeWidth() deliberately prefers the
      // pane manager's boot-time layout for bounded notices, which would make a resized typing row stale (#133).
      columns: () => deps.typingColumns?.() ?? process.stdout.columns ?? this.noticeWidth(),
      handleOf: (agentId) => this.config.agentById.get(agentId)?.handle ?? agentId,
    });
    this.restoreEcho = deps.restoreEcho ?? null;
    this.inputWatchMs = deps.inputWatchMs ?? 2000;
    this.wantsInputStrip = deps.inputStrip ?? true;
    this.widthForNotices = deps.noticeWidth;
    this.relayInput = deps.relayInput ?? ((pane, text) => herdrSend(pane, {})(text));
    this.inputRelayReady = deps.inputRelayReady ?? null;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? 3000;
    this.roomLogPath = deps.roomLogPath;
    this.color = deps.color;
    this.chat = new ChatStream(
      // The raw sink, not the band: an agent's settled text is written inside `writeTurn`, which owns the
      // erase before it and the repaint after. Agent prose prints plain: colour marks who speaks, not who is
      // named (#70).
      sink,
      (agentId) => this.config.agentById.get(agentId)?.handle ?? agentId,
      (handle) => this.colourFor(handle),
      (text) => this.style(text),
      stampNow,
    );
    this.stderr = deps.stderr ?? process.stderr;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.debug = deps.debug ?? (() => {});
    this.agentStream = deps.agentStream ?? new AgentStream();
    this.inbox = new PaneInbox({
      pollMs: deps.inboxPollMs,
      onLine: (agentId, line) => this.submitFromPane(agentId, line),
      // Same rule as the launch guard: a warn that only a telemetry file sees is nearly
      // silence, so the first record of a dead inbox also prints one line (#46, #48).
      onError: (agentId, error) => {
        if (this.reportFailure("pane inbox read", agentId, error)) {
          this.stderr.write(`warning: cannot read ${agentId}'s pane inbox: ${errorMessage(error)}\n`);
        }
      },
      ...(deps.inboxRead ? { read: deps.inboxRead } : {}),
    });
    this.loop = new TurnLoop({
      config: deps.config,
      store: deps.store,
      pi: deps.pi,
      telemetry: deps.telemetry,
      trace: this.trace,
      turnTimeoutMs: deps.config.config.turn_timeout_ms,
      ...(deps.config.config.stall_timeout_ms !== undefined ? { stallMs: deps.config.config.stall_timeout_ms } : {}),
      onChainState: (chain) => this.updateChainState(chain),
      // D67: the worktree's HEAD travels on every dispatch label, so a peer reads the message and the
      // commit it was written against together.
      headSha: () => this.headSha(),
      // A turn's timing starts at its dispatch, not at boot (#76).
      onDispatch: (agentId) => {
        // Only the dispatched agent is busy, and only an idle agent becomes busy: an errored agent keeps
        // reporting error until its own turn settles (#212).
        const runtime = this.roomState?.agents[agentId];
        if (runtime?.status === "idle") runtime.status = "busy";
        // The chat pane's last row names the agents still writing; the room itself waits for the settled
        // message (#133).
        this.stdout.composing(agentId);
        // The pane says "working" when the work is handed over, not when the model's first byte
        // arrives: a 43 s wait for the first token is the room working, not the agent idling.
        this.markWorking(agentId);
        this.watchFailure("agent log write", agentId, this.appendAgentLog(agentId, "turn_start", ""));
      },
      isStopping: () => this.stopping,
    });
    deps.store.onAppend = (msg) => {
      if (this.roomState) this.roomState.lastMessageId = msg.id;
      this.printMessage(msg);
    };
  }

  /**
   * The worktree's HEAD at dispatch (D67). Null when git cannot answer — the label then falls back to the
   * bare stamp, as it did before the stamp existed, rather than refusing a dispatch. Synchronous because the
   * dispatch order must not race: two dispatches in one wave paint in roster order, and an await here reorders
   * them by whichever git child exits first.
   */
  private headSha(): string | null {
    try {
      const out = execFileSync("git", ["-C", this.cwd, "rev-parse", "--short", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      return out === "" ? null : out;
    } catch {
      return null;
    }
  }

  async boot(): Promise<SubmitResult | null> {
    this.inFlight += 1;
    // The boot chain joins the same queue as submit(), so a line typed while the room boots waits
    // behind it instead of running beside it and overwriting the turn it holds (#194).
    const run = this.submitQueue
      .then(async () => {
        // Before anything that writes: a refusal must not create room files in the
        // directory it refuses to write into (abortBoot would, via its state write).
        await this.checkLaunchDir();
        try {
          return await this.bootRoom();
        } catch (e) {
          await this.abortBoot(e);
          throw e;
        }
      })
      .catch((error: unknown) => {
        this.bootFailure = error;
        throw error;
      })
      .finally(() => {
        // The counter comes back to zero inside the promise the caller awaits: a caller that
        // asks "is the room quiet" right after boot() must not see a phantom boot (#53, CI).
        this.inFlight -= 1;
      });
    this.bootRun = run.catch(() => undefined);
    this.submitQueue = run.catch(() => undefined);
    return await run;
  }

  private async bootRoom(): Promise<SubmitResult | null> {
    const roomDir = this.config.config.room_dir;
    await mkdir(roomDir, { recursive: true });
    this.roomState = await this.loadOrCreateState();
    this.printBanner();

    for (const [agentIndex, agent] of this.config.allAgents.entries()) {
      const rolePrompt = await buildRolePrompt(agent, this.config);
      const socialContract = buildSocialContract(agent, this.config);
      const info = await this.pi.spawn(agent, {
        cwd: this.cwd,
        systemPrompt: rolePrompt,
        appendSystemPrompt: socialContract,
      });
      if (this.roomState) {
        this.roomState.agents[agent.id].pid = info.pid;
        this.roomState.agents[agent.id].status = "idle";
        this.roomState.agents[agent.id].lastActivityAt = this.now();
      }

      const agentDir = join(roomDir, "agents", agent.id);
      await mkdir(agentDir, { recursive: true });
      const logPath = join(agentDir, "log.jsonl");
      this.agentLogs.set(agent.id, logPath);
      // The pane tails this file (D7); `log.jsonl` stays the machine record.
      const streamPath = join(agentDir, "output.log");
      this.agentStream.open(agent.id, streamPath);
      // Awaited: this write is what creates output.log, and the pane starts
      // `tail -f` on that file a few statements later. A failed write still must
      // not abort boot, which is what watchFailure's never-rejecting promise buys.
      await this.watchFailure("agent pane write", agent.id, this.agentStream.line(agent.id, `[started] pid=${info.pid}`));


      // A writable pane carries typed lines through an inbox file (D7): a pane
      // cannot tail and read a keyboard at once.
      const writable = agent.pane_writable !== false;
      const inboxPath = writable ? join(agentDir, "inbox") : null;
      if (inboxPath !== null) {
        await appendFile(inboxPath, "", "utf8");
        await this.inbox.track(agent.id, inboxPath);
      }
      // The pane runs a script file, not an inline `sh -c`: herdr types the command
      // into the pane shell one word per argument, which strips inline quoting.
      const scriptPath = join(agentDir, "pane.sh");
      await writeFile(scriptPath, paneScript({ stream: streamPath, inbox: inboxPath }), "utf8");

      // One subscription, switched on the event's own tag: the seam hands over everything the harness
      // said, so a field nobody prints today still reaches the room when it decides to print it (#81).
      this.pi.subscribe(agent.id, (event) => {
        switch (event.type) {
          case "stream": {
            this.markWorking(agent.id);
            this.watchFailure("agent log write", agent.id, this.appendAgentLog(agent.id, "delta", event.delta));
            return;
          }
          case "tool_end": {
            // A missing duration is the harness's own word for "the tool did not run"; `0` is a call that
            // took no measurable time. The record keeps them apart (#81), so the line does too (#82).
            const ms = event.durationMs === undefined ? "never ran" : `${event.durationMs}ms`;
            this.watchFailure(
              "agent log write",
              agent.id,
              this.appendAgentLog(agent.id, "tool_end", `${event.name} ${ms}`),
            );
            if (event.isError) {
              // Identity is the call, not the operation: the same agent truncating twice is two facts, and
              // a run-long key would print the first and swallow the second. #140: when the result is pi
              // saying it could not resolve `rg`/`fd` at all, the reason is replaced by what the room can
              // measure — pi discards its own status callback in rpc mode, so this is the only place the
              // cause can be named. Any other result is passed through untouched.
              this.reportHarnessFailure(
                agent,
                `tool ${event.name} failed`,
                this.toolFailureReason(agent, event.name, event.result ?? "the harness gave no reason"),
                `tool_failed:${agent.id}:${event.toolCallId ?? event.name}`,
              );
              // #117: the same failure, read as a room-level one when the directory it names is the
              // directory the room is running in.
              void this.noteMissingCwd(event.result ?? "");
            }
            return;
          }
          case "tool": {
            this.watchFailure("agent log write", agent.id, this.appendAgentLog(agent.id, "tool_start", event.name));
            this.markWorking(agent.id);
            this.watchFailure(
              "agent pane write",
              agent.id,
              this.agentStream.tool(agent.id, { name: event.name, args: event.args }),
            );
            return;
          }
          case "settled": {
            const r = event.result;
            const turn = (this.settledTurns.get(agent.id) ?? 0) + 1;
            this.settledTurns.set(agent.id, turn);
            // The provider's own verdict on the turn, reported once for each turn it spoils. A provider
            // error used to settle like a clean stop with no text, which the room printed as nothing.
            if (r.errorMessage !== undefined) {
              this.reportHarnessFailure(
                agent,
                "turn ended on a provider error",
                r.errorMessage,
                `provider_error:${agent.id}:${turn}`,
              );
            }
            // A turn that streamed nothing still ran: mark it before its text lands.
            this.markWorking(agent.id);
            // Only an agent that actually ran a turn moves its activity stamp.
            if (this.roomState) {
              const runtime = this.roomState.agents[agent.id];
              runtime.status = "idle";
              runtime.lastActivityAt = this.now();
            }
            // Stats first: the readout closes a turn at `settled`, so anything after it belongs to no turn.
            // Both lines are one queued write, so the next turn's start cannot land between them (#122).
            this.watchFailure("agent log write", agent.id, this.recordSettled(agent.id, r.lastText ?? ""));
            // A turn that ends with no reply to print leaves the row here. The ordinary path does not: its
            // settle rides the write, in `printMessage`, because this event fires before the turn loop
            // appends the record (#133). An aborted turn appends a notice, never an agent's text, so it is
            // one of the two that settle here.
            if (r.aborted) this.stdout.settled(agent.id);
            // #113: the pane's last line was `<agent> — working`, so a finished agent read as one still
            // going. Only a clean settle counts: a cut, an abort or an exit has its own line, and calling
            // any of them done would be the pane lying about the turn.
            if (!r.aborted && r.errorMessage === undefined) {
              this.watchFailure("agent pane write", agent.id, this.agentStream.line(agent.id, TURN_DONE_LINE));
            }
            this.trace.state(agent.id).workingWritten = false;
            return;
          }
          case "error": {
            // No reply is appended for a turn that failed, so its row is cleared here (#133).
            this.stdout.settled(agent.id);
            this.watchFailure("agent error handling", agent.id, this.handleAgentError(agent.id, event.error));
            return;
          }
        }
      });
      this.watchFailure("agent log write", agent.id, this.appendAgentLog(agent.id, "spawned", `pid=${info.pid}`));
      if (this.panes) {
        const paneId = await this.panes.openAgentPane({
          id: `agent-${agent.id}`,
          // A title cannot carry an escape — herdr prints it as text — so the agent's colour is a
          // mark in the title instead (#72).
          title: `${markOf(agent.id, agentIndex)} ${plainName(agent.handle)}`,
          command: ["sh", scriptPath],
          slot: agentIndex + 1,
          slots: this.config.allAgents.length,
        });
        if (this.roomState) this.roomState.agents[agent.id].paneId = paneId;
      }
      await this.persistState();
    }

    await this.openInputPane();
    this.printLayout();
    const result = await startRoom(this.config, this.loop);
    // No block here: the report is the end of the session's, printed once by `shutdown` (#106).
    // The status is already the one the chain's last notify set (updateChainState), including halted.
    this.inbox.start();
    await this.persistState();
    return result;
  }

  /**
   * A line that arrived as a block could not be decoded (#126).
   *
   * Announced in the room and never stored: the base64 of a human's message sitting in the transcript looks
   * exactly like a message, so silence plus garbage is the one outcome worth ruling out.
   */
  undeliverableBlock(reason: string): void {
    this.stdout.write(
      roomLine("room", stampNow(), `· a pasted block was not delivered: ${reason}\n`, (h) => this.colourFor(h)),
    );
  }

  /**
   * True when this line is the input probe coming back, so the caller swallows it instead of treating it as a
   * human line (#124). Called from the CLI's line handler, which is the only reader of the room's stdin.
   */
  receiptLine(line: string): boolean {
    if (this.receipt === null || line !== this.receipt.nonce) return false;
    this.receipt.hit();
    return true;
  }

  /** Where the strip may append a line the pane never took, or null when the room has no strip (#148). */
  inputRelay(): string | null {
    return this.inputRelayPath;
  }

  /**
   * Record that a human line reached this reader (#147).
   *
   * This count is the only evidence a strip can get that its write landed. `herdr pane run` answers for the write
   * and not for the read, so a line handed to a pane this room no longer reads looks exactly like a delivered one;
   * the reader is the one place that knows the difference, and the strip holds the line until this moves.
   */
  noteHumanLine(): void {
    const path = this.inputAckPath;
    if (path === null) return;
    this.inputAckCount += 1;
    void writeFile(path, formatAck(this.inputAckCount), "utf8").catch((error: unknown) => {
      this.telemetry.log("warn", "input ack write failed", { error: errorMessage(error) });
    });
  }

  /**
   * Prove the input hop once, after the room's reader is listening (#124).
   *
   * A room whose relay cannot reach its own stdin looks alive — panes laid out, transcript header printed, the
   * strip taking keystrokes — and loses every line. Observed once and never explained, so this does not ask
   * why: it types a nonce through the same `herdr pane run` the human's lines use and waits to hear it. Not
   * hearing it is a fact about this room, so it is said once, naming the pane, rather than discovered later by
   * reading an empty transcript.
   */
  async proveInput(): Promise<void> {
    const pane = this.roomPaneId;
    if (pane === null) return;
    // Shell-safe on purpose: the relay types this into whatever pane it was pointed at, and herdr hands the text
    // to that pane's foreground program. Angle brackets made zsh print a parse error when the probe landed in a
    // shell — measured — and a redirect would have been worse than an error.
    const nonce = `ah-input-probe-${crypto.randomUUID()}`;
    let settled = false;
    const arrived = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), this.probeTimeoutMs);
      this.receipt = {
        nonce,
        hit: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(true);
        },
      };
    });
    this.relayInput(pane, nonce);
    const heard = await arrived;
    // The nonce is kept, not cleared: a probe that comes back after the wait still belongs to this room's own
    // bookkeeping, and letting it through would store the probe as a supervisor message (#124).
    if (heard) return;
    this.stdout.write(
      roomLine(
        "room",
        stampNow(),
        `· input is not reaching this room: a probe typed into pane ${pane} never came back, so a line typed ` +
          "here would go nowhere\n",
        (h) => this.colourFor(h),
      ),
    );
  }

  /** `targets` pins the first dispatch (pane input, #40); the chat pane leaves it unset. */
  submit(text: string, targets?: readonly string[]): Promise<SubmitResult> {
    this.inFlight += 1;
    // A submit waits behind whatever chain is running (submitQueue). Saying so is the difference
    // between a typed line that is queued and one that looks ignored — run 002 had a pasted line wait
    // nineteen minutes and then speak as an instruction nobody remembered writing (T18).
    if (this.inFlight > 1) {
      const waiting = this.inFlight - 1;
      const who = targets !== undefined && targets.length > 0 ? ` for ${(targets as string[]).map((id) => this.config.agentById.get(id)?.handle ?? id).join(", ")}` : "";
      const head = text.replace(/\s+/g, " ").slice(0, 60);
      this.stdout.write(roomLine("room", stampNow(), `· queued behind ${waiting} run${waiting === 1 ? "" : "s"}${who}: ${head}${text.length > 60 ? "…" : ""}\n`, (h) => this.colourFor(h)));
      // The same fact, in the strip the human typed into: their line was received and is waiting (#108).
      this.noteInput(`queued behind ${waiting} run${waiting === 1 ? "" : "s"}`);
    }
    const run = this.submitQueue.then(async () => {
      // A launch refusal or a failed boot must not let a queued line run against an unbooted room (#194).
      if (this.bootFailure !== null) throw this.bootFailure;
      // #117: a room that lost its directory holds every line until it is back. The same notice again, once
      // per line rather than once per turn, and nothing dispatched in between.
      if (this.cwdFault !== null) {
        if (existsSync(this.cwdFault)) {
          this.cwdFault = null;
          this.loop.resumeDispatching();
        } else {
          await this.appendRoomFault(
            `the room's working directory is gone: ${this.cwdFault} — still gone, so dispatch stays stopped. ` +
              `Run this line again once the directory is back.`,
          );
          return { chainId: "", status: "halted" as const, hopCount: 0 };
        }
      }
      this.roomStatus = "active"; // the submit's own turn starts now, before any chain event lands (not a mapping)
      await this.persistState();

      const result = await this.loop.submit(text, "user", targets);
      if (result.ceiling !== undefined) await this.printRoundClose(result.ceiling);
      // Nothing printed here: the spend block is the session's, not the chain's (#106).
      // No status write here: the chain's last notify already set it from the same outcome.
      for (const agent of Object.values(this.roomState?.agents ?? {})) {
        if (agent.status === "busy") agent.status = "idle";
      }
      await this.persistState();
      return result;
    }).finally(() => {
      // Same rule as boot(): the counter settles with the promise the caller awaits.
      this.inFlight -= 1;
    });
    this.submitQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * Whether this room closes on the human's `DONE` (#99, D48).
   *
   * A room that states a lead does not: there `DONE` is the lead agent's sign-off, it ends a chain and
   * the room stays open for the next instruction. Only a room the human directs has an end to declare.
   */
  closesOnDone(): boolean {
    return this.config.config.lead === undefined;
  }

  /**
   * Whether this line is the human's `DONE` command (#99).
   *
   * Case-insensitive and trimmed, because the room closes only this way and a `Done` that silently
   * does nothing reads as the room ignoring the human. It mirrors the agent's rule (`hasDoneSignal`
   * matches a line that is exactly `DONE`) and differs from it in one way: the human typing into a
   * terminal does not capitalise.
   */
  isDoneCommand(text: string): boolean {
    return this.closesOnDone() && text.trim().toUpperCase() === "DONE";
  }

  /**
   * The human's `DONE`: print what the run cost, then let the caller stop the room.
   *
   * The close is queued behind the wave in flight rather than interrupting it — `submit` serialises
   * through `submitQueue` and the CLI awaits each line, so a `DONE` typed mid-turn arrives here only
   * after that turn's reply is in the transcript. Stopping is `shutdown`'s job, not this method's, so a
   * close flushes telemetry and writes the terminal state on the path Ctrl-C already uses.
   */
  async closeRoom(closingLine?: string): Promise<void> {
    if (!this.closesOnDone()) return;
    // Behind whatever is running, so a `DONE` typed mid-turn lets that turn's reply land first (#99).
    await this.submitQueue;
    await this.bootRun;
    // The line that closed the room belongs in the transcript: a record that cannot show what ended it is
    // no evidence for the rule that says a typed `DONE` does (#102). It prints nothing of its own — the
    // last turn's spend block is the run's last word, and a second identical block read as a duplicate.
    if (closingLine !== undefined) await this.loop.recordClosingLine(closingLine);
  }

  /** Whether a typed line may join the wave already running, instead of queueing behind the chain. */
  interjectsIntoRunningChain(): boolean {
    return this.loop.interjecting() && this.inFlight > 0;
  }

  /**
   * A line typed while the room works (#100): hand it to the chain in flight.
   *
   * Separate from `submit` because an interjection starts no chain and can fail to reach the turn it was
   * meant for; a caller that gets `false` back has nothing running and should submit normally.
   */
  async interject(text: string, targets?: readonly string[]): Promise<boolean> {
    // Nothing is announced here. A message that was delivered is confirmed by what the agents do with it, which is
    // how every chat client works; the strip speaks only when a line had to wait or a send failed.
    return this.loop.interject(text, targets);
  }

  /**
   * Whether a chain or the boot run is still running. A test that returns with work in
   * flight leaves writes for whatever runs next — the room dir is gone by then (#53).
   */
  workInFlight(): boolean {
    return this.inFlight > 0;
  }

  async shutdown(): Promise<void> {
    this.debug("room stop start");
    this.stopping = true;
    // The session's cost, once, and taken here on purpose: the figures come from the agents' own RPC, which
    // is alive now and gone once they are stopped, so reading after the children go would read nothing at all
    // (#106). A turn still in flight is the cost of this ordering, and the room says so rather than pretending
    // the total is final.
    const midTurn = this.inFlight > 0;
    if (!this.spendPrinted) await this.printSpend();
    if (midTurn && this.spendPrinted) this.printLine("· stopped with a turn in flight - its last usage may be missing");
    // Nothing may be left on the last row claiming work after the room has stopped (#133).
    this.stdout.clear();
    // The input strip is the room's own pane: it goes with the room, before the agents' panes do, so a
    // prompt is never left accepting lines nothing reads (#108).
    if (this.inputPaneId !== null && this.panes) {
      this.stopInputWatch();
      try {
        await this.panes.close(this.inputPaneId);
      } catch (error: unknown) {
        this.telemetry.log("warn", "input pane close failed", { error: errorMessage(error) });
      }
      this.inputPaneId = null;
    }
    this.inbox.stop();
    // Start every stop in one tick, then wait: Ctrl-C sends SIGINT to the children in
    // this process group as well, and the coordinator's handler runs first (measured:
    // probes/sigint-order). Flagging an agent only after the previous one finished leaves
    // the later child dead-but-unflagged, so its pane reports a crash (#51).
    const stops = this.config.allAgents.map((agent) => {
      this.debug(`agent stop start ${agent.id}`);
      return this.pi.shutdown(agent.id).then(() => this.debug(`agent stop end ${agent.id}`));
    });
    await Promise.all(stops);
    // A rejected turn unwinds as cancelled (D11). Wait for the chains that own it — the
    // supervisor's and boot's — or the final state is written while one is still writing.
    await this.submitQueue;
    await this.bootRun;
    for (const agent of this.config.allAgents) {
      this.watchFailure("agent log write", agent.id, this.appendAgentLog(agent.id, "shutdown", ""));
      this.watchFailure("agent pane write", agent.id, this.agentStream.line(agent.id, "[exited]"));
      if (this.roomState) {
        this.roomState.agents[agent.id].status = "exited";
        this.roomState.agents[agent.id].lastActivityAt = this.now();
      }
    }
    // Close what boot opened: a pane whose agent is gone is a dead terminal. Best-effort,
    // so one bad close cannot cost the flush or the exit code.
    for (const agent of this.config.allAgents) {
      const paneId = this.roomState?.agents[agent.id]?.paneId;
      if (!paneId || !this.panes) continue;
      try {
        await this.panes.close(paneId);
      } catch (error: unknown) {
        this.telemetry.log("warn", "pane close failed", { agentId: agent.id, error: errorMessage(error) });
      }
    }
    // A stopped room is idle unless it halted; leaving `active` on disk advertises work
    // no process is doing.
    if (this.roomStatus !== "halted") this.roomStatus = "idle"; // shutdown guard: a stopped room advertises nothing (not a mapping)
    await this.persistState();
    this.debug("room stop end");
  }

  /** Undo a partial boot: close panes, stop started agents, record the failure. */
  private async abortBoot(error: unknown): Promise<void> {
    const msg = errorMessage(error);
    this.telemetry.log("error", "boot failed; rolling back", { error: msg });
    for (const agent of this.config.allAgents) {
      const runtime = this.roomState?.agents[agent.id];
      if (!runtime) continue;
      if (runtime.paneId && this.panes) {
        try {
          await this.panes.close(runtime.paneId);
        } catch {
          // best effort: the pane may already be gone
        }
      }
      if (runtime.pid !== undefined) {
        try {
          await this.pi.shutdown(agent.id);
        } catch {
          // best effort: the process may already be gone
        }
        runtime.status = "exited";
      } else {
        runtime.status = "error";
      }
    }
    try {
      await this.persistState();
    } catch {
      // the failure that caused the rollback wins over a state write error
    }
  }

  private async updateChainState(chain: RoomState["chain"]): Promise<void> {
    if (!this.roomState) return;
    this.roomState.chain = chain;
    this.roomStatus = roomStatusOf(chain, null);
    await this.persistState();
  }

  private persistState(): Promise<void> {
    const persist = this.persistQueue.then(async () => {
      if (!this.roomState) this.roomState = await this.loadOrCreateState();
      this.roomState.status = this.roomStatus;
      await this.store.writeState(this.roomState);
    });
    this.persistQueue = persist.catch(() => undefined);
    return persist;
  }

  /**
   * Refuse or warn when the room is about to write into a git working tree (#38).
   * Runs before the first spawn, so a refusal costs nothing.
   */
  private async checkLaunchDir(): Promise<void> {
    const mode = this.config.config.launch_guard ?? DEFAULT_LAUNCH_GUARD;
    if (mode === "off") return;
    const launch = await inspectLaunchDir(this.cwd);
    // A linked worktree is a repository root but a throwaway one: it is where AGENTS.md
    // says to run a supervised room, so warning there would fire on the correct launch (#48).
    if (!launch.isRepoRoot || launch.worktree) return;

    // A refusal is reported by the CLI, not in a telemetry file: writing that file
    // would mean creating room files in the tree we just refused to write into.
    if (mode === "refuse") throw new LaunchGuardError(guardMessage(launch));
    this.telemetry.log("warn", "launch guard: agents will write into a git repository root", {
      dir: launch.dir,
      branch: launch.branch,
    });
    this.stderr.write(`${guardWarning(launch)}\n`);
  }

  private async loadOrCreateState(): Promise<RoomState> {
    const { messages, skipped } = await this.store.readMessages();
    if (skipped > 0) {
      this.telemetry.log("warn", "skipped unparsable room log lines", {
        path: this.store.messagesPath,
        count: skipped,
      });
    }
    return reconcileState(this.config, await this.store.readState(), messages);
  }

  /**
   * A failure the harness reported, through one funnel: one telemetry record, one `[error]` line in the
   * agent's pane, one `error` record in its log, and one room notice.
   *
   * The pane is for the operator watching the room; the notice is for the lead, who until now had to take
   * "the write was truncated" on the agent's word (#82). No halt: the agent is still working, which is
   * exactly what run 008's dev1 did for twenty minutes around two refused writes.
   */
  /**
   * The reason a tool failure carries, with pi's exhausted-managed-tool sentence replaced by a named cause.
   *
   * Measured, not guessed: `describeToolAbsence` returns the result unchanged for every failure that is not
   * pi failing to resolve a managed tool, so a case that is already reported well reads exactly as before
   * (#140). The directories and the offline switch are the room's own; the PATH is the one the child was
   * given, which under the allowlist (#141) is this process's PATH copied by name.
   */
  private toolFailureReason(agent: AgentSpec, tool: string, result: string): string {
    const agentDir = join(this.config.config.room_dir, "agents", "pi-config");
    return describeToolAbsence({
      result,
      tool,
      agentDir,
      path: process.env.PATH,
      operatorBinDir: join(homedir(), ".pi", "agent", "bin"),
      // pi's own predicate, not an approximation of it: `false`/`no`/`0` mean online, and a room that read them
      // as offline would tell the operator pi skipped a download it actually attempted (#140).
      offline: offlineModeEnabled(process.env.PI_OFFLINE),
    });
  }

  private reportHarnessFailure(agent: AgentSpec, message: string, reason: string, key: string): void {
    if (!this.reportFailure("harness failure", agent.id, reason, key, message)) return;
    this.watchFailure("agent log write", agent.id, this.appendAgentLog(agent.id, "error", `${message}: ${reason}`));
    this.watchFailure("agent pane write", agent.id, this.agentStream.line(agent.id, `[error] ${message}: ${reason}`));
    this.watchFailure("agent notice write", agent.id, this.noteHarnessFailure(agent.id, `${message}: ${reason}`));
  }

  /** The room's own note, so the lead reads the failure in the transcript it already watches. */
  private async noteHarnessFailure(agentId: string, text: string): Promise<void> {    const chain = this.roomState?.chain;
    if (chain?.status !== "active" && chain?.status !== "wrap_up") return;
    await this.store.appendMessage({
      id: crypto.randomUUID(),
      ts: this.now(),
      kind: "notice",
      from: "room",
      handle: "room",
      text: noticeSummary(`agent ${agentId}: ${text}`, this.noticeWidth()),
      mentions: [],
      chainId: chain.chainId,
      hop: chain.hopCount,
    });
  }

  /**
   * The width a failure notice is bounded to (#116), in the order the ticket names: the chat pane's own
   * planned width, then the terminal's, then a documented fallback for a non-TTY or headless run. A pane
   * manager reports the shape it planned, not a width re-read after it is applied.
   */
  private noticeWidth(): number {
    return (
      this.widthForNotices ??
      this.panes?.layoutReport?.()?.chat.width ??
      process.stdout.columns ??
      NOTICE_WIDTH_FALLBACK
    );
  }

  /**
   * #117: an agent's tool call that cannot find the room's own directory is not an agent mistake.
   *
   * In that state the room cannot dispatch, cannot push context and cannot report; every later turn is
   * spent printing the same failure, and the human has to notice. The check is the pair — the message the
   * harness reported and the directory the room is running in — so an agent quoting that message about some
   * other path, or an ordinary tool failure in a vanished tree, changes nothing. One notice, once.
   */
  private async noteMissingCwd(reason: string): Promise<void> {
    if (this.cwdFault !== null) return;
    if (!/Working directory does not exist/i.test(reason)) return;
    if (existsSync(this.cwd)) return;
    this.cwdFault = this.cwd;
    this.loop.stopDispatching();
    await this.appendRoomFault(
      `the room's working directory is gone: ${this.cwd} — the room cannot run a command, push context or ` +
        `report until it is back. Dispatch stopped; the next line asks again.`,
    );
  }

  /** The room's own line in `messages.jsonl` for a fault no chain owns (#117). */
  private async appendRoomFault(text: string): Promise<void> {
    const chain = this.roomState?.chain;
    await this.store.appendMessage({
      id: crypto.randomUUID(),
      ts: this.now(),
      kind: "notice",
      from: "room",
      handle: "room",
      text,
      mentions: [],
      chainId: chain?.chainId ?? "",
      hop: chain?.hopCount ?? 0,
    });
    this.roomStatus = "halted"; // the room raised this fault itself, so no chain outcome exists (not a mapping)
    await this.persistState();
  }

  private async handleAgentError(agentId: string, error: Error): Promise<void> {
    await this.appendAgentLog(agentId, "error", error.message);
    this.watchFailure("agent pane write", agentId, this.agentStream.line(agentId, `[error] ${error.message}`));
    if (this.roomState?.agents[agentId]) {
      this.roomState.agents[agentId].status = "error";
      this.roomState.agents[agentId].lastActivityAt = this.now();
      await this.persistState();
    }
    const chain = this.roomState?.chain;
    if (chain?.status === "active" || chain?.status === "wrap_up") {
      await this.store.appendMessage({
        id: crypto.randomUUID(),
        ts: this.now(),
        kind: "notice",
        from: "room",
        handle: "room",
        text: noticeSummary(`agent ${agentId}: ${error.message}`, this.noticeWidth()),
        mentions: [],
        chainId: chain.chainId,
        hop: chain.hopCount,
      });
      this.roomStatus = "halted"; // an agent error kills the room mid-chain: no chain outcome exists yet (not a mapping)
      await this.persistState();
    }
  }

  /**
   * Fire-and-forget listener body. A rejected promise here would be unhandled,
   * which Bun turns into a process exit, so the failure is reported once per
   * agent and operation instead.
   */
  private watchFailure(op: FailureOp, agentId: string, work: Promise<void>): Promise<void> {
    return work.catch((e: unknown) => {
      this.reportFailure(op, agentId, e);
    });
  }

  /**
   * Report one agent's failure once, not once per poll or per delta.
   *
   * `key` defaults to the operation, which is what an internal write wants; the harness funnel passes the
   * failure's own identity instead (`tool_failed:<agent>:<callId>`), because an agent that truncates twice is
   * two facts (#82). The level comes from `FAILURE_LEVEL`, never from the spelling at the call site.
   */
  private reportFailure(
    op: FailureOp,
    agentId: string,
    e: unknown,
    key = `${op}:${agentId}`,
    message = `${op} failed`,
  ): boolean {
    if (this.reportedFailures.has(key)) return false;
    this.reportedFailures.add(key);
    this.telemetry.log(FAILURE_LEVEL[op], message, {
      agentId,
      error: errorMessage(e),
    });
    return true;
  }

  /** A line typed in an agent's pane is a public message to that agent (D7). */
  private submitFromPane(agentId: string, line: string): void {
    const agent = this.config.agentById.get(agentId);
    if (!agent) return;
    this.telemetry.log("info", "pane.input", { agentId, chars: line.length });
    // Pinned: a handle in the typed line is a word the supervisor wrote, not a
    // dispatch (#40). The text keeps it so the room reads what was typed.
    void this.submit(`${agent.handle} ${line}`, [agentId]).catch((e: unknown) => {
      // The submit path reports its own failures; this only stops an unhandled rejection.
      this.telemetry.log("error", "pane input failed", { agentId, error: errorMessage(e) });
    });
  }

  /**
   * The pane says "working" the moment the room hands the agent work.
   *
   * The first stream delta arrives whenever the provider gets round to it — 43 s into a live lead
   * turn — and a pane that says "idle" for that long is reporting the provider's queue as the
   * agent's state.
   */
  private markWorking(agentId: string): void {
    const state = this.trace.state(agentId);
    if (state.workingWritten) return;
    const handle = this.config.agentById.get(agentId)?.handle ?? agentId;
    state.workingWritten = true;
    // A pane has no recipient: the sigil is mention syntax, so it never appears here.
    this.watchFailure("agent pane write", agentId, this.agentStream.line(agentId, `${plainName(handle)} — working`));
  }

  private appendAgentLog(agentId: string, event: string, text: string): Promise<void> {
    return this.enqueueAgentLog(agentId, () => this.writeAgentLogLine(agentId, event, text));
  }

  /** One agent's turn close: what it spent, then the line that closes it, as one ordered write. */
  private recordSettled(agentId: string, text: string): Promise<void> {
    return this.enqueueAgentLog(agentId, async () => {
      await this.appendTurnStats(agentId);
      await this.writeAgentLogLine(agentId, "settled", text);
    });
  }

  /** One line, now: the caller has already ordered it (see `enqueueAgentLog`). */
  private async writeAgentLogLine(agentId: string, event: string, text: string): Promise<void> {
    const path = this.agentLogs.get(agentId);
    if (!path) return;
    await appendFile(path, JSON.stringify({ ts: this.now(), event, text }) + "\n", "utf8");
  }

  /** Queue a log write behind the ones already decided for that agent, so call order is file order. */
  private enqueueAgentLog(agentId: string, write: () => Promise<void>): Promise<void> {
    const pending = (this.agentLogQueue.get(agentId) ?? Promise.resolve()).then(write, write);
    // The chain keeps going when a write fails: one refused line must not silence the rest of the log.
    this.agentLogQueue.set(agentId, pending.catch(() => undefined));
    return pending;
  }

  /**
   * What the run spent, per agent, when the chain is over (#76).
   *
   * A room that costs money should say what it cost without being asked, and a provider that reports
   * nothing must read as "unknown" rather than "free". The pane is a scrollback, so the same numbers
   * are written to `summary.json`.
   */
  /**
   * What one agent's session says it has spent so far, or null when the provider stays quiet.
   *
   * The command's own timeout is 30s, which is longer than a human will wait to see what a run cost,
   * and longer than a turn can afford to stall on bookkeeping.
   */
  private async readStats(agentId: string): Promise<SessionStats | null> {
    if (this.pi.sessionStats === undefined) return null;
    try {
      return await Promise.race([
        this.pi.sessionStats(agentId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no answer in 5000ms")), 5000)),
      ]);
    } catch (e) {
      this.telemetry.log("info", "session stats unavailable", { agentId, error: errorMessage(e) });
      return null;
    }
  }

  /**
   * The delta this turn spent, recorded before `settled` so the timing readout can attribute it (#T12).
   *
   * A cumulative total repeated per turn says nothing about any single turn, which is why a run that
   * burned 1.3M tokens could not say which phase did it.
   */
  private async appendTurnStats(agentId: string): Promise<void> {
    const stats = await this.readStats(agentId);
    if (stats === null) return;
    if (stats.tokens.total === 0 && stats.cost === null) return;
    const prev = this.lastStats.get(agentId) ?? { tokens: 0, cost: 0 };
    // One unknown cost makes the turn's cost unknown, never partly known.
    const cost = stats.cost === null || prev.cost === null ? null : stats.cost - prev.cost;
    this.lastStats.set(agentId, { tokens: stats.tokens.total, cost: stats.cost });
    // Inside the settle's queued write (`recordSettled`), so this line cannot drift past the `settled` it
    // belongs to.
    await this.writeAgentLogLine(
      agentId,
      "stats",
      JSON.stringify({ tokens: stats.tokens.total - prev.tokens, cost, toolCalls: stats.toolCalls }),
    );
  }

  /**
   * One line naming who spoke last and how many turns ran, so a debate that stopped early is a fact
   * rather than an inference (#101, D50).
   */
  private async printRoundClose(ceiling: { turns: number; lastSpeakerId: string | null }): Promise<void> {
    const who =
      ceiling.lastSpeakerId === null
        ? "nobody"
        : this.config.agentById.get(ceiling.lastSpeakerId)?.handle ?? ceiling.lastSpeakerId;
    // Same shape as every other room line, clock included: printed bare it was the only line in the pane
    // without a time, and in a transcript of two agents arguing the time is how order is read (#102).
    this.stdout.write(
      roomLine("room", stampNow(), `· round closed after ${ceiling.turns} turns · last word ${who}\n`, (h) => this.colourFor(h)),
    );
  }

  /** Cumulative tokens at the previous block: what the next one reports as added (#102). */
  private spendPrinted = false;

  private async printSpend(): Promise<void> {
    const rows: Array<{ agentId: string; handle: string; tokens: number; cost: number | null; toolCalls: number }> = [];
    for (const agent of this.config.allAgents) {
      if (this.pi.sessionStats === undefined) break;
      try {
        const stats = await this.readStats(agent.id);
        if (stats === null) continue;
        if (stats.tokens.total === 0 && stats.cost === null) continue;
        rows.push({
          agentId: agent.id,
          handle: agent.handle,
          tokens: stats.tokens.total,
          cost: stats.cost,
          toolCalls: stats.toolCalls,
        });
      } catch (e) {
        this.telemetry.log("info", "session stats unavailable", { agentId: agent.id, error: errorMessage(e) });
      }
    }
    if (rows.length === 0) return;

    const tokens = rows.reduce((n, r) => n + r.tokens, 0);    const costs = rows.map((r) => r.cost);
    const known = costs.filter((c): c is number => c !== null);
    const sum = known.reduce((a, b) => a + b, 0);
    const total = known.length === 0 ? "unknown" : `$${sum < 0.01 ? sum.toFixed(4) : sum.toFixed(2)}`;
    // One block, at the end of the session: the rows are running totals, so a block per chain printed the same
    // figures again and again in the middle of a conversation (#106).
    this.spendPrinted = true;
    this.printLine("── spend ──");
    for (const r of rows) {
      // A run under a cent is not free: $0.0036 printed as $0.00 reads as "no cost" (#76).
      const cost = r.cost === null ? "cost unknown" : `$${r.cost < 0.01 ? r.cost.toFixed(4) : r.cost.toFixed(2)}`;
      this.printLine(`  ${r.handle.padEnd(10)}${r.tokens} tokens · ${cost} · ${r.toolCalls} tool calls`);
    }
    this.printLine(`  total  ${tokens} tokens · ${total}`);
    try {
      await writeFile(join(this.config.config.room_dir, "summary.json"), JSON.stringify(rows, null, 2) + "\n", "utf8");
    } catch (e) {
      this.telemetry.log("warn", "summary write failed", { error: errorMessage(e) });
    }
  }

  /** One line of room preamble: a human watching the pane should know what is running. */
  private printLine(line: string): void {
    this.stdout.write(`${line}\n`);
  }

  /** Before the first dispatch: what this room is, who is in it, and where it writes. */
  private printBanner(): void {
    const { name, room_dir: roomDir, task } = this.config.config;
    const handles = this.config.allAgents.map((a) => a.handle).join(" ");
    this.printLine(`── room ${name} · ${this.config.allAgents.length} agents ${handles} · run dir ${roomDir} ──`);
    const ask = task === undefined ? "none — the room waits for your first message" : firstLine(task);
    this.printLine(`ask: ${ask}`);
    if (this.roomLogPath !== undefined) this.printLine(`transcript: ${this.roomLogPath}`);
  }

  /** What the tab gave, measured: a shape nobody can read is then visible, not guessed (#59). */
  /**
   * The strip the human types in (#108), when the room has panes and the human's terminal is where the
   * coordinator runs. The room pane keeps the transcript; typing moves to this pane, which forwards each
   * line to the room pane's stdin through herdr.
   *
   * Failure here is fatal rather than a fallback: the room pane's echo is off before this runs, so a room
   * that cannot open the strip has no visible place to type (#108).
   */
  private async openInputPane(): Promise<void> {
    if (!this.panes?.openInputPane) return;
    // #152: a room whose own stdin is not a terminal has nothing to read a strip from, and the pane it opens
    // would still take keystrokes and hand them to the pane the room was launched in. Measured: a room launched
    // through the prep pass read `/dev/null`, its strip pointed at the shell's pane, and every line typed into the
    // strip ran in that shell instead.
    if (!this.wantsInputStrip) {
      this.stderr.write("launch: input — no terminal on this room's stdin, so it opens no strip\n");
      return;
    }
    const roomPane = process.env.HERDR_PANE_ID;
    if (roomPane === undefined || roomPane === "") return;
    const statusPath = join(this.config.config.room_dir, "input-status");
    const ackPath = join(this.config.config.room_dir, "input-ack");
    const relayPath = join(this.config.config.room_dir, "input-relay");
    const scriptPath = join(this.config.config.room_dir, "input.sh");
    // One value for the file that is exec'd and the string the watch looks for (#138).
    const stripPath = join(import.meta.dir, "input-strip.ts");
    try {
      await writeFile(statusPath, "", "utf8");
      // The receipt starts at zero and only this room writes it (#147): a strip reads it to learn whether the line
      // it just handed over was taken, which herdr's exit status cannot say.
      await writeFile(ackPath, formatAck(0), "utf8");
      this.inputAckCount = 0;
      // The fallback channel (#148): a line the strip cannot get counted through the pane is appended here, and
      // this room reads it as a human line. The pane's write path is herdr's; this one is ours.
      await writeFile(relayPath, "", "utf8");
      // #167: track the relay only after the truncation above and before the strip opens, so stale bytes from a
      // prior run are never tracked as consumed and a kickoff block typed during the startup chain is delivered.
      await this.inputRelayReady?.(relayPath);
      // The strip runs this repo's reader, so the script that a pane runs is two lines: clear, then exec it
      // in that terminal (#115). `process.execPath` is the interpreter already running the room.
      await writeFile(
        scriptPath,
        inputScript({
          roomPane,
          status: statusPath,
          ack: ackPath,
          relay: relayPath,
          bun: process.execPath,
          strip: stripPath,
        }),
        "utf8",
      );
      // `bash`, not `sh` for the pane scripts: a pane that needs line editing gets it from bash's readline.
      // The input strip is not a `read -e` loop any more (#115): it is `src/input-strip.ts`, read in raw mode,
      // and the arrow keys it swallows are the ones no reader here can use.
      this.inputPaneId = await this.panes.openInputPane({
        id: "input",
        title: "› input",
        command: ["bash", scriptPath],
      });
      this.inputStatusPath = statusPath;
      this.inputAckPath = ackPath;
      this.inputRelayPath = relayPath;
      this.inputStripPath = stripPath;
      // The pane the room's stdin lives in, kept for the boot probe (#124).
      this.roomPaneId = roomPane;
      this.watchInputPane();
      // The keys are said once, here, and then they scroll away. Keeping them in the pane cost a row of a pane that
      // may only have two, for text the human reads once.
      this.printLine("input: type in the › input pane — Enter sends · paste fills the box, then Enter · Ctrl-C: discard");
    } catch (error: unknown) {
      // Fatal, not a fallback: the room pane's echo is already off by the time this runs, so "type in this
      // pane" would be a silent input surface — the one failure the strip exists to prevent (#108). Failing
      // boot is loud and reversible: the exit hook puts echo back on the way out.
      this.telemetry.log("error", "input pane unavailable", { error: errorMessage(error) });
      throw new Error(`input pane unavailable: ${errorMessage(error)} - the room cannot take input without it`);
    }
  }

  /**
   * Watch the strip while the room runs (#109).
   *
   * The room pane's echo is off, so a strip that disappears takes the human's only input surface and leaves
   * no trace. The fallback is the room that existed before the strip: echo back on, one line saying where to
   * type, and the transcript's own stdin resumes being the channel — which keeps a working conversation
   * working instead of killing it because a pane died.
   */
  private watchInputPane(): void {
    if (this.inputPaneId === null || !this.panes?.hasPane) return;
    const paneId = this.inputPaneId;
    const stripPath = this.inputStripPath;
    this.inputWatch = setInterval(() => {
      void this.panes?.hasPane?.(paneId).then(
        async (pane) => {
          // The pane is the first question, unchanged (#109): gone takes this path and this line, exactly as before.
          if (!pane) {
            this.inputPaneGone();
            return;
          }
          // Then the strip inside it (#138). A pane is not a strip: a dead strip under a live pane left the room
          // silent while a shell took the typing. One fallback, so both shapes end at `inputPaneGone`.
          if (stripPath === null) return;
          try {
            // `false` is the only evidence of death. `true` and `null` both mean nothing has changed: `null` is
            // herdr unable to answer, and a watch that read that as death would restore echo over a live strip.
            if ((await this.panes?.stripAlive?.(paneId, stripPath)) === false) this.inputPaneGone();
          } catch {
            // Same rule the pane check has always had: a manager that cannot answer is not evidence.
          }
        },
        () => {
          // A manager that cannot answer is not evidence the pane died; asking again is free.
        },
      );
    }, this.inputWatchMs);
    // A poll must not hold the process open on its own: shutdown clears it, and an exit should not wait.
    this.inputWatch.unref?.();
  }

  private inputPaneGone(): void {
    this.stopInputWatch();
    this.inputPaneId = null;
    this.inputStatusPath = null;
    this.inputStripPath = null;
    // The strip is gone, so every field it owned is gone too (#210): no relay path, no ack writer, no input probe.
    this.inputAckPath = null;
    this.inputAckCount = 0;
    this.inputRelayPath = null;
    this.roomPaneId = null;
    this.restoreEcho?.();
    this.printLine("input: the strip is gone - echo restored, type in this pane");
    this.telemetry.log("warn", "input pane vanished");
  }

  private stopInputWatch(): void {
    if (this.inputWatch !== null) clearInterval(this.inputWatch);
    this.inputWatch = null;
  }

  /**
   * Replace the strip's note, because the strip paints what the room last said rather than a history of it.
   *
   * State, never timing: the coordinator knows whether a line queued behind a run, so the strip reads that from
   * a fact rather than guessing from a pause. The one note it has: who is still writing is the chat pane's
   * last row (#133), not this.
   */
  private noteInput(text: string): void {
    if (this.inputStatusPath === null) return;
    const path = this.inputStatusPath;
    // Serialized: two agents dispatching in one wave each write the note, and overlapping writes to one file can
    // land in either order — leaving the strip naming the first when the second is already writing.
    this.statusWrite = this.statusWrite.then(async () => {
      await writeFile(path, text === "" ? "" : `${text}\n`, "utf8").catch((error: unknown) => {
        this.telemetry.log("warn", "input status write failed", { error: errorMessage(error) });
      });
    });
  }

  private printLayout(): void {
    if (!this.panes) return;
    const report = this.panes.layoutReport?.() ?? null;
    if (report === null) {
      this.printLine("layout: the pane manager reported no geometry");
      return;
    }
    const first = report.panes[0]?.box;
    const panes = first === undefined ? "" : ` · ${report.panes.length} panes ${first.width}x${first.height}`;
    this.printLine(
      `layout: tab ${report.tab.width}x${report.tab.height} ${report.orientation} · ` +
        `chat ${report.chat.width}x${report.chat.height}${panes}`,
    );
    for (const pane of report.panes) {
      this.debug(`pane ${pane.paneId} slot ${pane.slot} ${pane.box.width}x${pane.box.height} @ ${pane.box.x},${pane.box.y}`);
    }
  }

  private printMessage(msg: RoomMessage): void {
    // An agent's text belongs to the stream, which knows whether this turn already said it: the
    // record prints only when the turn streamed nothing (#63, #87).
    if (msg.kind === "agent") {
      // The settle and the message in one cycle: the row is erased, the text printed, and whoever else is
      // still writing painted back over the row the text just left (#133). The agent leaves the row here
      // rather than on the client's `settled` event, which fires before this append.
      this.stdout.writeTurn(msg.from, () => this.chat.record(msg.from, msg.text));
      return;
    }
    // The brief is background: what the room was launched to do, not an instruction issued
    // now by a participant. It prints as a block so nothing appears to be speaking it (#68).
    if (msg.kind === "startup_task") {
      this.printBrief(msg.text);
      return;
    }
    // A notice means something happened outside a turn: close any line left open, so the
    // transcript never ends mid-sentence with no indication why.
    if (msg.kind === "notice" || msg.kind === "hop_limit_reached") {
      // The room's own note, not a participant's message: `[room]` and a `·` mark it as out-of-band,
      // so it cannot be read as somebody speaking (#68, #71).
      this.stdout.write(roomLine("room", stampNow(), `· ${msg.text}\n`, (h) => this.colourFor(h)));
      return;
    }
    // The time the line was said: with three agents talking, order has to be readable, not inferred (T17).
    // The newline is part of the line: without it this one glued itself to whatever the room said next, so a
    // human's own message read as a run-on with the notice that answered it (#102).
    this.stdout.write(roomLine(msg.handle, stampNow(), `${this.style(msg.text)}\n`, (h) => this.colourFor(h)));
  }

  /** The room's brief: a framed block, so it reads as background rather than a command. */
  private printBrief(text: string): void {
    this.printLine("── brief ── background: what this room was launched to do");
    for (const line of text.split("\n")) this.printLine(line === "" ? "" : `  ${line}`);
    this.printLine("── end brief ──");
  }

  /** A settled reply whose turn streamed nothing is printed by the stream itself (#87). */
  /** Mentions are inverted when styling is on; with it off the text is untouched (#77, 1715407). */
  private style(text: string): string {
    if (!this.color) return text;
    return markMentions(text, (handle) => this.colourFor(handle) !== null);
  }

  /** The SGR payload for a handle, or null when colour is off or the handle is unknown. */
  private colourFor(handle: string): string | null {
    if (!this.color) return null;
    const agent = this.config.allAgents.find((a) => a.handle === handle);
    // An agent is styled by its identity, the human and the room by their name; both payloads come from
    // `src/colors.ts`, so no call site here spells a colour or a bold (#114).
    if (agent === undefined) return speakerStyle(handle);
    return colorOf(agent.id, this.config.allAgents.indexOf(agent));
  }
}
