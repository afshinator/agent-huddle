#!/usr/bin/env bun
/**
 * Replays the ```evidence fences in docs/runs/*.md against this checkout (#186).
 *
 * Run fences only when their referenced _run/<dir> artifacts exist: those directories are
 * gitignored, so a clean clone or worktree skips them with a reason instead of failing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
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

function splitOutsideQuotes(command: string, operators: readonly string[]): string[] {
	const parts: string[] = [];
	let start = 0;
	let quote: string | null = null;
	for (let i = 0; i < command.length; i += 1) {
		const c = command[i]!;
		if (quote !== null) {
			if (c === "\\" && quote === '"') i += 1;
			else if (c === quote) quote = null;
			continue;
		}
		if (c === "\\") {
			i += 1;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		const op = operators.find((candidate) => command.startsWith(candidate, i));
		if (op !== undefined) {
			parts.push(command.slice(start, i).trim());
			start = i + op.length;
			i = start - 1;
		}
	}
	parts.push(command.slice(start).trim());
	return parts.filter((part) => part !== "");
}

function commandName(segment: string): string {
	let text = segment.trim();
	while (text.startsWith("(")) text = text.slice(1).trim();
	text = text.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, "");
	return (text.split(/\s+/)[0] ?? "").replace(/^.*\//, "");
}

/** True only when the failing exit 1 is ripgrep's own `no matches`, not an earlier pipeline failure. */
function isSilentRipgrepNoMatch(command: string, pipestatus: readonly number[]): boolean {
	const statements = splitOutsideQuotes(command, [";", "\n"]);
	const chain = splitOutsideQuotes(statements.at(-1) ?? "", ["&&", "||"]);
	const earlier = chain.slice(0, -1);
	if (earlier.some((segment) => commandName(segment) !== "cd")) return false;
	const pipeline = splitOutsideQuotes(chain.at(-1) ?? "", ["|"]);
	if (pipeline.length === 0 || pipestatus.length !== pipeline.length) return false;
	return pipeline.every((segment, index) => pipestatus[index] === 0 || commandName(segment) === "rg");
}

const PIPESTATUS_MARKER = "__VERIFY_EVIDENCE_PIPESTATUS__=";

function stripPipestatus(stderr: string): { stderr: string; statuses: number[] } {
	const at = stderr.lastIndexOf(PIPESTATUS_MARKER);
	if (at === -1) return { stderr, statuses: [] };
	const end = stderr.indexOf("\n", at);
	const raw = stderr.slice(at + PIPESTATUS_MARKER.length, end === -1 ? undefined : end).trim();
	const before = stderr.slice(0, at).replace(/\n$/, "");
	return {
		stderr: before,
		statuses: raw === "" ? [] : raw.split(/\s+/).map(Number).filter((value) => Number.isFinite(value)),
	};
}

function shellWords(segment: string): string[] {
	const words: string[] = [];
	let current = "";
	let hasToken = false;
	let quote: string | null = null;
	for (let i = 0; i < segment.length; i += 1) {
		const c = segment[i]!;
		if (quote !== null) {
			if (c === quote) quote = null;
			else current += c;
			hasToken = true;
			continue;
		}
		if (c === "\\" && i + 1 < segment.length) {
			current += segment[i + 1]!;
			hasToken = true;
			i += 1;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			hasToken = true;
			continue;
		}
		if (/\s/.test(c)) {
			if (hasToken) words.push(current);
			current = "";
			hasToken = false;
			continue;
		}
		current += c;
		hasToken = true;
	}
	if (hasToken) words.push(current);
	return words;
}

function bunScriptPath(segment: string): string | null {
	const words = shellWords(segment);
	while (words[0] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
	if ((words[0] ?? "").replace(/^.*\//, "") !== "bun") return null;
	const args = words.slice(1);
	if (args[0] === "run") {
		const script = args.slice(1).find((arg) => !arg.startsWith("-"));
		return script !== undefined && /^\.\.?\//.test(script) ? script : null;
	}
	return args[0] !== undefined && /^\.\.?\//.test(args[0]) ? args[0] : null;
}

function missingRelativePath(command: string, root: string): string | null {
	// Only a script handed to `bun` at checkout root is a historical input; follow `cd` as the shell does.
	const base = resolve(root);
	let cwd = base;
	for (const segment of splitOutsideQuotes(command, ["&&", "||", ";", "\n", "|"])) {
		const words = shellWords(segment);
		while (words[0] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
		if ((words[0] ?? "").replace(/^.*\//, "") === "cd") {
			const target = words[1];
			if (target !== undefined) cwd = target.startsWith("/") ? resolve(target) : resolve(cwd, target);
			continue;
		}
		const path = bunScriptPath(segment);
		if (path !== null && !existsSync(join(cwd, path)) && cwd === base) return path;
	}
	return null;
}

function runCommand(command: string, cwd: string): { ok: true; output: string } | { ok: false; reason: string } {
	const script = [
		"set -o pipefail",
		command,
		'__verify_ps=("${PIPESTATUS[@]}")',
		`printf '\\n${PIPESTATUS_MARKER}%s\\n' "\${__verify_ps[*]}" >&2`,
		"__verify_exit=0",
		'for __verify_s in "${__verify_ps[@]}"; do if [ "$__verify_s" -ne 0 ]; then __verify_exit=$__verify_s; fi; done',
		'exit "$__verify_exit"',
	].join("\n");
	try {
		const output = execFileSync("/bin/bash", ["-c", script], {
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
		const rawStderr = Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : (err.stderr ?? "");
		const { stderr, statuses } = stripPipestatus(rawStderr);
		// `rg` exits 1 on no match; only that silent rg exit is a figure of 0.
		if (
			err.status === 1 &&
			stdout.trim() === "" &&
			stderr.trim() === "" &&
			isSilentRipgrepNoMatch(command, statuses)
		) {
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
			const command = rewriteCommand(entry.command, root);
			const missingInput = missingRelativePath(command, root);
			if (missingInput !== null) {
				skips.push({
					file: rel,
					line: entry.line,
					detail: `${missingInput} not found under checkout (historical input absent)`,
				});
				continue;
			}
			const result = runCommand(command, root);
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
