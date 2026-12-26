// Every pointer and every test-title claim the docs make, checked against the tree.
//
// This is the probe that used to live in `probes/doc-pointers.ts` and ran nowhere: `probes/` is
// gitignored, so the docs could drift and CI would stay green. The tables below are the claims;
// nothing here counts anything, so a doc edit that moves a line fails here rather than later.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMeasurements } from "../src/prose-measurements";

const repo = new URL("..", import.meta.url).pathname;
const read = (p: string) => readFileSync(repo + p, "utf8");

// Template Markdown is discovered, so a new prompt joins the scan without an edit here.
const maintainedDocs = (): string[] => {
  const templates = (readdirSync(repo + "rooms/templates", { recursive: true, withFileTypes: true }) as Dirent[])
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => `${entry.parentPath}/${entry.name}`.replace(repo, ""));
  return ["AGENTS.md", "README.md", "docs/SPEC.md", "docs/STATUS.md", "docs/RUNBOOK.md", "docs/chat-room-issues.md", ...templates].map((file) => repo + file);
};

const scanMaintainedDocs = (files: readonly string[]): string[] =>
  files.flatMap((file) =>
    checkMeasurements(readFileSync(file, "utf8")).map(
      (diagnostic) => `${file}:${diagnostic.line} ${diagnostic.message}: ${diagnostic.text}`,
    ),
  );

describe("docs point at things that exist", () => {
  test("every file:line reference in decisions.md, STATUS.md, AGENTS.md and the retros resolves", () => {
    // `finance-hub:`-prefixed pointers are cross-repo and cannot be checked from this tree. A retro is a
    // dated record, so a pointer that stops resolving fails here rather than rotting quietly — the fix is
    // to write the search, not the line.
    const pointer = /\b(?:(finance-hub):)?((?:src|rooms|test|docs)\/[\w./-]+\.(?:ts|sh|md)):(\d+)(?:-(\d+))?\b/g;
    const retros = readdirSync(repo + "docs/retro")
      .filter((name) => name.endsWith(".md"))
      .map((name) => `docs/retro/${name}`);
    const bad: string[] = [];
    for (const doc of ["docs/decisions.md", "docs/STATUS.md", "AGENTS.md", ...retros]) {
      for (const [, otherRepo, file, from, to] of read(doc).matchAll(pointer)) {
        if (otherRepo !== undefined) continue;
        if (!existsSync(repo + file)) {
          bad.push(`${doc}: ${file} does not exist`);
          continue;
        }
        const lines = read(file).split("\n");
        const last = Number(to ?? from);
        if (lines.length < last) bad.push(`${doc}: ${file}:${last} is past the end (${lines.length} lines)`);
      }
    }
    expect(bad).toEqual([]);
  });

  test("every test title a STATUS row cites exists in the file it names", () => {
    const rows: Array<[string, string, string]> = [
      ["the preflight's verdict is fatal", "test/launch.test.ts", "no block is fatal"],
      ["the preflight's verdict is fatal", "test/launch.test.ts", "a clean block is green"],
      ["the template comes from the body", "test/launch.test.ts", "a body carrying a claims block wants the claims room"],
      ["the template comes from the body", "test/launch.test.ts", "a body without one wants the base room"],
      ["an issue names its run", "test/run-slug.test.ts", "a ticket names the run"],
      ["reuse / ordinal", "test/run-slug.test.ts", "a requested name that already carries a number is reused"],
      ["reuse / ordinal", "test/run-slug.test.ts", "a bare name an existing run carries is a rerun"],
      ["prep once", "test/launch.test.ts", "a refusal nobody has repaired yet runs the prep room once"],
      ["prep once", "test/launch.test.ts", "still refused after that pass stops instead of running prep again"],
      ["prep once", "test/launch.test.ts", "an explicit --template is the human's decision"],
      ["prep rules + exemption", "test/template-prompts.test.ts", "the prep room carries all nine repair rules"],
      ["prep rules + exemption", "test/template-prompts.test.ts", "is either gating or exempt, with a reason"],
    ];
    const bad = rows
      .filter(([, file, title]) => !existsSync(repo + file) || !read(file).includes(title))
      .map(([claim, file, title]) => `${claim}: ${file} has no "${title}"`);
    expect(bad).toEqual([]);
  });

  test("the launcher behaviour the docs describe is in the code", () => {
    const facts: Array<[string, string, string]> = [
      ["issue names the run", "src/run-slug.ts", "return `ticket-${issue}`"],
      ["reuse returns the seen name", "src/run-slug.ts", "if (sameName !== undefined) return sameName"],
      ["the shell only starts the plan", "rooms/launch.sh", 'exec bun "$HUDDLE_ROOT/src/launch-plan.ts"'],
      ["the plan names the cleanup step", "src/launch-plan.ts", '{ kind: "cleanup"'],
      ["a refusal removes the run dir", "src/launch-plan.ts", "rmSync(launch.runDir, { recursive: true, force: true })"],
      ["the branch is removed only when this launch created it", "src/launch-plan.ts", "facts.branchCreated && facts.branch"],
      ["the prep pass is a flag, not an environment variable", "src/launch-plan.ts", '"--prep-ran"'],
      ["the template line has one owner", "src/launch.ts", "export function templateFromRunFile"],
      ["the dry run stops in the plan", "src/launch-plan.ts", "dry run, not booting"],
      ["the run name is computed once, in TypeScript", "src/launch-plan.ts", "nextRunName"],
      ["explicit template wins", "src/launch.ts", "requested ?? templatePath(pickTemplate"],
      ["missing binary exits 2", "src/launch.ts", "return 2;"],
      ["disagreement exits 1", "src/launch.ts", "claimsRefused(rows) ? 1 : 0"],
      ["prepFirst decides", "src/launch.ts", "export function prepFirst"],
    ];
    const bad = facts
      .filter(([, file, needle]) => !existsSync(repo + file) || !read(file).includes(needle))
      .map(([claim, file, needle]) => `${claim}: ${file} does not contain ${JSON.stringify(needle)}`);
    expect(bad).toEqual([]);
  });

  test("every section pointer AGENTS.md makes names a heading in SPEC.md", () => {
    // "§12.1 is how to write a DoD bullet" is only a pointer if that heading exists. A renamed heading is
    // otherwise silent, which is how this one spent its life aimed at a section about ticket slices.
    const headings = [...read("docs/SPEC.md").matchAll(/^#{2,4} (\d+(?:\.\d+)?)[.\s]/gm)].map(([, num]) => num);
    const bad = [...read("AGENTS.md").matchAll(/§(\d+(?:\.\d+)?)/g)]
      .map(([, num]) => num)
      .filter((num) => !headings.includes(num))
      .map((num) => `AGENTS.md points at §${num}, which is not a heading in SPEC.md`);
    expect(bad).toEqual([]);
  });

  test("every commit sha the docs cite is a commit in this repo", () => {
    // A sha is the durable form of "the work behind this paragraph". All-digit tokens are values, not shas.
    const bad: string[] = [];
    for (const doc of ["docs/decisions.md", "docs/SPEC.md", "docs/STATUS.md", "AGENTS.md"]) {
      for (const [token] of read(doc).matchAll(/\b[0-9a-f]{7}\b/g)) {
        if (/^[0-9]+$/.test(token)) continue;
        try {
          execFileSync("git", ["cat-file", "-e", `${token}^{commit}`], { cwd: repo, stdio: "ignore" });
        } catch {
          bad.push(`${doc}: ${token} is not a commit`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  test("maintained prose has no copied measurements or mutable source-line citations", () => {
    expect(scanMaintainedDocs(maintainedDocs())).toEqual([]);
  });

  test("a copied measurement added to a covered file fails this gate", () => {
    // The scan is only worth running if it would reject a new violation, so feed it one.
    const dir = mkdtempSync(join(tmpdir(), "maintained-prose-"));
    try {
      const file = join(dir, "draft.md");
      writeFileSync(file, "## Problem\nThe repo contains 123 files.\n");
      const [diagnostic] = scanMaintainedDocs([file]);
      expect(diagnostic).toContain("The repo contains 123 files.");
      expect(scanMaintainedDocs([join(repo, "docs/RUNBOOK.md")])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
