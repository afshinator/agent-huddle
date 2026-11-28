/**
 * One record per agent's running turn (#86).
 *
 * The room described one turn from five containers in two classes: four maps in the turn loop (last
 * event, open tools, tools this turn, streamed text) and a `Set` in the coordinator for "the pane
 * already said this agent is working". A test that wants to state what a fresh turn looks like has to
 * reach into all five, and two resets in two methods kept them in step by hand.
 */
import { describe, expect, test } from "bun:test";
import { TurnTrace } from "../src/turn-trace";

const FIELDS = ["lastEvent", "openTools", "toolsThisTurn", "streamed", "workingWritten"] as const;

describe("TurnTrace", () => {
  test("a fresh turn has one documented value per field", () => {
    const trace = new TurnTrace();
    const before = Date.now();
    const state = trace.state("dev1");
    expect(Object.keys(state).sort()).toEqual([...FIELDS].sort());
    expect(state.lastEvent).toBeGreaterThanOrEqual(before);
    expect(state.openTools).toBe(0);
    expect(state.toolsThisTurn).toBe(0);
    expect(state.streamed).toBe("");
    expect(state.workingWritten).toBe(false);
  });

  test("beginning a turn clears every field a previous turn wrote", () => {
    const trace = new TurnTrace();
    const first = trace.state("dev1");
    first.openTools = 2;
    first.toolsThisTurn = 7;
    first.streamed = "half a sentence";
    first.workingWritten = true;
    first.lastEvent = 1;

    const second = trace.begin("dev1");
    expect(second.openTools).toBe(0);
    expect(second.toolsThisTurn).toBe(0);
    expect(second.streamed).toBe("");
    expect(second.workingWritten).toBe(false);
    expect(second.lastEvent).toBeGreaterThan(1);
  });

  test("one agent's turn is not another's", () => {
    const trace = new TurnTrace();
    trace.state("lead").toolsThisTurn = 4;
    expect(trace.state("dev1").toolsThisTurn).toBe(0);
    trace.begin("dev1");
    expect(trace.state("lead").toolsThisTurn).toBe(4);
  });
});
