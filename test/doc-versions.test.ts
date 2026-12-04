// README and STATUS both state the current version, and nothing else compares them.
//
// Nothing here counts or slices by line: each version is taken from the sentence that states it, so
// reflowing either file keeps the check working and a reworded sentence fails loudly instead of passing.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const repo = new URL("..", import.meta.url).pathname;
const read = (path: string) => readFileSync(repo + path, "utf8");

// The sentence, not the position: "v1.3 is implemented." in README, "Version: **v1.3**" in STATUS.
const versionOf = (label: string, text: string, pattern: RegExp): string => {
  const found = pattern.exec(text);
  if (found === null) throw new Error(`${label} no longer states its version in the form ${pattern} — update this test`);
  return found[1];
};

const readmeVersion = () => versionOf("README.md", read("README.md"), /\b(v\d+(?:\.\d+)+) is implemented\b/);
const statusVersion = () => versionOf("docs/STATUS.md", read("docs/STATUS.md"), /^Version: \*\*(v\d+(?:\.\d+)+)\*\*/m);

describe("the docs agree about the version", () => {
  test("README's implemented version is STATUS's version", () => {
    expect({ readme: readmeVersion() }).toEqual({ readme: statusVersion() });
  });

  test("each canonical version statement appears once", () => {
    // A second README sentence, or a second `Version:` line, claiming a different version is the same
    // defect one line further down. STATUS's H1 is a separate statement and is deliberately not counted.
    expect([...read("README.md").matchAll(/\b(v\d+(?:\.\d+)+) is implemented\b/g)]).toHaveLength(1);
    expect([...read("docs/STATUS.md").matchAll(/^Version: \*\*/gm)]).toHaveLength(1);
  });
});
