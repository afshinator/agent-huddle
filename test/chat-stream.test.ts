import { test, expect, describe } from "bun:test";
import { ChatStream, noticeSummary, roomLine } from "../src/chat-stream";
import { paintStamp } from "../src/colors";

const AT = "12:00:00";

function make(): { chat: ChatStream; out: string[] } {
  const out: string[] = [];
  const chat = new ChatStream(
    { write: (s) => out.push(s) },
    (id) => `@${id}`,
    () => null,
    (text) => text,
    () => AT,
  );
  return { chat, out };
}

describe("a failure notice fits the room's width (#116)", () => {
  // Derived the same way the room derives it: the visible prefix `roomLine` puts before a notice's text.
  const budget = (width: number): number => width - roomLine("room", AT, "· ").length;
  const WIDTH = 60;

  test("a multiline reason keeps its first line, cut to the budget, with one ellipsis", () => {
    const summary = noticeSummary("first line that goes on and on and on and on and on\nsecond\nthird", WIDTH);
    expect(summary.split("\n")).toHaveLength(1);
    expect(summary).toContain("…");
    expect(summary.length).toBeLessThanOrEqual(budget(WIDTH));
  });

  test("a single line that fits is returned untouched", () => {
    expect(noticeSummary("tool write failed: refused", WIDTH)).toBe("tool write failed: refused");
  });

  test("a single line over the budget is cut, not left to wrap", () => {
    const long = "x".repeat(400);
    const summary = noticeSummary(long, WIDTH);
    expect(summary.length).toBeLessThanOrEqual(budget(WIDTH));
    expect(summary).toContain("…");
  });

  test("a line over the budget keeps its tail, so a trailing assertion survives the cut", () => {
    const long = `error: Assertion details: ${"x".repeat(200)} ASSERTION FAILED`;
    const summary = noticeSummary(long, 120);
    expect(summary.length).toBeLessThanOrEqual(budget(120));
    expect(summary).toContain("error: Assertion");
    expect(summary).toContain("ASSERTION FAILED");
    expect(summary).toContain("…");
  });

  test("a short first line still earns its ellipsis when more lines were dropped", () => {
    expect(noticeSummary("short\nlost", WIDTH)).toBe("short…");
  });

  test("a width narrower than the prefix still yields an ellipsis rather than a negative slice", () => {
    expect(noticeSummary("anything at all", 1)).toBe("…");
  });
});

describe("ChatStream prints a settled message and nothing else (#131)", () => {
  test("a settled message prints whole, under its handle, with its clock, and ends its line", () => {
    const { chat, out } = make();
    chat.record("dev1", "Reading the router first: it names the handle.\nThe fix belongs there.");
    expect(out).toEqual([
      `${AT} [dev1] Reading the router first: it names the handle.\n    The fix belongs there.\n`,
    ]);
  });

  test("three agents answering one question print three lines, not one (#131)", () => {
    // A settled message is the provider's text as it stands, with no trailing newline. `roomLine` adds one only
    // when the text already ends in it, so all three answers ran together in one line.
    const { chat, out } = make();
    chat.record("dev1", "answer one");
    chat.record("dev2", "answer two");
    chat.record("dev3", "answer three");
    const printed = out.join("");
    expect(printed.split("\n").filter((line) => line !== "")).toHaveLength(3);
    for (const answer of ["answer one", "answer two", "answer three"]) {
      expect(printed).toContain(`] ${answer}\n`);
    }
  });

  test("two turns settling at once print two whole blocks, one per speaker, never merged", () => {
    const { chat, out } = make();
    chat.record("dev2", "I checked the store; the state file disagrees.");
    chat.record("dev1", "The router names the handle, so the fix is there.");
    expect(out).toHaveLength(2);
    expect(out[0]).toContain("[dev2] I checked the store");
    expect(out[0]).not.toContain("router");
    expect(out[0]!.endsWith("\n")).toBe(true);
    expect(out[1]).toContain("[dev1] The router names the handle");
    expect(out[1]).not.toContain("store");
  });

  test("a turn with no text prints nothing at all (#87)", () => {
    const { chat, out } = make();
    expect(chat.record("dev1", null)).toBe(false);
    expect(chat.record("dev1", "   \n")).toBe(false);
    expect(out).toEqual([]);
  });

  test("the prefix is painted with the agent's colour, and the prose is not (#70)", () => {
    const out: string[] = [];
    const chat = new ChatStream(
      { write: (s) => out.push(s) },
      (id) => `@${id}`,
      () => "36",
      (text) => text,
      () => AT,
    );
    chat.record("dev1", "plain prose");
    expect(out.join("")).toBe(`${paintStamp(AT)} \u001b[36m[dev1]\u001b[0m plain prose\n`);
  });
});
