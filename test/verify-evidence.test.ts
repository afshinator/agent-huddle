import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyEvidence } from "../scripts/verify-evidence";

const probes = join(import.meta.dir, "..", "probes");

function fixture(): string {
	mkdirSync(probes, { recursive: true });
	return mkdtempSync(join(probes, "verify-evidence-test-"));
}

function writeEvidence(root: string, run: string, command: string, output: string): void {
	const dir = join(root, "docs", "runs");
	mkdirSync(dir, { recursive: true });
	const fence = [
		"```evidence",
		`revision: ${"a".repeat(40)}`,
		"observed: 2026-12-21",
		`command: ${command}`,
		"output:",
		output,
		"```",
	].join("\n");
	writeFileSync(join(dir, `2026-12-21-${run}.md`), `# fixture\n\n${fence}\n`, "utf8");
}

function cleanup(root: string): void {
	rmSync(root, { recursive: true, force: true });
}

/**
 * The repo's own notes, replayed on the machine that has the artefacts they cite. `_run/` is gitignored,
 * so this returns early in CI and is a real check wherever notes are written: a fence whose output moved
 * because its room is still speaking fails here instead of drifting silently until someone runs the script.
 */
test("the repository's own run notes replay against the artefacts on this machine", () => {
	const repo = join(import.meta.dir, "..");
	if (!existsSync(join(repo, "_run"))) return; // no artefacts: nothing to replay
	const result = Bun.spawnSync({
		cmd: [process.execPath, join(repo, "scripts", "verify-evidence.ts")],
		cwd: repo,
		stdout: "pipe",
		stderr: "pipe",
	});
	const output = `${result.stdout.toString()}${result.stderr.toString()}`;
	expect(output).not.toContain(": drift:");
	expect(result.exitCode).toBe(0);
});

describe("evidence replay", () => {
	test("replays a run-dir command against the checkout's _run, matching output", () => {
		const root = fixture();
		try {
			mkdirSync(join(root, "_run", "321-fixture"), { recursive: true });
			writeFileSync(join(root, "_run", "321-fixture", "sample.txt"), "alpha\n");
			writeEvidence(root, "321-fixture", "cd ~/Documents/dev/agent-huddle/_run/321-fixture && cat sample.txt", "alpha");
			expect(verifyEvidence(root)).toEqual({ problems: [], skips: [] });
		} finally {
			cleanup(root);
		}
	});

	test("reports drift at the fence line when the recorded output is stale", () => {
		const root = fixture();
		try {
			mkdirSync(join(root, "docs", "runs"), { recursive: true });
			mkdirSync(join(root, "_run", "321-fixture"), { recursive: true });
			writeFileSync(join(root, "_run", "321-fixture", "sample.txt"), "alpha\n");
			writeEvidence(root, "321-fixture", "cd ~/Documents/dev/agent-huddle/_run/321-fixture && cat sample.txt", "beta");
			const result = verifyEvidence(root);
			expect(result.skips).toEqual([]);
			expect(result.problems).toEqual([
				{
					file: join("docs", "runs", "2026-12-21-321-fixture.md"),
					line: 3,
					kind: "drift",
					detail: "expected beta, printed alpha",
				},
			]);
		} finally {
			cleanup(root);
		}
	});

	test("skips a run-dir command with the missing path when gitignored artefacts are absent", () => {
		const root = fixture();
		try {
			writeEvidence(root, "321-fixture", "cd ~/Documents/dev/agent-huddle/_run/321-fixture && cat sample.txt", "alpha");
			const result = verifyEvidence(root);
			expect(result.problems).toEqual([]);
			expect(result.skips).toHaveLength(1);
			expect(result.skips[0]).toMatchObject({
				file: join("docs", "runs", "2026-12-21-321-fixture.md"),
				line: 3,
			});
			expect(result.skips[0]!.detail).toContain("_run/321-fixture not found");
		} finally {
			cleanup(root);
		}
	});

	test("replays a repo-only command even when the filename's run directory is missing", () => {
		const root = fixture();
		try {
			writeFileSync(join(root, "value.txt"), "repo-value\n");
			writeEvidence(root, "321-fixture", "cd ~/Documents/dev/agent-huddle && cat value.txt", "repo-value");
			expect(verifyEvidence(root)).toEqual({ problems: [], skips: [] });
		} finally {
			cleanup(root);
		}
	});

	test("replays a multiline evidence command until its output marker", () => {
		const root = fixture();
		try {
			mkdirSync(join(root, "_run", "321-fixture"), { recursive: true });
			writeFileSync(join(root, "_run", "321-fixture", "sample.txt"), "alpha\n");
			const command = [
				"cd ~/Documents/dev/agent-huddle/_run/321-fixture && bun -e '",
				'const fs = require("fs");',
				'console.log(fs.readFileSync("sample.txt", "utf8").trim());',
				"'",
			].join("\n");
			writeEvidence(root, "321-fixture", command, "alpha");
			expect(verifyEvidence(root)).toEqual({ problems: [], skips: [] });
		} finally {
			cleanup(root);
		}
	});

	test("reports a non-rg exit 1 as unrunnable instead of a zero", () => {
		const root = fixture();
		try {
			writeEvidence(root, "321-fixture", "false", "0");
			const result = verifyEvidence(root);
			expect(result.problems).toEqual([
				{
					file: join("docs", "runs", "2026-12-21-321-fixture.md"),
					line: 3,
					kind: "unrunnable",
					detail: "command exited 1",
				},
			]);
		} finally {
			cleanup(root);
		}
	});

	test("reports a failed upstream pipeline command as unrunnable even when rg exits 1 too", () => {
		const root = fixture();
		try {
			writeEvidence(root, "321-fixture", "false | rg definitely-absent", "0");
			const result = verifyEvidence(root);
			expect(result.problems).toEqual([
				{
					file: join("docs", "runs", "2026-12-21-321-fixture.md"),
					line: 3,
					kind: "unrunnable",
					detail: "command exited 1",
				},
			]);
		} finally {
			cleanup(root);
		}
	});

	test("keeps ripgrep exit 1 with no matches as a zero", () => {
		const root = fixture();
		try {
			writeFileSync(join(root, "sample.txt"), "alpha\n");
			writeEvidence(root, "321-fixture", "cd ~/Documents/dev/agent-huddle && rg definitely-absent sample.txt", "0");
			expect(verifyEvidence(root)).toEqual({ problems: [], skips: [] });
		} finally {
			cleanup(root);
		}
	});

	test("does not treat a relative search pattern as a missing script", () => {
		const root = fixture();
		try {
			writeFileSync(join(root, "sample.txt"), "alpha\n");
			writeEvidence(root, "321-fixture", "cd ~/Documents/dev/agent-huddle && rg -n ./needle sample.txt", "0");
			expect(verifyEvidence(root)).toEqual({ problems: [], skips: [] });
		} finally {
			cleanup(root);
		}
	});

	test("does not skip quoted output that looks like a missing bun script", () => {
		const root = fixture();
		try {
			writeEvidence(root, "321-fixture", "printf 'bun run ./missing-probe.ts'", "bun run ./missing-probe.ts");
			expect(verifyEvidence(root)).toEqual({ problems: [], skips: [] });
		} finally {
			cleanup(root);
		}
	});

	test("does not treat a relative argument after bun -e as a script", () => {
		const root = fixture();
		try {
			writeEvidence(root, "321-fixture", `bun -e 'console.log("ok")' ./missing-probe.ts`, "ok");
			expect(verifyEvidence(root)).toEqual({ problems: [], skips: [] });
		} finally {
			cleanup(root);
		}
	});

	test("resolves a bun script relative to the command's cd target", () => {
		const root = fixture();
		try {
			mkdirSync(join(root, "_run", "321-fixture"), { recursive: true });
			writeFileSync(join(root, "_run", "321-fixture", "probe.ts"), `console.log("probe-ok");\n`);
			writeEvidence(root, "321-fixture", "cd ~/Documents/dev/agent-huddle/_run/321-fixture && bun run ./probe.ts", "probe-ok");
			expect(verifyEvidence(root)).toEqual({ problems: [], skips: [] });
		} finally {
			cleanup(root);
		}
	});

	test("follows cd .. and reports a missing script outside checkout root as unrunnable", () => {
		const root = fixture();
		try {
			mkdirSync(join(root, "_run", "321-fixture"), { recursive: true });
			writeFileSync(join(root, "_run", "321-fixture", "probe.ts"), `console.log("probe-ok");\n`);
			writeEvidence(root, "321-fixture", "cd ~/Documents/dev/agent-huddle/_run/321-fixture && cd .. && bun run ./probe.ts", "probe-ok");
			const result = verifyEvidence(root);
			expect(result.skips).toEqual([]);
			expect(result.problems).toHaveLength(1);
			expect(result.problems[0]).toMatchObject({
				file: join("docs", "runs", "2026-12-21-321-fixture.md"),
				line: 3,
				kind: "unrunnable",
			});
			expect(result.problems[0]!.detail).toContain("command exited 1");
		} finally {
			cleanup(root);
		}
	});

	test("does not skip when a cd target is missing", () => {
		const root = fixture();
		try {
			mkdirSync(join(root, "_run", "321-fixture"), { recursive: true });
			writeEvidence(root, "321-fixture", "cd ~/Documents/dev/agent-huddle/_run/321-fixture && cd absent && bun run ./probe.ts", "ok");
			const result = verifyEvidence(root);
			expect(result.skips).toEqual([]);
			expect(result.problems).toHaveLength(1);
			expect(result.problems[0]).toMatchObject({ kind: "unrunnable", line: 3 });
		} finally {
			cleanup(root);
		}
	});

	test("skips a command whose referenced relative script is not present", () => {
		const root = fixture();
		try {
			writeEvidence(root, "321-fixture", "PI_TEST_INTEGRATION=1 bun run ./missing-probe.ts", "{}");
			const result = verifyEvidence(root);
			expect(result.problems).toEqual([]);
			expect(result.skips).toHaveLength(1);
			expect(result.skips[0]!.detail).toContain("./missing-probe.ts not found under checkout");
		} finally {
			cleanup(root);
		}
	});

	test("skips a _run-root command that reads a missing sibling run directory", () => {
		const root = fixture();
		try {
			mkdirSync(join(root, "_run", "001-alpha"), { recursive: true });
			writeEvidence(
				root,
				"002-beta",
				`cd ~/Documents/dev/agent-huddle/_run && test -d 001-alpha && test -d 002-beta && printf ok`,
				"ok",
			);
			const result = verifyEvidence(root);
			expect(result.problems).toEqual([]);
			expect(result.skips).toHaveLength(1);
			expect(result.skips[0]!.detail).toContain("_run/002-beta not found");
			expect(result.skips[0]!.detail).not.toContain("_run/001-alpha");
		} finally {
			cleanup(root);
		}
	});
});
