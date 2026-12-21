import { test, expect, describe } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * #151: a handle in a prompt is either the rule that explains the syntax, or an address.
 *
 * The router reads a handle anywhere in a message as a dispatch — prose, backticks, a quote, a fenced block
 * (`test/router.test.ts` pins each form) — so a prompt that means "that agent" and writes `@dev2` starts
 * dev2's turn, and a round the room had ended starts again. Every prompt therefore carries the rule once,
 * names agents bare everywhere else, and the only handles left are listed here with the sentence that
 * carries them: an instruction to send that agent a message, or a reply shape whose line opens with the
 * handle. A later edit that turns a reference back into a handle fails until someone adds it to this list.
 */
const ROOT = resolve(import.meta.dir, "..", "rooms", "templates");

const RULE = "**Only a handle dispatches.**";
const RULE_MUST_SAY = ["in backticks", "a quote", "a fenced block", "write the name bare"];

/**
 * `"<template>/prompts/<file>.md": [<substring carrying the address>, ...]`.
 *
 * Empty for a room with no lead: nobody there is addressed, so every handle outside the rule is a mistake. A room
 * with a lead keeps the handle only where the prompt tells an agent to send that agent a message, or where a reply
 * shape opens with it — writing it is the dispatch — and each such sentence is named here, so it cannot quietly
 * spread.
 */
const DECLARED_ADDRESSES: Record<string, string[]> = {
  "docs-audit/prompts/dev1.md": ["Reply to @lead with the row count", "Name @lead and nobody"],
  "docs-audit/prompts/lead.md": [
    "Send @dev1 one message",
    "Send @reviewer the file",
    "a defect goes back to @dev1 with the specific row",
    "it goes to @dev1",
  ],
  "docs-audit/prompts/reviewer.md": ["to @lead alone"],
  // No lead in this room: the only handle is the notice the room prints, quoted so the agent recognises it.
  "repo-dev/prompts/dev1.md": ["`unknown agent mention(s): @lead`"],
  "repo-dev/prompts/dev2.md": ["`unknown agent mention(s): @lead`"],
  "repo-dev/prompts/reviewer.md": ["`unknown agent mention(s): @lead`"],
  "dev-room/prompts/dev1.md": ["`unknown agent mention(s): @lead`"],
  "dev-room/prompts/dev2.md": ["`unknown agent mention(s): @lead`"],
  "dev-room/prompts/dev3.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-2/prompts/dev1.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-2/prompts/dev2.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-2/prompts/dev3.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-3/prompts/dev1.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-3/prompts/dev2.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-3/prompts/dev3.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-4/prompts/dev1.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-4/prompts/dev2.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-4/prompts/dev3.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-5/prompts/dev1.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-5/prompts/dev2.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-5/prompts/dev3.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-free/prompts/dev1.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-free/prompts/dev2.md": ["`unknown agent mention(s): @lead`"],
  "dev-room-free/prompts/dev3.md": ["`unknown agent mention(s): @lead`"],
  "ticket-prep/prompts/lead.md": ["Send @prep one message"],
  // A room with a lead remedies the ticket: a handle is kept only where the prompt sends someone a message, or
  // where a reply shape opens with it. Gate 1's "one message to both" is pinned by test/rooms.test.ts.
  "ticket-resolver1/prompts/lead.md": [
    "one message to both @dev1 and @reviewer at once",
    "Send @dev1 one message",
    "send @reviewer the review",
    "A pushback goes back to @dev1",
  ],
  "ticket-resolver1/prompts/dev1.md": ["reports your work to @lead", "Reply to @lead with that report", "**Report to @lead**"],
  "ticket-resolver1/prompts/reviewer.md": [
    "Reply to @lead in this shape",
    "@lead go",
    "@lead no-go",
    "Verdict to @lead",
    "@lead pushback",
  ],
  "ticket-resolver1-claims/prompts/lead.md": [
    "row goes to @dev1 as the thing to re-check",
    "one message to both @dev1 and @reviewer at once",
    "Send @dev1 one message",
    "send @reviewer the review",
    "A pushback goes back to @dev1",
  ],
  "ticket-resolver1-claims/prompts/dev1.md": ["reports your work to @lead", "Reply to @lead with that report", "**Report to @lead**"],
  "ticket-resolver1-claims/prompts/reviewer.md": [
    "Reply to @lead in this shape",
    "@lead go",
    "@lead no-go",
    "Verdict to @lead",
    "@lead pushback",
  ],
};

async function promptFiles(): Promise<string[]> {
  const templates = (await readdir(ROOT, { withFileTypes: true })).filter((e) => e.isDirectory());
  const out: string[] = [];
  for (const template of templates) {
    const dir = join(ROOT, template.name, "prompts");
    const files = await readdir(dir).catch(() => [] as string[]);
    for (const file of files) if (file.endsWith(".md")) out.push(`${template.name}/prompts/${file}`);
  }
  return out.sort();
}

/** Substrings of a prompt that the address list declares, longest first so a nested entry cannot shadow one. */
function declaredFor(path: string): string[] {
  return [...(DECLARED_ADDRESSES[path] ?? [])].sort((a, b) => b.length - a.length);
}

describe("#151 a handle in a prompt is the rule or a declared address", () => {
  test("every prompt carries the rule exactly once, with what it has to say", async () => {
    const missing: string[] = [];
    for (const path of await promptFiles()) {
      const lines = (await readFile(join(ROOT, path), "utf8")).split("\n").filter((l) => l.includes(RULE));
      if (lines.length !== 1) missing.push(`${path}: ${lines.length} rule lines`);
      else for (const phrase of RULE_MUST_SAY) if (!lines[0]!.includes(phrase)) missing.push(`${path}: rule omits "${phrase}"`);
    }
    expect(missing).toEqual([]);
  });

  test("no prompt writes a possessive handle: `@dev1's` is a reference, not an address", async () => {
    const found: string[] = [];
    for (const path of await promptFiles()) {
      const text = await readFile(join(ROOT, path), "utf8");
      for (const line of text.split("\n")) {
        if (line.includes(RULE)) continue;
        for (const match of line.matchAll(/(?<![\w/-])@[a-z_][\w-]*'s\b/gi)) found.push(`${path}: ${match[0]}`);
      }
    }
    expect(found).toEqual([]);
  });

  test("every handle outside the rule line sits in a declared address", async () => {
    const undeclared: string[] = [];
    for (const path of await promptFiles()) {
      const text = await readFile(join(ROOT, path), "utf8");
      const addresses = declaredFor(path);
      for (const line of text.split("\n")) {
        if (line.includes(RULE)) continue;
        // The declared address has to *carry* the handle: a spindle of the string is not enough, or one
        // declared sentence would license any handle written beside it.
        const spans = addresses.flatMap((address) => {
          const spans: Array<[number, number]> = [];
          for (let at = line.indexOf(address); at !== -1; at = line.indexOf(address, at + 1)) spans.push([at, at + address.length]);
          return spans;
        });
        for (const match of line.matchAll(/(?<![\w/-])@[a-z_][\w-]*/gi)) {
          const at = match.index;
          const carried = spans.some(([start, end]) => at >= start && at + match[0].length <= end);
          if (!carried) undeclared.push(`${path}: ${match[0]} in "${line.trim().slice(0, 90)}"`);
        }
      }
    }
    expect(undeclared).toEqual([]);
  });

  test("every declared address still exists, and names a prompt that exists", async () => {
    const stale: string[] = [];
    const files = new Set(await promptFiles());
    for (const [path, addresses] of Object.entries(DECLARED_ADDRESSES)) {
      if (!files.has(path)) {
        stale.push(`${path}: no such prompt`);
        continue;
      }
      const text = await readFile(join(ROOT, path), "utf8");
      for (const address of addresses) if (!text.includes(address)) stale.push(`${path}: "${address}" is gone`);
    }
    expect(stale).toEqual([]);
  });
});
