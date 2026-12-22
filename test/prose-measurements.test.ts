import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdir, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditNumbers, checkMeasurements } from "../src/prose-measurements";

const clean = (text: string) => expect(checkMeasurements(text)).toEqual([]);
const flagged = (text: string) => expect(checkMeasurements(text).length).toBeGreaterThan(0);

describe("copied measurements in Markdown", () => {
  test.each([
    "The repo contains 123 files.",
    "The repo contains three files.",
    "There are 123 tests.",
    "The search returned 123 hits.",
    "24 claims passed yesterday.",
    "The repo contains\\n123 files.",
    // A bare digital count of a measured unit is a frozen measurement even with no verb in front of it: the total
    // is right until the next commit. Commits may state one, docs and tickets may not.
    "The suite is green: 750 tests, CI too.",
    "Four files changed and 19 rows moved.",
  ])("flags mutable inventory prose: %s", (text) => {
    flagged(text.replaceAll("\\n", "\n"));
  });

  test("a spelled number in ordinary prose stays clean", () => {
    // "two sources" is a fact about the design, not a measurement that moves when the tree does.
    clean("Two sources, because either can be missing.");
    clean("The room keeps one reader and one writer.");
  });

  test("flags source-line locations in prose and inline code", () => {
    flagged("The implementation is at src/example.ts:123.");
    flagged("See `src/example.ts:123` for the implementation.");
  });

  test("flags a prose line position with no derivation command", () => {
    flagged("The guard sits at line 364.");
    flagged("`routeReply` starts at line 357.");
    flagged("The guard spans lines 12-20.");
    flagged("The guard spans lines 12 to 20.");
    flagged("```text\nThe guard sits at line 364.\n```");
    flagged("```\nThe guard sits at line 364.\n```");
  });

  test.each([
    "A line-is row: the guard sits at line 92.",
    "The fixture's expect pins the guard at line 92.",
    "The check asserts the guard sits at line 92.",
  ])("keeps a position stated as the assertion: %s", (text) => {
    clean(text);
  });

  test.each([
    "It returns exactly line 42.",
    "It says one thing exactly: the guard sits at line 42.",
    "The assertions cover the guard at line 42.",
  ])("does not let an ordinary word excuse a copied position: %s", (text) => {
    // `exactly` and `assertions` appear in plain prose beside a position, so either one as an
    // escape would pass the defect this check exists to catch.
    flagged(text);
  });

  test.each([
    "The timeout must be 123 ms.",
    "Ticket #123 is blocked by issue #45.",
    "The run starts at 12:34 UTC on 2026-11-28.",
    "Open https://example.test:8443/docs.",
    "1. Keep three retries configured.",
    "Run `rg -n 'CURRENT_PATTERN' docs` to derive the current text.",
    "const regressionExpectedFiles = 123;",
    "```claims\n[{\"expect\":123}]\n```",
  ])("keeps requirement or machine syntax: %s", (text) => {
    clean(text);
  });

  test("historical measurements outside an evidence fence are still live prose", () => {
    flagged("Historical measurement from commit 910f142 on 2026-11-28: the repo contains 123 files.");
  });

  test("checks prose in plain and text fences, but skips supported command/code/data fences", () => {
    flagged("```text\nThe repo contains 123 files.\n```");
    flagged("```\nThe repo contains 123 files.\n```");
    clean("```sh\nrg -n '123 files' docs\n```");
    clean("The command `rg -n '123 files' docs` derives the current text.");
    clean("```ts\nconst expectedFiles = 123;\n```");
    clean("```json\n{\"expectedFiles\":123}\n```");
    // Syntactic exemptions are explicit: prose put inside an exempt fence is a documented bypass.
    clean("```ts\nThe repo contains 123 files.\n```");
  });

  test("indented code examples are not treated as prose", () => {
    clean("    const expectedFiles = 123;\n");
  });

  test("a nearby derivation command does not bless a copied answer", () => {
    flagged("$ rg --files | wc -l\nThe repo contains 123 files.\n");
  });

  test("valid evidence fences exempt captured output, malformed ones report a diagnostic", () => {
    clean("```evidence\nrevision: 910f142856970b9e6a46cf59b123bafeff1eca3e\nobserved: 2026-11-28\ncommand: rg --files | wc -l\noutput:\n123 files\n```");
    flagged("```evidence\nrevision: bad\nobserved: today\ncommand:\noutput:\n123 files\n```");
    flagged("```evidence\nrevision: 910f142\noutput:\n123 files\n```");
  });

  test("diagnostics name a source line and remediation", () => {
    const [diagnostic] = checkMeasurements("The repo contains 123 files.");
    expect(diagnostic).toMatchObject({ line: 1 });
    expect(diagnostic!.message).toContain("scoped command");
  });
});

describe("prose number audit", () => {
  test("flags prose timestamps and count words", () => {
    const [diagnostic] = auditNumbers("The room worked in three rounds after 05:43:13.");
    expect(diagnostic).toMatchObject({ line: 1 });
    expect(diagnostic!.message).toContain("three");
    expect(diagnostic!.message).toContain("05:43:13");
    expect(auditNumbers("Thirty rounds passed.")[0]?.message).toContain("Thirty");
    expect(auditNumbers("A hundred files moved.")[0]?.message).toContain("hundred");
    expect(auditNumbers("Two of the options were removed.")[0]?.message).toContain("Two");
  });

  test("allows Date and Dated headers, ids, shas, run names, paths, code and fenced output", () => {
    const text = [
      "Date: 2026-12-08 · one agent, one turn",
      "Dated: 2026-12-21 · six runs",
      "Ticket #186 and #187 fixed at 47f6b93 in run/005-monday-dec-22-01 and 021-saturday1.",
      "See `docs/runs/2026-12-21-004-monday-night-05.md` and `const expectedFiles = 123;`.",
      "```evidence\nrevision: " + "a".repeat(40) + "\nobserved: 2026-12-21\ncommand: echo 123\noutput:\n123 files\n```",
      "```bash\necho 123\n```",
    ].join("\n");
    expect(auditNumbers(text)).toEqual([]);
  });
});

describe("measurement-check CLI", () => {
  test("clean, violating and unreadable inputs have distinct exit codes and never change inputs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "measurement-cli-"));
    const cleanPath = join(dir, "clean.md");
    const badPath = join(dir, "bad.md");
    const missingPath = join(dir, "missing.md");
    const cli = join(import.meta.dir, "..", "src", "prose-measurements.ts");
    const run = (file: string) => Bun.spawnSync({ cmd: [process.execPath, cli, file], stdout: "pipe", stderr: "pipe" });
    try {
      await writeFile(cleanPath, "The timeout must be 123 ms.\n");
      await writeFile(badPath, "The repo contains 123 files.\n");
      const cleanBefore = await readFile(cleanPath, "utf8");
      const badBefore = await readFile(badPath, "utf8");

      const cleanResult = run(cleanPath);
      expect(cleanResult.exitCode).toBe(0);
      expect(cleanResult.stdout.toString()).toContain("clean.md");

      const badResult = run(badPath);
      expect(badResult.exitCode).toBe(1);
      expect(badResult.stderr.toString()).toContain("bad.md:1");
      expect(badResult.stderr.toString()).toContain("scoped command");

      const missingResult = run(missingPath);
      expect(missingResult.exitCode).toBe(2);
      expect(missingResult.stderr.toString()).toContain("cannot read");
      expect(await readFile(cleanPath, "utf8")).toBe(cleanBefore);
      expect(await readFile(badPath, "utf8")).toBe(badBefore);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// The ticket loop used to go: write the body to a scratch file, check the file, then file it. The
// scratch step is where a body reached the tracker with the defect the checker exists to catch, so
// the checker reads the bytes that get filed: piped stdin, and the issue body `gh` returns.
describe("measurement-check reads the body that gets filed", () => {
  const cli = join(import.meta.dir, "..", "src", "prose-measurements.ts");
  const dirty = "## Problem\nThe repo contains 123 files.\n";
  const clean = "## Problem\nThe timeout must be 123 ms.\n";

  /** One CLI run, with the streams as text so an absent stream cannot be read as an empty one. */
  function runCli(args: string[], cwd: string, input?: string, path?: string): { exitCode: number; stdout: string; stderr: string } {
    const result = Bun.spawnSync({
      cmd: [process.execPath, cli, ...args],
      cwd,
      env: path === undefined ? process.env : { ...process.env, PATH: `${path}:${process.env.PATH ?? ""}` },
      stdin: input === undefined ? "ignore" : new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: result.exitCode, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  }

  /**
   * A `gh` on PATH that records the argv and the working directory it was called with, and answers
   * whatever `answer` prints. The directory is recorded because `--repo` is the checkout `gh` runs in,
   * not gh's own `--repo` (which takes `OWNER/REPO`), so cwd is the half the argv cannot show.
   */
  async function stubGh(answer: string): Promise<{ dir: string; argv: () => Promise<string[]>; cwd: () => Promise<string>; run: (args: string[], input?: string) => { exitCode: number; stdout: string; stderr: string } }> {
    const dir = await mkdtemp(join(tmpdir(), "measurement-body-"));
    const bin = join(dir, "bin");
    const log = join(dir, "gh.log");
    await mkdir(bin);
    const gh = join(bin, "gh");
    await writeFile(gh, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\npwd >> '${log}.cwd'\n${answer}\n`, "utf8");
    await chmod(gh, 0o755);
    return {
      dir,
      argv: async () => (await readFile(log, "utf8")).trim().split("\n"),
      cwd: async () => (await readFile(`${log}.cwd`, "utf8")).trim(),
      run: (args, input) => runCli(args, dir, input, bin),
    };
  }

  test("--stdin prints the file form's diagnostics for the piped body, at the same exit code", async () => {
    const dir = await mkdtemp(join(tmpdir(), "measurement-stdin-"));
    try {
      const bad = runCli(["--stdin"], dir, dirty);
      expect(bad.exitCode).toBe(1);
      expect(bad.stderr).toContain("stdin:2");
      expect(bad.stderr).toContain("scoped command");
      const good = runCli(["--stdin"], dir, clean);
      expect(good.exitCode).toBe(0);
      expect(good.stdout).toBe("stdin: clean\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("--audit --stdin reports candidates, and skips allowed tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "measurement-audit-"));
    try {
      const dirty = runCli(["--stdin", "--audit"], dir, "The room worked in three rounds after 05:43:13.\n");
      expect(dirty.exitCode).toBe(1);
      expect(dirty.stderr).toContain("stdin:1");
      expect(dirty.stderr).toContain("three");
      expect(dirty.stderr).toContain("05:43:13");
      const clean = runCli(
        ["--stdin", "--audit"],
        dir,
        "Dated: 2026-12-21 · one agent\nTicket #186 fixed at 47f6b93 in run/005-monday-dec-22-01.\n",
      );
      expect(clean.exitCode).toBe(0);
      expect(clean.stdout).toBe("stdin: clean\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("--audit with no paths scans docs/runs and docs/chat-room-issues.md", async () => {
    const dir = await mkdtemp(join(tmpdir(), "measurement-audit-default-"));
    try {
      await mkdir(join(dir, "docs", "runs"), { recursive: true });
      await writeFile(join(dir, "docs", "runs", "2026-12-21-001-test.md"), "The room worked in three rounds.\n");
      await writeFile(join(dir, "docs", "chat-room-issues.md"), "Two runs closed.\n");
      const run = runCli(["--audit"], dir);
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("docs/runs/2026-12-21-001-test.md:1");
      expect(run.stderr).toContain("docs/chat-room-issues.md:1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("--issue asks gh for the body by name, and reports the diagnostics in the file form's shape", async () => {
    const stub = await stubGh(`printf '%s' '{"body":"## Problem\\nThe repo contains 123 files.\\n"}'`);
    try {
      const dirtyRun = stub.run(["--issue", "136"]);
      expect(dirtyRun.exitCode).toBe(1);
      expect(dirtyRun.stderr).toContain("#136:2");
      expect(await stub.argv()).toEqual(["issue view 136 --json body"]);
    } finally {
      await rm(stub.dir, { recursive: true, force: true });
    }
    // A clean body is the same path with a different answer, so a green exit is the checker's verdict
    // and not the stub's silent default.
    const cleanStub = await stubGh(`printf '%s' '{"body":"## Problem\\nThe timeout must be 123 ms.\\n"}'`);
    try {
      const cleanRun = cleanStub.run(["--issue", "136"]);
      expect(cleanRun.exitCode).toBe(0);
      expect(cleanRun.stdout).toBe("#136: clean\n");
    } finally {
      await rm(cleanStub.dir, { recursive: true, force: true });
    }
  });

  test("--issue runs gh in --repo as a directory, and never passes it as gh's own --repo", async () => {
    const stub = await stubGh(`printf '%s' '{"body":"## Problem\\nThe repo contains 123 files.\\n"}'`);
    try {
      const checkout = join(stub.dir, "checkout");
      await mkdir(checkout);
      const run = stub.run(["--issue", "136", "--repo", checkout]);
      expect(run.exitCode).toBe(1);
      // gh's `--repo` takes `OWNER/REPO`, so `--repo .` — the ticket's own shape — is a path, and the
      // repository is the one gh resolves from the directory it runs in.
      expect(await stub.argv()).toEqual(["issue view 136 --json body"]);
      // `pwd` reports the resolved path, and on macOS a /var temp dir resolves through /private.
      expect(await stub.cwd()).toBe(realpathSync(checkout));
    } finally {
      await rm(stub.dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["a gh that fails", `printf 'no such issue\\n' >&2; exit 1`, "cannot read issue #136: no such issue"],
    ["an answer that is not JSON", `printf 'not json'`, "cannot read issue #136: gh did not return JSON"],
    ["an answer with no body field", `printf '%s' '{"title":"x"}'`, "cannot read issue #136: gh returned no body field"],
  ])("%s is a refusal naming what could not be read, not an empty check that passes", async (_label, answer, message) => {
    const stub = await stubGh(answer);
    try {
      const run = stub.run(["--issue", "136"]);
      expect(run.exitCode).toBe(2);
      expect(run.stderr).toContain(message);
      expect(run.stdout).toBe("");
    } finally {
      await rm(stub.dir, { recursive: true, force: true });
    }
  });

  test("an issue that really has no body is a clean read, not a refusal borrowed from a failed one", async () => {
    // The read succeeded, so there is nothing to refuse: `checkMeasurements("")` is legitimately clean.
    // Refusing here would let a working `gh` look like a broken one.
    const stub = await stubGh(`printf '%s' '{"body":""}'`);
    try {
      const run = stub.run(["--issue", "136"]);
      expect(run.exitCode).toBe(0);
      expect(run.stdout).toBe("#136: clean\n");
      expect(run.stderr).toBe("");
    } finally {
      await rm(stub.dir, { recursive: true, force: true });
    }
  });

  test.each([
    [["--stdin", "draft.md"], /--stdin and a path are exclusive; got --stdin and draft\.md/],
    [["--issue", "136", "draft.md"], /--issue and a path are exclusive; got --issue 136 and draft\.md/],
    [["--stdin", "--issue", "136"], /--stdin and --issue are exclusive/],
  ])("a source that disagrees with itself is a usage error naming both: %j", async (args, message) => {
    const dir = await mkdtemp(join(tmpdir(), "measurement-usage-"));
    try {
      await writeFile(join(dir, "draft.md"), clean, "utf8");
      const run = runCli(args, dir, clean);
      // Exit 2, not a silent win for the source that parsed first: the body checked was the point.
      expect(run.exitCode).toBe(2);
      expect(run.stderr).toMatch(message);
      expect(run.stdout).toBe("");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a missing file and a missing issue are refusals that cannot pass for each other", async () => {
    const dir = await mkdtemp(join(tmpdir(), "measurement-missing-"));
    try {
      const file = runCli(["missing.md"], dir);
      expect(file.exitCode).toBe(2);
      expect(file.stderr).toContain("cannot read missing.md");
      const stub = await stubGh(`exit 1`);
      try {
        const issue = stub.run(["--issue", "136"]);
        expect(issue.exitCode).toBe(2);
        expect(issue.stderr).toContain("cannot read issue #136");
        expect(issue.stderr).not.toContain("cannot read #136");
      } finally {
        await rm(stub.dir, { recursive: true, force: true });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
