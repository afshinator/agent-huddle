/**
 * The launch as a value: an ordered list of steps, and the executor that performs them.
 *
 * `rooms/launch.sh` used to hold this sequence — it read the `template:` line back out of the YAML the
 * `issue` command had just written, decoded the claims preflight's exit code with a comment as its only
 * spec, carried "a prep pass already ran" in the environment across a self-exec, and removed a refused
 * launch's collateral in a block no test executed (#78). The decisions were in `src/launch.ts` and tested;
 * the order they run in was not.
 *
 * Two calls, because the tail cannot be known before the gate runs: `planLaunch(launch, null)` is
 * everything up to the claims preflight, and the second call is the tail that exit code chooses. A single
 * plan that guessed both outcomes would be fiction.
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  liveRoom,
  movedReport,
  PREP_TEMPLATE,
  prepFirst,
  readRoomState,
  TEMPLATE_KEY,
  templateFromRunFile,
  templateLeads,
  templatePath,
  type WorktreeAction,
} from "./launch";
import { defaultRequested, nextRunName } from "./run-slug";
import { errorMessage } from "./errors";

// ---------------------------------------------------------------- the launch

export interface LaunchFlags {
  repo: string;
  issue: string | null;
  /** `--slug`: the name a human asked for, before the ordinal is added. */
  requested: string | null;
  /** `--template`, as a template *name*: a human's answer to "which room". */
  template: string | null;
  /** `--run`: an ask file a human wrote, instead of the one the ticket would generate. */
  runFile: string | null;
  branch: boolean;
  dryRun: boolean;
  checkOnly: boolean;
  warm: boolean;
  noClaims: boolean;
  anyState: boolean;
  ignoreBlockers: boolean;
  /** `--prep-ran`: this invocation is the second half of a launch whose prep pass is spent. */
  prepRan: boolean;
  /** `--reuse-live`: launch into a run directory whose room has not finished, on purpose. */
  reuseLive: boolean;
}

export interface Launch {
  flags: LaunchFlags;
  /** The run directory's name, ordinal included. */
  slug: string;
  runFile: string;
  runDir: string;
  worktree: string;
  /** The resolved template path: `""` until the ask names one. */
  template: string;
  /** The template's directory name, which is what the `template=` row prints. */
  name: string;
}

export interface LaunchFacts {
  worktreeAction: WorktreeAction;
  /** `0` green, `1` records disagree, `2` claim-check could not run, `3` ticket prose has a blocking measurement. */
  claimsStatus: number;
  /** This launch created the worktree, so `run/<slug>` is its own to delete. */
  created: boolean;
  /** This launch created the run directory; a directory that pre-existed is unowned. */
  runDirCreated: boolean;
  /** This launch created the `run/<slug>` branch; a pre-existing branch is unowned. */
  branchCreated: boolean;
  /** `--branch`, now the default: the worktree is on `run/<slug>` unless `--detach` asks for a throwaway one. */
  branch: boolean;
  prepRan: boolean;
  templateRequested: boolean;
  /** The resolved config `room-run.ts prepare` wrote. */
  config: string;
  /** How the worktree's `node_modules` arrived, from the warm step's own row: the summary says which (#130). */
  warm: "clone" | "install";
}

export type Step =
  | { kind: "room" }
  | { kind: "check" }
  | { kind: "ask" }
  | { kind: "prepare" }
  | { kind: "worktree" }
  | { kind: "claims" }
  | { kind: "warm" }
  | { kind: "summary" }
  | { kind: "dryRun" }
  | { kind: "boot" }
  | { kind: "cleanup"; branch: string | null; worktree: boolean; runDir: boolean }
  | { kind: "hardStop" }
  | { kind: "proseStop" }
  | { kind: "stop" }
  | { kind: "dryRunPrep"; template: string }
  | { kind: "prep"; args: string[] }
  | { kind: "reAsk"; args: string[] };

const carried = (flags: LaunchFlags): string[] => [
  ...(flags.anyState ? ["--any-state"] : []),
  ...(flags.ignoreBlockers ? ["--ignore-blockers"] : []),
];

/**
 * The steps for a launch.
 *
 * `facts === null` is everything up to the claims preflight. With the facts, the tail is the one the
 * observed exit code chooses: the success chain, or cleanup followed by the decision `prepFirst` makes.
 *
 * `prep` and `reAsk` name a nested invocation of this same entry point rather than inlining the work: a
 * prep room is an ordinary room run, with its own run directory, and the re-ask must re-pick the template
 * from the repaired ticket body. The plan names them; the executor runs them.
 */
export function planLaunch(launch: Launch, facts: LaunchFacts | null): Step[] {
  if (facts === null) {
    return [
      // First, because `ask` creates the directory and `prepare` rewrites the config inside it: a room that
      // has not finished owns that directory, and nothing is written into it before the verdict (#80).
      ...(launch.flags.reuseLive ? [] : [{ kind: "room" } as Step]),
      { kind: "check" },
      { kind: "ask" },
      { kind: "prepare" },
      { kind: "worktree" },
      ...(launch.flags.issue === null ? [] : [{ kind: "claims" } as Step]),
    ];
  }
  // A refused worktree removed nothing and said why; the launch ends where it stands.
  if (facts.worktreeAction === "refuse") return [];
  // A launch with no ticket runs no preflight, so there is no verdict to read: `claimsStatus` is unset on that
  // path. Reading the absence as a refusal killed every `--template` launch without `--issue` at the worktree
  // step, reporting a claim-check that had never been run (#102).
  if (launch.flags.issue === null || facts.claimsStatus === 0) {
    return [
      ...(launch.flags.warm ? [{ kind: "warm" } as Step] : []),
      { kind: "summary" },
      { kind: "dryRun" },
      ...(launch.flags.dryRun ? [] : [{ kind: "boot" } as Step]),
    ];
  }
  // A refused launch must not leave what it just created (#208). Ownership is per launch: a pre-existing
  // run directory, a reused worktree, or a branch this launch did not create is kept and named for the operator.
  const chain: Step[] = [
    {
      kind: "cleanup",
      branch: facts.branchCreated && facts.branch ? `run/${launch.slug}` : null,
      worktree: facts.created,
      runDir: facts.runDirCreated,
    },
  ];
  // The prose policy is checked before claim-check; never send a prose violation through the repair room.
  if (facts.claimsStatus === 3) return [...chain, { kind: "proseStop" }];
  // 2 is the preflight's own exit for a missing tool: no room repairs that, so the launch stops here.
  if (facts.claimsStatus !== 1) return [...chain, { kind: "hardStop" }];

  const decision = prepFirst({
    refused: true,
    prepRan: facts.prepRan,
    templateRequested: facts.templateRequested,
  });
  if (decision === "stop") return [...chain, { kind: "stop" }];
  // `prepFirst` answers with the decision; the room that decision names is `PREP_TEMPLATE` (the shell asked
  // `cmdPrep` the same question, which did this mapping).
  const chosen = decision === "prep" ? PREP_TEMPLATE : decision;
  if (launch.flags.dryRun) return [...chain, { kind: "dryRunPrep", template: chosen }];

  const repo = launch.flags.repo;
  const issue = launch.flags.issue ?? "";
  return [
    ...chain,
    {
      // Its own run name: the resolver's `ticket-<n>` directory was just removed, and handing prep that
      // name would put both phases in one directory (a run name that exists is reused). `--detach` is what
      // the prep room is for: it repairs a ticket, and a branch of its own would be work nobody merges (#153).
      kind: "prep",
      args: [
        "--repo", repo, "--issue", issue, "--template", chosen, "--no-claims", "--prep-ran", "--detach",
        "--slug", `ticket-${issue}-prep`, ...carried(launch.flags),
      ],
    },
    {
      // Ask the original question again: the ticket body changed, so the template is picked from the new
      // one. Where the fix lands is the human's answer, so it survives the re-ask, in both directions.
      kind: "reAsk",
      args: [
        "--repo", repo, "--issue", issue, ...carried(launch.flags),
        ...(launch.flags.warm ? [] : ["--no-warm"]),
        ...(launch.flags.branch ? [] : ["--detach"]),
        "--prep-ran",
      ],
    },
  ];
}

/** The launch's paths, from the flags. Async only because the run name is: nothing is created here. */
export async function launchOf(flags: LaunchFlags): Promise<Launch> {
  const repo = resolve(flags.repo);
  const requested =
    flags.requested !== null && flags.requested !== ""
      ? flags.requested
      : defaultRequested(flags.issue === null ? undefined : Number(flags.issue), new Date());
  const slug = await nextRunName(join(repo, "_run"), requested);
  const template = flags.template === null ? "" : templatePath(flags.template);
  return {
    flags: { ...flags, repo },
    slug,
    runFile: flags.runFile ?? join(repo, "_run", slug, "run.yaml"),
    runDir: join(repo, "_run", slug),
    worktree: join(dirname(repo), `${basename(repo)}-${slug}`),
    template,
    name: template === "" ? "" : basename(dirname(template)),
  };
}

// ---------------------------------------------------------------- the executor

export interface ExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** Every effect outside this file is one of these three, so a test can hold the whole sequence. */
export type Exec = (cmd: string, args: string[], cwd: string) => ExecResult;

export interface LaunchDeps {
  exec: Exec;
  /**
   * A nested launcher whose room the human has to type into (#152): it inherits this terminal, where `exec` pipes.
   * Measured: the re-ask spawned with `stdin: "ignore"`, so the room it booted read `/dev/null`, opened no usable
   * strip, and every line typed into that pane ran in the shell it was launched from.
   */
  execLive?: Exec;
  /** The room itself: it inherits stdio, and the launcher exits with its status. */
  boot: (config: string, worktree: string) => number;
  /** Every line this launcher prints, on stderr in production. */
  write: (line: string) => void;
}

const SELF = join(import.meta.dir, "launch-plan.ts");
const LAUNCH = join(import.meta.dir, "launch.ts");
const ROOM_RUN = join(import.meta.dir, "room-run.ts");
const INDEX = join(import.meta.dir, "index.ts");

const defaultExec: Exec = (cmd, args, cwd) => {
  try {
    const p = Bun.spawnSync({ cmd: [cmd, ...args], cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { status: p.exitCode ?? 1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  } catch (error: unknown) {
    // A spawn whose `cwd` is gone throws before the binary is looked for, and names the child rather than the
    // directory — `ENOENT … posix_spawn 'git'` for a worktree that was removed (#146). A failed result keeps every
    // caller's own error path in charge: the launcher prints a row instead of a stack trace.
    return { status: 127, stdout: "", stderr: errorMessage(error) };
  }
};

const defaultExecLive: Exec = (cmd, args, cwd) => {
  try {
    const p = Bun.spawnSync({ cmd: [cmd, ...args], cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    return { status: p.exitCode ?? 1, stdout: "", stderr: "" };
  } catch (error: unknown) {
    return { status: 127, stdout: "", stderr: errorMessage(error) };
  }
};

export const defaultDeps = (): LaunchDeps => ({
  exec: defaultExec,
  execLive: defaultExecLive,
  boot: (config, worktree) => {
    const env = { ...process.env, HERDR_ENV: process.env.HERDR_ENV ?? "1" };
    if (env.HERDR_ENV === "1" && Bun.which("herdr") === null) {
      process.stderr.write("launch: herdr not on PATH; running headless\n");
      env.HERDR_ENV = "0";
    }
    const p = Bun.spawnSync({ cmd: ["bun", INDEX, config], cwd: worktree, env, stdio: ["inherit", "inherit", "inherit"] });
    return p.exitCode ?? 1;
  },
  write: (line) => process.stderr.write(`${line}\n`),
});

/** The launcher's line when a room moved its worktree's HEAD while it ran (#121). */
export function reportMoved(worktree: string, base: string, deps: LaunchDeps): void {
  if (base === "") return;
  const git = (args: string[]): string => {
    const result = deps.exec("git", ["-C", worktree, ...args], worktree);
    return result.status === 0 ? result.stdout.trim() : "";
  };
  const head = git(["rev-parse", "HEAD"]);
  // Nothing to compare. The human removes the worktree while the room is still exiting — a supported sequence, since
  // the room's own instructions tell them to merge the branch and remove it — so a directory that is gone is a row
  // rather than a crash or silence (#146). A worktree that exists and answers nothing stays quiet, as it did.
  if (head === "") {
    if (!existsSync(worktree)) deps.write(`launch: could not check the worktree — ${worktree} is gone`);
    return;
  }
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const counted = git(["rev-list", "--count", `${base}..${head}`]);
  const parsed = Number.parseInt(counted, 10);
  const line = movedReport({ base, head, branch, count: Number.isNaN(parsed) ? null : parsed });
  if (line === null) return;
  // A clean worktree whose HEAD is already on the repository's default branch has landed its work (#169):
  // a dev room that merged and deleted its run branch leaves the linked worktree detached there. That
  // is not a warning; an unmerged or dirty moved worktree still gets the line.
  const defaultRef =
    git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]) ||
    (git(["rev-parse", "--verify", "--quiet", "refs/heads/main"]) !== "" ? "refs/heads/main" : "refs/heads/master");
  const status = deps.exec("git", ["-C", worktree, "status", "--porcelain"], worktree);
  const clean = status.status === 0 && status.stdout.trim() === "";
  const reachable =
    defaultRef !== "" &&
    deps.exec("git", ["-C", worktree, "merge-base", "--is-ancestor", head, defaultRef], worktree).status === 0;
  if (clean && reachable) return;
  deps.write(line);
}

/** Perform a plan. Returns the exit status the launcher exits with. */
export function performLaunch(launch: Launch, deps: LaunchDeps): number {
  const runDirExisted = existsSync(launch.runDir);
  const facts: Partial<LaunchFacts> = {
    prepRan: launch.flags.prepRan,
    branch: launch.flags.branch,
    templateRequested: launch.flags.template !== null,
    runDirCreated: !runDirExisted,
    branchCreated: false,
  };

  /**
   * Relay a step's output, but only what a human can act on (#130).
   *
   * A step that passed has nothing to say: its own `launch: ok` row and git's `Preparing worktree` are a script's
   * audit trail, and the summary line names what exists. A failure keeps every line it printed, and a warn keeps its
   * row even on exit 0 — that is the one shape of success that changes what the human should do next.
   */
  const forward = (result: ExecResult): void => {
    for (const line of `${result.stderr}${result.stdout}`.split("\n").filter((l) => l !== "")) {
      if (result.status === 0 && !/^launch: (warn|FAIL)/.test(line)) continue;
      deps.write(line);
    }
  };

  /** Everything a step printed: for the steps whose output is the report (`--check`, a repair room). */
  const forwardAll = (result: ExecResult): void => {
    for (const line of `${result.stderr}${result.stdout}`.split("\n").filter((l) => l !== "")) deps.write(line);
  };

  const perform = (step: Step): number | null => {
    switch (step.kind) {
      case "room": {
        const reading = readRoomState(launch.runDir);
        const verdict =
          reading.kind === "absent"
            ? { live: false, detail: "" }
            : reading.kind === "invalid"
              ? { live: true, detail: reading.problem, damaged: true }
              : liveRoom(reading.state);
        if (!verdict.live) return null;
        const why = verdict.damaged
          ? `has damaged or invalid state.json (${verdict.detail})`
          : `belongs to a room that has not finished (${verdict.detail})`;
        deps.write(`launch: refused — ${launch.runDir} ${why}; pass --reuse-live to launch into it anyway`);
        return 1;
      }
      case "check": {
        const args = ["check", "--repo", launch.flags.repo, "--slug", launch.slug];
        if (launch.flags.issue !== null) args.push("--issue", launch.flags.issue);
        if (launch.flags.ignoreBlockers) args.push("--ignore-blockers");
        // The check prints a `run/<slug> is free` row; a detached launch never asks for that branch.
        if (!launch.flags.branch) args.push("--detach");
        const result = deps.exec("bun", [LAUNCH, ...args], launch.flags.repo);
        // `--check` exists to answer "would this launch work", so its rows are the report; a launch keeps them
        // only where they can change a decision (#130).
        if (launch.flags.checkOnly) forwardAll(result);
        else forward(result);
        if (result.status !== 0) {
          deps.write("launch: stopping before anything was created");
          return 1;
        }
        if (launch.flags.checkOnly) {
          deps.write("launch: check only, nothing created");
          return 0;
        }
        return null;
      }
      case "ask": {
        if (launch.flags.issue !== null && launch.flags.runFile === null) {
          if (existsSync(launch.runFile)) {
            // An edited ask is the human's wording; regenerating it would silently drop the constraints.
            deps.write(
              `launch: reusing the ask at ${launch.runFile} — delete it to regenerate it from #${launch.flags.issue}`,
            );
          } else {
            const args = ["issue", "--repo", launch.flags.repo, "--issue", launch.flags.issue, "--out", launch.runFile];
            if (launch.template !== "") args.push("--template", launch.template);
            if (launch.flags.anyState) args.push("--any-state");
            if (launch.flags.ignoreBlockers) args.push("--ignore-blockers");
            const result = deps.exec("bun", [LAUNCH, ...args], launch.flags.repo);
            forward(result);
            if (result.status !== 0) return 1;
          }
          // The template is a consequence of the ticket, so the ask is the only record of which one it
          // was: the resolved config drops the reference so a past run cannot change its mind.
          const recorded = templateFromRunFile(readFileSync(launch.runFile, "utf8"));
          if (recorded !== null) {
            launch.template = recorded;
            launch.name = basename(dirname(recorded));
          }
        } else if (launch.flags.runFile === null) {
          mkdirSync(launch.runDir, { recursive: true });
          if (!existsSync(launch.runFile)) {
            // A room nobody leads has no ask to write: it opens idle and the human's first line is the task, so a
            // skeleton carrying `task:` would be an ask the config refuses (D48). The run file then records only
            // which template was chosen, and boot follows.
            if (!templateLeads(launch.template)) {
              writeFileSync(launch.runFile, `${TEMPLATE_KEY}${launch.template}\n`);
              return null;
            }
            writeFileSync(launch.runFile, skeleton(launch.template));
            deps.write(`launch: wrote a skeleton ask at ${launch.runFile} — edit it, then run this again`);
            return 1;
          }
        }
        return null;
      }
      case "prepare": {
        const result = deps.exec("bun", [ROOM_RUN, "prepare", launch.runFile, "--out", launch.runDir], launch.flags.repo);
        // The config path is this step's answer, not a row: the shell captured it, so printing it would add
        // a line the launcher never printed.
        for (const line of result.stderr.split("\n").filter((l) => l !== "")) deps.write(line);
        const config = result.stdout.trim();
        if (result.status !== 0 || !existsSync(config)) {
          deps.write("launch: prepare did not produce a resolved config");
          return 1;
        }
        facts.config = config;
        return null;
      }
      case "worktree": {
        const result = deps.exec("bun", [LAUNCH, "worktree", "--repo", launch.flags.repo, "--slug", launch.slug], launch.flags.repo);
        // The action is the answer; its reason is a row on stderr, kept when the step refused (#130).
        forward(result);
        if (result.status !== 0) return result.status;
        const action = result.stdout.trim() as WorktreeAction;
        if (action !== "create" && action !== "reuse" && action !== "replace" && action !== "refuse") {
          deps.write(`launch: worktree action '${action}' is not something this script does`);
          return 1;
        }
        facts.worktreeAction = action;
        if (action === "refuse") return 1;
        if (action === "replace") {
          // The old worktree is behind, clean and its branch is merged: it is this run's to redo.
          const removed = deps.exec("git", ["-C", launch.flags.repo, "worktree", "remove", "--force", launch.worktree], launch.flags.repo);
          forward(removed);
          if (removed.status !== 0) return removed.status;
          deps.exec("git", ["-C", launch.flags.repo, "worktree", "prune"], launch.flags.repo);
          const has = deps.exec("git", ["-C", launch.flags.repo, "branch", "--list", `run/${launch.slug}`], launch.flags.repo);
          if (has.status !== 0) {
            forward(has);
            return has.status;
          }
          if (has.stdout.trim() !== "") {
            const deleted = deps.exec("git", ["-C", launch.flags.repo, "branch", "-D", `run/${launch.slug}`], launch.flags.repo);
            forward(deleted);
            if (deleted.status !== 0) return deleted.status;
          }
          const failed = addWorktree();
          if (failed !== null) return failed;
          facts.created = true;
          facts.branchCreated = launch.flags.branch;
        } else if (action === "create") {
          if (launch.flags.branch) {
            const has = deps.exec("git", ["-C", launch.flags.repo, "branch", "--list", `run/${launch.slug}`], launch.flags.repo);
            if (has.status !== 0) {
              forward(has);
              return has.status;
            }
            if (has.stdout.trim() !== "") {
              deps.write(
                `launch: FAIL branch run/${launch.slug} already exists — remove it or use a new --slug`,
              );
              return 1;
            }
          }
          const failed = addWorktree();
          if (failed !== null) return failed;
          facts.created = true;
          facts.branchCreated = launch.flags.branch;
        }
        return null;
      }
      case "claims": {
        const args = ["claims", "--repo", launch.flags.repo, "--issue", launch.flags.issue ?? "", "--worktree", launch.worktree];
        if (launch.flags.noClaims) args.push("--no-claims");
        const result = deps.exec("bun", [LAUNCH, ...args], launch.flags.repo);
        forward(result);
        facts.claimsStatus = result.status;
        return null;
      }
      case "cleanup": {
        const removed: string[] = [];
        const kept: string[] = [];
        if (step.worktree) {
          forward(deps.exec("git", ["-C", launch.flags.repo, "worktree", "remove", "--force", launch.worktree], launch.flags.repo));
          forward(deps.exec("git", ["-C", launch.flags.repo, "worktree", "prune"], launch.flags.repo));
          removed.push(launch.worktree);
        } else {
          kept.push(launch.worktree);
        }
        if (step.runDir) {
          rmSync(launch.runDir, { recursive: true, force: true });
          removed.push(launch.runDir);
        } else {
          kept.push(launch.runDir);
        }
        // The worktree is gone but its branch is not: `worktree add -b` created it, and a branch left behind
        // makes the next attempt of the same slug die at `add -b`. Only a branch this launch created is
        // removed, which is what `step.branch` is null for.
        if (step.branch !== null) {
          forward(deps.exec("git", ["-C", launch.flags.repo, "branch", "-D", step.branch], launch.flags.repo));
          removed.push(step.branch);
        } else if (launch.flags.branch) {
          const existing = deps.exec("git", ["-C", launch.flags.repo, "branch", "--list", `run/${launch.slug}`], launch.flags.repo);
          if (existing.status === 0 && existing.stdout.trim() !== "") kept.push(`run/${launch.slug}`);
        }
        if (removed.length > 0) deps.write(`launch: preflight refused — removing ${removed.join(" and ")}`);
        if (kept.length > 0) {
          deps.write(`launch: kept ${kept.join(" and ")} — not created by this launch; remove manually after verifying (see RUNBOOK §5)`);
        }
        return null;
      }
      case "hardStop": {
        deps.write("launch: stopping — the claims preflight could not run; install claim-check or pass --no-claims");
        return 1;
      }
      case "proseStop": {
        deps.write("launch: stopping — revise the reported measurement prose, then rerun the draft check; no issue was edited");
        return 1;
      }
      case "stop": {
        deps.write("launch: stopping — the claims gate refused and prep cannot help here");
        return 1;
      }
      case "dryRunPrep": {
        deps.write(`launch: dry run — would boot ${step.template} first, then re-run this launch`);
        return 0;
      }
      case "prep": {
        const result = (deps.execLive ?? deps.exec)("bun", [SELF, ...step.args], launch.flags.repo);
        // A repair room's transcript is its report: nothing there is the launcher auditing itself (#130).
        forwardAll(result);
        return result.status === 0 ? null : result.status;
      }
      case "reAsk": {
        // The second half of the launch replaces this process in production: its status is ours, and its stdin is
        // this terminal's, because the room it boots is the one the human types into (#152).
        const result = (deps.execLive ?? deps.exec)("bun", [SELF, ...step.args], launch.flags.repo);
        forwardAll(result);
        return result.status;
      }
      case "warm": {
        const result = deps.exec("bun", [LAUNCH, "warm", "--repo", launch.flags.repo, "--worktree", launch.worktree], launch.flags.repo);
        // The row is a timing nobody reads twice; the decision inside it is what the human needs, and it goes in
        // the summary line instead (#130).
        if (result.status === 0) {
          const decision = /warm (clone|install)/.exec(`${result.stderr}${result.stdout}`);
          if (decision !== null) facts.warm = decision[1] as "clone" | "install";
        } else {
          forwardAll(result);
        }
        return result.status === 0 ? null : result.status;
      }
      case "summary": {
        deps.write(
          `launch: template=${launch.name} run=${launch.runDir} worktree=${launch.worktree} branch=${
            launch.flags.branch ? `run/${launch.slug}` : "detached"
          }${facts.warm === undefined ? "" : ` deps=${facts.warm}`}`,
        );
        return null;
      }
      case "dryRun": {
        if (launch.flags.dryRun) {
          deps.write(`launch: dry run, not booting. Resolved config: ${facts.config ?? ""}`);
          return 0;
        }
        return null;
      }
      case "boot": {
        if (facts.config === undefined) {
          deps.write("launch: no resolved config to boot");
          return 1;
        }
        // The base the room starts on, read here rather than at the worktree step so a prep pass's
        // commits are not counted as the room's (#121).
        const base = deps.exec("git", ["-C", launch.worktree, "rev-parse", "HEAD"], launch.worktree);
        const status = deps.boot(facts.config, launch.worktree);
        reportMoved(launch.worktree, base.stdout.trim(), deps);
        return status;
      }
    }
  };

  const addWorktree = (): number | null => {
    const args = launch.flags.branch
      ? ["-C", launch.flags.repo, "worktree", "add", "-b", `run/${launch.slug}`, launch.worktree]
      : // No branch: this run produces nothing to check in, so nothing should be mergeable.
        ["-C", launch.flags.repo, "worktree", "add", "--detach", launch.worktree];
    const result = deps.exec("git", args, launch.flags.repo);
    forward(result);
    return result.status === 0 ? null : result.status;
  };

  // The repo path is the one argument that is typed by hand and points outside this checkout, and every step runs a
  // child with it as the working directory: a spawn whose `cwd` is missing fails as `ENOENT: posix_spawn 'bun'`, a
  // trace naming our own internals instead of the path. Refuse before anything is spawned (#132).
  const repoFault = repoProblem(launch.flags.repo);
  if (repoFault !== null) {
    deps.write(`launch: FAIL git working tree — ${launch.flags.repo}: ${repoFault}`);
    deps.write("launch: stopping before anything was created");
    return 1;
  }

  for (const step of planLaunch(launch, null)) {
    const stopped = perform(step);
    if (stopped !== null) return stopped;
  }
  for (const step of planLaunch(launch, facts as LaunchFacts)) {
    const stopped = perform(step);
    if (stopped !== null) return stopped;
  }
  return 0;
}

/**
 * Why a `--repo` path cannot hold a room, or null when it can.
 *
 * Not a git question and not `cmdCheck`'s: it is answered before the first child is spawned, because a missing
 * working directory prevents the spawn itself and no row can be printed from inside it (#132).
 */
export function repoProblem(repo: string): string | null {
  try {
    if (!statSync(repo).isDirectory()) return "is not a directory";
    // A directory that exists and cannot be entered fails a spawn just as hard as a missing one (EACCES rather
    // than ENOENT), so the question is about using it, not about finding it.
    accessSync(repo, constants.X_OK | constants.R_OK);
    return null;
  } catch (error: unknown) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") return "does not exist";
    if (code === "ENOTDIR") return "is not a directory";
    return "cannot be used as a working directory";
  }
}

const skeleton = (template: string): string =>
  `template: ${template}\n` +
  "task: |\n" +
  "  Describe the ask for this run.\n" +
  "definition_of_done: |\n" +
  "  Describe what makes it done.\n";

// ---------------------------------------------------------------- the flags

export class FlagError extends Error {}

/** `--help` is not a bad flag: it prints the usage block and exits 2, as the shell's `usage` did. */
export class HelpRequested extends Error {}

/** Parse the launcher's own flags. `--help` and an unknown flag are held apart from a missing value. */
export function parseLaunchFlags(argv: string[]): LaunchFlags {
  const flags: LaunchFlags = {
    repo: process.cwd(),
    issue: null,
    requested: null,
    template: null,
    runFile: null,
    branch: true,
    dryRun: false,
    checkOnly: false,
    warm: true,
    noClaims: false,
    anyState: false,
    ignoreBlockers: false,
    prepRan: false,
    reuseLive: false,
  };
  const value = (i: number): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new FlagError(`launch: ${argv[i]} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    switch (argv[i]) {
      case "--template": flags.template = value(i); i += 1; break;
      case "--repo": flags.repo = value(i); i += 1; break;
      case "--slug": flags.requested = value(i); i += 1; break;
      case "--run": flags.runFile = value(i); i += 1; break;
      case "--issue": flags.issue = value(i); i += 1; break;
      case "--any-state": flags.anyState = true; break;
      case "--ignore-blockers": flags.ignoreBlockers = true; break;
      case "--no-claims": flags.noClaims = true; break;
      case "--detach": flags.branch = false; break;
      // Kept and a no-op: every RUNBOOK line, README example and script already writes it, and the branch is now
      // what happens without a flag.
      case "--branch": flags.branch = true; break;
      case "--dry-run": flags.dryRun = true; break;
      case "--check": flags.checkOnly = true; break;
      case "--no-warm": flags.warm = false; break;
      case "--prep-ran": flags.prepRan = true; break;
      case "--reuse-live": flags.reuseLive = true; break;
      case "-h":
      case "--help": throw new HelpRequested();
      default: throw new FlagError(`launch: unknown argument ${argv[i]}`);
    }
  }
  return flags;
}

const USAGE = `launch: --repo <path> [--issue <n> | --run <run.yaml>] [--template <name>] [--slug <slug>]
                [--detach] [--check] [--dry-run] [--no-warm] [--any-state] [--ignore-blockers]
                [--no-claims] [--prep-ran] [--reuse-live]`;

/** `--help`: the usage block plus the templates the repo ships, the way the shell's `usage` did. */
function usage(): string {
  const dir = join(import.meta.dir, "..", "rooms", "templates");
  const names = existsSync(dir) ? readdirSync(dir).sort().join(" ") : "";
  return `${USAGE}\n${names === "" ? "" : `templates: ${names}\n`}`;
}

if (import.meta.path === Bun.main) {
  let flags: LaunchFlags;
  try {
    flags = parseLaunchFlags(process.argv.slice(2));
  } catch (error: unknown) {
    if (!(error instanceof HelpRequested)) process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write(usage());
    process.exit(2);
  }
  if (flags.template !== null && !existsSync(templatePath(flags.template))) {
    process.stderr.write(`launch: no template at ${templatePath(flags.template)}\n`);
    process.exit(1);
  }
  const launch = await launchOf(flags);
  process.exit(performLaunch(launch, defaultDeps()));
}
