/**
 * The decisions a launch makes, kept out of the shell script.
 *
 * `rooms/launch.sh` used to carry them: six steps a human had to remember before booting a room —
 * clean the last worktree, warm the dependencies, write the ask, check the ticket is triaged, keep the
 * base commit honest. Each of those is mechanical, and each failed silently when forgotten, so they
 * live here where a test can hold them (e12c556). The shell script keeps only what needs git and gh.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkMeasurements, type MeasurementDiagnostic } from "./prose-measurements";
import { errorMessage } from "./errors";

// ---------------------------------------------------------------- lockfiles

const LOCKFILES = ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "package-lock.json", "yarn.lock"];

/** Which dependency manager a repo uses, from the files it has. */
export function lockfileFor(names: readonly string[]): string | null {
  // Sorted, so the refusal message reads the same whatever order the directory lists files in.
  const found = LOCKFILES.filter((l) => names.includes(l)).sort();
  if (found.length === 0) return null;
  // Two lockfiles is a repo mid-migration; guessing one installs a tree nobody asked for.
  if (found.length > 1) return `ambiguous:${found.join(",")}`;
  return found[0]!;
}

const INSTALL: Record<string, readonly string[]> = {
  "bun.lock": ["bun", "install", "--frozen-lockfile"],
  "bun.lockb": ["bun", "install", "--frozen-lockfile"],
  "pnpm-lock.yaml": ["pnpm", "install", "--frozen-lockfile"],
  "package-lock.json": ["npm", "ci"],
  "yarn.lock": ["yarn", "install", "--frozen-lockfile"],
};

export type WarmMode = "clone" | "install" | "skip" | "refuse";

export interface WarmInput {
  /** From `lockfileFor`, so `ambiguous:…` arrives here as a value to refuse. */
  lockfile: string | null;
  /** The worktree already has `node_modules`, so a relaunch has nothing to do. */
  worktreeHasModules?: boolean;
  sourceHasModules: boolean;
  /** Hash of the source checkout's lockfile, and of the worktree's. */
  sourceLock: string | null;
  worktreeLock: string | null;
}

export interface WarmDecision {
  mode: WarmMode;
  reason: string;
}

/**
 * Copy the dependencies from the checkout you launched from, or install them.
 *
 * Copying is the cheap path — measured at 8.1s for 763 MB against 42.7s for `npm ci` — and it is only
 * correct when both trees want the same rows. A copy that does not match the lockfile tests the wrong
 * dependency set and reports green anyway.
 */
export function warmPlan(input: WarmInput): WarmDecision {
  if (input.lockfile === null) return { mode: "skip", reason: "no lockfile in the worktree" };
  if (input.lockfile.startsWith("ambiguous:")) {
    return { mode: "refuse", reason: `${input.lockfile.slice(10).replace(",", " and ")} are both present; pick one` };
  }
  // A relaunch of the same run: the tree was warmed for this worktree's own lockfile already.
  if (input.worktreeHasModules === true) return { mode: "skip", reason: "the worktree is already warmed" };
  if (!input.sourceHasModules) {
    return { mode: "install", reason: "no node_modules in the source checkout to clone" };
  }
  if (input.sourceLock === null || input.worktreeLock === null) {
    return { mode: "install", reason: "a lockfile could not be read, so it cannot be compared" };
  }
  if (input.sourceLock !== input.worktreeLock) {
    return { mode: "install", reason: `the worktree's ${input.lockfile} differs from the source checkout` };
  }
  return { mode: "clone", reason: "the lockfile matches the source checkout" };
}

// ---------------------------------------------------------------- the run directory

export interface RoomVerdict {
  live: boolean;
  /** The agents that did not report exiting, as `id status`, in config order; or the state problem. */
  detail: string;
  /** True when the file is unreadable, corrupt or fails the launch's schema question (#209). */
  damaged?: boolean;
}

const AGENT_STATUSES: ReadonlySet<string> = new Set(["starting", "idle", "busy", "exited", "error"]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Did the room that wrote this state finish?
 *
 * `shutdown` marks every agent `exited` and persists (`src/coordinator.ts`), and a boot starts every agent
 * at `starting`, so any other status means a room wrote that file and did not finish shutting down. Nothing
 * here reads a process: a room killed with `kill -9` leaves the statuses it had, which is why the launcher
 * treats the verdict as a refusal a human can overrule (`--reuse-live`) rather than as proof of life (#80).
 *
 * A state that does not have the launch's expected shape is damaged, not finished (#209): reading a corrupt
 * file as a dead room let the launcher write into it. Unknown or malformed statuses and runtimes are refused
 * the same way; unrelated extra or missing fields are tolerated for legacy states.
 */
export function liveRoom(state: unknown): RoomVerdict {
  const damaged = (problem: string): RoomVerdict => ({ live: true, detail: problem, damaged: true });
  if (!isPlainRecord(state)) return damaged("state is not an object");
  if (!isPlainRecord(state.agents)) return damaged("agents is missing or not an object");
  const open: string[] = [];
  for (const [id, runtime] of Object.entries(state.agents)) {
    if (!isPlainRecord(runtime)) return damaged(`agent ${id} is not an object`);
    const status = runtime.status;
    if (typeof status !== "string" || !AGENT_STATUSES.has(status)) {
      return damaged(`agent ${id} has ${status === undefined ? "no status" : `unknown status ${JSON.stringify(status)}`}`);
    }
    if (status !== "exited") open.push(`${id} ${status}`);
  }
  return open.length === 0 ? { live: false, detail: "" } : { live: true, detail: open.join(", ") };
}

export type RoomStateReading =
  | { kind: "absent" }
  | { kind: "invalid"; problem: string }
  | { kind: "present"; state: unknown };

/**
 * The run directory's own `state.json` at the launch boundary (#209): a missing file is no room, while an
 * unreadable or unparseable one is a problem the launcher refuses on rather than mistaking for absent.
 */
export function readRoomState(runDir: string): RoomStateReading {
  let text: string;
  try {
    text = readFileSync(join(runDir, "state.json"), "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    return { kind: "invalid", problem: `could not be read: ${errorMessage(e)}` };
  }
  try {
    return { kind: "present", state: JSON.parse(text) as unknown };
  } catch {
    return { kind: "invalid", problem: "not valid JSON" };
  }
}

export type WorktreeAction = "create" | "reuse" | "replace" | "refuse";

export interface WorktreeInput {
  exists: boolean;
  /** Both the worktree HEAD and the repo HEAD resolved with git. */
  headReadable: boolean;
  /** The worktree's HEAD is the repo's current base commit. */
  headMatchesBase: boolean;
  /** `git status --porcelain` exited 0. */
  statusReadable: boolean;
  dirty: boolean;
  /** A branch `run/<slug>` exists. */
  branchExists: boolean;
  /** `run/<slug>` is already merged into the base branch. */
  branchMerged: boolean;
}

/**
 * Whether an existing worktree may be removed and recreated (#208).
 *
 * Kept separate from ownership: this says the removal is safe, not that this launch created the worktree.
 * Every git question must have been answered; an unanswered check refuses rather than passes.
 */
export function safeToReplace(input: WorktreeInput): boolean {
  return (
    input.exists &&
    input.headReadable &&
    !input.headMatchesBase &&
    input.statusReadable &&
    !input.dirty &&
    input.branchExists &&
    input.branchMerged
  );
}

export interface WorktreeDecision {
  action: WorktreeAction;
  reason: string;
}

/**
 * What to do about `<repo>-<slug>`.
 *
 * Reusing a worktree cut from an older commit is the quiet one: the room works, the branch looks
 * healthy, and the base is a commit nobody looks at again.
 */
export function worktreeAction(input: WorktreeInput): WorktreeDecision {
  if (!input.exists) return { action: "create", reason: "no worktree for this run yet" };
  if (!input.headReadable) {
    return { action: "refuse", reason: "the worktree's HEAD or the repository's HEAD could not be read; nothing was removed" };
  }
  if (input.headMatchesBase) return { action: "reuse", reason: "the worktree is at the base commit" };
  if (!input.statusReadable) {
    return { action: "refuse", reason: "the worktree's status could not be read; nothing was removed" };
  }
  if (input.dirty) {
    return { action: "refuse", reason: "the worktree is behind and has uncommitted work; nothing was removed" };
  }
  if (!input.branchExists) {
    return { action: "refuse", reason: "the run branch does not exist; merge or remove the worktree yourself" };
  }
  if (!input.branchMerged) {
    return {
      action: "refuse",
      reason: "the worktree is behind and its branch is not merged; merge or remove it yourself",
    };
  }
  if (!safeToReplace(input)) {
    return { action: "refuse", reason: "the worktree cannot be replaced safely; nothing was removed" };
  }
  return { action: "replace", reason: "the worktree is behind, clean, and its branch is already merged" };
}

export interface MovedInput {
  /** The worktree's HEAD immediately before the room booted. */
  base: string;
  /** Its HEAD after the room exited. */
  head: string;
  /** `git rev-parse --abbrev-ref HEAD`: `HEAD` when the worktree is detached. */
  branch: string;
  /** `git rev-list --count base..head`, or `null` when git could not count. */
  count: number | null;
}

/**
 * The one line the launcher prints when a room's worktree moved while it ran (#121).
 *
 * The no-commit rule is a sentence in a template's prompts and nothing enforces it, so a committing run
 * is indistinguishable in a branch list from the human's own work. This does not prevent a commit; it
 * makes one visible once, after the room exits, naming the branch and a count read from `base..head`
 * rather than a fixed figure. `null` when the base did not move, so a run that only read reports nothing.
 */
export function movedReport(input: MovedInput): string | null {
  if (input.base === "" || input.head === "" || input.base === input.head) return null;
  const where = input.branch === "" || input.branch === "HEAD" ? "detached HEAD" : `branch ${input.branch}`;
  const base = input.base.slice(0, 7);
  const count = input.count === null ? null : `${input.count} commit${input.count === 1 ? "" : "s"}`;
  return count === null
    ? `launch: the worktree moved — ${where} has commits past ${base}`
    : `launch: the worktree moved — ${where} is ${count} past ${base}`;
}

// ---------------------------------------------------------------- tickets

export interface Criteria {
  text: string;
  /** `criteria` when a heading was found, `body` when the whole body is the bar. */
  source: "criteria" | "body";
}

const CRITERIA_HEADING = /^#{1,6}\s*(acceptance criteria|definition of done)\b.*$/im;

/**
 * A ticket's own bar, taken verbatim.
 *
 * A paraphrase in `definition_of_done` is a bar nobody wrote; the previous ticket run shipped one that
 * happened to be right. A body with no such heading falls back to the whole body rather than to an
 * empty bar, because an empty bar is satisfied by nothing.
 */
export function criteriaOf(body: string): Criteria {
  const trimmed = body.trim();
  if (trimmed === "") throw new Error("the ticket body is empty");
  const match = CRITERIA_HEADING.exec(trimmed);
  if (match === null) return { text: trimmed, source: "body" };
  const level = (match[0].match(/^#+/) ?? ["#"])[0].length;
  const after = trimmed.slice(match.index + match[0].length);
  const lines = after.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const heading = /^(#{1,6})\s/.exec(line);
    if (heading !== null && heading[1]!.length <= level) break;
    out.push(line);
  }
  const text = out.join("\n").trim();
  return text === "" ? { text: trimmed, source: "body" } : { text, source: "criteria" };
}

export interface Ticket {
  number: number;
  title: string;
  state: string;
  labels: readonly string[];
  body: string;
}

/**
 * The ask, built from the whole ticket.
 *
 * The first version of this carried the title and nothing else, so the constraints, the dependency
 * edges and the out-of-scope list had to be typed in by hand — by the person with the least context
 * about the code, which is the one place it should never come from (2957787). The body is verbatim.
 */
export type Row = { ok: boolean; fatal: boolean; label: string; detail: string };

/**
 * Which template a ticket wants, from the ticket. A ```claims block is the whole distinction: a room that
 * checks records is a different room from one that only checks prose, and asking a human to pass the flag is
 * asking them to remember a rule the body already states.
 */
export function pickTemplate(body: string): "ticket-resolver1-claims" | "ticket-resolver1" {
  return /```claims\n/.test(body) ? "ticket-resolver1-claims" : "ticket-resolver1";
}

/** The path a template name resolves to, from this file's own location: no cwd assumptions. */
export function templatePath(name: string): string {
  return resolve(import.meta.dir, "..", "rooms", "templates", name, "template.yaml");
}

/**
 * Whether a template has a lead, read off the template file.
 *
 * A room nobody leads opens idle and takes its ask from the human's first line, so the launcher writes it a run
 * file holding the template and boots. A led room needs an ask file first, and writing one with a placeholder task
 * is the only thing the launcher can honestly do there (D48 refuses a task in a leadless room).
 */
export function templateLeads(templateFile: string): boolean {
  let text: string;
  try {
    text = readFileSync(templateFile, "utf8");
  } catch {
    // An unreadable template is not evidence of a lead, and the boot that follows will name the real fault.
    return false;
  }
  return /^lead:/m.test(text);
}

/**
 * The run file's first line, writer and reader together: they are one seam (#78).
 *
 * It used to be a template literal here and a `sed` in `rooms/launch.sh`, so a change to one was invisible
 * to the other. The launcher now reads it through `templateFromRunFile`.
 */
export const TEMPLATE_KEY = "template: ";

export function templateFromRunFile(text: string): string | null {
  return new RegExp(`^${TEMPLATE_KEY}(.*)$`, "m").exec(text)?.[1] ?? null;
}

/**
 * The claims binary, resolved the way this repo resolves every external tool: on `PATH`, then the repo's own
 * `AH_`-prefixed override. No machine-specific absolute path in the source, and `null` means "say so", never
 * "carry on quietly".
 */
export function resolveClaimCheck(env: NodeJS.ProcessEnv): string | null {
  const override = env.AH_CLAIM_CHECK;
  if (override !== undefined && override !== "") return existsSync(override) ? override : null;
  for (const dir of (env.PATH ?? "").split(":")) {
    if (dir === "") continue;
    const candidate = join(dir, "claim-check");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * The claims preflight, as rows. Kept pure and separate from the shells it needs: `no block`, a failing
 * `before` phase and an advisory `UNVERIFIED` are three different answers and only two of them block a room.
 */
/**
 * The preflight stops a launch when a fatal row is not ok — and only then. A warning is printed and the room
 * still starts, because coverage is advisory here for the same reason it is advisory in the tool itself.
 */
export function formatMeasurementRefusal(diagnostics: readonly MeasurementDiagnostic[]): string[] {
  return diagnostics.map(
    ({ line, text, message }) => `launch: prose measurement ${line}: ${text} — ${message}`,
  );
}

export function claimsRefused(rows: readonly Row[]): boolean {
  return rows.some((row) => !row.ok && row.fatal);
}

/** The room that repairs a ticket whose own records do not hold (#70). */
export const PREP_TEMPLATE = "ticket-prep";

/**
 * What the launcher does when the ticket's own records do not hold (#70).
 *
 * `resolver` — nothing to repair: the gate passed, or a human skipped it.
 * `prep`     — the gate refused and this launch has not spent its prep pass yet.
 * `stop`     — the gate refused and prep cannot help: the pass is spent, or a human named the template.
 *
 * One pass, never a loop: a ticket that is still red after a repair is the human's problem, not a reason to
 * boot a second prep room over the same body.
 */
export function prepFirst(input: {
  refused: boolean;
  prepRan: boolean;
  templateRequested: boolean;
}): "prep" | "resolver" | "stop" {
  if (!input.refused) return "resolver";
  if (input.prepRan || input.templateRequested) return "stop";
  return "prep";
}

export function claimsRows(input: { hasBlock: boolean; beforeExit: number | null; unverified: number | null; skipped?: boolean }): Row[] {
  if (input.skipped) return [{ ok: true, fatal: false, label: "claims", detail: "skipped by --no-claims" }];
  if (!input.hasBlock) {
    return [{ ok: false, fatal: true, label: "claims block", detail: "ticket has no claims block; write one or pass --no-claims" }];
  }
  const rows: Row[] = [{ ok: true, fatal: false, label: "claims block", detail: "present" }];
  rows.push({
    ok: input.beforeExit === 0,
    fatal: true,
    label: "claims before phase",
    detail: input.beforeExit === 0 ? "every claim holds" : `run --phase before exited ${input.beforeExit}`,
  });
  rows.push({
    ok: input.unverified === 0,
    fatal: false,
    label: "claims unverified",
    detail: input.unverified === 0 ? "none" : `${input.unverified} criterion(s) assert a repo fact no row covers`,
  });
  return rows;
}

export function askedFrom(ticket: Ticket): { task: string; definitionOfDone: string; source: "criteria" | "body" } {
  const criteria = criteriaOf(ticket.body);
  const task = [
    `Resolve ticket #${ticket.number} in this repo: "${ticket.title}".`,
    "",
    "The ticket body follows verbatim. It is the spec: its acceptance criteria say what done means,",
    "and its dependencies, constraints and out-of-scope sections bind this run.",
    "",
    `Run \`gh issue view ${ticket.number}\` if you want it fresh, but do not work from a summary.`,
    "",
    ticket.body.trim(),
  ].join("\n");
  return { task, definitionOfDone: criteria.text, source: criteria.source };
}

/**
 * Tickets the body says must land first, read from its Dependencies section.
 *
 * GitHub's native links are the reliable signal, but they are a thing somebody has to remember to
 * add: #54 carries both, and a ticket that only says "must not merge before #64" in prose is exactly
 * the one a native-only gate lets through (5ae0c30). Only the Dependencies section counts — a mention in
 * "References" or a `Blocks #n` line names work that comes *after* this ticket, not before it.
 */
export function dependencyReferences(body: string): number[] {
  const heading = /^#{1,6}\s*dependencies\b.*$/im.exec(body);
  if (heading === null) return [];
  const level = (heading[0].match(/^#+/) ?? ["#"])[0].length;
  const section: string[] = [];
  for (const line of body.slice(heading.index + heading[0].length).split("\n")) {
    const next = /^(#{1,6})\s/.exec(line);
    if (next !== null && next[1]!.length <= level) break;
    section.push(line);
  }
  // A line counts only when it opens by naming what this ticket waits for. "Blocks #54" and
  // "#54 and #55 must not merge before this" are the other direction, and reading them as blockers
  // refused the one ticket that was runnable.
  const WAITING = /^\s*[-*]?\s*[*_]{0,2}(needs?|needed|blocked by|requires?|depends on)\b/i;
  const found = new Set<number>();
  for (const line of section) {
    if (!WAITING.test(line)) continue;
    for (const m of line.matchAll(/#(\d+)/g)) found.add(Number(m[1]));
  }
  return [...found].sort((a, b) => a - b);
}

/** A blocker that is still open, named. Null when the ticket may be dispatched. */
export function blockerReason(blockers: readonly { number: number; state: string }[]): string | null {
  const open = blockers.filter((b) => b.state.toLowerCase() !== "closed");
  if (open.length === 0) return null;
  return `blocked by ${open.map((b) => `#${b.number} (${b.state})`).join(", ")}`;
}

export interface Eligibility {
  ok: boolean;
  state: string;
}

const STATES = ["ready-for-agent", "needs-triage", "needs-info", "ready-for-human", "wontfix"];

/** Whether a ticket may be handed to a room, from its labels (the triage vocabulary). */
export function eligibility(labels: readonly string[]): Eligibility {
  const state = STATES.find((s) => labels.includes(s));
  if (state === undefined) return { ok: false, state: "untriaged" };
  return { ok: state === "ready-for-agent", state };
}

// ---------------------------------------------------------------- the shell interface

function sh(cmd: string, args: string[], cwd?: string): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function trySh(cmd: string, args: string[], cwd?: string): string | null {
  try {
    return sh(cmd, args, cwd);
  } catch {
    return null;
  }
}

const argsOf = (argv: string[]): Map<string, string> => {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      map.set(a.slice(2), next);
      i += 1;
    } else map.set(a.slice(2), "1");
  }
  return map;
};

const lockHash = (dir: string, lockfile: string | null): string | null => {
  if (lockfile === null || lockfile.startsWith("ambiguous:")) return null;
  const path = join(dir, lockfile);
  if (!existsSync(path)) return null;
  return String(Bun.hash(readFileSync(path, "utf8")));
};

function cmdWorktree(argv: string[]): number {
  const args = argsOf(argv);
  const repo = args.get("repo")!;
  const slug = args.get("slug")!;
  const worktree = join(repo, "..", `${repo.split("/").pop()}-${slug}`);
  const exists = existsSync(worktree);
  let headReadable = true;
  let headMatchesBase = true;
  let statusReadable = true;
  let dirty = false;
  let branchExists = false;
  let branchMerged = false;
  if (exists) {
    const base = trySh("git", ["-C", repo, "rev-parse", "HEAD"]);
    const head = trySh("git", ["-C", worktree, "rev-parse", "HEAD"]);
    headReadable = base !== null && head !== null;
    headMatchesBase = headReadable && base === head;
    const status = trySh("git", ["-C", worktree, "status", "--porcelain"]);
    statusReadable = status !== null;
    dirty = status !== null && status.length > 0;
    branchExists = trySh("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/run/${slug}`]) !== null;
    branchMerged =
      branchExists && trySh("git", ["-C", repo, "merge-base", "--is-ancestor", `run/${slug}`, "HEAD"]) !== null;
  }
  const decision = worktreeAction({ exists, headReadable, headMatchesBase, statusReadable, dirty, branchExists, branchMerged });
  process.stderr.write(`launch: worktree ${decision.action} — ${decision.reason}\n`);
  process.stdout.write(`${decision.action}\n`);
  return decision.action === "refuse" ? 1 : 0;
}

function cmdWarm(argv: string[]): number {
  const args = argsOf(argv);
  const result = warmUp({ repo: args.get("repo")!, worktree: args.get("worktree")! });
  process.stderr.write(`${result.row}\n`);
  return result.code;
}

/** Everything the warm-up touches outside its own values, and the clock it reports in. */
export interface WarmIo {
  readdir(dir: string): string[];
  exists(path: string): boolean;
  /** A lockfile's hash, or `null` when it is absent, unreadable, or not one name. */
  lock(dir: string, lockfile: string | null): string | null;
  remove(path: string): void;
  copy(from: string, to: string): void;
  install(cmd: readonly string[], cwd: string): void;
  now(): number;
}

const realWarmIo: WarmIo = {
  // An absent directory reads as one with no lockfile: the row the `existsSync` probe printed, not a crash.
  readdir: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  exists: (path) => existsSync(path),
  lock: (dir, lockfile) => lockHash(dir, lockfile),
  remove: (path) => rmSync(path, { recursive: true, force: true }),
  copy: (from, to) => {
    // Same volume, so this is a copy-on-write clone: measured 8.1s vs 42.7s for `npm ci` (e12c556).
    trySh("cp", ["-cR", from, to]) ?? sh("cp", ["-R", from, to]);
  },
  install: (cmd, cwd) => {
    sh(cmd[0]!, [...cmd.slice(1)], cwd);
  },
  now: () => Bun.nanoseconds(),
};

/**
 * The warm-up's effects, with its IO handed in, returning the row `warm` prints instead of printing it.
 *
 * `warmPlan` decides and is cheap to test; everything that reads a directory, removes a tree or runs a
 * package manager went untested until it moved behind these parameters (D40, #90). The lockfile comes from
 * `lockfileFor` over the worktree's own listing, so the list of names has one owner.
 */
export function warmUp(
  dirs: { repo: string; worktree: string },
  io: WarmIo = realWarmIo,
): { code: number; row: string } {
  const lockfile = lockfileFor(io.readdir(dirs.worktree));
  const plan = warmPlan({
    lockfile,
    worktreeHasModules: io.exists(join(dirs.worktree, "node_modules")),
    sourceHasModules: io.exists(join(dirs.repo, "node_modules")),
    sourceLock: io.lock(dirs.repo, lockfile),
    worktreeLock: io.lock(dirs.worktree, lockfile),
  });
  if (plan.mode === "skip") return { code: 0, row: `launch: warm skipped — ${plan.reason}` };
  if (plan.mode === "refuse") return { code: 1, row: `launch: warm refused — ${plan.reason}` };
  const started = io.now();
  if (plan.mode === "clone") {
    // `cp -R src dst` copies *into* dst when dst exists, which nests a second tree inside the first.
    io.remove(join(dirs.worktree, "node_modules"));
    io.copy(join(dirs.repo, "node_modules"), join(dirs.worktree, "node_modules"));
  } else {
    io.install(INSTALL[lockfile!]!, dirs.worktree);
  }
  const seconds = (io.now() - started) / 1e9;
  return { code: 0, row: `launch: warm ${plan.mode} in ${seconds.toFixed(1)}s — ${plan.reason}` };
}

/**
 * `git`'s answer for this path, as git spelled it, or `null` when this path is not a worktree at all.
 *
 * The caller canonicalizes both sides before comparing, never the strings: `--repo` reaches here as typed, so a
 * trailing slash, a relative spelling, a `.` segment or the macOS `/tmp` → `/private/tmp` symlink all name the
 * same root (#137). A path that will not resolve must not default to a pass, so the resolution happens at the
 * comparison and a `null` there is a fatal row.
 */
function toplevelOf(dir: string): string | null {
  const top = trySh("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
  return top === null ? null : top.trim();
}

/** The one directory a path names, with symlinks and `.`/`..` segments resolved. */
function canonicalPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function cmdCheck(argv: string[]): number {
  const args = argsOf(argv);
  const repo = args.get("repo")!;
  const slug = args.get("slug") ?? "";
  const issueMode = args.get("issue") !== undefined;
  // A detached launch creates no branch, so a stale `run/<slug>` cannot collide with it: the row is asked only
  // where the answer changes a decision (#153). Not `branch`: the row below shadows that name with the current one.
  const wantsBranch = args.get("detach") === undefined;
  const rows: Row[] = [];
  const isRepo = trySh("git", ["-C", repo, "rev-parse", "--git-dir"]) !== null;
  rows.push({ ok: isRepo, fatal: true, label: "git working tree", detail: repo });
  // A subdirectory passes `rev-parse --git-dir`, so the row above cannot see it; the launch then writes its run
  // directory inside that subdirectory and boots a room there (#137). Every row below asks a question about the
  // repository as a whole — its ignored `_run/`, its base branch, its checkout — so they nest under this one
  // rather than following it with `ok` lines for a path the launch is about to refuse.
  const toplevel = isRepo ? toplevelOf(repo) : null;
  const root = toplevel === null ? null : canonicalPath(toplevel);
  const atRoot = root !== null && root === canonicalPath(repo);
  if (isRepo) {
    rows.push({
      ok: atRoot,
      fatal: true,
      label: "repository root",
      // `--show-toplevel` fails in a repository with no working tree (a bare one), so there is a root to name
      // only when git reported one.
      detail: atRoot
        ? ""
        : toplevel === null
          ? `${repo} is not the top of a working tree; pass the checkout's root`
          : `${repo} is inside ${toplevel}; pass the repository root`,
    });
  }
  if (isRepo && atRoot) {
    const ignored = trySh("git", ["-C", repo, "check-ignore", "-q", "_run/"]) !== null;
    rows.push({ ok: ignored, fatal: false, label: "_run/ gitignored", detail: ignored ? "" : "add `_run/` before a room writes there" });
    const base = trySh("git", ["-C", repo, "rev-parse", "--short", "HEAD"]) ?? "?";
    const branch = trySh("git", ["-C", repo, "rev-parse", "--abbrev-ref", "HEAD"]) ?? "?";
    rows.push({ ok: true, fatal: false, label: "base", detail: `${branch} ${base}` });
    const dirtyCount = (trySh("git", ["-C", repo, "status", "--porcelain"]) ?? "").split("\n").filter((l) => l.trim() !== "").length;
    rows.push({
      ok: dirtyCount === 0,
      fatal: false,
      label: "checkout clean",
      detail: dirtyCount === 0 ? "" : `${dirtyCount} uncommitted path(s) will not be in the worktree`,
    });
    if (slug !== "" && wantsBranch) {
      const free = trySh("git", ["-C", repo, "branch", "--list", `run/${slug}`])?.trim() === "";
      rows.push({ ok: free === true, fatal: false, label: `branch run/${slug}`, detail: free === true ? "" : "exists; the launcher will refuse or reuse its worktree" });
    }
  }
  if (issueMode) {
    const auth = trySh("gh", ["auth", "status"]) !== null;
    rows.push({ ok: auth, fatal: true, label: "gh authenticated", detail: auth ? "" : "run `gh auth login`" });
    const issue = Number(args.get("issue"));
    if (auth && Number.isFinite(issue)) {
      try {
        const body = sh("gh", ["issue", "view", String(issue), "--json", "body", "--jq", ".body"], repo);
        const blocked = blockerReason(blockersOf(repo, issue, body));
        // The override the issue command already honours has to reach the gate that runs first, or the flag is
        // dead: `check` runs on every launch, so a fatal row here refuses before `--ignore-blockers` is read.
        const ignored = args.get("ignore-blockers") !== undefined;
        rows.push({
          ok: blocked === null || ignored,
          fatal: true,
          label: `#${issue} unblocked`,
          detail: blocked === null ? "" : ignored ? `${blocked} (ignored by --ignore-blockers)` : blocked,
        });
      } catch (e) {
        rows.push({ ok: false, fatal: true, label: `#${issue} unblocked`, detail: (e as Error).message });
      }
    }
  }
  for (const row of rows) {
    process.stderr.write(`launch: ${row.ok ? "ok  " : row.fatal ? "FAIL" : "warn"} ${row.label}${row.detail === "" ? "" : ` — ${row.detail}`}\n`);
  }
  return rows.some((r) => !r.ok && r.fatal) ? 1 : 0;
}

/**
 * Native GitHub dependencies of an issue: the ones that must close first. Empty when none.
 *
 * Throws rather than returning empty on a failed read: "no blockers" and "could not ask" must not
 * look the same, or the gate that exists to stop a blocked ticket lets it through when the API blips.
 */
function repoSlug(repo: string): string {
  return sh("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], repo);
}

function issueState(repo: string, issue: number): string {
  return sh("gh", ["api", `repos/${repoSlug(repo)}/issues/${issue}`, "--jq", ".state"]).trim();
}

/**
 * Every reason this ticket must wait: GitHub's native links, plus the ones its body states in prose.
 *
 * Both are read because either can be missing. #54 has both; a ticket that only says "must not merge
 * before #64" is the one a native-only gate waves through (5ae0c30).
 */
function blockersOf(repo: string, issue: number, body: string): Array<{ number: number; state: string }> {
  const merged = new Map<number, string>();
  for (const b of blockedBy(repo, issue)) merged.set(b.number, b.state);
  for (const n of dependencyReferences(body)) {
    if (n === issue || merged.has(n)) continue;
    merged.set(n, issueState(repo, n));
  }
  return [...merged].map(([number, state]) => ({ number, state }));
}

function blockedBy(repo: string, issue: number): Array<{ number: number; state: string }> {
  const slug = repoSlug(repo);
  const raw = trySh("gh", ["api", `repos/${slug}/issues/${issue}/dependencies/blocked_by`]);
  if (raw === null) throw new Error(`could not read the dependencies of #${issue}`);
  if (raw.trim() === "") return [];
  const parsed = JSON.parse(raw) as Array<{ number?: unknown; state?: unknown }>;
  return parsed
    .filter((i) => typeof i.number === "number" && typeof i.state === "string")
    .map((i) => ({ number: i.number as number, state: i.state as string }));
}

function cmdIssue(argv: string[]): number {
  const args = argsOf(argv);
  const repo = args.get("repo")!;
  const issue = args.get("issue")!;
  const out = args.get("out")!;
  const requested = args.get("template");
  const json = JSON.parse(sh("gh", ["issue", "view", issue, "--json", "number,title,state,labels,body"], repo)) as {
    number: number;
    title: string;
    state: string;
    labels: Array<{ name: string }>;
    body: string;
  };
  const labels = json.labels.map((l) => l.name);
  const found = eligibility(labels);
  process.stderr.write(`launch: #${json.number} ${json.state.toLowerCase()} [${labels.join(",")}] ${json.title}\n`);
  if (!found.ok && args.get("any-state") === undefined) {
    process.stderr.write(
      `launch: refusing — #${json.number} is ${found.state}, not ready-for-agent. Re-run with --any-state to override.\n`,
    );
    return 1;
  }
  // A ticket can be triaged and still be unsafe to dispatch: its own body asks for another ticket
  // first, and GitHub records that as a native dependency (2957787).
  let blocked: string | null;
  try {
    blocked = blockerReason(blockersOf(repo, json.number, json.body));
  } catch (e) {
    process.stderr.write(`launch: refusing — ${(e as Error).message}; dispatch needs to know its blockers\n`);
    return 1;
  }
  if (blocked !== null && args.get("ignore-blockers") === undefined) {
    process.stderr.write(`launch: refusing — #${json.number} is ${blocked}. Re-run with --ignore-blockers to override.\n`);
    return 1;
  }
  const asked = askedFrom({ ...json, labels });
  // The template is a consequence of the ticket, not a question for a human: the body says whether the room
  // will check records. `run.yaml` records the choice, because the resolved config deliberately drops it.
  const template = requested ?? templatePath(pickTemplate(json.body));
  if (asked.source === "body") {
    process.stderr.write("launch: no acceptance-criteria heading in the body; the whole body is the bar\n");
  }
  const block = (label: string, text: string): string =>
    `${label}: |\n` +
    text
      .split("\n")
      .map((l) => `  ${l}`)
      .join("\n") +
    "\n";
  mkdirSync(out.slice(0, out.lastIndexOf("/")), { recursive: true });
  writeFileSync(
    out,
    `${TEMPLATE_KEY}${template}\n` +
      block("task", asked.task) +
      block("definition_of_done", asked.definitionOfDone) +
      `# Generated from #${json.number}: the whole body, and the bar taken from its ${asked.source === "criteria" ? "acceptance criteria" : "body"}.\n` +
      `# Nothing here needs editing. Delete this file to regenerate it from the ticket.\n`,
  );
  process.stderr.write(`launch: wrote the ask at ${out} (whole body; bar from its ${asked.source})\n`);
  return 0;
}

/**
 * The claims preflight, run inside the worktree. Records resolve against the working directory
 * (`claim-check`'s `root = process.cwd()`), so this must not run in the main checkout: that one may be dirty
 * and the room would then disagree for reasons the room never sees.
 */
/**
 * The launcher's answer to a refused claims preflight, as one word on stdout: `prep` (and the room that does
 * it), `resolver`, or `stop`. The decision is here, where a test holds it; the script only obeys (#70).
 */
function cmdPrep(argv: string[]): number {
  const args = argsOf(argv);
  const decision = prepFirst({
    refused: args.get("refused") === "1",
    prepRan: args.get("prep-ran") === "1",
    templateRequested: args.get("template-requested") !== undefined,
  });
  process.stdout.write(decision === "prep" ? PREP_TEMPLATE : decision);
  return 0;
}

function cmdClaims(argv: string[]): number {  const args = argsOf(argv);
  const repo = args.get("repo")!;
  const issue = args.get("issue")!;
  const worktree = args.get("worktree")!;
  const skipped = args.get("no-claims") !== undefined;

  if (!skipped) {
    const body = sh("gh", ["issue", "view", issue, "--json", "body", "--jq", ".body"], repo);
    const proseDiagnostics = checkMeasurements(body);
    if (proseDiagnostics.length > 0) {
      for (const line of formatMeasurementRefusal(proseDiagnostics)) process.stderr.write(`${line}\n`);
      return 3;
    }
    const cc = resolveClaimCheck(process.env);
    if (cc === null) {
      // 2, not 1: a missing tool is not a ticket a room can repair, and the launcher must not spend a prep
      // room on it (#70). 1 stays "the ticket's own records disagree".
      process.stderr.write("launch: FAIL claims binary — claim-check is not on PATH and $AH_CLAIM_CHECK is unset\n");
      return 2;
    }
    const hasBlock = /```claims\n/.test(body);
    let beforeExit: number | null = null;
    let unverified: number | null = null;
    if (hasBlock) {
      const slug = repoSlug(repo);
      try {
        execFileSync(cc, ["run", "--phase", "before", "--from-issue", issue, "--repo", slug], { cwd: worktree, stdio: "pipe" });
        beforeExit = 0;
      } catch (e) {
        beforeExit = (e as { status?: number }).status ?? 1;
        process.stderr.write(`launch: claims run disagreed — ${cc} run --phase before --from-issue ${issue} --repo ${slug}\n`);
      }
      try {
        const out = execFileSync(cc, ["lint", "--json", "--from-issue", issue, "--repo", slug], { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        unverified = (JSON.parse(out) as { unverified?: number }).unverified ?? null;
      } catch {
        unverified = null;
      }
    }
    const rows = claimsRows({ hasBlock, beforeExit, unverified });
    for (const row of rows) {
      process.stderr.write(`launch: ${row.ok ? "ok  " : row.fatal ? "FAIL" : "warn"} ${row.label}${row.detail === "" ? "" : ` — ${row.detail}`}\n`);
    }
    return claimsRefused(rows) ? 1 : 0;
  }

  for (const row of claimsRows({ hasBlock: false, beforeExit: null, unverified: null, skipped: true })) {
    process.stderr.write(`launch: ok   ${row.label} — ${row.detail}\n`);
  }
  return 0;
}

if (import.meta.path === Bun.main) {
  const [command, ...rest] = process.argv.slice(2);
  const exit =
    command === "worktree"
      ? cmdWorktree(rest)
      : command === "warm"
        ? cmdWarm(rest)
        : command === "check"
          ? cmdCheck(rest)
          : command === "issue"
            ? cmdIssue(rest)
            : command === "claims"
              ? cmdClaims(rest)
              : command === "prep"
                ? cmdPrep(rest)
                : (process.stderr.write("usage: bun src/launch.ts <worktree|warm|check|issue|claims|prep> --repo …\n"), 2);
  process.exit(exit);
}
