/**
 * The compatibility surface D51 names, in one place (#96).
 *
 * A golden records what a room *resolves to*, not what its file says. `test/rooms.test.ts` proves a
 * template loads; nothing proved it resolved to the same thing as before, so a loader change that
 * dropped a default or reshaped an agent was green.
 *
 * Paths are made repo-relative so a golden carries no machine name. The copies are maintained files:
 * setting the variable `updateGolden` reads below rewrites them, and that is expected to show up as a
 * deliberate line in a diff — a rebaseline nobody can explain is the defect these copies exist to catch.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { AgentSpec, LoadedConfig } from "../src/config";

export const repoRoot = join(import.meta.dir, "..");
export const goldenDir = join(import.meta.dir, "fixtures", "config-golden");
export const snapshotsDir = join(import.meta.dir, "fixtures", "run-snapshots");

/** Saying where the rebaseline lives without repeating the flag, so the flag has one owner. */
export const REBASELINE_HINT = "rebaseline with the command in the header of test/golden.ts";

export function updateGolden(): boolean {
  // The one switch that turns the compatibility surface off, so a value that leaked into CI must fail
  // loudly: rebaselining there would rewrite the copies and pass, which is the defect D51 is about.
  if (REBASELINE && process.env.CI) throw new Error("refusing to rebaseline goldens in CI");
  return REBASELINE;
}

const REBASELINE = process.env.UPDATE_GOLDEN === "1";

/**
 * A path as a golden records it: relative to the checkout it was resolved in, or `external:<name>`.
 *
 * The second form is the one that makes a golden position-independent. A snapshot written by
 * `room-run.ts` carries an absolute `room_dir` from the machine that ran it, so a plain `relative`
 * answers "two levels up" inside one worktree and "_run/<name>" in the checkout — the same file,
 * two goldens, and the test fails wherever it was not baselined.
 */
const rel = (path: string): string => {
  const inside = relative(repoRoot, path);
  if (inside === "") return ".";
  return inside.startsWith("..") || isAbsolute(inside) ? `external:${basename(path)}` : inside;
};

function normalizeAgent(agent: AgentSpec): Record<string, unknown> {
  const out: Record<string, unknown> = { ...agent };
  if (agent.system_prompt_file !== undefined) out["system_prompt_file"] = rel(agent.system_prompt_file);
  return out;
}

/** A `LoadedConfig` as JSON: the Map becomes the ordered roster, and every path is repo-relative. */
export function normalizeConfig(loaded: LoadedConfig): unknown {
  return {
    source: rel(loaded.sourcePath),
    room: {
      ...loaded.config,
      room_dir: rel(loaded.config.room_dir),
      // #98: a room with no lead omits it, so the golden records the absence rather than a hole.
      ...(loaded.config.lead !== undefined ? { lead: normalizeAgent(loaded.config.lead) } : {}),
      agents: loaded.config.agents.map(normalizeAgent),
    },
    agents: loaded.allAgents.map(normalizeAgent),
  };
}

export function writeGolden(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function readGolden(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * The first place two documents differ, as `where: written → derived`.
 *
 * A failure that says only "the configuration changed" sends a reader to a diff of two large JSON
 * files; this names the template and the field, which is what the ticket's first criterion asks for.
 */
export function firstDifference(written: unknown, derived: unknown, at = ""): string | null {
  if (Array.isArray(written) && Array.isArray(derived)) {
    if (written.length !== derived.length) return `${at || "roster"}: ${written.length} → ${derived.length} entries`;
    for (const [index, item] of written.entries()) {
      const found = firstDifference(item, derived[index], `${at}[${index}]`);
      if (found !== null) return found;
    }
    return null;
  }
  if (written !== null && derived !== null && typeof written === "object" && typeof derived === "object") {
    const left = written as Record<string, unknown>;
    const right = derived as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
    for (const key of keys) {
      if (!(key in right)) return `${at ? `${at}.` : ""}${key}: written, now absent`;
      if (!(key in left)) return `${at ? `${at}.` : ""}${key}: absent, now ${JSON.stringify(right[key])}`;
      const found = firstDifference(left[key], right[key], `${at ? `${at}.` : ""}${key}`);
      if (found !== null) return found;
    }
    return null;
  }
  if (JSON.stringify(written) === JSON.stringify(derived)) return null;
  return `${at || "value"}: ${JSON.stringify(written)} → ${JSON.stringify(derived)}`;
}
