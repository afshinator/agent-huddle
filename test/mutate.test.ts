import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyMutation,
  backupPath,
  describeVerdict,
  insideTree,
  MutationRefusal,
  runMutation,
  type Runner,
} from "../src/mutate";

const repo = join(import.meta.dir, "..");
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A project tree of its own, with one source file and one runner whose verdicts the case chooses. */
async function fixture(): Promise<{ root: string; file: string; source: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "ah-mutate-"));
  await mkdir(join(root, "src"), { recursive: true });
  const source = "export const answer = 1;\nexport const other = 2;\n";
  const file = join(root, "src", "thing.ts");
  await writeFile(file, source, "utf8");
  return { root, file, source, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** A runner that reports the exit codes in order, and records how many times it was asked. */
function sequence(...exits: number[]): Runner & { calls: number } {
  let calls = 0;
  const run = (): number => {
    const exit = exits[Math.min(calls, exits.length - 1)]!;
    calls += 1;
    return exit;
  };
  // A define, not `Object.assign`: assign copies a getter's value at the moment it runs, which pinned the
  // count at zero and made the assertion about call ordering pass for the wrong reason.
  Object.defineProperty(run, "calls", { get: () => calls });
  return run as unknown as Runner & { calls: number };
}

describe("applying one mutation to one substring", () => {
  test("replaces the single occurrence", () => {
    expect(applyMutation("const a = 1;", "1", "2")).toBe("const a = 2;");
  });

  test("refuses a substring the file does not contain, naming both", () => {
    // The stale-substring case: without this, the run would test a file the author did not change and the
    // verdict would be evidence about nothing.
    expect(() => applyMutation("const a = 1;", "const b = 9;", "x", "src/thing.ts")).toThrow(/src\/thing\.ts does not contain "const b = 9;"/);
  });

  test("refuses a substring that occurs more than once, naming the file", () => {
    // Strict uniqueness: replacing the first match can mutate a different call site than the author meant,
    // and a red suite is then evidence about the wrong line.
    expect(() => applyMutation("a();\na();\n", "a();", "b();", "src/thing.ts")).toThrow(/more than one place/);
  });

  test("refuses an empty substring or an identical replacement, which would change nothing", () => {
    expect(() => applyMutation("x", "", "y")).toThrow(MutationRefusal);
    expect(() => applyMutation("x", "x", "x")).toThrow(/identical/);
  });
});

describe("the paths a mutation may touch", () => {
  test("a path inside the tree resolves, and one climbing out is refused", async () => {
    const { root, file, cleanup } = await fixture();
    try {
      // The resolved path, because that is where the bytes land: on macOS a temp root resolves through /private.
      expect(insideTree("src/thing.ts", root)).toBe(realpathSync(file));
      expect(() => insideTree("../outside.ts", root)).toThrow(/outside the project tree/);
      expect(() => insideTree("/etc/passwd", root)).toThrow(/outside the project tree/);
    } finally {
      await cleanup();
    }
  });

  test("a symlink inside the tree that points out of it is refused", async () => {
    // The check is about where the bytes land, not how the path was spelled.
    const { root, cleanup } = await fixture();
    const outside = await mkdtemp(join(tmpdir(), "ah-outside-"));
    try {
      const target = join(outside, "real.ts");
      await writeFile(target, "export const x = 1;\n", "utf8");
      await symlink(target, join(root, "src", "link.ts"));
      expect(() => insideTree("src/link.ts", root)).toThrow(/outside the project tree/);
    } finally {
      await cleanup();
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("the dance", () => {
  test("a mutation the command catches is red-then-green, and the file comes back byte for byte", async () => {
    const { root, file, source, cleanup } = await fixture();
    try {
      const run = sequence(1, 0);
      const verdict = runMutation({ file: "src/thing.ts", from: "answer = 1", to: "answer = 99", command: ["true"], root }, run);
      expect(verdict).toEqual({ kind: "red-then-green", file: realpathSync(file) });
      expect(run.calls).toBe(2);
      // Byte for byte, by hash: `.gitignore` has `*.bak`, so a leftover copy is invisible to `git status`.
      expect(digest(await readFile(file, "utf8"))).toBe(digest(source));
      expect(existsSync(backupPath(file, root))).toBe(false);
      // And nothing under the mutation scratch either.
      expect(existsSync(join(root, "_run", "mutations"))).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("a mutation the command does not notice is a vacuous case, reported as one, not as success", async () => {
    const { root, file, cleanup } = await fixture();
    try {
      // A comment change: the suite stays green, which is the finding the convention exists to catch.
      const run = sequence(0, 0);
      const verdict = runMutation({ file: "src/thing.ts", from: "export const other", to: "// export const other", command: ["true"], root }, run);
      expect(verdict).toEqual({ kind: "green-with-mutation", file: realpathSync(file) });
      const report = describeVerdict(verdict);
      expect(report.text).toContain("vacuous");
      expect(report.exit).toBe(1);
      // It still restored, so a failed verification does not leave the tree mutated.
      expect(existsSync(backupPath(file, root))).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("a command that still fails after the restore is reported as a broken tree", async () => {
    const { root, file, source, cleanup } = await fixture();
    try {
      const run = sequence(1, 1);
      const verdict = runMutation({ file: "src/thing.ts", from: "answer = 1", to: "answer = 99", command: ["true"], root }, run);
      expect(verdict.kind).toBe("red-after-restore");
      expect(describeVerdict(verdict).exit).toBe(1);
      // Restored anyway: the verdict is about the tree, not an excuse to leave it mutated.
      expect(digest(await readFile(file, "utf8"))).toBe(digest(source));
    } finally {
      await cleanup();
    }
  });

  test("a stale substring is refused before anything is written", async () => {
    const { root, file, source, cleanup } = await fixture();
    try {
      const before = (await stat(file)).mtimeMs;
      const run = sequence(1, 0);
      const verdict = runMutation({ file: "src/thing.ts", from: "not in the file", to: "x", command: ["true"], root }, run);
      expect(verdict.kind).toBe("refused");
      // No command ran, the bytes are identical, and the file was not even rewritten.
      expect(run.calls).toBe(0);
      expect(digest(await readFile(file, "utf8"))).toBe(digest(source));
      expect((await stat(file)).mtimeMs).toBe(before);
      expect(existsSync(join(root, "_run"))).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("a file that cannot be read is a refusal like every other bad input, not a stack trace", async () => {
    const { root, cleanup } = await fixture();
    try {
      const run = sequence(1, 0);
      const verdict = runMutation({ file: "src/absent.ts", from: "x", to: "y", command: ["true"], root }, run);
      expect(verdict.kind).toBe("refused");
      expect(verdict.kind === "refused" ? verdict.message : "").toContain("cannot read src/absent.ts");
      expect(run.calls).toBe(0);
    } finally {
      await cleanup();
    }
  });

  test("a refused path outside the tree leaves the tree alone", async () => {
    const { root, cleanup } = await fixture();
    const outside = await mkdtemp(join(tmpdir(), "ah-outside-"));
    try {
      const target = join(outside, "victim.ts");
      await writeFile(target, "keep me\n", "utf8");
      const run = sequence(1, 0);
      const verdict = runMutation({ file: target, from: "keep", to: "lose", command: ["true"], root }, run);
      expect(verdict.kind).toBe("refused");
      expect(run.calls).toBe(0);
      expect(await readFile(target, "utf8")).toBe("keep me\n");
    } finally {
      await cleanup();
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("a runner that throws still leaves the file restored, which is the harder case for a `finally`", async () => {
    const { root, file, source, cleanup } = await fixture();
    try {
      // A throw is stronger than a signal: a signalled child returns a status, while a throw unwinds through
      // the `finally` the same way an exception does.
      const thrower: Runner = () => {
        throw new Error("the command was killed");
      };
      expect(() => runMutation({ file: "src/thing.ts", from: "answer = 1", to: "answer = 99", command: ["true"], root }, thrower)).toThrow(
        /killed/,
      );
      expect(digest(await readFile(file, "utf8"))).toBe(digest(source));
      expect(existsSync(backupPath(file, root))).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("a child command that kills itself restores the file, through the real CLI", async () => {
    // The DoD's own wording, literally: the child is killed mid-run. A signalled child returns `status: null`,
    // which the CLI reads as a failure — so the mutation half is red, the restore still runs, and the second
    // run is asked of a child that now succeeds. This case is the one the throw above stands in for, and the
    // pair is why neither is a proxy for the other.
    const root = await mkdtemp(join(tmpdir(), "ah-mutate-kill-"));
    try {
      await mkdir(join(root, "src"), { recursive: true });
      const source = "export const answer = 1;\n";
      const file = join(root, "src", "thing.ts");
      await writeFile(file, source, "utf8");
      const marker = join(root, "first-run");
      const check = join(root, "check.sh");
      // Kill itself on the first run only; after the restore it behaves like a suite that passes.
      await writeFile(
        check,
        `#!/bin/sh\nif [ ! -f '${marker}' ]; then touch '${marker}'; kill -9 $$; fi\ngrep -q 'answer = 1;' '${file}'\n`,
        "utf8",
      );
      await chmod(check, 0o755);
      const cli = join(repo, "scripts", "mutate.ts");
      const result = Bun.spawnSync({
        cmd: [process.execPath, cli, "--file", "src/thing.ts", "--from", "answer = 1;", "--to", "answer = 99;", "--", "sh", "check.sh"],
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      // The command failed with the mutation because it killed itself, and passed after the restore.
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("red with the mutation, green after restore");
      expect(digest(await readFile(file, "utf8"))).toBe(digest(source));
      expect(await readdir(join(root, "_run", "mutations")).catch(() => [])).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("the command line", () => {
  const cli = join(repo, "scripts", "mutate.ts");

  async function scratchRepo(): Promise<{ root: string; file: string; source: string; cleanup: () => Promise<void> }> {
    const root = await mkdtemp(join(tmpdir(), "ah-mutate-cli-"));
    await mkdir(join(root, "src"), { recursive: true });
    const source = "export const answer = 1;\n";
    const file = join(root, "src", "thing.ts");
    await writeFile(file, source, "utf8");
    const check = join(root, "check.sh");
    // Green when the mutation is absent, red when `1` became `99`.
    await writeFile(check, `#!/bin/sh\ngrep -q 'answer = 1;' '${file}'\n`, "utf8");
    await chmod(check, 0o755);
    return { root, file, source, cleanup: () => rm(root, { recursive: true, force: true }) };
  }

  test("red with the mutation and green without it, in one call, with the file unchanged afterwards", async () => {
    const { root, file, source, cleanup } = await scratchRepo();
    try {
      const result = Bun.spawnSync({
        cmd: [process.execPath, cli, "--file", "src/thing.ts", "--from", "answer = 1;", "--to", "answer = 99;", "--", "sh", "check.sh"],
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("red with the mutation, green after restore");
      expect(digest(await readFile(file, "utf8"))).toBe(digest(source));
      expect(await readdir(join(root, "_run", "mutations")).catch(() => [])).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  test("a vacuous case exits non-zero, so a caller cannot read it as success", async () => {
    const { root, cleanup } = await scratchRepo();
    try {
      // The command ignores the file, so it is green either way.
      const result = Bun.spawnSync({
        cmd: [process.execPath, cli, "--file", "src/thing.ts", "--from", "answer = 1;", "--to", "answer = 99;", "--", "true"],
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("vacuous");
    } finally {
      await cleanup();
    }
  });

  test("a path outside the tree, and a stale substring, are both refused with exit 2", async () => {
    const { root, cleanup } = await scratchRepo();
    try {
      const run = (args: string[]) =>
        Bun.spawnSync({ cmd: [process.execPath, cli, ...args], cwd: root, stdout: "pipe", stderr: "pipe" });
      const outside = run(["--file", "../victim.ts", "--from", "a", "--to", "b", "--", "true"]);
      expect(outside.exitCode).toBe(2);
      expect(outside.stderr.toString()).toContain("outside the project tree");
      const stale = run(["--file", "src/thing.ts", "--from", "not here", "--to", "b", "--", "true"]);
      expect(stale.exitCode).toBe(2);
      expect(stale.stderr.toString()).toContain("does not contain");
    } finally {
      await cleanup();
    }
  });

  test("a missing command after `--`, or a missing flag, is a usage refusal rather than a silent run", async () => {
    const { root, file, source, cleanup } = await scratchRepo();
    try {
      const run = (args: string[]) =>
        Bun.spawnSync({ cmd: [process.execPath, cli, ...args], cwd: root, stdout: "pipe", stderr: "pipe" });
      const noCommand = run(["--file", "src/thing.ts", "--from", "answer = 1;", "--to", "answer = 99;"]);
      expect(noCommand.exitCode).toBe(2);
      expect(noCommand.stderr.toString()).toContain("no command after `--`");
      const noFrom = run(["--file", "src/thing.ts", "--to", "x", "--", "true"]);
      expect(noFrom.exitCode).toBe(2);
      expect(noFrom.stderr.toString()).toContain("--from is required");
      expect(digest(await readFile(file, "utf8"))).toBe(digest(source));
    } finally {
      await cleanup();
    }
  });
});
