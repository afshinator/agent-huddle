/**
 * Where an agent finds `rg` and `fd`, and what the room can honestly say when it does not (#140).
 *
 * pi resolves a managed tool by looking in `<agent dir>/bin` first and the process PATH second
 * (`getToolPath`), and puts that same `bin` on the shell it gives a `bash` call (`getShellEnv`). A room
 * scopes `PI_CODING_AGENT_DIR` (#104), so the directory pi looks in is the room's own and was empty at
 * boot: the first search in a fresh room was a race against a network fetch, and the tool error said only
 * "not available and could not be downloaded".
 *
 * Two halves, both here so they are testable without a spawn: `linkOperatorTools` gives the room the
 * operator's copies by symlink at boot, and `describeToolAbsence` names the cause the room can measure
 * when nothing was linked and nothing ran.
 */
import { mkdirSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * pi's `grep` and `find` tools reject with this sentence when `ensureTool` returns nothing.
 *
 * A string contract with a vendored dist, like the room's other reading of the harness's words: pi's
 * `grep.js` and `find.js` call `ensureTool` with no status callback, so the real cause (offline, an
 * unsupported platform, a failed download with its cause chain) is discarded before the room can see it.
 * `isManagedToolExhausted` is the only place this string is matched, and a change upstream must fall
 * through to the room's generic row rather than break it.
 */
const EXHAUSTED = /is not available and could not be downloaded/i;

/** The managed tools a room links and diagnoses: pi's `grep` and `find` implementations (#140). */
export const MANAGED_TOOLS: readonly string[] = ["rg", "fd"];

/** Whether a tool result is pi saying it could not resolve a managed tool at all. */
export function isManagedToolExhausted(result: string): boolean {
  return EXHAUSTED.test(result);
}

export interface LinkInput {
  /** `<room>/agents/pi-config/`, the config directory the room owns. */
  agentDir: string;
  /** The operator's `bin` directory — `~/.pi/agent/bin` unless a caller says otherwise. */
  operatorBinDir: string;
}

/**
 * Link the operator's managed tools into the room's `bin`, returning the names linked.
 *
 * Symlinks, not copies, for the reason D52 gives about credentials: a copy is a stale binary nobody
 * updates. Nothing is downloaded and nothing is fetched — a tool the operator does not have is simply
 * absent, which is the state `describeToolAbsence` explains at first use. A room that boots without
 * tools is honest; a room that refuses to boot because `~/.pi/agent/bin` is missing is not.
 */
export function linkOperatorTools({ agentDir, operatorBinDir }: LinkInput): string[] {
  const binDir = join(agentDir, "bin");
  mkdirSync(binDir, { recursive: true });
  let entries: string[];
  try {
    entries = readdirSync(operatorBinDir);
  } catch {
    return [];
  }
  const linked: string[] = [];
  // The two managed tools this ticket names, not every executable the operator happens to keep there: the
  // room's job is to make its own agents' search tools reachable, not to expose the rest of the operator's
  // bin to every seat in the room.
  for (const name of entries.sort().filter((entry) => MANAGED_TOOLS.includes(entry))) {
    const source = join(operatorBinDir, name);
    let executable = false;
    try {
      const stats = statSync(source);
      executable = stats.isFile() && (stats.mode & 0o111) !== 0;
    } catch {
      executable = false;
    }
    if (!executable) continue;
    const target = join(binDir, name);
    rmSync(target, { force: true });
    symlinkSync(source, target);
    // No chmod: `chmod` follows the link, so it would rewrite the *operator's* file mode — a 0700 copy
    // turned 0755 on their machine. The source is already known executable from the check above, and a
    // symlink has no mode of its own for the shell's `-x` to read.
    linked.push(name);
  }
  return linked;
}

export interface AbsenceInput {
  /** The result pi returned, so the room can say whether it even tried to fetch. */
  result: string;
  /** The tool as pi names it in its own message: `ripgrep (rg)`, `fd`. */
  tool: string;
  /** `<room>/agents/pi-config/`. */
  agentDir: string;
  /** The child's PATH: the room's own, copied by name under the allowlist (#141). */
  path: string | undefined;
  operatorBinDir: string;
  /** The child's `PI_OFFLINE`: pi skips the download by policy when it is set. */
  offline: boolean;
}

/**
 * Which binary pi failed to resolve, read from its own message first and the tool name second.
 *
 * The event's tool name is pi's tool — `grep`, `find` — and not the binary, so a lookup keyed on it would
 * find `/usr/bin/grep` and conclude the search tool resolves. pi's message names the binary, so that is the
 * primary source; the name mapping covers a message that ever stops naming it.
 */
function managedBinary(result: string, tool: string): string {
  if (/\brg\b|ripgrep/i.test(result + " " + tool)) return "rg";
  if (/\bfd\b/i.test(result + " " + tool)) return "fd";
  const named = /\b(rg|fd)\b/i.exec(result)?.[1];
  return named === undefined ? tool : named.toLowerCase();
}

/** The path a tool name resolves to, searching the given directories in order, or `null` when it is nowhere. */
function onPath(binary: string, path: string | undefined): string | null {
  for (const dir of (path ?? "").split(":")) {
    if (dir === "") continue;
    const candidate = join(dir, binary);
    try {
      // Executable mode, not merely a regular file: pi resolves a tool by looking for something it can run,
      // so a `0o644` file named `rg` on the PATH is not a resolved tool and must not silence the row.
      const stats = statSync(candidate);
      if (stats.isFile() && (stats.mode & 0o111) !== 0) return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * The one clause the room adds to a tool failure, from what the room itself can measure.
 *
 * Deliberately not a copy of pi's platform map: naming "unsupported platform" would mean duplicating
 * `getReleaseTarget` from a vendored dist, and a copy of an upstream table goes stale the first time pi
 * adds a target — the same frozen measurement this repo's checker refuses in prose. So there are three
 * answers, and the third says plainly that pi did not report why, and where to see it: pi's interactive
 * mode is the one place it passes the status callback that carries the real cause.
 */
export function describeToolAbsence({ result, tool, agentDir, path, operatorBinDir, offline }: AbsenceInput): string {
  if (!isManagedToolExhausted(result)) return result;
  const binary = managedBinary(result, tool);
  const linked = join(agentDir, "bin", binary);
  const inside = onPath(binary, `${join(agentDir, "bin")}:${path ?? ""}`);
  if (inside !== null) {
    // Resolvable and yet rejected: not this ticket's cause, so the room does not invent one.
    return result;
  }
  // The subject is the tool the agent called and the noun is the binary it needs, because the two differ —
  // `grep` needs `rg` — and an operator told only one of them has to guess which to install.
  const subject = tool === binary ? binary : `${tool} needs ${binary}`;
  if (offline) {
    return `${subject}: nothing at ${linked} and no ${binary} on the agent's PATH, and PI_OFFLINE is set, so pi skipped the download. Put ${binary} in ${operatorBinDir} (the room links it), or unset PI_OFFLINE and let pi fetch it.`;
  }
  return `${subject}: nothing at ${linked} and no ${binary} on the agent's PATH. pi fetched and did not report why — run \`pi\` interactively and search once to see its own status, or put ${binary} in ${operatorBinDir} (the room links it at boot).`;
}

/**
 * pi's own reading of `PI_OFFLINE` (`isOfflineModeEnabled` in its `tools-manager`).
 *
 * Mirrored exactly, not approximated: pi accepts `1`, `true` and `yes`, case-insensitively, and treats
 * everything else — including `false`, `no` and `0` — as online. The room's row must agree with pi about what
 * happened, or it tells an operator "pi skipped the download" about a fetch pi actually attempted, which is the
 * invented cause this whole row exists to avoid. The one difference kept is shape, not meaning: an unset
 * variable is `undefined` here rather than `""`, and both mean offline is off.
 */
export function offlineModeEnabled(value: string | undefined): boolean {
  if (value === undefined) return false;
  if (value === "") return false;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

/** Whether a tool exists for an agent: the room's own `bin` first, then the PATH pi would search. */
export function toolResolves(binary: string, agentDir: string, path: string | undefined): string | null {
  return onPath(binary, `${join(agentDir, "bin")}:${path ?? ""}`);
}
