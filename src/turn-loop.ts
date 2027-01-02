import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { leadIdOrNull, type LoadedConfig } from "./config";
import type { MessageKind, RoomMessage } from "./messages";
import type { ChainState } from "./state";
import type { RoomStore } from "./store";
import { extractMentions, isMentionOnly, maskedBroadcastTokens, mentionsBroadcast, resolveMentions } from "./router";
import { errorMessage } from "./errors";
import type { PiAgentClient, SettledResult } from "./seams/pi-agent-client";
import type { Telemetry } from "./telemetry";
import { TurnTrace } from "./turn-trace";

export function wrapUpPrompt(maxHops: number): string {
  return [
    `You have hit max_hops (${maxHops}) without finishing the definition of done.`,
    "Instruct the active agents to conclude now: summarize what is done, what",
    "remains, and the blockers. Do not start new work.",
  ].join("\n");
}

export const CONCLUDE_PROMPT =
  "Wrap up: summarize what is done, what remains, and the blockers. Do not start new work.";

/**
 * How long a turn may be silent before the room asks it for a status line.
 *
 * A live agent shows a tool call or a sentence every few seconds; `NUDGE_IDLE_MS` of nothing means it is
 * thinking at length or has lost the thread, and both are better asked than waited out. The settle timeout
 * is `turn_timeout_ms` (`src/config.ts`), which is the only limit a turn has.
 */
export const NUDGE_IDLE_MS = 120_000;

/** How often a running turn's silence is checked. Costs a timer, not a token. */
export const NUDGE_CHECK_MS = 15_000;

/**
 * How long a turn may work without printing a word before the room says it is alive.
 *
 * A model that batches its text until the end (run `004-ticket-55`: 20 tool calls, 51 seconds, no delta)
 * leaves a transcript that looks stuck while the agent is working perfectly well. One dim line at 120s,
 * and at most one more at 240s, is the difference between "silent" and "dead" (T19, #205).
 */
export const WORK_NOTICE_MS = 120_000;

/** How many progress notices one turn may emit: the first at 120s and one more at 240s (#205). */
export const WORK_NOTICE_MAX = 2;

/**
 * The `errorMessage` a turn carries when the room ended it for a stall, not the provider (#119).
 *
 * Distinguished from a provider's text so the retry does not give a turn the room already ended a second
 * life: a stall was waited out once, and asking again doubles the wait the human just paid.
 */
export const STALLED_ERROR = "stalled: the turn sent nothing";

/**
 * What the room says when it stops waiting. It has to ask for text: the room records a turn's words
 * (`settled.lastText`), so an agent that answers by running a command has said nothing.
 */
export const NUDGE_PROMPT =
  "Status only, in one line of text, now: what you have done so far and whether you are still on it. " +
  "The room reads only what you write in your reply — a tool call is not an answer to the room.";

/** The short report-only prompt a settle timeout gets on its one retry (#176). */
export const TIMEOUT_RETRY_PROMPT = "Do not redo work; report what you have";

/** `DONE` on a line of its own (§6.5: `/^DONE$/m` with trimmed lines). */
export function hasDoneSignal(text: string | null): boolean {
  if (text === null) return false;
  // A line of its own, or the word the reply ends on: models write "…said go. DONE" and meant it,
  // and a DONE the room ignores dispatches an agent that has nothing left to do (#75).
  if (/(^|\n)\s*DONE\s*$/.test(text)) return true;
  // …or after a sentence it closes: "Count matches, @reviewer said go. DONE". "almost DONE" is not
  // an ending, which is why the punctuation before it is required.
  return /[.!?]\s+DONE\s*$/.test(text);
}

/**
 * `Got it: …` on the first non-blank line of a reply (#60). Models start with a blank line
 * often enough that "the first line" has to mean the first one with text in it.
 */
export function hasAck(text: string | null): boolean {
  if (text === null) return false;
  const first = text.split("\n").map((line) => line.trim()).find((line) => line !== "");
  return first !== undefined && /^Got it:\s+\S/.test(first);
}

/**
 * A direct message expects an acknowledgement; a broadcast does not, and neither does the
 * startup task, which is a boot directive rather than a peer message (#60).
 *
 * `ack_scope` decides whose direct mention counts (default `lead`): by default only the lead
 * and the supervisor, because a peer's hand-off is ordinary work; `anyone` widens it to every
 * agent. `sender` is the agent id that wrote the text, or `"supervisor"` for human input.
 */
function needsAck(cfg: LoadedConfig, kind: SubmitKind, targets: readonly string[], text: string, sender: string): boolean {
  if (kind === "startup_task") return false;
  if (targets.length !== 1 || mentionsBroadcast(text)) return false;
  if (cfg.config.ack_scope === "off") return false;
  if (cfg.config.ack_scope === "anyone") return true;
  const leadId = leadIdOrNull(cfg.config);
  return sender === "supervisor" || (leadId !== null && sender === leadId);
}

export type SubmitKind = "user" | "startup_task";
/**
 * `cancelled`: the operator stopped the room with a turn in flight. Not a failure —
 * the turn died because we asked it to — so it must not halt the room (#51).
 */
export type ChainOutcome = "completed" | "halted" | "cancelled";

import { stampNow, stampOf } from "./stamp";

/** One agent's turn waiting to be dispatched: the message it gets, and who sent it. */
/**
 * The one wording for a line whose turn never came (#118, #134).
 *
 * Two paths produce it: the queue the chain ended on, and the line that found the chain already finished. One
 * function, because the transcript quotes the human's words and a second rendering would drift.
 */
function lineNotDispatched(handles: readonly string[], lines: readonly string[]): string {
  const quoted = lines.map((text) => `"${text}"`).join(" and ");
  return `line not dispatched: the chain ended before ${handles.join(", ")} had a turn — ${quoted}`;
}

/**
 * The notice a line earns when its only broadcast token was masked by code or a quote (#207): the line
 * resolved to nobody, and silence cannot be told from a deliberate no-op.
 */
function maskedBroadcastNotice(text: string): string | null {
  const tokens = maskedBroadcastTokens(text);
  if (tokens.length === 0) return null;
  return `broadcast mention ${tokens.join(", ")} is inside code or a quote and addressed nobody`;
}

/** The ordered ticket numbers a supervisor or startup ask names, or null when it names no chain (#197). */
export function ticketChainFromAsk(text: string): number[] | null {
  const match = /\bin this order:\s*((?:#\d+[\s,]*)+)/i.exec(text);
  if (match === null) return null;
  const tickets = [...match[1]!.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  return tickets.length > 1 ? tickets : null;
}

/** The ticket a closing report names (`#N landed and closed`), or null when the reply is not one (#197). */
function closingReportTicket(reply: string): number | null {
  const match = /#(\d+)\s+landed\s+and\s+closed/i.exec(reply);
  return match === null ? null : Number(match[1]);
}

interface PendingTurn {
  agentId: string;
  text: string;
  from: string;
  ackRequired: boolean;
  /** When this message was said, so merged messages can be read in order (T17). */
  at: string;
  /** D68: stable pre-merge identity of the messages a merged wave answers (#182). */
  incomingKey?: string;
  /** #197: the next ticket this continuation dispatches; cleared from the loop once handed to `dispatch`. */
  chainTicket?: number;
}

/**
 * Stable identity of the messages a turn answers (#182). A merged wave's rendered text carries room labels
 * and timestamps, so the echo rule keys on this instead. JSON escaping keeps from/text boundaries
 * unambiguous, so two different message multisets can never collide.
 */
export function echoKey(items: ReadonlyArray<{ from: string; text: string }>): string {
  return JSON.stringify(items.map((i) => JSON.stringify([i.from, i.text])).sort());
}

/**
 * The one owner of the `handle (HH:MM:SS):` prefix (#97).
 *
 * Two paths produce it: a merged prompt, where several replies arrive for one agent, and a dispatch in
 * a room with no lead, where the agent has to know whether the human or a peer is talking. Two
 * formatters would drift the moment one of them was edited, so there is one, and the `@` is stripped
 * here: a mention inside a label would dispatch the agent it only names.
 */
export function roomLabel(handle: string, stamp: string, head?: string | null): string {
  // The tree moves while two seats exchange messages: a review of a commit nobody named is a turn spent on
  // a tree that no longer exists. Stamping HEAD on every dispatch makes "which commit" part of the message.
  const where = head !== undefined && head !== null && head !== "" ? ` · HEAD ${head}` : "";
  return `${handle.replace(/^@/, "")} (${stamp}${where}):`;
}

/**
 * One message out of several that arrived for the same agent, each labelled with its author and time.
 *
 * Dispatching them one at a time let an agent answer the older one after the newer had landed: in run
 * 003-ticket-54 the lead said it was "waiting on the reviewer's verdict" eight seconds after it had
 * arrived, and that line bought the review a second time (T17).
 */
export function mergeReplies(items: PendingTurn[], handleOf: (id: string) => string): string {
  return items.map((i) => `${roomLabel(handleOf(i.from), stampOf(i.at))} ${i.text}`).join("\n\n");
}

/**
 * A room message on its way to an agent, prefixed with who said it (#97).
 *
 * Only a room with no lead uses this: with a lead the dispatched text is the room's text verbatim, and
 * that is unchanged. `speaker` is the human as `lead`, because that is what they are in the room — the
 * transcript already calls the human `supervisor` and the agents' handles carry their own names.
 */
export function dispatchLabel(text: string, speaker: { handle: string; at: string; head?: string | null }): string {
  return `${roomLabel(speaker.handle, stampOf(speaker.at), speaker.head)} ${text}`;
}

export interface SubmitResult {
  chainId: string;
  status: ChainOutcome;
  hopCount: number;
  /** Set when the unattended ceiling stopped this chain (#101), so the room can print the round's line. */
  ceiling?: { turns: number; lastSpeakerId: string | null };
}

export interface TurnLoopDeps {
  config: LoadedConfig;
  store: RoomStore;
  pi: PiAgentClient;
  telemetry: Telemetry;
  turnTimeoutMs?: number;
  /** Silence before a status request; defaults to `NUDGE_IDLE_MS` (T16). */
  idleNudgeMs?: number;
  /** How often that silence is checked; defaults to `NUDGE_CHECK_MS`. */
  nudgeCheckMs?: number;
  /** How long a turn may work without printing text before the room reports it; defaults to `WORK_NOTICE_MS` (T19). */
  workNoticeMs?: number;
  /** Wall clock for the progress-tick schedule; defaults to `Date.now` (#205). */
  nowMs?: () => number;
  /**
   * How long a turn may go without a single event before the room stops waiting on it (#119).
   *
   * Absent or 0 means no stall bound, which is every room that predates the key (D51).
   */
  stallMs?: number;
  /** The per-agent turn records, shared with the coordinator so one turn has one answer (#86). */
  trace?: TurnTrace;
  now?: () => string;
  newId?: () => string;
  onChainState?: (state: ChainState | null) => Promise<void> | void;
  /** Called when an agent is dispatched, so the record can mark where its turn begins (#76). */
  onDispatch?: (agentId: string) => void;
  /** D67: the worktree's HEAD at dispatch, stamped on the label so a stale review is visible as one. */
  headSha?: () => string | null;
  /** True once the room is stopping, so a dying turn reads as cancelled, not failed. */
  isStopping?: () => boolean;
}

/**
 * Drives one user-turn chain to completion (§6.1–§6.6).
 *
 * A hop = one dispatched agent turn. Hops are capped by `max_hops`; on reaching
 * the cap the lead gets one wrap-up turn, then every agent dispatched in the
 * chain gets exactly one concluding turn. Still no `DONE` → halt.
 */
export class TurnLoop {
  private readonly cfg: LoadedConfig;
  private readonly store: RoomStore;
  private readonly pi: PiAgentClient;
  private readonly telemetry: Telemetry;
  private readonly turnTimeoutMs: number;
  private readonly idleNudgeMs: number;
  private readonly nudgeCheckMs: number;
  private readonly workNoticeMs: number;
  private readonly nowMs: () => number;
  private readonly stallMs: number;
  /** What each agent's current turn looks like: one record per agent, not four maps (#86). */
  private readonly trace: TurnTrace;
  /** Agents with a turn in flight right now: what a human line is steered into (#100). */
  private readonly active = new Set<string>();
  /** Set when the room lost the directory its agents inherit; no further wave is dispatched (#117). */
  private faulted = false;
  /** Lines that arrived with a chain running but no turn in flight, drained at the next wave (#100). */
  private pendingInput: PendingTurn[] = [];
  /**
   * Turns a human line started mid-wave (#134), with the item that started them.
   *
   * `interject` starts the dispatch — nothing else can, because the loop is awaiting the wave it is already
   * running — and the loop settles and routes it, so a reply from one of these is routed by the one place that
   * honours a `DONE` and knows who never reported.
   */
  private midWaveTurns: Array<{ item: PendingTurn; settled: Promise<SettledResult | null> }> = [];
  /** The chain a line joins when it is interjected, or null when the room is idle. */
  private currentChain: ChainState | null = null;
  /** #197: the ordered ticket chain the ask named and the index of the next ticket to dispatch. */
  private ticketChain: { tickets: number[]; nextIndex: number } | null = null;
  /** #197: a next-ticket turn a ceiling stop left undelivered, resumed on the human's next line. */
  private pendingChainTurn: { agentId: string; ticket: number } | null = null;
  /** Agents that already spent their one no-text settle-timeout retry, per chain (#176). */
  private readonly timeoutRetries = new Map<string, Set<string>>();
  /** Dispatched turns since the human last spoke (#101). Reset where a supervisor message is written. */
  private unattendedTurns = 0;
  /** Set once the ceiling has stopped a chain, so `finish` can report it (#101). */
  private ceilingHit: { turns: number } | null = null;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly handleById: Map<string, string>;
  private readonly onChainState?: (state: ChainState | null) => Promise<void> | void;
  private readonly onDispatch?: (agentId: string) => void;
  private readonly headShaHook?: () => string | null;
  /** D68: each agent's last reply in a chain and the messages it answered with that text (#182). */
  private readonly lastReplies = new Map<string, Map<string, { last: string; answers: Map<string, string> }>>();
  private readonly isStoppingHook?: () => boolean;

  constructor(deps: TurnLoopDeps) {
    this.cfg = deps.config;
    this.store = deps.store;
    this.pi = deps.pi;
    this.telemetry = deps.telemetry;
    this.turnTimeoutMs = deps.turnTimeoutMs ?? 300_000;
    this.idleNudgeMs = deps.idleNudgeMs ?? NUDGE_IDLE_MS;
    this.nudgeCheckMs = deps.nudgeCheckMs ?? NUDGE_CHECK_MS;
    this.workNoticeMs = deps.workNoticeMs ?? WORK_NOTICE_MS;
    this.nowMs = deps.nowMs ?? Date.now;
    this.stallMs = deps.stallMs ?? 0;
    this.trace = deps.trace ?? new TurnTrace();
    this.now = deps.now ?? (() => new Date().toISOString());
    this.newId = deps.newId ?? (() => randomUUID());
    this.handleById = new Map(deps.config.allAgents.map((a) => [a.id, a.handle]));
    this.onChainState = deps.onChainState;
    this.onDispatch = deps.onDispatch;
    this.headShaHook = deps.headSha;
    this.isStoppingHook = deps.isStopping;
    // The room's own copy of what has streamed this turn: a turn that times out has already said
    // things on screen, and dropping them ends the chain one step short (#73).
    for (const agent of deps.config.allAgents) {
      // One subscription per agent, switched on the event tag: the same seam the room reads, so the
      // turn loop can tell a refused tool call from a finished one without the client's help (#81).
      deps.pi.subscribe(agent.id, (event) => {
        const state = this.trace.state(agent.id);
        state.lastEvent = this.nowMs();
        switch (event.type) {
          case "stream": {
            state.streamed += event.delta;
            return;
          }
          case "continuation": {
            // #168: a guard reminder discarded the reply streamed before it; a timeout partial must carry
            // only the corrected reply that came after the boundary.
            state.streamed = "";
            return;
          }
          case "tool": {
            // A tool call is activity too: an agent that runs forty of them is working, not stuck. A tool
            // that has *started* is still activity while it runs — `npm run check` takes minutes, and a
            // status request injected into that is a question the agent cannot answer until it ends.
            state.openTools += 1;
            state.toolsThisTurn += 1;
            return;
          }
          case "tool_end": {
            state.openTools = Math.max(0, state.openTools - 1);
            return;
          }
          default:
            return;
        }
      });
    }
  }

  /**
   * How many more turns the room may dispatch before its ceiling (#101, #105), and `null` when the hop cap is
   * what refuses first (#134).
   *
   * One rule for both paths: a wave is cut to what is left of the budget rather than dispatched past it, and a
   * line typed mid-wave is cut the same way — otherwise the human's line is a way around a limit they set.
   */
  private budget(chain: ChainState): number | null {
    const ceiling = this.cfg.config.unattended_turns;
    // The ceiling is asked first, because it is the brake that reports (#101, #105): both can be due on one
    // dispatch, and the human's own count is the one that names what they set.
    if (ceiling !== undefined && ceiling - this.unattendedTurns <= 0) return 0;
    if (chain.hopCount >= this.cfg.config.max_hops) return null;
    return ceiling === undefined ? Number.POSITIVE_INFINITY : ceiling - this.unattendedTurns;
  }

  /** Whether a line typed while the room works may join the wave in flight (#100). */
  interjecting(): boolean {
    return this.cfg.config.interject === true;
  }

  /**
   * Stop at the next wave head, because the room has lost something no turn can work around (#117).
   *
   * The turn in flight still settles — nothing here kills an agent mid-turn — but nothing after it is
   * dispatched. The caller has already said why: one notice, once, and not one per turn that fails.
   */
  stopDispatching(): void {
    this.faulted = true;
  }

  /** The fault is gone: the next line dispatches as it always did (#117). */
  resumeDispatching(): void {
    this.faulted = false;
  }

  /**
   * A human line that arrives while a chain is running (#100).
   *
   * A turn in flight takes it as a steer — the path the idle nudge already uses, which lands at the
   * agent's next tool boundary and leaves the settle the room is waiting on intact. A mention of an agent
   * with no turn in flight waits for the next wave and is dispatched with it (#118). A steer costs no
   * hop, because it is not a turn; the queued line becomes a real dispatch at the next wave head and
   * costs the hop that dispatch would cost. Returns false when there is nothing to join, so the caller
   * starts a chain instead.
   */
  async interject(text: string, targets?: readonly string[]): Promise<boolean> {
    const chain = this.currentChain;
    if (!this.interjecting() || chain === null) return false;
    return await this.takeIn(chain, text, targets);
  }

  private async takeIn(chain: ChainState, text: string, targets?: readonly string[]): Promise<boolean> {
    await this.append(chain, "user", "supervisor", text, chain.hopCount);
    this.noteTicketChain(text);

    const resolved = targets ?? resolveMentions(text, this.cfg).targets;
    const running = [...this.active];
    // What the steer actually delivered. An agent in flight whose steer threw has the line on neither route
    // unless it is pushed, so this list — not `running` — is what the push may treat as reached (#127).
    const steered: string[] = [];
    if (running.length > 0) {
      // A room with no lead labels what it says (#97); a room with one keeps the text verbatim.
      const labelled =
        leadIdOrNull(this.cfg.config) === null
          ? dispatchLabel(text, { handle: "lead", at: this.now(), head: this.headShaHook?.() ?? null })
          : text;
      for (const agentId of running) {
        try {
          await this.pi.prompt(agentId, { message: labelled, streamingBehavior: "steer" });
          steered.push(agentId);
        } catch (e) {
          // A steer that cannot be delivered is a notice, never the end of the chain: the turn it was
          // meant to reach is still running, and the room's job is to keep talking.
          await this.append(
            chain,
            "notice",
            "room",
            `steer to ${agentId} failed: ${errorMessage(e)} — the turn continues`,
            chain.hopCount,
          );
        }
      }
    }

    // The mentions the steer did not reach are dispatched now, beside the turn already running (#134).
    // They used to be queued for the next wave head, so an agent the human named sat idle for the whole of
    // a wave it had nothing to do with. An agent already in flight is not queued — it has the steer, and one
    // agent gets one turn at a time, so a second line naming it steers rather than dispatching.
    // A room fault stops dispatch at the next wave head (#117); the immediate path must observe the same brake.
    // The input reader deliberately does not await this method: if the chain ended during the append/steer yield,
    // do not start a turn on the finished chain (#134). The line is announced here rather than queued, because the
    // chain that would have drained the queue has already finished and settled it.
    if (this.currentChain !== chain) {
      const handles = [...new Set(resolved.map((id) => this.handleById.get(id) ?? id))];
      await this.append(chain, "notice", "room", lineNotDispatched(handles, [text]), chain.hopCount);
      return true;
    }
    // A masked broadcast resolves to nobody even while a turn is running, the steer above does not hide it (#207).
    if (resolved.length === 0) {
      const masked = maskedBroadcastNotice(text);
      if (masked !== null) await this.append(chain, "notice", "room", masked, chain.hopCount);
    }
    let budget = this.faulted ? 0 : this.budget(chain);
    for (const agentId of resolved) {
      if (this.active.has(agentId)) continue;
      const item: PendingTurn = {
        agentId,
        text,
        from: "supervisor",
        ackRequired: needsAck(this.cfg, "user", resolved, text, "supervisor"),
        at: this.now(),
      };
      // A dispatch, so the room's own brake applies to it, and it is cut to the budget exactly as a wave is: a
      // mid-wave line must not spend a turn past a limit a wave would have been cut by. A line that does not fit
      // takes the old road — the queue — because the loop reads the same brake at the next wave head, which is
      // where the ceiling notice and the wrap-up already come from. Nothing new announces a refusal. The chain is
      // still live here: the check above and this loop are one synchronous run, with no await between them.
      if (budget === null || budget <= 0) {
        this.pendingInput.push(item);
        continue;
      }
      // Started here because nothing else can start it: the loop is awaiting the wave it is already running. It
      // is charged its hop and its turn at once, inside `dispatch`, so both counters keep their meaning and the
      // agent is in `active` before this method returns, which is what makes a second line a steer.
      const settled = this.dispatch(chain, agentId, text, true, { from: "supervisor", at: item.at });
      // A dispatch can reject before it ever prompts: `runTurn` notifies the chain state outside its own
      // try/catch. The loop reads this promise later, but `interject` must not hand a rejection to its caller —
      // `src/index.ts` calls it from a fire-and-forget path, where that is an unhandled rejection. Handing the loop
      // null instead is the same verdict a turn that never reported carries, and `runTurn` has already said why on
      // the paths it can write a notice for (#134).
      this.midWaveTurns.push({ item, settled: settled.catch(() => null) });
      budget -= 1;
    }
    // Every agent the line did not reach ingests it as context (D8). This used to run on the submit path only,
    // so an interjected line that steered one agent left the others with nothing (#123). A steer that threw
    // counts as not reached, so that agent is pushed instead of losing the line (#127).
    await this.syncContext(chain, text, [...steered, ...resolved]);
    // A line that named nobody appends nothing (#129): the transcript already answered the only question a notice
    // here addressed — the line is stored, the room shows it, and whoever answers appears under it. The context
    // push above is what the old notice described, and it happens whether or not the line is announced.
    return true;
  }

  /**
   * `targets` pins the first dispatch, for input whose text must stay as typed:
   * a pane line keeps the handles the supervisor wrote, but routes to that pane's
   * agent only (#40). Mentions in the text are still recorded and still produce
   * the unknown-handle notice.
   */
  async submit(text: string, kind: SubmitKind = "user", targets?: readonly string[]): Promise<SubmitResult> {
    const chain: ChainState = {
      chainId: this.newId(),
      startedBy: kind === "startup_task" ? "startup" : "supervisor",
      hopCount: 0,
      nudgeIssued: false,
      status: "active",
      dispatchedAgentIds: [],
      unreportedAgentIds: [],
    };
    await this.notifyChainState(chain);

    return this.telemetry.span(
      "chain",
      { chainId: chain.chainId, room: this.cfg.config.name, kind },
      async () => {
        this.telemetry.upDownCounter("room.active_chains", { room: this.cfg.config.name }, 1);
        try {
          return await this.runChain(chain, text, kind, targets);
        } finally {
          this.telemetry.upDownCounter("room.active_chains", { room: this.cfg.config.name }, -1);
        }
      },
    );
  }

  /** One chain: dispatch the initial targets, then follow every reply's mentions. */  private async runChain(
    chain: ChainState,
    text: string,
    kind: SubmitKind,
    pinnedTargets?: readonly string[],
  ): Promise<SubmitResult> {
    // A line typed while this runs joins it (#100), so the chain is reachable from `interject`.
    // Only the chain that owns the slot may assign or clear it (#194).
    if (this.currentChain === null) this.currentChain = chain;
    this.ceilingHit = null;
    try {
      return await this.runChainBody(chain, text, kind, pinnedTargets);
    } finally {
      if (this.currentChain === chain) this.currentChain = null;
      this.timeoutRetries.delete(chain.chainId);
      // Before the queue is dropped: a turn this chain started mid-wave is still the chain's, and the room must
      // not report a chain finished while one of its turns writes (#134).
      await this.settleOrphanTurns();
      await this.dropQueuedInput(chain);
    }
  }

  /**
   * A turn a mid-wave line started after the loop's last pass (#134).
   *
   * The loop normally settles these itself. This holds the case where the loop exited first — a `DONE` in the
   * wave, the ceiling, a halt — and the room must not return while a turn it started is still writing. Nothing
   * is recorded here: `runTurn` already appends its reply when it settles. Nothing is routed either, because the
   * chain that would read a mention has finished.
   */
  private async settleOrphanTurns(): Promise<void> {
    if (this.midWaveTurns.length === 0) return;
    const late = this.midWaveTurns;
    this.midWaveTurns = [];
    await Promise.all(late.map(({ settled }) => settled.catch(() => null)));
  }

  /**
   * A queued line whose turn never came is said out loud once, not dropped with the chain (#118).
   *
   * Reached from every exit that does not drain the queue: a reply's `DONE`, the end of the chain, and
   * `haltUnreported`. The ceiling and hop-cap exits drain first and announce the stop themselves.
   *
   * The notice carries the line itself, not only who it named: a human who typed something and got
   * nothing back needs to see which words the room dropped, and the transcript keeps no other copy.
   */
  private async dropQueuedInput(chain: ChainState): Promise<void> {
    if (this.pendingInput.length === 0) return;
    const handles = [...new Set(this.pendingInput.map((p) => this.handleById.get(p.agentId) ?? p.agentId))];
    // Quoted whole, not clamped: the transcript keeps no other copy of what the human typed, and a
    // shortened quote would make the notice say something the human never wrote.
    const lines = [...new Set(this.pendingInput.map((p) => p.text))];
    this.pendingInput = [];
    await this.append(chain, "notice", "room", lineNotDispatched(handles, lines), chain.hopCount);
  }

  private async runChainBody(
    chain: ChainState,
    text: string,
    kind: SubmitKind,
    pinnedTargets?: readonly string[],
  ): Promise<SubmitResult> {
    await this.append(chain, kind, kind === "user" ? "supervisor" : "room", text, 0);
    this.noteTicketChain(text);

    const initialResolution = resolveMentions(text, this.cfg);
    if (initialResolution.unknownHandles.length > 0) {
      await this.append(chain, "notice", "room", `unknown agent mention(s): ${initialResolution.unknownHandles.join(", ")}`, 0);
    }
    // D6: no mention activates nobody. The startup task is a boot directive, not a
    // chat message, so it addresses the lead — even when it names agents (#57): the
    // named agents receive it as context, and the lead decides who works.
    const leadId = leadIdOrNull(this.cfg.config);
    const initialTargets =
      pinnedTargets ??
      (kind === "startup_task" && leadId !== null ? [leadId] : initialResolution.targets);
    let pending: PendingTurn[] = initialTargets.map(
      (agentId) => ({
        agentId,
        text,
        from: "supervisor",
        ackRequired: needsAck(this.cfg, kind, initialTargets, text, "supervisor"),
        at: this.now(),
      }),
    );
    // #197: a ceiling stop drops the undelivered Next-ticket turn; the human's next line resumes it.
    if (this.pendingChainTurn !== null) {
      const { agentId, ticket } = this.pendingChainTurn;
      pending.push({
        agentId,
        text: `Next ticket: #${ticket}`,
        from: "room",
        ackRequired: false,
        at: this.now(),
        chainTicket: ticket,
      });
    }
    await this.syncContext(chain, text, pending.map((t) => t.agentId));

    if (pending.length === 0) {
      // A line that named nobody ends the chain here with no notice (#129): the record above and the pushes above
      // are the whole of what the notice described, and it said nothing the transcript did not. A masked broadcast
      // is the exception (#207): the human typed a dispatch token and the notice tells them why nobody ran.
      if (kind === "user") {
        const masked = maskedBroadcastNotice(text);
        if (masked !== null) await this.append(chain, "notice", "room", masked, 0);
      }
      return this.finish(chain, "completed");
    }

    // One wave per message: every agent this message names is handed its turn now, not after the
    // previous one finishes. A two-verifier gate used to run in series — the second agent sat idle
    // for the whole of the first agent's turn — which is a room spending wall clock on nothing.
    // A repeat of an agent already in the wave waits for the next wave: one agent, one turn at a time.
    // The loop also turns for a queued interjection with nothing else pending (#118): a line that named an
    // agent with no turn in flight is dispatched on its own wave head, which used to require some other
    // reply to start a wave for it.
    while (pending.length > 0 || this.pendingInput.length > 0 || this.midWaveTurns.length > 0) {
      // A room whose own directory is gone cannot run a command, push context or report (#117). The
      // caller said so once; this is the dispatch that stops.
      if (this.faulted) return this.finish(chain, "halted");
      // Turns a human line started while the last wave ran (#134), settled and routed here so they go through
      // the one place that honours a `DONE` and knows who never reported. A mention in one of their replies
      // joins `pending`, which is how it earns a wave of its own.
      if (this.midWaveTurns.length > 0) {
        const started = this.midWaveTurns;
        this.midWaveTurns = [];
        let signedOff = false;
        const replies: string[] = [];
        for (const [index, { item, settled }] of started.entries()) {
          const result = await settled.catch(() => null);
          // A turn that never reported ends the chain, but the rest of this batch is still writing: they were
          // taken off `midWaveTurns` on the line above, so a bail-out here would abandon them and the room would
          // report the run over while they were still appending (#134). They go back for `settleOrphanTurns`.
          if (result === null) {
            this.midWaveTurns = started.slice(index + 1);
            await this.settleOrphanTurns();
            return this.finish(chain, this.isStopping() ? "cancelled" : "halted");
          }
          const { next, done, reply } = await this.routeReply(
            chain,
            item.agentId,
            item.ackRequired,
            result,
            item.incomingKey ?? item.text,
          );
          replies.push(reply);
          if (done) signedOff = true;
          else if (!signedOff) pending.push(...next);
        }
        if (signedOff && chain.unreportedAgentIds.length === 0) return this.finish(chain, "completed");
        // Match the ordinary wave: a settled mid-wave reply becomes context for agents it did not address.
        const spoken = replies.filter((reply) => reply.trim() !== "").join("\n\n");
        const addressed = [...new Set([...started.map(({ item }) => item.agentId), ...pending.map((item) => item.agentId)])];
        await this.syncContext(chain, spoken, addressed);
        // Nothing left to dispatch: the loop's own condition decides.
        if (pending.length === 0 && this.pendingInput.length === 0) continue;
      }
      // Lines that arrived between waves join here, before the next wave is built (#100), and a line that
      // named an agent with no turn in flight gets this wave to itself (#118). A queued line is a real
      // dispatch here, so it costs the hop any dispatch costs.
      if (this.pendingInput.length > 0) {
        pending.push(...this.pendingInput);
        this.pendingInput = [];
      }
      // The ceiling is checked before the hop cap (#101, and exact since #105). Both refuse here, and the
      // ceiling is the brake that names what the human cares about; it also buys no concluding turn, where
      // `wrapUp` does. The budget is what is left of it, and a wave that does not fit is cut rather than
      // dispatched past the limit: the value is a promise about how many turns the room spends without the
      // human, and a room that keeps spending after it reads as one that ignored the setting.
      const ceiling = this.cfg.config.unattended_turns;
      // One rule for both paths (#134): `interject` cuts a mid-wave line by this same budget.
      const left = this.budget(chain);
      if (left !== null && left <= 0) return this.ceilingReached(chain, ceiling!);
      if (left === null) return this.wrapUp(chain, pending);
      const budget = left;
      const byAgent = new Map<string, PendingTurn[]>();
      for (const item of pending) {
        const list = byAgent.get(item.agentId);
        if (list === undefined) byAgent.set(item.agentId, [item]);
        else list.push(item);
      }
      pending = [];
      // One prompt per agent, however many replies addressed it this round: the merged text carries each
      // answer's author and time, so the agent can tell which is newer instead of answering a stale one.
      const wave: PendingTurn[] = [...byAgent.values()].map((items) =>
        items.length === 1
          ? items[0]!
          : (() => {
              const chainItem = items.find((i) => i.chainTicket !== undefined);
              return {
                ...items[0]!,
                text: mergeReplies(items, (id) => this.handleById.get(id) ?? id),
                // If any of the merged messages was a direct address, the merged one is too.
                ackRequired: items.some((i) => i.ackRequired),
                incomingKey: echoKey(items),
                ...(chainItem !== undefined ? { chainTicket: chainItem.chainTicket } : {}),
              };
            })(),
      );
      // The ceiling cuts the wave: the agents that do not fit were named by a message the room had already
      // accepted, and they are dropped rather than dispatched, so nothing is owed an acknowledgement or a
      // report for a turn that never ran (#105).
      const dispatchedWave = wave.slice(0, budget);
      const cut = dispatchedWave.length < wave.length;
      for (const item of dispatchedWave) {
        if (item.chainTicket !== undefined && this.pendingChainTurn?.ticket === item.chainTicket) {
          this.pendingChainTurn = null;
        }
      }

      const settledWave = await Promise.all(
        dispatchedWave.map((item) => this.dispatch(chain, item.agentId, item.text, true, { from: item.from, at: item.at })),
      );
      const replies: string[] = [];
      let finished = false;
      // #94: every reply in the wave is routed before a `DONE` is honoured. A wave settles in order, and
      // the lead's turn can come before a peer's, so breaking on the lead's `DONE` signed off a peer whose
      // mention-only reply had not been looked at yet.
      for (const [index, item] of dispatchedWave.entries()) {
        const settled = settledWave[index] ?? null;
        if (settled === null) return this.finish(chain, this.isStopping() ? "cancelled" : "halted");
        const { next, done, reply } = await this.routeReply(
          chain,
          item.agentId,
          item.ackRequired,
          settled,
          item.incomingKey ?? item.text,
        );
        replies.push(reply);
        if (done) finished = true;
        else if (!finished) pending.push(...next);
      }
      // A `DONE` completes only when nobody in the wave left a report outstanding (#94): the sign-off is
      // on the reports the room has, and a peer's mention-only turn is not one.
      if (finished && chain.unreportedAgentIds.length === 0) return this.finish(chain, "completed");
      // A cut wave means the budget is spent: the room stops here rather than waiting for a next wave it
      // would refuse, so the human reads one notice with the count they set (#105).
      if (cut) return this.ceilingReached(chain, ceiling!);
      // One context push per wave, not one per reply: the agents left out of this wave are told what
      // the whole wave said, including anyone it just started. Pushing per reply told each of them the
      // same thing twice.
      const spoken = replies.filter((r) => r.trim() !== "").join("\n\n");
      const addressed = [...new Set([...wave.map((w) => w.agentId), ...pending.map((p) => p.agentId)])];
      await this.syncContext(chain, spoken, addressed);
    }

    // #94: a chain that ran out of turns while someone still owed a report has not finished — it is
    // quiet because a reply said nothing, not because the work is done. Halted, not completed, so the
    // lead's earlier `DONE` cannot stand as a sign-off on a turn with no content.
    if (chain.unreportedAgentIds.length > 0) return this.haltUnreported(chain);
    return this.finish(chain, "completed");
  }

  /** Stop with a notice naming who never reported, so "halted" is attributable (#94). */
  private async haltUnreported(chain: ChainState): Promise<SubmitResult> {
    const handles = chain.unreportedAgentIds.map((id) => this.cfg.agentById.get(id)?.handle ?? id);
    await this.append(
      chain,
      "hop_limit_reached",
      "room",
      `No report from ${handles.join(", ")}. The chain cannot be signed off: a turn with no report in it is not a report, ` +
        "whether it was empty or only mentions. " +
        "Automatic routing has stopped; waiting for human input.",
      chain.hopCount,
    );
    return this.finish(chain, "halted");
  }

  /**
   * What a settled turn does once it has spoken: the ack notice, a `DONE`, and who it starts next.
   *
   * Extracted so a wave can settle several turns and route each reply identically; the rules here are
   * unchanged from the sequential loop (#68, #73, D18).
   */
  private async routeReply(
    chain: ChainState,
    agentId: string,
    ackRequired: boolean,
    settled: SettledResult,
    incomingKey: string,
  ): Promise<{ next: PendingTurn[]; done: boolean; reply: string }> {
    const reply = settled.lastText ?? "";
    // #94: a reply whose only content is mentions carries no report. Under `dispatch_scope: lead` every
    // non-lead reply is handed upward, so `@lead` used to reach the lead as a report and the lead signed
    // off on it (docs/STATUS.md, "No validation of reports"). One notice, and it starts nobody.
    const silent = isMentionOnly(reply);
    this.noteSilentReply(chain, agentId, reply);
    if (silent) {
      const handle = this.cfg.agentById.get(agentId)?.handle ?? agentId;
      // Not the ack notice as well: a turn that said nothing had no acknowledgement to give, and the
      // more specific diagnosis is the one worth one line (#94, and the same reason an empty reply has
      // never owed one).
      const what = reply.trim() === "" ? "the turn was empty" : "the reply was mentions only";
      await this.append(chain, "notice", "room", `no report from ${handle}: ${what}`, chain.hopCount);
    }

    // An empty reply said nothing: "silent pickup" would be a notice about a turn that never spoke.
    if (!silent && ackRequired && reply.trim() !== "" && !hasAck(reply)) {
      const handle = this.cfg.agentById.get(agentId)?.handle ?? agentId;
      await this.append(
        chain,
        "notice",
        "room",
        `${handle} answered a direct message without "Got it: …" — a silent pickup is indistinguishable from a miss`,
        chain.hopCount,
      );
    }
    const done = silent ? false : this.isDone(agentId, reply);

    const resolution = resolveMentions(reply, this.cfg);
    if (resolution.unknownHandles.length > 0) {
      await this.append(chain, "notice", "room", `unknown agent mention(s): ${resolution.unknownHandles.join(", ")}`, chain.hopCount);
    }
    // D18: with `dispatch_scope: lead`, work is handed out by the lead and reports go back to it,
    // so dev1's report ending "@reviewer count is 28" cannot start a verification nobody asked
    // for. `anyone` (the default) keeps every mention a dispatch. A mention of the author is a
    // note to others, not a dispatch to itself.
    const leadOnly = this.cfg.config.dispatch_scope === "lead";
    const leadId = leadIdOrNull(this.cfg.config);
    // Under `lead` a reply from anyone else always reports upward: the lead is the router, so a
    // report that forgets to write "@lead" must not leave the chain silent (live run, #68). A room
    // with no lead has nobody to report to, so every mention is routed on its own terms (#98).
    const reportUp = leadOnly && leadId !== null && agentId !== leadId ? [leadId] : [];
    const nextIds = silent
      ? []
      : [
          ...new Set([
            ...reportUp,
            ...resolution.targets.filter(
              (id) => id !== agentId && (!leadOnly || agentId === leadId || id === leadId),
            ),
          ]),
        ];
    const next: PendingTurn[] = nextIds.map((nextId) => ({
      agentId: nextId,
      text: reply,
      from: agentId,
      ackRequired: needsAck(this.cfg, "user", resolution.targets, reply, agentId),
      at: this.now(),
    }));
    // D68: an agent repeating its own last reply byte for byte is an echo, not a new report. During the
    // provider outage in run `003-seo` the retried turns re-emitted the same text to the same message, its
    // mention dispatched the peer, and the two seats ping-ponged identical messages until the hop cap (4
    // rounds between dev1 and dev3). A repeated verdict answering a fresh message (run `002-monday-2`: the
    // same `design holds` after a revised design) is not that echo. The message stays in the record; its
    // mentions do not dispatch the same target again when it answers a message it has already answered
    // with the same text.
    const seen = this.lastReplies.get(chain.chainId) ?? new Map<string, { last: string; answers: Map<string, string> }>();
    this.lastReplies.set(chain.chainId, seen);
    const previous = seen.get(agentId);
    const record = previous ?? { last: "", answers: new Map<string, string>() };
    const echo = next.length > 0 && previous !== undefined && previous.last === reply && previous.answers.get(incomingKey) === reply;
    record.last = reply;
    record.answers.set(incomingKey, reply);
    seen.set(agentId, record);
    let routed = next;
    if (echo) {
      const handle = this.cfg.agentById.get(agentId)?.handle ?? agentId;
      await this.append(chain, "notice", "room", `${handle} repeated its previous reply — its mentions were not dispatched`, chain.hopCount);
      routed = [];
    }
    // #197: a closing report carries no handle, so the room dispatches the next named ticket itself.
    // The pointer lives on the loop, so a ceiling stop resumes the chain on the human's next line.
    if (!echo) {
      const closedTicket = closingReportTicket(reply);
      const ticketChain = this.ticketChain;
      if (
        closedTicket !== null &&
        ticketChain !== null &&
        ticketChain.tickets[ticketChain.nextIndex - 1] === closedTicket
      ) {
        const nextTicket = ticketChain.tickets[ticketChain.nextIndex];
        if (nextTicket !== undefined) {
          ticketChain.nextIndex += 1;
          this.pendingChainTurn = { agentId, ticket: nextTicket };
          routed = [
            ...routed,
            {
              agentId,
              text: `Next ticket: #${nextTicket}`,
              from: "room",
              ackRequired: false,
              at: this.now(),
              chainTicket: nextTicket,
            },
          ];
        }
      }
    }
    // Why this reply started whom: without it, "the same agent ran twice" is unattributable
    // after the fact — a live run had the reviewer turn twice on one instruction (#73).
    this.telemetry.log("info", "dispatch", {
      chainId: chain.chainId,
      hop: chain.hopCount,
      from: agentId,
      targets: resolution.targets,
      queued: echo ? [] : nextIds,
      broadcast: resolution.targets.length === this.cfg.allAgents.length,
      selfMention: resolution.targets.includes(agentId),
    });
    return { next: routed, done, reply };
  }

  /**
   * Wait for a turn, and if it goes quiet, ask it once for a status line in the room.
   *
   * The nudge uses `steer`, not `followUp`: pi delivers a follow-up only when the agent stops, which is
   * after the turn it was meant to rescue (pi `docs/rpc-commands.md`). A steer lands at the agent's next
   * tool boundary, inside the same turn — so it costs no hop, and a failed steer is a notice rather than
   * the end of the chain (T16).
   */
  private async settleWithNudge(chain: ChainState, agentId: string, hop: number): Promise<SettledResult> {
    // The turn's counters were cleared where it began (`dispatch`); read the same record every loop.
    const state = this.trace.state(agentId);
    const startedAt = this.nowMs();
    let lastNotice = startedAt;
    let notices = 0;
    const pending = this.pi.waitForSettled(agentId, this.turnTimeoutMs);
    let settledNow = false;
    // Resolved either way, so the race below never waits on an error and the caller still awaits
    // `pending` for the value or the rejection.
    const settled = pending.then(
      () => undefined,
      () => undefined,
    ).then(() => {
      settledNow = true;
    });

    let nudged = false;
    while (!settledNow) {
      // Raced, not slept: a turn that settles at once must not cost one check interval of latency.
      await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, this.nudgeCheckMs))]);
      if (settledNow) continue;
      // A turn that is working but has printed nothing looks identical to a hung one in the transcript
      // (run 004: 20 tool calls, 51 seconds, no delta). Say it is alive at 120s and at most once more at
      // 240s, and stop as soon as it speaks: after that the pane has the agent's own words to show (T19).
      if (state.streamed === "" && notices < WORK_NOTICE_MAX && this.nowMs() - lastNotice >= this.workNoticeMs) {
        notices += 1;
        lastNotice = this.nowMs();
        const worked = Math.max(1, Math.round((this.nowMs() - startedAt) / 1000));
        await this.append(
          chain,
          "notice",
          "room",
          `agent ${agentId}: working — ${worked}s, ${state.toolsThisTurn} tool calls, no text yet`,
          hop,
        );
      }
      if (nudged) continue;
      // Nothing to ask while a tool is running: the agent is working, and a steer would only land
      // after that tool anyway.
      if (state.openTools > 0) continue;
      const silentFor = this.nowMs() - state.lastEvent;
      // #119: before asking, decide whether to stop asking. A turn that has sent nothing for the room's
      // stall bound is ended here instead of waited on: `turn_timeout_ms` is a wall clock a human rarely
      // sits out, and a dead stream sends no event that could trip the idle nudge's own timer.
      if (this.stallMs > 0 && silentFor >= this.stallMs) {
        // Stop pi so the abandoned turn cannot hold the seat or join the next turn's reply (#211).
        pending.catch(() => {});
        await this.pi.abortTurn(agentId);
        const quiet = Math.max(1, Math.round(silentFor / 1000));
        await this.append(
          chain,
          "notice",
          "room",
          `agent ${agentId}: stalled — nothing for ${quiet}s, ending the turn`,
          hop,
        );
        return { aborted: false, lastText: null, errorMessage: STALLED_ERROR };
      }
      if (silentFor < this.idleNudgeMs) continue;
      nudged = true;
      await this.append(
        chain,
        "notice",
        "room",
        `agent ${agentId}: silent for ${Math.max(1, Math.round(silentFor / 1000))}s — asked for a status line`,
        hop,
      );
      try {
        await this.pi.prompt(agentId, { message: NUDGE_PROMPT, streamingBehavior: "steer" });
      } catch (e) {
        await this.append(chain, "notice", "room", `agent ${agentId} nudge failed: ${errorMessage(e)}`, hop);
      }
    }
    return pending;
  }

  /** Lead wrap-up, then one concluding turn per previously dispatched agent. */
  private async wrapUp(chain: ChainState, pending: readonly PendingTurn[]): Promise<SubmitResult> {
    chain.nudgeIssued = true;
    chain.status = "wrap_up";
    await this.notifyChainState(chain);
    this.telemetry.log("warn", "max_hops reached; issuing wrap-up nudge", {
      chainId: chain.chainId,
      maxHops: this.cfg.config.max_hops,
    });

    const leadId = leadIdOrNull(this.cfg.config);
    // #98: nobody to ask for a wrap-up means no wrap-up turn. The concluding turns it used to
    // queue are still derived from who was dispatched, so the room spends nothing extra.
    if (leadId !== null) {
      const nudge = await this.dispatch(chain, leadId, wrapUpPrompt(this.cfg.config.max_hops), false);
      if (nudge === null) return this.finish(chain, this.isStopping() ? "cancelled" : "halted");
      this.noteSilentReply(chain, leadId, nudge.lastText);
      if (this.isDone(leadId, nudge.lastText) && chain.unreportedAgentIds.length === 0) {
        return this.finish(chain, "completed");
      }
    }

    const others = chain.dispatchedAgentIds.filter((id) => id !== leadId);
    for (const agentId of others) {
      const settled = await this.dispatch(chain, agentId, CONCLUDE_PROMPT, false);
      if (settled === null) return this.finish(chain, this.isStopping() ? "cancelled" : "halted");
      this.noteSilentReply(chain, agentId, settled.lastText);
      if (this.isDone(agentId, settled.lastText) && chain.unreportedAgentIds.length === 0) {
        return this.finish(chain, "completed");
      }
    }

    if (chain.unreportedAgentIds.length > 0) return this.haltUnreported(chain);
    // #198: with no lead the wrap-up wave is the whole sign-off, provided nothing queued was left undispatched.
    if (
      leadId === null &&
      !pending.some((turn) => !chain.dispatchedAgentIds.includes(turn.agentId)) &&
      this.pendingInput.length === 0 &&
      this.midWaveTurns.length === 0
    ) {
      return this.finish(chain, "completed");
    }
    return this.halt(chain);
  }

  /** Track whether an agent's last turn carried a report, so a sign-off can see it (#94). */
  private noteSilentReply(chain: ChainState, agentId: string, text: string | null): void {
    if (isMentionOnly(text ?? "")) {
      if (!chain.unreportedAgentIds.includes(agentId)) chain.unreportedAgentIds.push(agentId);
    } else {
      chain.unreportedAgentIds = chain.unreportedAgentIds.filter((id) => id !== agentId);
    }
  }

  private async dispatch(
    chain: ChainState,
    agentId: string,
    text: string,
    countHop: boolean,
    /** Present when the text is a room message: a leadless room labels it with the speaker (#97). */
    speaker?: { from: string; at: string },
  ): Promise<SettledResult | null> {
    // A room with a lead dispatches the text verbatim, so the label is applied here and nowhere else:
    // the nudge, wrap-up and conclude prompts pass no speaker and cannot acquire one.
    const labelled =
      speaker !== undefined && leadIdOrNull(this.cfg.config) === null
        ? dispatchLabel(text, {
            handle: speaker.from === "supervisor" ? "lead" : this.handleById.get(speaker.from) ?? speaker.from,
            at: speaker.at,
            head: this.headShaHook?.() ?? null,
          })
        : text;
    // A turn begins here, before anyone is told it did: every counter a previous turn left goes
    // back to its default, and the marker the coordinator writes for this turn is free to print (#86).
    this.trace.begin(agentId);
    this.onDispatch?.(agentId);
    if (countHop) this.unattendedTurns += 1;
    // Anything typed into the room while this turn runs is steered into it (#100), so a line knows
    // which agents are mid-turn rather than guessing from the chain.
    this.active.add(agentId);
    try {
      return await this.runTurn(chain, agentId, labelled, countHop);
    } finally {
      this.active.delete(agentId);
    }
  }

  private async runTurn(
    chain: ChainState,
    agentId: string,
    labelled: string,
    countHop: boolean,
  ): Promise<SettledResult | null> {
    if (countHop) chain.hopCount += 1;
    const hop = chain.hopCount;
    if (!chain.dispatchedAgentIds.includes(agentId)) chain.dispatchedAgentIds.push(agentId);
    await this.notifyChainState(chain);

    return this.telemetry.span("agent.turn", { agentId, hop, chainId: chain.chainId }, async (span) => {
      this.telemetry.counter("room.hops_total", { agentId, chainId: chain.chainId });
      span.addEvent("dispatch", { agentId });
      try {
        await this.pi.prompt(agentId, { message: labelled, streamingBehavior: "followUp" });
        const startedAt = performance.now();
        let settled = await this.settleWithNudge(chain, agentId, hop);
        // #119: a provider that cut the turn is a transport event, not a report. The room's rule about a
        // turn with no report in it is right, and it was being applied to a turn that never got to speak:
        // asking once more costs one call, and the human paid for the distinction with a typed line.
        // Not after a stall — the room already ended that turn, and asking again doubles the wait.
        if (settled.errorMessage !== undefined && settled.errorMessage !== STALLED_ERROR) {
          // The retry is a turn of its own, so it starts with a fresh record: attempt one's silence must not
          // be charged to attempt two, or the stall bound fires on the retry the moment it begins. And it is
          // a turn in the record too: the start mark is what the readout pairs with the retry's settle, so it
          // goes through the same dispatch path as any turn (#122).
          this.trace.begin(agentId);
          this.onDispatch?.(agentId);
          await this.pi.prompt(agentId, { message: labelled, streamingBehavior: "followUp" });
          settled = await this.settleWithNudge(chain, agentId, hop);
        }
        this.telemetry.histogram("agent.settle_latency_ms", performance.now() - startedAt, { agentId, chainId: chain.chainId });
        if (settled.aborted) {
          span.setStatus("error", "aborted");
          await this.append(chain, "notice", "room", `agent ${agentId} aborted`, hop);
          return null;
        }
        await this.append(chain, "agent", agentId, settled.lastText ?? "", hop);
        return settled;
      } catch (e) {
        const msg = errorMessage(e);
        // Ctrl-C kills the children in this process group too, so a turn in flight dies.
        // Reporting that as a failure would make a deliberate stop look like a crash.
        if (this.isStopping()) {
          this.telemetry.log("info", "agent turn cancelled by shutdown", { agentId, chainId: chain.chainId });
          span.setStatus("ok", "cancelled");
          return null;
        }
        this.telemetry.log("error", "agent turn failed", { agentId, error: msg });
        span.setStatus("error", msg);
        await this.append(chain, "notice", "room", `agent ${agentId}: ${msg}`, hop);
        // A timeout is not a failed turn: the agent wrote what it wrote, and a chain that ignores it
        // leaves the agent it named waiting forever. Hand on the text and keep going.
        const partial = this.trace.state(agentId).streamed;
        const timedOut = /settle timeout/.test(msg);
        if (timedOut && partial !== "") {
          await this.append(chain, "agent", agentId, partial, hop);
          await this.append(
            chain,
            "notice",
            "room",
            `agent ${agentId}: continuing with the ${partial.length} characters it had written`,
            hop,
          );
          return { aborted: false, lastText: partial };
        }
        if (timedOut) {
          const retried = this.timeoutRetries.get(chain.chainId) ?? new Set<string>();
          if (!retried.has(agentId)) {
            retried.add(agentId);
            this.timeoutRetries.set(chain.chainId, retried);
            await this.append(
              chain,
              "notice",
              "room",
              `agent ${agentId}: ${msg}; retrying once with a report-only prompt; automatic routing has stopped if it also times out`,
              hop,
            );
            return await this.dispatch(chain, agentId, TIMEOUT_RETRY_PROMPT, false);
          }
          await this.append(
            chain,
            "notice",
            "room",
            `agent ${agentId}: ${msg}; automatic routing has stopped; waiting for human input`,
            hop,
          );
        }
        return null;
      }
    });
  }

  private isStopping(): boolean {
    return this.isStoppingHook?.() ?? false;
  }

  private isDone(agentId: string, text: string | null): boolean {
    // #98: `DONE` is the lead's line, and a room with no lead has no agent it could belong to. The
    // null comparison carries that by itself, so there is no separate guard to keep in step with it.
    return agentId === leadIdOrNull(this.cfg.config) && hasDoneSignal(text);
  }

  /** D8: every agent not targeted by this message still ingests it as context. */
  private async syncContext(
    chain: ChainState,
    text: string,
    targets: string[],
    excludeId?: string,
  ): Promise<void> {
    if (text.trim() === "") return;
    for (const agent of this.cfg.allAgents) {
      if (agent.id === excludeId) continue;
      if (targets.includes(agent.id)) continue;
      try {
        await this.pi.pushContext(agent.id, text);
        // Silence used to mean success and failure alike; one record per push makes the
        // difference visible without reading the agent's session file.
        this.telemetry.log("info", "context.push", { agentId: agent.id, chars: text.length });
      } catch (e) {
        // Context delivery is best-effort: it must never end the chain.
        const msg = errorMessage(e);
        this.telemetry.log("error", "context push failed", { agentId: agent.id, error: msg });
        await this.append(chain, "notice", "room", `agent ${agent.id} context push failed: ${msg}`, chain.hopCount);
      }
    }
  }

  private async halt(chain: ChainState): Promise<SubmitResult> {
    // #198: a leadless room answers to the human, whose DONE closes it (D48).
    const authority = leadIdOrNull(this.cfg.config) === null ? "the human" : "the lead";
    await this.append(
      chain,
      "hop_limit_reached",
      "room",
      `Hop limit reached (max_hops=${this.cfg.config.max_hops}) without ${authority} signalling DONE. ` +
        "Automatic routing has stopped; waiting for human input.",
      chain.hopCount,
    );
    return this.finish(chain, "halted");
  }

  private async finish(chain: ChainState, status: ChainOutcome): Promise<SubmitResult> {
    // Cleared before the await below, so that a line in the middle of `interject` can see the chain has finished
    // while this call yields: `currentChain` is what tells it not to dispatch onto a chain that is already reporting
    // done (#134). The `finally` in `runChain` clears it too, for the paths that never reach here.
    if (this.currentChain === chain) this.currentChain = null;
    this.timeoutRetries.delete(chain.chainId);
    if (status === "halted") chain.status = "halted";
    // Orphaned mid-wave turns append before the room reports idle (#210). `currentChain` stays cleared above,
    // so an interjection during this wait cannot dispatch onto a finishing chain.
    await this.settleOrphanTurns();
    await this.notifyChainState(status === "halted" ? chain : null);
    const last = [...chain.dispatchedAgentIds].pop();
    return {
      chainId: chain.chainId,
      status,
      hopCount: chain.hopCount,
      ...(this.ceilingHit ? { ceiling: { turns: this.ceilingHit.turns, lastSpeakerId: last ?? null } } : {}),
    };
  }

  /**
   * The unattended ceiling stopped the room (#101).
   *
   * One notice, nothing dispatched, and the chain closes as completed because nothing was asked of the
   * agents: the room waits for the human, which is not a halt and not a wrap-up.
   */
  private async ceilingReached(chain: ChainState, ceiling: number): Promise<SubmitResult> {
    const turns = this.unattendedTurns;
    this.ceilingHit = { turns };
    await this.append(
      chain,
      "notice",
      "room",
      `${turns} turns since you last spoke (unattended_turns=${ceiling}) — waiting for you`,
      chain.hopCount,
    );
    return this.finish(chain, "completed");
  }

  /** #197: remember an ordered ticket chain when a supervisor or startup ask names one. */
  private noteTicketChain(text: string): void {
    const tickets = ticketChainFromAsk(text);
    if (tickets !== null) {
      this.ticketChain = { tickets, nextIndex: 1 };
      this.pendingChainTurn = null;
    }
  }

  private async notifyChainState(state: ChainState | null): Promise<void> {
    if (this.onChainState) await this.onChainState(state);
  }

  private async append(
    chain: ChainState,
    kind: MessageKind,
    from: string,
    text: string,
    hop: number,
  ): Promise<void> {
    await this.writeMessage(chain.chainId, kind, from, text, hop);
  }

  /**
   * The human's closing line, recorded without dispatching anything (#102).
   *
   * `DONE` starts no chain — it ends the room — so this writes the message on a chain id of its own rather
   * than going through `submit`, which would append a `brief —` notice for a line nobody was meant to act on.
   */
  async recordClosingLine(text: string): Promise<void> {
    await this.writeMessage(this.newId(), "user", "supervisor", text, 0);
  }

  private async writeMessage(
    chainId: string,
    kind: MessageKind,
    from: string,
    text: string,
    hop: number,
  ): Promise<void> {
    // #101: the ceiling is "turns since the human last spoke", so the reset belongs where every
    // supervisor message is written rather than in `submit` — a line can arrive through `interject`
    // without ever starting a chain.
    if (kind === "user" && from === "supervisor") this.unattendedTurns = 0;
    const leadId = leadIdOrNull(this.cfg.config);
    const msg: RoomMessage = {
      id: this.newId(),
      ts: this.now(),
      kind,
      from,
      handle: this.handleById.get(from) ?? from,
      text,
      mentions: extractMentions(text, this.cfg),
      chainId,
      hop,
      ...(leadId !== null && from === leadId && hasDoneSignal(text) ? { doneSignal: true } : {}),
    };
    await this.store.appendMessage(msg);
  }
}
