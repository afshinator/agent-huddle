/**
 * What the room knows about one agent's turn while it runs (#86).
 *
 * The turn loop needs four answers — when did this agent last show life, how many tools are open, how
 * many has it started, what has it streamed — and the coordinator needs a fifth: whether the pane has
 * already been told this agent is working. They lived in five containers across two classes, filled by
 * one listener and reset from two methods, so "what does this turn look like" had five answers that could
 * disagree. One record per agent, made and cleared in one place.
 */
export interface TurnState {
  /** Last sign of life, in epoch ms. Starts at the moment the turn did (T16). */
  lastEvent: number;
  /** Tools started and not finished: a running tool is work, not silence (T16). */
  openTools: number;
  /** Tool calls in the turn now running, for the working notice (T19). */
  toolsThisTurn: number;
  /** Text streamed this turn, so a timed-out turn still has something to say (#73). */
  streamed: string;
  /** True once the pane says this agent is working, so it says it once (T19). */
  workingWritten: boolean;
}

export class TurnTrace {
  private readonly byAgent = new Map<string, TurnState>();

  /** The current turn's record, made on first read: a turn nobody has touched is a fresh one. */
  state(agentId: string): TurnState {
    const existing = this.byAgent.get(agentId);
    if (existing !== undefined) return existing;
    return this.begin(agentId);
  }

  /** A turn starts: every field a previous turn wrote goes back to its documented default. */
  begin(agentId: string): TurnState {
    const fresh: TurnState = {
      lastEvent: Date.now(),
      openTools: 0,
      toolsThisTurn: 0,
      streamed: "",
      workingWritten: false,
    };
    this.byAgent.set(agentId, fresh);
    return fresh;
  }
}
