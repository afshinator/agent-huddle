import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACK_TIMEOUT_MS, formatAck, parseAck } from "../src/input-ack";

/**
 * #147: the receipt is a count written by the room and read by the strip, so both halves agree on one format and
 * on one wire.
 */
describe("the receipt the room writes and the strip reads (#147)", () => {
  test("the count is what the room wrote, and anything unreadable is zero, not an error", () => {
    expect(parseAck(formatAck(7))).toBe(7);
    expect(parseAck("7\n")).toBe(7);
    expect(parseAck("0\n")).toBe(0);
    expect(parseAck("")).toBe(0);
    expect(parseAck("not a number")).toBe(0);
    expect(parseAck("-3\n")).toBe(0);
  });

  test("a full count is written with its newline, so a reader mid-write cannot read a bare number", () => {
    expect(formatAck(0)).toBe("0\n");
    expect(formatAck(12)).toBe("12\n");
  });

  test("the poll sees the timeout before it can miss it", () => {
    // The strip polls every 500 ms (`setInterval` in `src/input-strip.ts`'s `main`). A timeout shorter than the
    // poll would never fire, so the wait is pinned above it here rather than left to a reader's arithmetic.
    const stripSource = readFileSync(join(import.meta.dir, "..", "src", "input-strip.ts"), "utf8");
    const poll = /setInterval\(\(\) => strip\.statusNow\(\), (\d+)\)/.exec(stripSource);
    expect(poll).not.toBeNull();
    expect(ACK_TIMEOUT_MS).toBeGreaterThan(Number(poll![1]));
  });

  test("the CLI acknowledges after the boot probe is swallowed, and before a damaged block is judged", () => {
    // Structural on purpose: the order is the whole point. An ack before the probe would let the room's own nonce
    // fake a receipt, and an ack after the damage check would leave a corrupted block unacknowledged forever.
    const source = readFileSync(join(import.meta.dir, "..", "src", "index.ts"), "utf8");
    const probe = source.indexOf("if (coordinator.receiptLine(line)) return;");
    const ack = source.indexOf("coordinator.noteHumanLine();");
    const damage = source.indexOf("const damage = damagedFrame(line);");
    expect(probe).toBeGreaterThan(-1);
    expect(ack).toBeGreaterThan(probe);
    expect(damage).toBeGreaterThan(ack);
  });

  test("the reader is attached before the room boots, and what it read is replayed after (#152)", () => {
    // Structural, like the ack order above: `boot()` runs the startup chain to completion, so a reader created after
    // it does not exist for the room's first minutes. Measured on a prep room: three lines typed in the strip during
    // that chain, and the room took none of them.
    const source = readFileSync(join(import.meta.dir, "..", "src", "index.ts"), "utf8");
    const reader = source.indexOf("const rl = createInterface({ input: process.stdin });");
    const attach = source.indexOf('rl.on("line", handleHumanLine);');
    const boot = source.indexOf("await coordinator.boot();");
    expect(reader).toBeGreaterThan(-1);
    expect(attach).toBeGreaterThan(reader);
    expect(boot).toBeGreaterThan(attach);
    // Nothing is awaited between the two: a line cannot arrive before the handler exists.
    expect(source.slice(reader, attach)).not.toContain("await ");
  });

  test("the relay and the keyboard feed one handler, so a relayed line is a typed line (#148)", () => {
    // Two ways in, one way through: `DONE`, interjection, the damage check and the queue must not depend on which
    // channel a line arrived by.
    const source = readFileSync(join(import.meta.dir, "..", "src", "index.ts"), "utf8");
    expect(source).toContain("const handleHumanLine = (line: string): void => {");
    expect(source).toContain("rl.on(\"line\", handleHumanLine);");
    expect(source).toContain("new PaneInbox({ onLine: (_id, line) => handleHumanLine(line) })");
    expect(source).toContain("coordinator.inputRelay()");
  });
});
