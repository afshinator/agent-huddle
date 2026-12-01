/**
 * What every shipped template resolves to, against a checked-in copy (#96, D51).
 *
 * A template that loads is not the same as a template that resolves to what it did last week: the
 * loader can drop a default or reshape an agent while `test/rooms.test.ts` stays green. This is the
 * check that fails instead.
 */
import { test, expect } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import {
  REBASELINE_HINT,
  firstDifference,
  goldenDir,
  normalizeConfig,
  readGolden,
  repoRoot,
  updateGolden,
  writeGolden,
} from "./golden";

const templatesDir = join(repoRoot, "rooms", "templates");
const roomsDir = join(import.meta.dir, "fixtures", "rooms");

/** The rooms a golden is kept for: every shipped template, then the fixtures that exercise defaults. */
async function goldenCases(): Promise<Array<{ greedy: string; file: string }>> {
  const templates = readdirSync(templatesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      greedy: `${entry.name}.json`,
      file: join(templatesDir, entry.name, "template.yaml"),
    }));
  const rooms = readdirSync(roomsDir)
    .filter((file) => file.endsWith(".yaml"))
    .map((file) => ({
      greedy: `room-${file.slice(0, -".yaml".length)}.json`,
      file: join(roomsDir, file),
    }));
  return [...templates, ...rooms].sort((a, b) => a.greedy.localeCompare(b.greedy));
}

test("every shipped template resolves to its checked-in configuration", async () => {
  const cases = await goldenCases();
  expect(cases.length).toBeGreaterThan(0);

  const bad: string[] = [];
  for (const { greedy, file: source } of cases) {
    const loaded = await loadConfig(source, repoRoot);
    const derived = normalizeConfig(loaded);
    const file = join(goldenDir, greedy);
    if (updateGolden()) {
      writeGolden(file, derived);
      continue;
    }
    if (!existsSync(file)) {
      bad.push(`${greedy}: no golden file — ${REBASELINE_HINT}`);
      continue;
    }
    const difference = firstDifference(readGolden(file), derived);
    if (difference !== null) bad.push(`${greedy}: ${difference}`);
  }
  expect(bad).toEqual([]);
});

test("the golden copies cover every room, and nothing that is not one", async () => {
  const expected = (await goldenCases()).map(({ greedy }) => greedy).sort();
  const golden = readdirSync(goldenDir)
    .filter((file) => file.endsWith(".json"))
    .sort();
  // A copy with no room under it is a rebaseline nobody cleaned up, and it hides a rename.
  expect(golden).toEqual(expected);
});
