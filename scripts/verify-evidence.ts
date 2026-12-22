#!/usr/bin/env bun
/**
 * Replays the ```evidence fences in docs/runs/*.md against this checkout (#186).
 *
 * Run fences only when their referenced _run/<dir> artifacts exist: those directories are
 * gitignored, so a clean clone or worktree skips them with a reason instead of failing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import process from "node:process";
import { multiset } from "../src/vendor/measure-check";

export type Problem = { kind: "drift" | "unrunnable"; file: string; line: number; detail: string };
export type Skip = { file: string; line: number; detail: string };
export type Verification = { problems: Problem[]; skips: Skip[] };

type Evidence = { line: number; command: string; output: string };

const EVIDENCE_FENCE = /```evidence\n([\s\S]*?)\n```/g;

/**
 * The vendored figures() reads only the first `command:` line, but evidence commands can
 * span lines (a `bun -e '` script). Parse the fence here until the `output:` marker.
 */
function evidenceEntries(text: string): Evidence[] {
	const entries: Evidence[] = [];
	for (const match of text.matchAll(EVIDENCE_FENCE)) {
		const lines = (match[1] ?? "").split("\n");
		const commandAt = lines.findIndex((line) => line.startsWith("command:"));
		const outputAt = lines.findIndex((line) => /^output:[ \t]*$/.test(line));
		if (commandAt === -1 || outputAt === -1 || outputAt <= commandAt) continue;
		const first = lines[commandAt]!.slice("command:".length).trim();
		const command = [first, ...lines.slice(commandAt + 1, outputAt)].join("\n").trim();
		const output = lines.slice(outputAt + 1).join("\n").trimEnd();
		entries.push({ line: text.slice(0, match.index ?? 0).split("\n").length, command, output });
	}
	return entries;
}

const REPO_PREFIX = /(?:~|\/Users\/[^/\s]+)\/Documents\/dev\/agent-huddle/g;

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function rewriteCommand(command: string, root: string): string {
	return command.replace(REPO_PREFIX, shellQuote(root));
}

function leadingCdTarget(command: string): string | null {
	const match = /^\s*cd\s+([^\s;&|]+)/.exec(command);
	return match?.[1] ?? null;
}

function runDirTarget(target: string): string | null {
	if (!/(?:^|\/)_run(?:\/|$)/.test(target)) return null;
	const specific = /\/_run\/([\w.-]+)\/?$/.exec(target)?.[1];
	return specific === undefined ? "_run" : `_run/${specific}`;
}

/**
 * `_run/...` paths a command needs before it can run, or null for a repo-only command.
 * A command that starts in `_run` also reads sibling run dirs by their ordinal run-slug names.
 */
function requiredRunPaths(command: string): string[] | null {
	const target = leadingCdTarget(command);
	const explicit = [...command.matchAll(/(?:^|[\s"'=])(_run(?:\/[\w.-]+)?)(?=[\s"'&;)]|$)/g)].map((m) => m[1]!);
	if (target !== null) {
		const fromTarget = runDirTarget(target);
		if (fromTarget === null) return null;
		const needed = new Set<string>([fromTarget]);
		for (const item of explicit) {
			if (item !== "_run") needed.add(item);
			else if (fromTarget === "_run" && explicit.length === 1) needed.add("_run");
		}
		if (fromTarget === "_run") {
			for (const match of command.matchAll(/\b(\d{3}-[A-Za-z0-9][\w.-]*)\b/g)) needed.add(`_run/${match[1]!}`);
		}
		const dirs = [...needed].filter((item) => item !== "_run");
		return dirs.length > 0 ? dirs : ["_run"];
	}
	if (explicit.length === 0) return null;
	return [...new Set(explicit)];
}

function hasRipgrepSegment(command: string): boolean {
	return command
		.split(/&&|\|\||[;|]/)
		.some((segment) => /^[\s(]*(?:[A-Z_][A-Z0-9_]*=\S+\s+)*rg\b/.test(segment));
}

function runCommand(command: string, cwd: string): { ok: true; output: string } | { ok: false; reason: string } {
	try {
		const output = execFileSync("/bin/bash", ["-c", `set -o pipefail\n${command}`], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 120_000,
			maxBuffer: 32 * 1024 * 1024,
		});
		return { ok: true, output };
	} catch (error) {
		const err = error as { status?: number | null; signal?: string | null; stdout?: string | Buffer; stderr?: string | Buffer };
		if (err.signal === "SIGTERM") return { ok: false, reason: "timed out after 120s" };
		const stdout = Buffer.isBuffer(err.stdout) ? err.stdout.toString("utf8") : (err.stdout ?? "");
		const stderr = Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : (err.stderr ?? "");
		// `rg` exits 1 on no match; only that silent rg exit is a figure of 0.
		if (err.status === 1 && stdout.trim() === "" && stderr.trim() === "" && hasRipgrepSegment(command)) {
			return { ok: true, output: "0" };
		}
		const first = stderr.split("\n").find((line) => line.trim() !== "");
		return {
			ok: false,
			reason: `command exited ${err.status ?? "unknown"}${first ? `: ${first.trim().slice(0, 120)}` : ""}`,
		};
	}
}

/** The vendored compare is private; this mirrors its single-value and multiset rules. */
function compare(out: Problem[], where: { file: string; line: number }, expected: string, actual: string): void {
	const want = multiset(expected);
	const got = multiset(actual);
	if (want.length === 0) return;
	if (want.length === 1 && got.length === 1) {
		if (want[0] !== got[0]) out.push({ ...where, kind: "drift", detail: `expected ${want[0]}, printed ${got[0]}` });
		return;
	}
	const pool = [...got];
	const missing: string[] = [];
	for (const line of want) {
		const at = pool.indexOf(line);
		if (at === -1) missing.push(line);
		else pool.splice(at, 1);
	}
	if (missing.length > 0 || pool.length > 0) {
		out.push({
			...where,
			kind: "drift",
			detail: `expected ${want.length} line(s), printed ${got.length}${missing.length ? `; missing: ${missing.slice(0, 2).join(" | ")}` : ""}${pool.length ? `; extra: ${pool.slice(0, 2).join(" | ")}` : ""}`,
		});
	}
}

export function verifyEvidence(root = process.cwd()): Verification {
	const runsDir = join(root, "docs", "runs");
	const problems: Problem[] = [];
	const skips: Skip[] = [];
	if (!existsSync(runsDir)) return { problems, skips };

	const files = readdirSync(runsDir)
		.filter((name) => name.endsWith(".md"))
		.sort();
	for (const name of files) {
		const file = join(runsDir, name);
		const rel = relative(root, file);
		const text = readFileSync(file, "utf8");
		for (const entry of evidenceEntries(text)) {
			const needed = requiredRunPaths(entry.command);
			if (needed !== null) {
				const missing = needed.filter((path) => !existsSync(join(root, path)));
				if (missing.length > 0) {
					skips.push({
						file: rel,
						line: entry.line,
						detail: `${missing.join(", ")} not found under checkout (gitignored run artefacts absent)`,
					});
					continue;
				}
			}
			const result = runCommand(rewriteCommand(entry.command, root), root);
			if (!result.ok) {
				problems.push({ file: rel, line: entry.line, kind: "unrunnable", detail: result.reason });
				continue;
			}
			compare(problems, { file: rel, line: entry.line }, entry.output, result.output);
		}
	}
	return { problems, skips };
}

function main(): number {
	const { problems, skips } = verifyEvidence(process.cwd());
	for (const skip of skips) process.stdout.write(`SKIP ${skip.file}:${skip.line}: ${skip.detail}\n`);
	let worst = 0;
	for (const problem of problems) {
		const line = `${problem.file}:${problem.line}: ${problem.kind}: ${problem.detail}\n`;
		if (problem.kind === "unrunnable") {
			process.stderr.write(line);
			worst = 2;
		} else {
			process.stdout.write(line);
			if (worst === 0) worst = 1;
		}
	}
	return worst;
}

if (import.meta.main) {
	process.exit(main());
}
