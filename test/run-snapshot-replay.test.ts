/**
 * A run snapshot written by the old code still resolves to what it recorded (#96, D51).
 *
 * `run.resolved.yaml` is written by `src/room-run.ts` before a room boots and is the only artefact
 * that records what a past run's configuration actually was. `_run/` is gitignored, so the copies
 * under `fixtures/run-snapshots/` are the ones that survive a clone — a parser that quietly accepts
 * less than the old writer produced is exactly what D51's rule is about.
 */
import { test, expect } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import {
  REBASELINE_HINT,
  firstDifference,
  normalizeConfig,
  readGolden,
  repoRoot,
  snapshotsDir,
  updateGolden,
  writeGolden,
} from "./golden";

test("every committed run snapshot replays to the configuration it was written with", async () => {
  const names = readdirSync(snapshotsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  expect(names.length).toBeGreaterThan(0);

  const bad: string[] = [];
  for (const name of names) {
    const dir = join(snapshotsDir, name);
    const resolved = join(dir, "run.resolved.yaml");
    if (!existsSync(resolved)) {
      bad.push(`${name}: no run.resolved.yaml`);
      continue;
    }
    const derived = normalizeConfig(await loadConfig(resolved, repoRoot).catch((error: unknown) => {
      // A snapshot the loader now refuses is the same defect as one it resolves differently, and the
      // failure has to name the pair: the loader's own error names a field, not which run it was.
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }));
    const golden = join(dir, "expected.json");
    if (updateGolden()) {
      writeGolden(golden, derived);
      continue;
    }
    if (!existsSync(golden)) {
      bad.push(`${name}: no expected.json — ${REBASELINE_HINT}`);
      continue;
    }
    const difference = firstDifference(readGolden(golden), derived);
    if (difference !== null) bad.push(`${name}: ${difference}`);
  }
  expect(bad).toEqual([]);
});
