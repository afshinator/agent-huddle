import { expect, test } from "bun:test";
import { formatDuration } from "../src/duration";

test("human-facing durations are seconds or minutes, never raw milliseconds", () => {
  expect(formatDuration(900000)).toBe("15m");
  expect(formatDuration(5000)).toBe("5s");
  expect(formatDuration(250)).toBe("0.25s");
  expect(formatDuration(80)).toBe("0.08s");
  expect(formatDuration(60000)).toBe("1m");
  expect(formatDuration(61000)).toBe("61s");
  expect(formatDuration(0)).toBe("0s");
});
