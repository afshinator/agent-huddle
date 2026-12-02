import { test, expect, describe } from "bun:test";
import { silenceEcho } from "../src/terminal";

describe("the room pane's echo (#108)", () => {
  test("echo is turned off on entry and back on when the room stops", () => {
    const calls: string[][] = [];
    const restore = silenceEcho((args) => void calls.push(args));

    expect(calls).toEqual([["-echo"]]);
    restore();
    expect(calls).toEqual([["-echo"], ["echo"]]);
  });

  test("restoring twice does not toggle the terminal a second time", () => {
    // A close and a signal both end the room; the second restores nothing and must not run `echo` again,
    // because a stray toggle in the other direction is how a terminal ends up silent.
    const calls: string[][] = [];
    const restore = silenceEcho((args) => void calls.push(args));

    restore();
    restore();
    expect(calls).toEqual([["-echo"], ["echo"]]);
  });
});
