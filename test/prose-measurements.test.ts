import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMeasurements } from "../src/prose-measurements";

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
