import { test, expect, describe } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  askedFrom,
  blockerReason,
  claimsRefused,
  claimsRows,
  criteriaOf,
  dependencyReferences,
  eligibility,
  formatMeasurementRefusal,
  lockfileFor,
  pickTemplate,
  prepFirst,
  resolveClaimCheck,
  templatePath,
  templateLeads,
  worktreeAction,
  movedReport,
  warmPlan,
  warmUp,
  liveRoom,
  readRoomState,
  type WarmIo,
} from "../src/launch";
import {
  defaultDeps,
  parseLaunchFlags,
  performLaunch,
  planLaunch,
  reportMoved,
  type Launch,
  type LaunchDeps,
  type LaunchFacts,
  type LaunchFlags,
} from "../src/launch-plan";

describe("which lockfile a repo uses", () => {
  test("picks the one it has", () => {
    expect(lockfileFor(["package.json", "package-lock.json"])).toBe("package-lock.json");
    expect(lockfileFor(["bun.lock", "package.json"])).toBe("bun.lock");
    expect(lockfileFor(["pnpm-lock.yaml"])).toBe("pnpm-lock.yaml");
  });

  test("a repo with none gets no install plan", () => {
    expect(lockfileFor(["package.json"])).toBeNull();
  });

  test("two lockfiles: the repo is asked to pick, not guessed", () => {
    // A stale `package-lock.json` beside a live `pnpm-lock.yaml` is how a room installs the wrong tree.
    expect(lockfileFor(["package-lock.json", "pnpm-lock.yaml"])).toBe("ambiguous:package-lock.json,pnpm-lock.yaml");
  });
});

describe("warm: copy the source tree or install", () => {
  test("same lockfile and the source has modules: clone it", () => {
    expect(
      warmPlan({ lockfile: "package-lock.json", sourceHasModules: true, sourceLock: "abc", worktreeLock: "abc" }),
    ).toEqual({ mode: "clone", reason: "the lockfile matches the source checkout" });
  });

  test("a lockfile the branch changed: install, never copy", () => {
    // A copied tree that does not match the lockfile tests the wrong dependency set, silently.
    expect(
      warmPlan({ lockfile: "package-lock.json", sourceHasModules: true, sourceLock: "abc", worktreeLock: "def" }),
    ).toEqual({ mode: "install", reason: "the worktree's package-lock.json differs from the source checkout" });
  });

  test("a worktree already warmed: nothing to do, no second clone", () => {
    // Every relaunch used to re-clone 763 MB; the second one has nothing to fix.
    expect(
      warmPlan({
        lockfile: "package-lock.json",
        worktreeHasModules: true,
        sourceHasModules: true,
        sourceLock: "abc",
        worktreeLock: "abc",
      }),
    ).toEqual({ mode: "skip", reason: "the worktree is already warmed" });
  });

  test("no source modules: install", () => {
    expect(
      warmPlan({ lockfile: "bun.lock", sourceHasModules: false, sourceLock: null, worktreeLock: "abc" }),
    ).toEqual({ mode: "install", reason: "no node_modules in the source checkout to clone" });
  });

  test("no lockfile: nothing to install", () => {
    expect(
      warmPlan({ lockfile: null, sourceHasModules: true, sourceLock: null, worktreeLock: null }),
    ).toEqual({ mode: "skip", reason: "no lockfile in the worktree" });
  });

  test("two lockfiles: refuse rather than pick one", () => {
    expect(
      warmPlan({
        lockfile: "ambiguous:package-lock.json,pnpm-lock.yaml",
        sourceHasModules: true,
        sourceLock: null,
        worktreeLock: null,
      }).mode,
    ).toBe("refuse");
  });
});

describe("warm: the effects, driven through parameters (#90)", () => {
  const dirs = { repo: "/src", worktree: "/wt" };

  interface State {
    files?: string[];
    worktreeModules?: boolean;
    sourceModules?: boolean;
    sourceLock?: string | null;
    worktreeLock?: string | null;
  }

  /** Every call the warm-up makes, in order, with a clock that ticks once per read. */
  const fake = (state: State, tick = 2_500_000_000) => {
    const calls: string[] = [];
    let elapsed = 0;
    const io: WarmIo = {
      readdir: (dir) => {
        calls.push(`readdir ${dir}`);
        return state.files ?? [];
      },
      exists: (path) => {
        calls.push(`exists ${path}`);
        return path.startsWith(dirs.worktree) ? state.worktreeModules === true : state.sourceModules === true;
      },
      lock: (dir, lockfile) => {
        calls.push(`lock ${dir} ${lockfile}`);
        return dir === dirs.worktree ? (state.worktreeLock ?? null) : (state.sourceLock ?? null);
      },
      remove: (path) => calls.push(`remove ${path}`),
      copy: (from, to) => calls.push(`copy ${from} ${to}`),
      install: (cmd, cwd) => calls.push(`install ${cmd.join(" ")} ${cwd}`),
      now: () => {
        elapsed += tick;
        return elapsed;
      },
    };
    const effects = () => calls.filter((c) => /^(remove|copy|install) /.test(c));
    return { io, calls, effects };
  };

  const warmed = { files: ["bun.lock"], sourceModules: true, worktreeModules: false, sourceLock: "a", worktreeLock: "a" };

  test("a matching lockfile and a warmed source: remove, then copy, and say how long it took", () => {
    const warm = fake(warmed);
    expect(warmUp(dirs, warm.io)).toEqual({
      code: 0,
      row: "launch: warm clone in 2.5s — the lockfile matches the source checkout",
    });
    // Remove first: `cp -R src dst` copies into an existing dst and nests a second tree inside it.
    expect(warm.effects()).toEqual(["remove /wt/node_modules", "copy /src/node_modules /wt/node_modules"]);
  });

  test("no lockfile: nothing is touched", () => {
    const warm = fake({ ...warmed, files: [] });
    expect(warmUp(dirs, warm.io)).toEqual({ code: 0, row: "launch: warm skipped — no lockfile in the worktree" });
    expect(warm.effects()).toEqual([]);
  });

  test("two lockfiles: refuse, and touch nothing", () => {
    const warm = fake({ ...warmed, files: ["pnpm-lock.yaml", "bun.lock"] });
    expect(warmUp(dirs, warm.io)).toEqual({
      code: 1,
      row: "launch: warm refused — bun.lock and pnpm-lock.yaml are both present; pick one",
    });
    expect(warm.effects()).toEqual([]);
  });

  test("a worktree that already has modules: nothing to do", () => {
    const warm = fake({ ...warmed, worktreeModules: true });
    expect(warmUp(dirs, warm.io)).toEqual({ code: 0, row: "launch: warm skipped — the worktree is already warmed" });
    expect(warm.effects()).toEqual([]);
  });

  test("no modules in the source: install from the lockfile's manager, in the worktree", () => {
    const warm = fake({ ...warmed, sourceModules: false });
    expect(warmUp(dirs, warm.io)).toEqual({
      code: 0,
      row: "launch: warm install in 2.5s — no node_modules in the source checkout to clone",
    });
    expect(warm.effects()).toEqual(["install bun install --frozen-lockfile /wt"]);
  });

  test("a lockfile that cannot be read: install rather than compare", () => {
    const warm = fake({ ...warmed, sourceLock: null });
    expect(warmUp(dirs, warm.io)).toEqual({
      code: 0,
      row: "launch: warm install in 2.5s — a lockfile could not be read, so it cannot be compared",
    });
    expect(warm.effects()).toEqual(["install bun install --frozen-lockfile /wt"]);
  });

  test("locks that differ: install with the manager that lockfile names", () => {
    const warm = fake({ ...warmed, files: ["package-lock.json"], worktreeLock: "b" });
    expect(warmUp(dirs, warm.io)).toEqual({
      code: 0,
      row: "launch: warm install in 2.5s — the worktree's package-lock.json differs from the source checkout",
    });
    expect(warm.effects()).toEqual(["install npm ci /wt"]);
  });

  test("a worktree that is not there reads as one with no lockfile, not as a crash", () => {
    // The existsSync probe printed this row; a readdir that throws would have replaced it with a stack trace.
    expect(warmUp({ repo: tmpdir(), worktree: join(tmpdir(), "ah-no-such-worktree") })).toEqual({
      code: 0,
      row: "launch: warm skipped — no lockfile in the worktree",
    });
  });

  test("the real io copies a matching tree, so the fallback path is exercised too", async () => {
    const root = await mkdtemp(join(tmpdir(), "ah-warm-"));
    try {
      const repo = join(root, "src");
      const worktree = join(root, "wt");
      await mkdir(join(repo, "node_modules", "pkg"), { recursive: true });
      await mkdir(worktree, { recursive: true });
      await writeFile(join(repo, "bun.lock"), "same\n");
      await writeFile(join(worktree, "bun.lock"), "same\n");
      await writeFile(join(repo, "node_modules", "pkg", "index.js"), "x\n");
      const result = warmUp({ repo, worktree });
      expect(result.row.startsWith("launch: warm clone in ")).toBe(true);
      expect(result.row.endsWith("— the lockfile matches the source checkout")).toBe(true);
      expect(result.code).toBe(0);
      expect(existsSync(join(worktree, "node_modules", "pkg", "index.js"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("worktree: reuse, replace, or refuse", () => {
  const base = {
    headReadable: true,
    headMatchesBase: true,
    statusReadable: true,
    dirty: false,
    branchExists: true,
    branchMerged: true,
  };
  const stale = { ...base, headMatchesBase: false };

  test("no worktree: create one", () => {
    expect(worktreeAction({ ...base, exists: false }).action).toBe("create");
  });

  test("a worktree at the base commit: reuse it", () => {
    expect(worktreeAction({ ...base, exists: true }).action).toBe("reuse");
  });

  test("an old worktree whose branch is merged: replace it", () => {
    // The silent failure: a run quietly cut from a commit nobody looks at again.
    expect(worktreeAction({ ...stale, exists: true }).action).toBe("replace");
  });

  test("an old worktree with unmerged work: refuse, and say why", () => {
    const decision = worktreeAction({ ...stale, exists: true, branchMerged: false });
    expect(decision.action).toBe("refuse");
    expect(decision.reason).toContain("not merged");
  });

  test("an old dirty worktree: refuse, never remove uncommitted work", () => {
    const decision = worktreeAction({ ...stale, exists: true, dirty: true });
    expect(decision.action).toBe("refuse");
    expect(decision.reason).toContain("uncommitted");
  });

  test("an unreadable HEAD or status refuses instead of replacing (#208)", () => {
    const head = worktreeAction({ ...stale, exists: true, headReadable: false });
    expect(head.action).toBe("refuse");
    expect(head.reason).toContain("HEAD");
    const status = worktreeAction({ ...stale, exists: true, statusReadable: false });
    expect(status.action).toBe("refuse");
    expect(status.reason).toContain("status could not be read");
  });

  test("a missing run branch refuses instead of replacing (#208)", () => {
    const decision = worktreeAction({ ...stale, exists: true, branchExists: false });
    expect(decision.action).toBe("refuse");
    expect(decision.reason).toContain("run branch does not exist");
  });
});

describe("the line a moved worktree earns (#121)", () => {
  const moved = { base: "15e21b6f00d", head: "abc1234beef", branch: "run/ticket-121", count: 2 };

  test("names the branch and the count it was handed", () => {
    const line = movedReport(moved);
    expect(line).toContain("branch run/ticket-121");
    expect(line).toContain("2 commits");
    expect(line).toContain("15e21b6");
  });

  test("the same HEAD is silence, so a reading run reports nothing", () => {
    expect(movedReport({ ...moved, head: moved.base, count: 0 })).toBeNull();
    expect(movedReport({ ...moved, head: "" })).toBeNull();
  });

  test("a detached worktree is named as one, not as a branch called HEAD", () => {
    const line = movedReport({ ...moved, branch: "HEAD" }) ?? "";
    expect(line).toContain("detached HEAD");
    expect(line).not.toContain("branch HEAD");
  });

  test("a count git could not read is left out rather than printed as null", () => {
    const line = movedReport({ ...moved, count: null }) ?? "";
    expect(line).toContain("has commits past");
    expect(line).not.toContain("null");
  });
});

describe("a ticket's acceptance criteria become the run's bar", () => {
  test("the acceptance-criteria section, verbatim, without its heading", () => {
    const body = [
      "## What to build",
      "Do the thing.",
      "",
      "## Acceptance criteria",
      "1. One.",
      "2. Two.",
      "",
      "## Repo constraints",
      "- not this",
    ].join("\n");
    expect(criteriaOf(body)).toEqual({ text: "1. One.\n2. Two.", source: "criteria" });
  });

  test("a definition-of-done heading works the same way", () => {
    const body = "## Definition of Done\n\n- a\n- b\n\n## Deps\n- nothing";
    expect(criteriaOf(body)).toEqual({ text: "- a\n- b", source: "criteria" });
  });

  test("no such heading: the whole body is the bar, not an empty one", () => {
    const body = "The page lies about the sector.\nMake it stop.";
    expect(criteriaOf(body)).toEqual({ text: body, source: "body" });
  });

  test("an empty body is an error, not an empty bar", () => {
    expect(() => criteriaOf("   \n\n ")).toThrow();
  });
});

describe("is the ticket ready for an agent", () => {
  test("ready-for-agent is eligible", () => {
    expect(eligibility(["bug", "ready-for-agent", "P2"])).toEqual({ ok: true, state: "ready-for-agent" });
  });

  test("every other state is a refusal that names it", () => {
    expect(eligibility(["bug", "needs-info"])).toEqual({ ok: false, state: "needs-info" });
    expect(eligibility(["bug", "wontfix"]).state).toBe("wontfix");
    expect(eligibility(["bug", "ready-for-human"]).state).toBe("ready-for-human");
  });

  test("no labels at all reads as untriaged", () => {
    expect(eligibility([])).toEqual({ ok: false, state: "untriaged" });
  });
});

describe("the ask is built from the whole ticket (2957787)", () => {
  const ticket = {
    number: 54,
    title: "detailParser: read the November markup",
    state: "OPEN",
    labels: ["bug", "ready-for-agent"],
    body: [
      "## What to build",
      "Rewrite the parser.",
      "",
      "## Acceptance criteria",
      "1. Every field.",
      "",
      "## Dependencies",
      "- Needs before merge: #64 (open).",
      "",
      "## Out of scope",
      "- The email parser.",
    ].join("\n"),
  };

  test("the task carries the body verbatim, constraints and dependencies included", () => {
    const asked = askedFrom(ticket);
    expect(asked.task).toContain("Needs before merge: #64 (open).");
    expect(asked.task).toContain("## Out of scope");
    expect(asked.task).toContain("- The email parser.");
    expect(asked.task).toContain('"detailParser: read the November markup"');
    expect(asked.task).toContain("Resolve ticket #54");
  });

  test("the bar is the criteria section, not a paraphrase and not the whole body", () => {
    const asked = askedFrom(ticket);
    expect(asked.definitionOfDone).toBe("1. Every field.");
    expect(asked.source).toBe("criteria");
  });
});

describe("a blocked ticket is not dispatchable (2957787)", () => {
  test("an open blocker is named", () => {
    expect(blockerReason([{ number: 64, state: "open" }, { number: 65, state: "closed" }])).toBe(
      "blocked by #64 (open)",
    );
  });

  test("only closed blockers: nothing blocks", () => {
    expect(blockerReason([{ number: 65, state: "closed" }])).toBeNull();
  });

  test("no blockers at all: nothing blocks", () => {
    expect(blockerReason([])).toBeNull();
  });

  test("two open blockers are both named", () => {
    expect(blockerReason([{ number: 64, state: "open" }, { number: 67, state: "open" }])).toBe(
      "blocked by #64 (open), #67 (open)",
    );
  });
});

describe("dependencies named in prose count too (5ae0c30)", () => {
  // The real bodies. #54 carries a native edge *and* the sentence; #64 carries the sentence that
  // must NOT read as a blocker, because it is about what it blocks, not what blocks it.
  const body54 = [
    "## What to build",
    "Something. See #53 for context and #57 later.",
    "",
    "## Dependencies",
    "- Needs before merge: #64 (open). #65 is closed, so that half of the edge is already cleared.",
    "- Blocks #57 (open): it re-runs the symbols this parser repairs.",
    "*Blocked by #64 and #65* as native GitHub dependencies.",
    "",
    "## Out of scope",
    "- Nothing here mentions #67.",
  ].join("\n");

  const body64 = [
    "## Acceptance criteria",
    "1. Something.",
    "",
    "## Dependencies",
    "- Nothing blocks this ticket.",
    "- Blocks #54 (open) and #67 (open): #54 must not merge before this.",
    // The line that made a naive scan refuse the one runnable ticket: it says *they* wait for *me*.
    "None to build. #54 and #55 must not merge before this: once a parse returns 1 to 32 fields, every",
    "row is stored `partial` and reported ok.",
    "",
    "## Out of scope",
    "- The parser, which is #54.",
  ].join("\n");

  const body67 = [
    "## Dependencies",
    "- Needs #64 (open) merged first: it sets the cutoff.",
    "- Nothing depends on this ticket.",
  ].join("\n");

  test("a 'needs before merge' line names its blockers", () => {
    expect(dependencyReferences(body54).sort((a, b) => a - b)).toEqual([64, 65]);
  });

  test("a 'blocks' line is not a blocker, however open the ticket it names", () => {
    expect(dependencyReferences(body64)).toEqual([]);
  });

  test("'nothing blocks this ticket' names nobody", () => {
    expect(dependencyReferences(body64)).not.toContain(54);
  });

  test("mentions outside the Dependencies section are not blockers", () => {
    expect(dependencyReferences(body54)).not.toContain(53);
    expect(dependencyReferences(body54)).not.toContain(57);
    expect(dependencyReferences(body64)).not.toContain(67);
  });

  test("a 'needs #n' line is a blocker", () => {
    expect(dependencyReferences(body67)).toEqual([64]);
  });

  test("a prose-only blocker reaches the same refusal as a native one", () => {
    const states = dependencyReferences(body67).map((n) => ({ number: n, state: "open" }));
    expect(blockerReason(states)).toBe("blocked by #64 (open)");
  });
});

/**
 * One command per ticket (#68). The template is a consequence of the body, the claims preflight runs where the
 * room will run, and a refusal is a row rather than a crash.
 */
describe("the template follows the ticket", () => {
  test("a body carrying a claims block wants the claims room", () => {
    expect(pickTemplate("# t\n\n```claims\n[]\n```\n")).toBe("ticket-resolver1-claims");
  });

  test("a body without one wants the base room", () => {
    expect(pickTemplate("# t\n\nNo records here.\n")).toBe("ticket-resolver1");
  });

  test("the template path comes from this file's location, not the cwd", () => {
    expect(templatePath("ticket-resolver1")).toMatch(/\/rooms\/templates\/ticket-resolver1\/template\.yaml$/);
  });
});

describe("which directory a launch may boot in", () => {
  /** The check, run the way `rooms/launch.sh` runs it: its own process, stderr for rows, exit status. */
  const check = (dir: string, ...extra: string[]) =>
    spawnSync(Bun.which("bun") ?? "bun", [join(import.meta.dir, "..", "src", "launch.ts"), "check", "--repo", dir, ...extra], {
      cwd: join(import.meta.dir, ".."),
      encoding: "utf8",
    });

  /** The launcher itself, which is what a human runs: `check` alone writes nothing by construction. */
  const launch = (dir: string) =>
    spawnSync(
      Bun.which("bun") ?? "bun",
      [join(import.meta.dir, "..", "src", "launch-plan.ts"), "--repo", dir, "--template", "ticket-resolver1", "--slug", "probe"],
      { cwd: join(import.meta.dir, ".."), encoding: "utf8", env: { ...process.env, HERDR_ENV: "0" } },
    );

  /**
   * #153 follow-up: the `run/<slug> is free` row is a collision the launcher will not have when the worktree is
   * detached, so the row is asked only where the branch is the answer.
   */
  test("the check asks about run/<slug> only when the launch will create it", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ah-branchrow-"));
    spawnSync("git", ["init", "-q"], { cwd: repo });
    await writeFile(join(repo, "a.txt"), "hi\n");
    spawnSync("git", ["-C", repo, "add", "a.txt"]);
    spawnSync("git", ["-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", "init"]);
    // A stale branch of the same slug: the case the row exists for.
    spawnSync("git", ["-C", repo, "branch", "run/probe"]);
    try {
      const withBranch = check(repo, "--slug", "probe");
      expect(withBranch.stderr).toContain("branch run/probe");
      const detached = check(repo, "--slug", "probe", "--detach");
      expect(detached.stderr).not.toContain("branch run/probe");
      // The rows that can stop a launch are unaffected by the mode.
      expect(detached.stderr).toContain("repository root");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("the launcher refuses a repo inside a checkout's _run/, and creates nothing", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ah-root-"));
    spawnSync("git", ["init", "-q"], { cwd: repo });
    // The operator's own probe path: a directory inside `_run/` of a checkout (#137).
    const probe = join(repo, "_run", "probe");
    await mkdir(probe, { recursive: true });
    try {
      const toplevel = spawnSync("git", ["-C", probe, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout.trim();
      const result = launch(probe);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`launch: FAIL repository root — ${probe} is inside ${toplevel}; pass the repository root`);
      // Nothing created: no run directory, no worktree beside it, no branch for the slug it was given.
      expect(existsSync(join(probe, "_run"))).toBe(false);
      expect(existsSync(join(repo, "_run", "probe-probe"))).toBe(false);
      expect(spawnSync("git", ["-C", repo, "branch", "--list", "run/*"], { encoding: "utf8" }).stdout).toBe("");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("check refuses the same path, and says which root to pass", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ah-root-"));
    const sub = join(repo, "src");
    await mkdir(sub);
    try {
      spawnSync("git", ["init", "-q"], { cwd: repo });
      const result = check(sub);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`launch: FAIL repository root — ${sub} is inside `);
      // The repo-wide rows are not printed for a path the launch is about to refuse.
      expect(result.stderr).not.toContain("_run/ gitignored");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("the toplevel passes whatever spelling it is given in", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-root-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: dir });
      const toplevel = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout.trim();
      // Absolute, trailing slash, and relative to the parent with a `.` segment: three spellings, one root.
      const relative = `./${basename(toplevel)}`;
      for (const [spelling, cwd] of [[toplevel, toplevel], [`${toplevel}/`, toplevel], [relative, dirname(toplevel)]] as const) {
        const result = spawnSync(Bun.which("bun") ?? "bun", [join(import.meta.dir, "..", "src", "launch.ts"), "check", "--repo", spelling], {
          cwd,
          encoding: "utf8",
        });
        expect(result.stderr).toContain("launch: ok   repository root");
        expect(result.stderr).not.toContain("launch: FAIL");
        expect(result.status).toBe(0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a path that is not a repository root is refused, whichever question answers first", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-root-plain-"));
    try {
      // `tmpdir()` is outside every repository on a bare machine and inside one wherever the harness keeps scratch
      // there — this session's `TMPDIR` sits inside a checkout. Ask git which shape this machine is instead of
      // assuming: the invariant is the same either way, a path that is not a root is refused by one fatal row.
      const top = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
      const insideRepo = top.status === 0 && top.stdout.trim() !== "";
      const result = check(dir);
      expect(result.status).toBe(1);
      const rows = result.stderr.split("\n").filter((line) => line.startsWith("launch: "));
      expect(rows.filter((line) => line.startsWith("launch: FAIL"))).toHaveLength(1);
      if (insideRepo) {
        // Inside a checkout: the git row passes and the root row is the one that refuses.
        expect(rows[0]).toBe(`launch: ok   git working tree — ${dir}`);
        expect(rows[1]).toContain("launch: FAIL repository root");
      } else {
        // Outside any repository: the git row refuses and the root question is never asked of it.
        expect(rows[0]).toBe(`launch: FAIL git working tree — ${dir}`);
        expect(result.stderr).not.toContain("repository root");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a comparison that cannot be made refuses rather than passes", async () => {
    // A bare repository answers `--git-dir` and fails `--show-toplevel`: the state where a check that fell back
    // to "the paths look different, so fine" would boot a room into a repository with no checkout at all.
    const dir = await mkdtemp(join(tmpdir(), "ah-root-bare-"));
    try {
      spawnSync("git", ["init", "-q", "--bare", dir]);
      const result = check(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`launch: FAIL repository root — ${dir} is not the top of a working tree`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the claims preflight report", () => {
  test("cmdClaims checks prose before the external claims tool", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-prose-preflight-"));
    try {
      const bin = join(dir, "bin");
      await mkdir(bin);
      const marker = join(dir, "claim-check-ran");
      const gh = join(bin, "gh");
      await writeFile(gh, `#!/bin/sh\nprintf '%s\\n' "$ISSUE_BODY"\n`, "utf8");
      await chmod(join(bin, "gh"), 0o755);
      const checker = join(bin, "claim-check");
      const installChecker = async (runStatus: number): Promise<void> => {
        await writeFile(checker, `#!/bin/sh\nprintf called >> '${marker}'\nif [ "$1" = run ]; then exit ${runStatus}; fi\nprintf '{"unverified":0}'\n`, "utf8");
        await chmod(checker, 0o755);
      };
      const bun = Bun.which("bun") ?? "bun";
      const run = (issueBody: string) => spawnSync(bun, [join(import.meta.dir, "..", "src", "launch.ts"), "claims", "--repo", dir, "--issue", "92", "--worktree", dir], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, GH: gh, ISSUE_BODY: issueBody },
        encoding: "utf8",
      });
      const violationBody = "## Problem\nThe repo contains 123 files.\n```claims\n[]\n```\n";

      await rm(checker, { force: true }); // absent external tool
      const withoutChecker = run(violationBody);
      expect(withoutChecker.status).toBe(3);
      expect(withoutChecker.stderr).toContain("The repo contains 123 files.");
      expect(withoutChecker.stderr).not.toContain("claims binary");
      expect(existsSync(marker)).toBe(false);

      for (const runStatus of [0, 1]) { // even green records and record disagreement cannot mask a prose violation
        await installChecker(runStatus);
        await rm(marker, { force: true });
        const proseViolation = run(violationBody);
        expect(proseViolation.status).toBe(3);
        expect(proseViolation.stderr).toContain("The repo contains 123 files.");
        expect(existsSync(marker)).toBe(false);
      }

      await installChecker(0); // prose-clean ticket reaches the record checks
      await rm(marker, { force: true });
      const clean = run("## Problem\nThe timeout must be 123 ms.\n```claims\n[]\n```\n");
      expect(clean.status).toBe(0);
      expect(clean.stderr).not.toContain("prose measurement");
      expect(existsSync(marker)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("a blocking prose diagnostic has a distinct actionable result", () => {
    expect(formatMeasurementRefusal([{ line: 4, text: "There are 123 tests.", message: "use a scoped command" }])).toEqual([
      "launch: prose measurement 4: There are 123 tests. — use a scoped command",
    ]);
  });
  test("no block is fatal and says what to do", () => {
    const rows = claimsRows({ hasBlock: false, beforeExit: null, unverified: null });
    expect(rows[0]).toMatchObject({ ok: false, fatal: true, label: "claims block" });
    expect(rows[0]!.detail).toContain("has no claims block");
  });

  test("a failing before phase is fatal, an unverified criterion only warns", () => {
    const rows = claimsRows({ hasBlock: true, beforeExit: 1, unverified: 2 });
    expect(rows.find((r) => r.label === "claims before phase")).toMatchObject({ ok: false, fatal: true });
    expect(rows.find((r) => r.label === "claims unverified")).toMatchObject({ ok: false, fatal: false });
  });

  test("a clean block is green on every row", () => {
    expect(claimsRows({ hasBlock: true, beforeExit: 0, unverified: 0 }).every((r) => r.ok)).toBe(true);
  });

  test("--no-claims says it skipped instead of pretending it passed", () => {
    const rows = claimsRows({ hasBlock: false, beforeExit: null, unverified: null, skipped: true });
    expect(rows[0]!.detail).toContain("skipped");
  });

  test("a missing block refuses, and a warning does not", () => {
    // Regression: the exit code once tested `hasBlock && beforeExit !== 0`, so the one case that must stop a
    // launch printed FAIL and exited 0.
    expect(claimsRefused(claimsRows({ hasBlock: false, beforeExit: null, unverified: null }))).toBe(true);
    expect(claimsRefused(claimsRows({ hasBlock: true, beforeExit: 1, unverified: 0 }))).toBe(true);
    expect(claimsRefused(claimsRows({ hasBlock: true, beforeExit: 0, unverified: 3 }))).toBe(false);
    expect(claimsRefused(claimsRows({ hasBlock: true, beforeExit: 0, unverified: 0 }))).toBe(false);
  });
});

describe("what a refused preflight leads to (#70)", () => {
  // One prep pass per launch, never a loop, and a template a human named is not overridden by a room the
  // launcher picked for them.
  test("a green gate goes straight to the resolver room", () => {
    expect(prepFirst({ refused: false, prepRan: false, templateRequested: false })).toBe("resolver");
  });

  test("a refusal nobody has repaired yet runs the prep room once", () => {
    expect(prepFirst({ refused: true, prepRan: false, templateRequested: false })).toBe("prep");
  });

  test("still refused after that pass stops instead of running prep again", () => {
    expect(prepFirst({ refused: true, prepRan: true, templateRequested: false })).toBe("stop");
  });

  test("an explicit --template is the human's decision, so the chain stays out of it", () => {
    expect(prepFirst({ refused: true, prepRan: false, templateRequested: true })).toBe("stop");
    expect(prepFirst({ refused: true, prepRan: true, templateRequested: true })).toBe("stop");
  });
});

describe("where claim-check comes from", () => {
  test("the repo's own override wins", () => {
    expect(resolveClaimCheck({ AH_CLAIM_CHECK: import.meta.path, PATH: "" })).toBe(import.meta.path);
  });

  test("an override pointing at nothing resolves to nothing, never to PATH", () => {
    expect(resolveClaimCheck({ AH_CLAIM_CHECK: "/nope/claim-check", PATH: process.env.PATH ?? "" })).toBeNull();
  });

  test("PATH is the documented convention, as for pi and herdr", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-path-"));
    const bin = join(dir, "claim-check");
    await writeFile(bin, "#!/bin/sh\nexit 0\n");
    await chmod(bin, 0o755);
    expect(resolveClaimCheck({ PATH: dir })).toBe(bin);
  });
});

describe("the launch as a value (#78)", () => {
  const launch = (over: Partial<LaunchFlags> = {}): Launch => {
    const flags: LaunchFlags = {
      // A real directory: the launcher refuses a repo path that cannot be a working directory before spawning
      // anything (#132), so a fake path here would test that refusal instead of the step under test.
      repo: process.cwd(),
      issue: "75",
      requested: null,
      template: null,
      runFile: "/repo/_run/004-ticket-75/run.yaml",
      branch: true,
      dryRun: false,
      checkOnly: false,
      warm: true,
      noClaims: false,
      anyState: false,
      ignoreBlockers: false,
      prepRan: false,
      reuseLive: false,
      ...over,
    };
    return {
      flags,
      slug: "004-ticket-75",
      runFile: flags.runFile ?? "/repo/_run/004-ticket-75/run.yaml",
      runDir: "/repo/_run/004-ticket-75",
      worktree: "/repo-004-ticket-75",
      template: "/rooms/templates/ticket-resolver1-claims/template.yaml",
      name: "ticket-resolver1-claims",
    };
  };

  const facts = (over: Partial<LaunchFacts> = {}): LaunchFacts => ({
    worktreeAction: "create",
    claimsStatus: 1,
    created: true,
    runDirCreated: true,
    branchCreated: true,
    branch: true,
    prepRan: false,
    templateRequested: false,
    config: "/repo/_run/004-ticket-75/run.resolved.yaml",
    warm: "clone",
    ...over,
  });

  test("a prose refusal wins over claim disagreement and does not enter prep", () => {
    const steps = planLaunch(launch(), facts({ claimsStatus: 3 }));
    expect(steps.map((step) => step.kind)).toEqual(["cleanup", "proseStop"]);
    expect(steps.some((step) => step.kind === "prep" || step.kind === "reAsk" || step.kind === "boot")).toBe(false);
  });

  test("check-only exits before claims; template does not bypass them; dry-run still checks", async () => {
    const checkOnly = launch({ checkOnly: true });
    const checkDeps = fakeDeps({ worktree: "reuse", claims: 0, config: checkOnly.runDir });
    expect(performLaunch(checkOnly, checkDeps.deps)).toBe(0);
    expect(checkDeps.calls.some((call) => call.includes("claims --repo"))).toBe(false);

    expect(planLaunch(launch({ template: "ticket-resolver1" }), null).map((step) => step.kind)).toContain("claims");
    expect(planLaunch(launch({ dryRun: true }), null).map((step) => step.kind)).toContain("claims");
    expect(planLaunch(launch({ issue: null }), null).map((step) => step.kind)).not.toContain("claims");
  });

  test("a launch with no ticket reaches its boot, because no preflight ran and none refused (#102)", () => {
    // The roundtable room has no ask: the human types it live. Booting it by template alone died at the
    // worktree step reporting a claim-check failure that had never been run, because a launch with no issue
    // leaves `claimsStatus` unset and the tail read `undefined` as a refusal.
    const ticketless = { worktreeAction: "create", created: true, branch: false, prepRan: false, templateRequested: true, config: "" };
    const tail = planLaunch(launch({ template: "roundtable", issue: null }), ticketless as unknown as LaunchFacts);
    expect(tail.map((step) => step.kind)).toContain("boot");
    expect(tail.map((step) => step.kind)).not.toContain("cleanup");
    expect(tail.map((step) => step.kind)).not.toContain("hardStop");
    // The gate is still the gate on a launch that does have a ticket.
    expect(planLaunch(launch(), facts({ claimsStatus: 2 })).map((step) => step.kind)).toEqual(["cleanup", "hardStop"]);
  });

  test("a missing claims tool on prose-clean input keeps the existing hard stop", () => {
    expect(planLaunch(launch(), facts({ claimsStatus: 2 })).map((step) => step.kind)).toEqual(["cleanup", "hardStop"]);
  });

  /** Rows copied from a real refusal: `_run/chain.out` lines 15, 17 and 22 of the #75 dispatch. */
  const REFUSAL_ROWS =
    "launch: FAIL claims before phase — run --phase before exited 1\n" +
    "launch: preflight refused — removing /repo-004-ticket-75 and /repo/_run/004-ticket-75\n" +
    "launch: ok   branch run/004-ticket-75-prep\n";

  function fakeDeps(answer: {
    worktree: string;
    worktreeStatus?: number;
    claims: number;
    config: string;
    /** #130: the `check` step's rows and status, and the warm row the launcher relays. */
    check?: { status?: number; rows?: string };
    warmRow?: string;
    /** #130: what git says on `worktree add`, so a case can prove it is relayed only on failure. */
    gitChatter?: string;
    /** #130: the row the worktree step writes on stderr, which a refusal must keep. */
    worktreeStderr?: string;
    /** #121: what the worktree's `git` answers before and after the room boots. */
    git?: { base: string; head: string; branch: string; count: string };
    /** #121: a real worktree whose own `git` answers, so the range is a real one. */
    realGit?: string;
    /** #121: commits the room makes while it "runs". */
    bootCommits?: number;
    bootStatus?: number;
    /** #208: what `git branch --list` answers for the run branch. */
    branchList?: string;
  }) {
    const calls: string[] = [];
    const writes: string[] = [];
    let boots = 0;
    let booted = false;
    let issueEdits = 0;
    const deps: LaunchDeps = {
      exec: (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "git" && answer.realGit !== undefined) {
          const p = spawnSync("git", ["-C", answer.realGit, ...args.slice(2)], { encoding: "utf8" });
          return { status: p.status ?? 1, stdout: p.stdout ?? "", stderr: p.stderr ?? "" };
        }
        if (cmd === "git" && args.includes("branch") && args.includes("--list")) {
          return { status: 0, stdout: `${answer.branchList ?? ""}\n`, stderr: "" };
        }
        if (cmd === "git" && answer.git !== undefined) {
          if (args.includes("--count")) return { status: 0, stdout: `${answer.git.count}\n`, stderr: "" };
          const sha = args.includes("--abbrev-ref") ? answer.git.branch : booted ? answer.git.head : answer.git.base;
          return { status: 0, stdout: `${sha}\n`, stderr: "" };
        }
        if (cmd === "bun" && args[0].endsWith("launch.ts") && args[1] === "worktree") {
          return { status: answer.worktreeStatus ?? 0, stdout: `${answer.worktree}\n`, stderr: answer.worktreeStderr ?? "" };
        }
        if (cmd === "bun" && args[0].endsWith("launch.ts") && args[1] === "check") {
          return { status: answer.check?.status ?? 0, stdout: "", stderr: answer.check?.rows ?? "" };
        }
        if (cmd === "bun" && args[0].endsWith("launch.ts") && args[1] === "warm") {
          const row = answer.warmRow ?? "launch: warm clone in 0.1s — the lockfile matches the source checkout";
          return { status: 0, stdout: "", stderr: `${row}\n` };
        }
        if (cmd === "git" && args.includes("worktree") && args.includes("add") && answer.gitChatter !== undefined) {
          return { status: 0, stdout: "", stderr: answer.gitChatter };
        }
        if (cmd === "bun" && args[0].endsWith("launch.ts") && args[1] === "claims") {
          return { status: answer.claims, stdout: "", stderr: REFUSAL_ROWS };
        }
        if (cmd === "gh" && args[0] === "issue" && args[1] === "edit") issueEdits += 1;
        if (cmd === "bun" && args[0].endsWith("room-run.ts")) {
          return { status: 0, stdout: `${answer.config}\n`, stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      boot: () => {
        boots += 1;
        booted = true;
        for (let i = 0; i < (answer.bootCommits ?? 0); i += 1) {
          spawnSync(
            "git",
            ["-C", answer.realGit ?? "", "-c", "user.name=t", "-c", "user.email=t@e.com", "commit", "-q", "--allow-empty", "-m", `room commit ${i}`],
            { encoding: "utf8" },
          );
        }
        return answer.bootStatus ?? 0;
      },
      write: (line) => void writes.push(line),
    };
    return { deps, calls, writes, boots: () => boots, issueEdits: () => issueEdits };
  }

  test("a clean launch prints one line and then the room, not its own audit trail (#130)", async () => {
    // What a human saw before this: every `launch: ok` row from the check step, the worktree's own row, git's
    // `Preparing worktree` and `HEAD is now at`, and the warm timing — all before the room's banner.
    const dir = await mkdtemp(join(tmpdir(), "ah-quiet-"));
    try {
      const templateFile = join(dir, "template.yaml");
      await writeFile(templateFile, "name: dev-room\nagents:\n  - id: dev1\n");
      const runDir = join(dir, "_run", "018-quiet");
      const l: Launch = {
        ...launch({ issue: null, runFile: null }),
        slug: "018-quiet",
        runFile: join(runDir, "run.yaml"),
        runDir,
        worktree: join(dir, "wt"),
        template: templateFile,
        name: "dev-room",
      };
      const f = fakeDeps({
        worktree: "create",
        claims: 0,
        config: join(dir, "run.resolved.yaml"),
        check: {
          rows:
            "launch: ok   git working tree — /repo\n" +
            "launch: ok   _run/ gitignored\n" +
            "launch: ok   base — main abc1234\n",
        },
        gitChatter: "Preparing worktree (new branch 'run/018-quiet')\nHEAD is now at abc1234 base\n",
      });
      await writeFile(join(dir, "run.resolved.yaml"), "name: dev-room\n");
      expect(performLaunch(l, f.deps)).toBe(0);

      const summary = f.writes.filter((line) => line.startsWith("launch: template="));
      expect(summary).toHaveLength(1);
      expect(summary[0]).toContain("deps=clone");
      const noise = f.writes.filter(
        (line) => line !== summary[0] && !line.startsWith("launch: stopping") && !line.includes("nothing created"),
      );
      expect(noise).toEqual([]);
      expect(f.writes.join("\n")).not.toContain("Preparing worktree");
      expect(f.writes.join("\n")).not.toContain("HEAD is now at");
      expect(f.writes.join("\n")).not.toContain("launch: ok");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a precondition that does not pass keeps its row, and only that row (#130)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-dirty-"));
    try {
      const templateFile = join(dir, "template.yaml");
      await writeFile(templateFile, "name: dev-room\nagents:\n  - id: dev1\n");
      const runDir = join(dir, "_run", "019-dirty");
      const l: Launch = {
        ...launch({ issue: null, runFile: null }),
        slug: "019-dirty",
        runFile: join(runDir, "run.yaml"),
        runDir,
        worktree: join(dir, "wt"),
        template: templateFile,
        name: "dev-room",
      };
      const f = fakeDeps({
        worktree: "create",
        claims: 0,
        config: join(dir, "run.resolved.yaml"),
        check: {
          rows:
            "launch: ok   git working tree — /repo\n" +
            "launch: warn checkout clean — 2 uncommitted path(s) will not be in the worktree\n" +
            "launch: ok   base — main abc1234\n",
        },
      });
      await writeFile(join(dir, "run.resolved.yaml"), "name: dev-room\n");
      expect(performLaunch(l, f.deps)).toBe(0);

      const kept = f.writes.filter((line) => line.includes("checkout clean"));
      expect(kept).toHaveLength(1);
      expect(kept[0]).toContain("2 uncommitted path(s)");
      expect(f.writes.filter((line) => line.startsWith("launch: ok"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a worktree step that fails still relays what git said (#130)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-wt-"));
    try {
      const templateFile = join(dir, "template.yaml");
      await writeFile(templateFile, "name: dev-room\nagents:\n  - id: dev1\n");
      const runDir = join(dir, "_run", "020-wt");
      const l: Launch = {
        ...launch({ issue: null, runFile: null }),
        slug: "020-wt",
        runFile: join(runDir, "run.yaml"),
        runDir,
        worktree: join(dir, "wt"),
        template: templateFile,
        name: "dev-room",
      };
      const f = fakeDeps({
        worktree: "refuse",
        worktreeStatus: 1,
        worktreeStderr: "launch: worktree refuse — run/020-wt is behind main and has unmerged work\n",
        claims: 0,
        config: join(dir, "run.resolved.yaml"),
      });
      await writeFile(join(dir, "run.resolved.yaml"), "name: dev-room\n");
      expect(performLaunch(l, f.deps)).toBe(1);
      // The refusal line itself is git's, and a refusal is exactly when the human needs it.
      expect(f.writes.join("\n")).toContain("launch: worktree refuse");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a repo path that does not exist is a row, not a spawn trace (#132)", () => {
    // Every step runs a child with the repo as its working directory, so a missing directory fails the spawn itself:
    // `ENOENT: posix_spawn 'bun'`, a trace naming our internals instead of the path the human typed.
    const f = fakeDeps({ worktree: "create", claims: 0, config: "/repo/run.resolved.yaml" });
    const l: Launch = { ...launch(), flags: { ...launch().flags, repo: "/nonexistent/path" } };
    expect(performLaunch(l, f.deps)).toBe(1);
    expect(f.writes).toEqual([
      "launch: FAIL git working tree — /nonexistent/path: does not exist",
      "launch: stopping before anything was created",
    ]);
    // Refused before the first child: nothing was spawned with that path, and no room was booted.
    expect(f.calls).toEqual([]);
    expect(f.boots()).toBe(0);
  });

  test("a repo path that is not a directory is the same row, saying which (#132)", () => {
    const f = fakeDeps({ worktree: "create", claims: 0, config: "/repo/run.resolved.yaml" });
    const l: Launch = { ...launch(), flags: { ...launch().flags, repo: "/etc/hosts" } };
    expect(performLaunch(l, f.deps)).toBe(1);
    expect(f.writes).toEqual([
      "launch: FAIL git working tree — /etc/hosts: is not a directory",
      "launch: stopping before anything was created",
    ]);
    expect(f.calls).toEqual([]);
  });

  test("a repo path that exists and cannot be entered is the same row with its own reason (#132)", async () => {
    // A directory that cannot be entered fails a spawn as surely as a missing one: EACCES instead of ENOENT. Only
    // statting it would pass this case, which is why the check asks whether the path can be used, not just found.
    const dir = await mkdtemp(join(tmpdir(), "ah-locked-"));
    const locked = join(dir, "locked");
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o000);
    try {
      const f = fakeDeps({ worktree: "create", claims: 0, config: "/repo/run.resolved.yaml" });
      const l: Launch = { ...launch(), flags: { ...launch().flags, repo: locked } };
      expect(performLaunch(l, f.deps)).toBe(1);
      expect(f.writes).toEqual([
        `launch: FAIL git working tree — ${locked}: cannot be used as a working directory`,
        "launch: stopping before anything was created",
      ]);
      expect(f.calls).toEqual([]);
    } finally {
      await chmod(locked, 0o755);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a leadless room needs no ask file: the launcher writes the template and boots (#129)", async () => {
    // A chat room opens idle and takes its ask from the human's first line, so the skeleton's `task:` is an ask
    // the config refuses there (D48). Before this, `--template dev-room` with no `--run` wrote that skeleton and
    // stopped, which left a human writing a run file by hand to start a conversation.
    const dir = await mkdtemp(join(tmpdir(), "ah-leadless-"));
    try {
      const templateFile = join(dir, "template.yaml");
      await writeFile(templateFile, "name: dev-room\ndispatch_scope: anyone\nagents:\n  - id: dev1\n");
      const runDir = join(dir, "_run", "017-chat");
      const l: Launch = {
        ...launch({ issue: null, runFile: null }),
        slug: "017-chat",
        runFile: join(runDir, "run.yaml"),
        runDir,
        worktree: join(dir, "wt"),
        template: templateFile,
        name: "dev-room",
      };
      const f = fakeDeps({ worktree: "create", claims: 0, config: join(dir, "run.resolved.yaml") });
      // The prepare step is trusted only when the config it names exists, so the fake's answer is written.
      await writeFile(join(dir, "run.resolved.yaml"), "name: dev-room\n");

      expect(planLaunch(l, null).map((step) => step.kind)).toContain("ask");
      expect(performLaunch(l, f.deps)).toBe(0);
      const written = await Bun.file(join(runDir, "run.yaml")).text();
      expect(written).toBe(`template: ${templateFile}\n`);
      expect(written).not.toContain("task:");
      expect(f.writes.some((line) => line.includes("skeleton"))).toBe(false);
      expect(f.boots()).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a led room with no ask still stops for one, because its ask is not the human's first line (#129)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-led-"));
    try {
      const templateFile = join(dir, "template.yaml");
      await writeFile(templateFile, "name: ticket-resolver1\nlead:\n  id: dev1\n");
      const runDir = join(dir, "_run", "004-ticket-75");
      const l: Launch = {
        ...launch({ issue: null, runFile: null }),
        runFile: join(runDir, "run.yaml"),
        runDir,
        worktree: join(dir, "wt"),
        template: templateFile,
        name: "ticket-resolver1",
      };
      const f = fakeDeps({ worktree: "create", claims: 0, config: join(dir, "run.resolved.yaml") });
      await writeFile(join(dir, "run.resolved.yaml"), "name: ticket-resolver1\n");

      expect(performLaunch(l, f.deps)).toBe(1);
      const written = await Bun.file(join(runDir, "run.yaml")).text();
      expect(written).toContain("task:");
      expect(written).toContain("definition_of_done:");
      expect(f.writes.some((line) => line.includes("skeleton"))).toBe(true);
      expect(f.boots()).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("every shipped template answers the question, so the branch is reachable for each (#129)", () => {
    // The distinction is read off the template file, not off a list kept beside it: a new template with a lead
    // that nobody added to a list would silently write a chat room's run file.
    const devRoom = templatePath("dev-room");
    const resolver = templatePath("ticket-resolver1");
    expect(templateLeads(devRoom)).toBe(false);
    expect(templateLeads(resolver)).toBe(true);
    expect(templateLeads(join(tmpdir(), "no-such-template.yaml"))).toBe(false);
  });

  test("a refusal is cleanup, then the prep pass, then the re-ask, and nothing is booted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-plan-"));
    try {
      await writeFile(join(dir, "run.yaml"), "template: x\n");
      const config = join(dir, "run.resolved.yaml");
      await writeFile(config, "name: room\n");
      const l = launch({ runFile: join(dir, "run.yaml") });
      const f = fakeDeps({ worktree: "create", claims: 1, config });

      expect(planLaunch(l, facts()).map((s) => s.kind)).toEqual(["cleanup", "prep", "reAsk"]);
      expect(performLaunch(l, f.deps)).toBe(0);

      expect(f.boots()).toBe(0);
      const prep = f.calls.findIndex((c) => c.includes("--template ticket-prep"));
      const reAsk = f.calls.findIndex((c) => c.includes("--issue 75") && c.includes("launch-plan.ts") && !c.includes("ticket-prep"));
      expect(prep).toBeGreaterThan(-1);
      expect(reAsk).toBeGreaterThan(prep);
      expect(f.calls[prep]).toContain("--slug ticket-75-prep");
      expect(f.calls[prep]).toContain("--prep-ran");
      // The chain, in the order the room printed it: the preflight's row, then the cleanup.
      const at = (needle: string) => f.writes.findIndex((w) => w.includes(needle));
      expect(at("FAIL claims before phase")).toBeGreaterThan(-1);
      expect(at("preflight refused")).toBeGreaterThan(at("FAIL claims before phase"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the prep pass and the re-ask run in this terminal, so the room they boot has one (#152)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-plan-"));
    try {
      await writeFile(join(dir, "run.yaml"), "template: x\n");
      const config = join(dir, "run.resolved.yaml");
      await writeFile(config, "name: room\n");
      const l = launch({ runFile: join(dir, "run.yaml") });
      const f = fakeDeps({ worktree: "create", claims: 1, config });
      const live: string[] = [];
      // The nested launches are the only two steps whose child is a room the human types into. With the piped exec
      // they got `stdin: "ignore"`: measured in run 007, the room read `/dev/null`, its strip handed every line to
      // the shell the launcher was typed in, and nothing the human typed reached the room.
      const inherit = (cmd: string, args: string[]) => {
        live.push(`${cmd} ${args.join(" ")}`);
        return { status: 0, stdout: "", stderr: "" };
      };

      expect(performLaunch(l, { ...f.deps, execLive: inherit })).toBe(0);

      expect(live.some((c) => c.includes("--template ticket-prep"))).toBe(true);
      expect(live.some((c) => c.includes("--issue 75") && !c.includes("ticket-prep"))).toBe(true);
      // And the piped exec never carried them, which is what the defect was.
      expect(f.calls.some((c) => c.includes("--template ticket-prep"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the cleanup removes the branch only when this launch created it", () => {
    expect(planLaunch(launch(), facts({ created: true, runDirCreated: true, branchCreated: true, branch: true }))[0]).toEqual({
      kind: "cleanup",
      branch: "run/004-ticket-75",
      worktree: true,
      runDir: true,
    });
    expect(planLaunch(launch(), facts({ created: false, runDirCreated: false, branchCreated: false, branch: true }))[0]).toEqual({
      kind: "cleanup",
      branch: null,
      worktree: false,
      runDir: false,
    });
  });

  test("launch execution cleans up and stops when the claims preflight reports a prose violation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-prose-stop-"));
    try {
      await writeFile(join(dir, "run.yaml"), "template: ticket-resolver1-claims\\n");
      const config = join(dir, "run.resolved.yaml");
      await writeFile(config, "name: room\\n");
      const l = launch({ runFile: join(dir, "run.yaml") });
      const f = fakeDeps({ worktree: "create", claims: 3, config });

      expect(performLaunch(l, f.deps)).toBe(1);
      expect(f.boots()).toBe(0);
      expect(f.issueEdits()).toBe(0);
      expect(f.calls.some((call) => call.includes("launch-plan.ts") && call.includes("ticket-prep"))).toBe(false);
      expect(f.writes).toContain("launch: stopping — revise the reported measurement prose, then rerun the draft check; no issue was edited");
      expect(existsSync(l.runDir)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the cleanup's branch deletion reaches git only for the created case", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-plan-"));
    try {
      await writeFile(join(dir, "run.yaml"), "template: x\n");
      const config = join(dir, "run.resolved.yaml");
      await writeFile(config, "name: room\n");
      const l = launch({ runFile: join(dir, "run.yaml") });
      const reused = fakeDeps({ worktree: "reuse", claims: 1, config });
      await performLaunch(l, reused.deps);
      expect(reused.calls.some((c) => c.includes("branch -D run/004-ticket-75"))).toBe(false);

      const created = fakeDeps({ worktree: "create", claims: 1, config });
      await performLaunch(l, created.deps);
      expect(created.calls.some((c) => c.includes("branch -D run/004-ticket-75"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a refusing preflight keeps a run directory this launch did not create (#208)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-owned-"));
    try {
      const runDir = join(dir, "_run", "004-ticket-75");
      await mkdir(runDir, { recursive: true });
      const runFile = join(runDir, "run.yaml");
      const config = join(runDir, "run.resolved.yaml");
      await writeFile(runFile, "template: x\n");
      await writeFile(config, "name: room\n");
      const l: Launch = {
        ...launch({ repo: dir, runFile, prepRan: true }),
        runDir,
        runFile,
        worktree: join(dir, "repo-004-ticket-75"),
      };
      const f = fakeDeps({ worktree: "reuse", claims: 1, config, branchList: "run/004-ticket-75" });
      expect(performLaunch(l, f.deps)).toBe(1);
      expect(existsSync(runDir)).toBe(true);
      expect(f.calls.some((call) => call.includes("worktree remove"))).toBe(false);
      expect(f.calls.some((call) => call.includes("branch -D"))).toBe(false);
      const kept = f.writes.find((line) => line.includes("kept"));
      expect(kept).toContain(runDir);
      expect(kept).toContain("run/004-ticket-75");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("--reuse-live never authorizes deleting a pre-existing run directory (#208)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-owned-live-"));
    try {
      const runDir = join(dir, "_run", "004-ticket-75");
      await mkdir(runDir, { recursive: true });
      const runFile = join(runDir, "run.yaml");
      const config = join(runDir, "run.resolved.yaml");
      await writeFile(runFile, "template: x\n");
      await writeFile(config, "name: room\n");
      const l: Launch = {
        ...launch({ repo: dir, runFile, reuseLive: true, prepRan: true }),
        runDir,
        runFile,
        worktree: join(dir, "repo-004-ticket-75"),
      };
      const f = fakeDeps({ worktree: "reuse", claims: 1, config });
      expect(performLaunch(l, f.deps)).toBe(1);
      expect(existsSync(runDir)).toBe(true);
      expect(f.calls.some((call) => call.includes("worktree remove"))).toBe(false);
      expect(f.calls.some((call) => call.includes("branch -D"))).toBe(false);
      const kept = f.writes.find((line) => line.includes("kept"));
      expect(kept).toContain(runDir);
      expect(kept).not.toMatch(/ and run\/004-ticket-75/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("action create with an existing run branch refuses without deleting it (#208)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-branch-exists-"));
    try {
      const runFile = join(dir, "run.yaml");
      const config = join(dir, "run.resolved.yaml");
      await writeFile(runFile, "template: x\n");
      await writeFile(config, "name: room\n");
      const l = launch({ repo: dir, runFile });
      const f = fakeDeps({ worktree: "create", claims: 1, config, branchList: "run/004-ticket-75" });
      expect(performLaunch(l, f.deps)).toBe(1);
      expect(f.calls.some((call) => call.includes("branch -D run/004-ticket-75"))).toBe(false);
      expect(f.writes.some((line) => line.includes("run/004-ticket-75") && line.includes("exists"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("cmdWorktree refuses when git cannot read the worktree's HEAD or status (#208)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-wt-unreadable-"));
    try {
      const repo = join(dir, "repo");
      await mkdir(repo);
      spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
      await writeFile(join(repo, "a.txt"), "a\n");
      spawnSync("git", ["-C", repo, "add", "a.txt"]);
      spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@e.com", "commit", "-qm", "base"]);
      expect(spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).status).toBe(0);
      spawnSync("git", ["-C", repo, "branch", "run/probe"]);
      expect(spawnSync("git", ["-C", repo, "branch", "--list", "run/probe"], { encoding: "utf8" }).stdout.trim()).toBe("run/probe");
      const worktree = join(dir, "repo-probe");
      await mkdir(worktree);
      // A repository with an unborn HEAD: `status --porcelain` answers clean, but HEAD does not resolve.
      spawnSync("git", ["init", "-q", "-b", "other"], { cwd: worktree });
      const r = spawnSync(
        Bun.which("bun") ?? "bun",
        [join(import.meta.dir, "..", "src", "launch.ts"), "worktree", "--repo", repo, "--slug", "probe"],
        { encoding: "utf8" },
      );
      expect(r.status).toBe(1);
      expect(r.stdout.trim()).toBe("refuse");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("cmdWorktree still replaces a behind, clean, merged worktree (#208)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-wt-replace-"));
    try {
      const repo = join(dir, "repo");
      await mkdir(repo);
      const git = (args: string[], cwd = repo) =>
        spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
      git(["init", "-q", "-b", "main"]);
      await writeFile(join(repo, "a.txt"), "a\n");
      git(["add", "a.txt"]);
      git(["-c", "user.name=t", "-c", "user.email=t@e.com", "commit", "-qm", "one"]);
      git(["branch", "run/probe"]);
      git(["worktree", "add", "-q", join(dir, "repo-probe"), "run/probe"]);
      await writeFile(join(repo, "b.txt"), "b\n");
      git(["add", "b.txt"]);
      git(["-c", "user.name=t", "-c", "user.email=t@e.com", "commit", "-qm", "two"]);
      const r = spawnSync(
        Bun.which("bun") ?? "bun",
        [join(import.meta.dir, "..", "src", "launch.ts"), "worktree", "--repo", repo, "--slug", "probe"],
        { encoding: "utf8" },
      );
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe("replace");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("action replace still removes the old worktree and branch and creates the new one (#208)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-replace-"));
    try {
      const runDir = join(dir, "_run", "004-ticket-75");
      await mkdir(runDir, { recursive: true });
      const runFile = join(runDir, "run.yaml");
      const config = join(runDir, "run.resolved.yaml");
      await writeFile(runFile, "template: x\n");
      await writeFile(config, "name: room\n");
      const l: Launch = { ...launch({ repo: dir, runFile }), runDir, runFile, worktree: join(dir, "repo-004-ticket-75") };
      const f = fakeDeps({ worktree: "replace", claims: 0, config, branchList: "run/004-ticket-75" });
      expect(performLaunch(l, f.deps)).toBe(0);
      expect(f.calls.some((call) => call.includes("worktree remove --force"))).toBe(true);
      expect(f.calls.some((call) => call.includes("branch -D run/004-ticket-75"))).toBe(true);
      expect(f.calls.some((call) => call.includes("worktree add -b run/004-ticket-75"))).toBe(true);
      expect(f.boots()).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("cleanup removes run dir, worktree and branch when this launch created them (#208)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-owned-create-"));
    try {
      const runDir = join(dir, "_run", "004-ticket-75");
      const runFile = join(runDir, "run.yaml");
      const config = join(runDir, "run.resolved.yaml");
      const calls: string[] = [];
      const writes: string[] = [];
      const l: Launch = {
        ...launch({ repo: dir, runFile: null, prepRan: true }),
        runDir,
        runFile,
        worktree: join(dir, "repo-004-ticket-75"),
      };
      const deps: LaunchDeps = {
        exec: (cmd, args) => {
          calls.push(`${cmd} ${args.join(" ")}`);
          if (cmd === "bun" && args[0].endsWith("launch.ts") && args[1] === "issue") {
            const out = args[args.indexOf("--out") + 1]!;
            mkdirSync(dirname(out), { recursive: true });
            writeFileSync(out, "template: x\n");
            return { status: 0, stdout: "", stderr: "" };
          }
          if (cmd === "bun" && args[0].endsWith("room-run.ts")) {
            mkdirSync(runDir, { recursive: true });
            writeFileSync(config, "name: room\n");
            return { status: 0, stdout: `${config}\n`, stderr: "" };
          }
          if (cmd === "bun" && args[0].endsWith("launch.ts") && args[1] === "worktree") {
            return { status: 0, stdout: "create\n", stderr: "" };
          }
          if (cmd === "bun" && args[0].endsWith("launch.ts") && args[1] === "claims") {
            return { status: 1, stdout: "", stderr: "launch: FAIL claims before phase\n" };
          }
          if (cmd === "bun" && args[0].endsWith("launch.ts") && args[1] === "check") {
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
        boot: () => 0,
        write: (line) => void writes.push(line),
      };
      expect(performLaunch(l, deps)).toBe(1);
      expect(existsSync(runDir)).toBe(false);
      expect(calls.some((call) => call.includes("worktree remove"))).toBe(true);
      expect(calls.some((call) => call.includes("branch -D run/004-ticket-75"))).toBe(true);
      expect(writes.some((line) => line.includes("kept"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a commit made while the room ran is named once, with the count derived from the range (#121)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-plan-"));
    try {
      await writeFile(join(dir, "run.yaml"), "template: x\n");
      const config = join(dir, "run.resolved.yaml");
      await writeFile(config, "name: room\n");
      const l = launch({ runFile: join(dir, "run.yaml") });
      const f = fakeDeps({
        worktree: "create",
        claims: 0,
        config,
        git: { base: "15e21b6", head: "abc1234", branch: "run/004-ticket-75", count: "2" },
      });

      expect(performLaunch(l, f.deps)).toBe(0);
      const moved = f.writes.filter((line) => line.includes("past 15e21b6"));
      expect(moved).toHaveLength(1);
      expect(moved[0]).toContain("branch run/004-ticket-75");
      expect(moved[0]).toContain("2 commits");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a run that did not commit reports nothing, and a moved worktree never changes the room's status (#121)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-plan-"));
    try {
      await writeFile(join(dir, "run.yaml"), "template: x\n");
      const config = join(dir, "run.resolved.yaml");
      await writeFile(config, "name: room\n");
      const l = launch({ runFile: join(dir, "run.yaml") });
      // The launcher stats a worktree it cannot read (#146); this fake answers git, so the report runs as before.

      const quiet = fakeDeps({
        worktree: "create",
        claims: 0,
        config,
        git: { base: "15e21b6", head: "15e21b6", branch: "run/004-ticket-75", count: "0" },
      });
      expect(performLaunch(l, quiet.deps)).toBe(0);
      expect(quiet.writes.filter((line) => line.includes("worktree moved"))).toHaveLength(0);

      // The report is a line after the room: it must not turn a room's failure into a success, or hold it up.
      const failed = fakeDeps({
        worktree: "create",
        claims: 0,
        config,
        bootStatus: 7,
        git: { base: "15e21b6", head: "abc1234", branch: "run/004-ticket-75", count: "1" },
      });
      expect(performLaunch(l, failed.deps)).toBe(7);
      expect(failed.writes.filter((line) => line.includes("past 15e21b6"))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the branch and count come from the worktree's own history, not a fixed text (#121)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-moved-"));
    const worktree = join(dir, "worktree");
    try {
      await mkdir(worktree);
      const git = (args: string[]): string =>
        spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).stdout ?? "";
      git(["init", "-q", "-b", "main"]);
      git(["-c", "user.name=t", "-c", "user.email=t@e.com", "commit", "-q", "--allow-empty", "-m", "base"]);
      const base = git(["rev-parse", "HEAD"]).trim();
      // The room commits on its own unmerged branch, so the moved-worktree warning still applies (#169).
      git(["checkout", "-q", "-b", "run/004-ticket-75"]);

      const runFile = join(dir, "run.yaml");
      await writeFile(runFile, "template: x\n");
      const config = join(dir, "run.resolved.yaml");
      await writeFile(config, "name: room\n");

      const f = fakeDeps({ worktree: "reuse", claims: 0, config, realGit: worktree, bootCommits: 2 });
      expect(performLaunch({ ...launch({ runFile }), worktree }, f.deps)).toBe(0);

      const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
      const count = git(["rev-list", "--count", `${base}..HEAD`]).trim();
      const moved = f.writes.filter((line) => line.includes("the worktree moved"));
      expect(moved).toHaveLength(1);
      expect(moved[0]).toContain(`branch ${branch}`);
      expect(moved[0]).toContain(`${count} commits`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a refused worktree plans nothing and removes nothing", async () => {
    expect(planLaunch(launch(), facts({ worktreeAction: "refuse", claimsStatus: 0 }))).toEqual([]);

    const dir = await mkdtemp(join(tmpdir(), "ah-plan-"));
    try {
      await writeFile(join(dir, "run.yaml"), "template: x\n");
      const config = join(dir, "run.resolved.yaml");
      await writeFile(config, "name: room\n");
      const f = fakeDeps({ worktree: "refuse", worktreeStatus: 1, claims: 0, config });
      expect(performLaunch(launch({ runFile: join(dir, "run.yaml") }), f.deps)).toBe(1);
      expect(f.calls.some((c) => c.includes("worktree remove"))).toBe(false);
      expect(f.boots()).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the successful tail is warm, summary, and a dry run stops before booting", async () => {
    const l = launch({ dryRun: true, warm: false });
    expect(planLaunch(l, facts({ claimsStatus: 0 })).map((s) => s.kind)).toEqual(["summary", "dryRun"]);

    const dir = await mkdtemp(join(tmpdir(), "ah-plan-"));
    try {
      await writeFile(join(dir, "run.yaml"), "template: x\n");
      const config = join(dir, "run.resolved.yaml");
      await writeFile(config, "name: room\n");
      const f = fakeDeps({ worktree: "reuse", claims: 0, config });
      expect(performLaunch(launch({ runFile: join(dir, "run.yaml"), dryRun: true, warm: false }), f.deps)).toBe(0);
      expect(f.boots()).toBe(0);
      expect(
        f.writes.some(
          (w) => w === `launch: dry run, not booting. Resolved config: ${config}`,
        ),
      ).toBe(true);
      expect(
        f.writes.some((w) =>
          w.startsWith(
            "launch: template=ticket-resolver1-claims run=/repo/_run/004-ticket-75 worktree=/repo-004-ticket-75 branch=run/004-ticket-75",
          ),
        ),
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the child invocations parse back into the flags they were built from", () => {
    const argsOf = (kind: "prep" | "reAsk"): string[] => {
      const step = planLaunch(launch({ warm: false }), facts()).find((s) => s.kind === kind);
      if (step === undefined || (step.kind !== "prep" && step.kind !== "reAsk")) throw new Error(`no ${kind} step`);
      return step.args;
    };

    // A hand-built argument list that the parser cannot read is a launch that dies in the refusal chain.
    const prep = parseLaunchFlags(argsOf("prep"));
    expect({
      template: prep.template,
      requested: prep.requested,
      prepRan: prep.prepRan,
      noClaims: prep.noClaims,
      // The prep room repairs a ticket: a branch of its own would be work nobody merges.
      branch: prep.branch,
    }).toEqual({ template: "ticket-prep", requested: "ticket-75-prep", prepRan: true, noClaims: true, branch: false });

    const reAsk = parseLaunchFlags(argsOf("reAsk"));
    expect({
      template: reAsk.template,
      requested: reAsk.requested,
      branch: reAsk.branch,
      warm: reAsk.warm,
      prepRan: reAsk.prepRan,
    }).toEqual({ template: null, requested: null, branch: true, warm: false, prepRan: true });
  });

  /**
   * #153: the default used to be a detached worktree, so a room that committed without `--branch` left commits no
   * branch named. No flag now means the branch; a throwaway probe asks for the old shape in one word.
   */
  test("no flag puts the run on its branch, and --detach is how a probe asks for the old shape", () => {
    expect(parseLaunchFlags(["--repo", "/r"]).branch).toBe(true);
    expect(parseLaunchFlags(["--repo", "/r", "--detach"]).branch).toBe(false);
    // `--branch` is what every script and RUNBOOK line already writes: it cannot become an error, only a no-op.
    expect(parseLaunchFlags(["--repo", "/r", "--branch"]).branch).toBe(true);
  });

  test("a detached launch carries --detach into the re-ask, and a branch launch says nothing", () => {
    const argsOf = (over: Partial<LaunchFlags>): string[] => {
      const step = planLaunch(launch(over), facts()).find((s) => s.kind === "reAsk");
      if (step === undefined || step.kind !== "reAsk") throw new Error("no reAsk step");
      return step.args;
    };
    expect(argsOf({ branch: false })).toContain("--detach");
    expect(argsOf({ branch: true })).not.toContain("--detach");
  });

  test("the usage block offers --detach and no longer asks for --branch", () => {
    const out = spawnSync(
      Bun.which("bun") ?? "bun",
      [join(import.meta.dir, "..", "src", "launch-plan.ts"), "--help"],
      { encoding: "utf8", env: { ...process.env, HERDR_ENV: "0" } },
    );
    expect(out.stderr).toContain("[--detach]");
    expect(out.stderr).not.toContain("[--branch]");
  });

  test("the check of a detached launch is told --detach, and a branch launch is not", () => {
    const checkCall = (over: Partial<LaunchFlags>): string => {
      const l = launch({ checkOnly: true, ...over });
      const deps = fakeDeps({ worktree: "reuse", claims: 0, config: l.runDir });
      performLaunch(l, deps.deps);
      return deps.calls.find((call) => call.includes("launch.ts check")) ?? "";
    };
    // The check prints a `run/<slug> is free` row; a detached launch never asks for that branch.
    expect(checkCall({ branch: false })).toContain("--detach");
    expect(checkCall({ branch: true })).not.toContain("--detach");
  });

  test("the flags are the ones the shell used to parse", () => {
    expect(
      parseLaunchFlags([
        "--repo", "/r", "--issue", "81", "--slug", "s", "--template", "ticket-resolver1",
        "--branch", "--dry-run", "--no-warm", "--any-state", "--ignore-blockers", "--no-claims", "--prep-ran",
      ]),
    ).toEqual({
      repo: "/r",
      issue: "81",
      requested: "s",
      template: "ticket-resolver1",
      runFile: null,
      branch: true,
      dryRun: true,
      checkOnly: false,
      warm: false,
      noClaims: true,
      anyState: true,
      ignoreBlockers: true,
      prepRan: true,
      reuseLive: false,
    });
    expect(() => parseLaunchFlags(["--nope"])).toThrow("unknown argument");
    expect(() => parseLaunchFlags(["--issue"])).toThrow("needs a value");
  });
  describe("a run directory held by a live room (#80)", () => {
  const live = (agents: Record<string, string>): unknown => ({
    agents: Object.fromEntries(Object.entries(agents).map(([id, status]) => [id, { id, status }])),
  });

  test("only agents that did not report exiting count as live", () => {
    expect(liveRoom(live({}))).toEqual({ live: false, detail: "" });
    expect(liveRoom({ agents: {} })).toEqual({ live: false, detail: "" });
    expect(liveRoom(live({ lead: "exited", dev1: "exited" }))).toEqual({ live: false, detail: "" });
    expect(liveRoom(live({ lead: "exited", dev1: "busy" }))).toEqual({ live: true, detail: "dev1 busy" });
    expect(liveRoom(live({ lead: "idle", dev1: "busy" })).detail).toBe("lead idle, dev1 busy");
    // A killed room leaves the statuses it had: no process list is consulted, so this still reads live.
    expect(liveRoom(live({ lead: "starting" })).live).toBe(true);
    expect(liveRoom(live({ lead: "error" })).live).toBe(true);
  });

  // #209: a corrupt or schema-invalid state is unknown, not a dead room: the launch refuses instead of
  // writing into a directory it cannot read.
  test("damaged or invalid state reads as live and names the problem (#209)", () => {
    const cases: Array<[unknown, RegExp]> = [
      [null, /state is not an object/],
      [42, /state is not an object/],
      ["text", /state is not an object/],
      [[], /state is not an object/],
      [{}, /agents is missing or not an object/],
      [{ agents: null }, /agents is missing or not an object/],
      [{ agents: [] }, /agents is missing or not an object/],
      [{ agents: { dev1: null } }, /agent dev1 is not an object/],
      [{ agents: { dev1: "busy" } }, /agent dev1 is not an object/],
      [{ agents: { dev1: {} } }, /agent dev1 has no status/],
      [{ agents: { dev1: { status: 7 } } }, /agent dev1 has unknown status 7/],
      [{ agents: { dev1: { status: "weird" } } }, /agent dev1 has unknown status "weird"/],
    ];
    for (const [state, problem] of cases) {
      const verdict = liveRoom(state);
      expect(verdict.live).toBe(true);
      expect(verdict.damaged).toBe(true);
      expect(verdict.detail).toMatch(problem);
    }
  });

  test("a missing state file is absent; damaged, unreadable and valid files are distinguished (#209)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-room-"));
    try {
      expect(readRoomState(dir)).toEqual({ kind: "absent" });
      await writeFile(join(dir, "state.json"), "{ not json");
      expect(readRoomState(dir)).toEqual({ kind: "invalid", problem: "not valid JSON" });
      await writeFile(join(dir, "state.json"), '{"agents":');
      expect(readRoomState(dir)).toEqual({ kind: "invalid", problem: "not valid JSON" });
      await writeFile(join(dir, "state.json"), JSON.stringify(live({ dev1: "busy" })));
      expect(readRoomState(dir)).toEqual({ kind: "present", state: live({ dev1: "busy" }) });
      await rm(join(dir, "state.json"));
      await mkdir(join(dir, "state.json"));
      expect(readRoomState(dir).kind).toBe("invalid");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("damaged or invalid state refuses before anything runs, and --reuse-live starts it (#209)", async () => {
    const states = [
      "{ not json",
      '{"agents": {"dev1":',
      "42",
      "[]",
      "{}",
      '{"agents":[]}',
      '{"agents":{"dev1":null}}',
      '{"agents":{"dev1":{}}}',
      '{"agents":{"dev1":{"status":"weird"}}}',
    ];
    const dir = await mkdtemp(join(tmpdir(), "ah-damaged-"));
    try {
      await writeFile(join(dir, "run.resolved.yaml"), "name: room\n");
      const held = { ...launch(), runDir: dir };
      for (const body of states) {
        await writeFile(join(dir, "state.json"), body);
        const refused = fakeDeps({ worktree: "create", claims: 0, config: join(dir, "run.resolved.yaml") });
        expect(performLaunch(held, refused.deps)).toBe(1);
        expect(refused.calls).toEqual([]);
        expect(refused.boots()).toBe(0);
        const refusal = refused.writes.find((w) => w.includes("damaged or invalid state"));
        expect(refusal).toBeDefined();
        expect(refusal).toContain(`launch: refused — ${dir} has damaged or invalid state.json (`);

        const allowed = fakeDeps({ worktree: "create", claims: 0, config: join(dir, "run.resolved.yaml") });
        expect(performLaunch({ ...held, flags: { ...held.flags, reuseLive: true } }, allowed.deps)).toBe(0);
        expect(allowed.boots()).toBe(1);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a missing state file is not live and the launch proceeds (#209)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-empty-"));
    try {
      await writeFile(join(dir, "run.resolved.yaml"), "name: room\n");
      const held = { ...launch(), runDir: dir };
      const allowed = fakeDeps({ worktree: "create", claims: 0, config: join(dir, "run.resolved.yaml") });
      expect(performLaunch(held, allowed.deps)).toBe(0);
      expect(allowed.boots()).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the room check is the first step, and --reuse-live is the way past it", () => {
    expect(planLaunch(launch(), null).map((s) => s.kind).slice(0, 2)).toEqual(["room", "check"]);
    expect(planLaunch(launch({ reuseLive: true }), null).map((s) => s.kind).slice(0, 2)).toEqual(["check", "ask"]);
    expect(parseLaunchFlags(["--repo", "/r", "--reuse-live"]).reuseLive).toBe(true);
  });

  test("a live directory is refused before anything runs, and --reuse-live starts it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-live-"));
    try {
      await writeFile(join(dir, "state.json"), JSON.stringify(live({ lead: "idle", dev1: "busy" })));
      await writeFile(join(dir, "run.resolved.yaml"), "name: room\n");
      const held = { ...launch(), runDir: dir };

      const refused = fakeDeps({ worktree: "create", claims: 0, config: join(dir, "run.resolved.yaml") });
      expect(performLaunch(held, refused.deps)).toBe(1);
      expect(refused.calls).toEqual([]);
      expect(refused.boots()).toBe(0);
      const refusal = refused.writes.find((w) => w.includes("belongs to a room that has not finished"));
      expect(refusal).toBe(
        `launch: refused — ${dir} belongs to a room that has not finished (lead idle, dev1 busy); pass --reuse-live to launch into it anyway`,
      );

      const allowed = fakeDeps({ worktree: "create", claims: 0, config: join(dir, "run.resolved.yaml") });
      expect(performLaunch({ ...held, flags: { ...held.flags, reuseLive: true } }, allowed.deps)).toBe(0);
      expect(allowed.boots()).toBe(1);
      expect(allowed.calls.length).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a landed worktree after merge is not a warning (#169)", () => {
  const wrote = (worktree: string, base: string): string[] => {
    const writes: string[] = [];
    const deps = { ...defaultDeps(), write: (line: string) => void writes.push(line) } as LaunchDeps;
    reportMoved(worktree, base, deps);
    return writes;
  };
  const repo = async (prefix: string): Promise<{ dir: string; git: (args: string[]) => string }> => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    const git = (args: string[]): string => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).stdout ?? "";
    git(["init", "-q", "-b", "main"]);
    git(["-c", "user.name=t", "-c", "user.email=t@e.com", "commit", "-q", "--allow-empty", "-m", "base"]);
    return { dir, git };
  };
  const commit = (git: (args: string[]) => string, message: string): void => {
    git(["-c", "user.name=t", "-c", "user.email=t@e.com", "commit", "-q", "--allow-empty", "-m", message]);
  };

  test("a clean detached HEAD at the merged default-branch commit emits no warning", async () => {
    const { dir, git } = await repo("ah-landed-");
    try {
      const base = git(["rev-parse", "HEAD"]).trim();
      git(["checkout", "-q", "-b", "run/room"]);
      commit(git, "room one");
      commit(git, "room two");
      git(["checkout", "-q", "main"]);
      git(["merge", "-q", "--ff-only", "run/room"]);
      git(["checkout", "-q", "--detach", "main"]);
      git(["branch", "-d", "run/room"]);
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("HEAD");
      expect(wrote(dir, base)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unmerged moved worktree still gets the warning, and a dirty moved worktree does too", async () => {
    const unmerged = await repo("ah-unmerged-");
    try {
      const base = unmerged.git(["rev-parse", "HEAD"]).trim();
      unmerged.git(["checkout", "-q", "-b", "run/room"]);
      commit(unmerged.git, "room");
      unmerged.git(["checkout", "-q", "--detach", "HEAD"]);
      const lines = wrote(unmerged.dir, base);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("the worktree moved");
    } finally {
      await rm(unmerged.dir, { recursive: true, force: true });
    }

    const dirty = await repo("ah-dirty-");
    try {
      const base = dirty.git(["rev-parse", "HEAD"]).trim();
      dirty.git(["checkout", "-q", "-b", "run/room"]);
      commit(dirty.git, "room");
      dirty.git(["checkout", "-q", "main"]);
      dirty.git(["merge", "-q", "--ff-only", "run/room"]);
      dirty.git(["checkout", "-q", "--detach", "main"]);
      dirty.git(["branch", "-d", "run/room"]);
      await writeFile(join(dirty.dir, "dirty.txt"), "uncommitted\n");
      const lines = wrote(dirty.dir, base);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("the worktree moved");
    } finally {
      await rm(dirty.dir, { recursive: true, force: true });
    }
  });

  test("a no-commit room still reports nothing", async () => {
    const { dir, git } = await repo("ah-nocommit-");
    try {
      const base = git(["rev-parse", "HEAD"]).trim();
      expect(wrote(dir, base)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a worktree that is gone when the launcher looks (#146)", () => {
  test("a spawn whose working directory is missing is a failed call, not a throw", () => {
    // Measured: `Bun.spawnSync` with a missing `cwd` throws `ENOENT … posix_spawn 'git'` before it ever looks for
    // git — a message that sends the reader after a PATH problem that does not exist.
    const missing = join(tmpdir(), "ah-worktree-that-is-not-there");
    const result = defaultDeps().exec("git", ["-C", missing, "rev-parse", "HEAD"], missing);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
  });

  test("the report is one row naming the path, and it does not claim the worktree held still", () => {
    const gone = join(tmpdir(), "ah-worktree-that-is-not-there");
    const writes: string[] = [];
    const deps = { ...defaultDeps(), write: (line: string) => void writes.push(line) } as LaunchDeps;
    expect(() => reportMoved(gone, "15e21b6", deps)).not.toThrow();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("could not check the worktree");
    expect(writes[0]).toContain(gone);
    // Not the "did not move" reading: the check did not run, so the line says so.
    expect(writes[0]).not.toContain("past 15e21b6");
  });

  test("a worktree that is there and answers still reports a move, exactly as before", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ah-moved-gone-"));
    const worktree = join(dir, "worktree");
    try {
      await mkdir(worktree);
      const git = (args: string[]): string =>
        spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).stdout ?? "";
      git(["init", "-q", "-b", "main"]);
      git(["-c", "user.name=t", "-c", "user.email=t@e.com", "commit", "-q", "--allow-empty", "-m", "base"]);
      const base = git(["rev-parse", "HEAD"]).trim();
      // A clean but unmerged moved worktree still warns (#169).
      git(["checkout", "-q", "-b", "run/room"]);
      git(["-c", "user.name=t", "-c", "user.email=t@e.com", "commit", "-q", "--allow-empty", "-m", "room"]);

      const writes: string[] = [];
      const deps = { ...defaultDeps(), write: (line: string) => void writes.push(line) } as LaunchDeps;
      reportMoved(worktree, base, deps);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain("past");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
});
