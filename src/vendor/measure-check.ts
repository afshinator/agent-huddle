/**
 * measure-check: two checks that catch disjoint classes of unverifiable prose.
 *
 *   lint    reads Markdown and reports a figure or a position written with no
 *           derivation beside it. Runs nothing, so it is safe on any Markdown,
 *           including a ticket body dumped to disk.
 *   verify  runs a document's own commands and compares. Only evidence shapes.
 *
 * Neither mode judges whether a query measures the intended property. That is
 * judgement over prose and code, and `tools/claim-check/SPEC.md` records it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// --------------------------------------------------------------------- exit

const EXIT_OK = 0;
/** A diagnostic: something the document should change. */
const EXIT_DIAGNOSTIC = 1;
/** The check could not run: input, tool, revision or shell environment is wrong. */
const EXIT_UNRUNNABLE = 2;

// ------------------------------------------------------------------ pattern

/**
 * A path with a position after a colon — `src/router.ts:12`, `a/b.md:3-9`.
 * The leading boundary keeps it from matching the tail of an email or a URL.
 */
const LOCATOR = /(?<![\w.\-/])(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|sh|md|json|yaml|yml):\d+(?:-\d+)?\b/;

/** A position stated in words — "line 12", "lines 3-9". */
const POSITION = /\blines? +\d+(?:\s*(?:-|\u2013|to)\s*\d+)?\b/i;

/**
 * A structural reference: `§1`, `#3`, `section 3`, `row 12`, `Table #3`. The number is part
 * of a name, not a count, and the character-by-character approach kept finding another
 * one — `§`, then `#`, then a bare noun. Masking the whole form is the rule.
 */
const REFERENCE = /(?:§\s*\d+|#\s*\d+|\b(?:section|table|item|step|chapter|appendix|figure|entry|note|task|row|column|line|page)s?\s+#?\d+)/gi;

/**
 * A count asserted about a subject — "the suite runs 47 assertions".
 *
 * One number, not a ratio or a series: `29/14/7/4/2/1 rows` describes a shape, and
 * `24 rows while criterion 1 asked…` is a quoted historical measurement. Tested against a
 * line with its references masked, so `§1 row 3` is not read as "1 row".
 */
const INVENTORY = /(?<![\d/-])\b\d[\d,]*\s+(assertions?|tests?|rows?|files?|fixtures?|mutations?|callers?)\b(?!\s+while\b)(?!\s*\/)/i;

/**
 * What "a derivation beside it" means, per `_system/AGENTS.md` rule 2: the command, or the
 * name of the check that prints it. Four forms count:
 *
 *   - an inline command, `$ cmd`, a pipe into `wc`, or a `→` inside an evidence entry;
 *   - a code span naming a tool a reader can re-run;
 *   - a named check path, `tests/design/guards.test.ts`;
 *   - an evidence citation, `[E01]` or `**[E12, E50]**`, which resolves to an entry in the
 *     same file. That is the whole point of numbering the entries: a figure repeats in
 *     prose and the entry carries its command.
 *
 * `→` and `->` are exempt ONLY inside a `**E##**` entry. In prose they are a comparison,
 * not a derivation: `the suite drops from 47 assertions → 0` states two copied figures
 * and is exactly what this mode exists to catch.
 */
const DERIVED = /(?:\$ |\|\s*wc\s|\bderived\b)/i;
const TOOL_NAME = /\b(?:rg|fd|wc|git|bun|jq|grep|find|ls|sed|awk|gh|npm|pnpm|node|measure-check|claim-check)\b/;
/** A named check, not a tool: a path a reader can open and run. */
const CHECK_PATH = /(?:^|[\s`(])(?:[\w.-]+\/)*[\w.-]*(?:tests?|guards?|spec|checks?)[\w.-]*\.(?:ts|tsx|js|sh)\b/i;
/** An evidence citation: `[E01]`, `**[E12, E50]**`, `[E1-E3]`. */
const CITATION = /\[\*{0,2}(E\d+(?:\s*[,\u2013-]\s*E?\d+)*)\*{0,2}\]/g;
/** The `**E07**` entry marker, where `→` really does mean "this command prints this". */
const E_ENTRY_LINE = /^\*\*E\d+\*\*/;

/** Every `**E##**` id defined in one document. */
function definedIds(text: string): Set<string> {
	const ids = new Set<string>();
	for (const m of text.matchAll(/^\*\*E(\d+)\*\*/gm)) ids.add(`E${m[1]}`);
	return ids;
}

/** The ids a line cites, expanding `E1-E3` and `E12, E50` into single ids. */
function citedIds(raw: string): string[] {
	const out: string[] = [];
	for (const m of raw.matchAll(CITATION)) {
		for (const part of (m[1] ?? "").split(",")) {
			const range = /^\s*E?(\d+)\s*[\u2013-]\s*E?(\d+)\s*$/.exec(part);
			if (range) {
				const from = Number(range[1]);
				const to = Number(range[2]);
				// Entries are written `**E01**`, so a range expands with the same padding:
				// `E01-E03` is E01, E02, E03, not E1, E2, E3.
				const pad = (range[1] ?? "").length;
				for (let n = from; n <= to; n += 1) out.push(`E${String(n).padStart(pad, "0")}`);
			} else {
				const one = /(\d+)/.exec(part);
				if (one) out.push(`E${one[1]}`);
			}
		}
	}
	return out;
}

/**
 * The line with anything a reader cannot edit masked out, so a quoted id is not a
 * citation: code spans, then — on a `**E##**` entry — everything from the arrow on,
 * which is that entry's output rather than a reference.
 *
 * `claim-check` masks comments and string/template/regex literals for the same reason:
 * a document explaining a convention, or an output that happens to contain an id, is
 * not asserting that the id resolves.
 */
function citationScope(raw: string): string {
	const withoutSpans = raw.replace(/`[^`]*`/g, " ");
	if (!E_ENTRY_LINE.test(withoutSpans)) return withoutSpans;
	return withoutSpans.split(/→|->/)[0] ?? withoutSpans;
}

/**
 * True when some code span on the line names a command a reader could re-run.
 *
 * `known` is the ids this document defines. A citation only counts when it resolves:
 * `**[E99]**` beside no such entry is a claim pointing at nothing, which is the failure
 * class this repo bans — a row over the file that decides the question, not over a
 * neighbour. An unresolved id is itself a diagnostic, named.
 */
function citesACommand(raw: string, known: Set<string>): { cited: boolean; dangling: string[] } {
	const scope = citationScope(raw);
	const ids = citedIds(scope);
	const dangling = ids.filter((id) => !known.has(id));
	if (DERIVED.test(raw)) return { cited: true, dangling };
	if (ids.length > 0 && dangling.length === 0) return { cited: true, dangling };
	if (CHECK_PATH.test(raw)) return { cited: true, dangling };
	// An arrow is a derivation only where the arrow has a command on its left.
	if (E_ENTRY_LINE.test(raw) && /→|->/.test(raw)) return { cited: true, dangling };
	if (/`[^`]*→[^`]*`/.test(raw)) return { cited: true, dangling };
	for (const span of raw.matchAll(/`([^`]*)`/g)) {
		if (TOOL_NAME.test(span[1] ?? "")) return { cited: true, dangling };
	}
	return { cited: false, dangling };
}

/** Quote and code spans cannot carry a claim about the tree: they are examples. */
function stripCode(line: string): string {
	return line
		.replace(/`[^`]*`/g, "")
		.replace(/^\s*>.*$/, "");
}

/**
 * Pattern mode: every unbacked figure and position, with file and line.
 *
 * `checkMeasurements` is the shared entry point; a consumer imports this rather
 * than shelling out, so it must not write to stdout on import.
 */
export function checkMeasurements(text: string, file = "<text>"): Array<{ file: string; line: number; kind: string; text: string }> {
	const found: Array<{ file: string; line: number; kind: string; text: string }> = [];
	const lines = text.split("\n");
	const known = definedIds(text);
	let fenced = false;
	let fenceMark = "";
	for (let i = 0; i < lines.length; i += 1) {
		const raw = lines[i] ?? "";
		// A fenced block is a quotation or an example, so it carries no claim.
		const fence = /^\s*(```+|~~~+)/.exec(raw);
		if (fence) {
			if (!fenced) {
				fenced = true;
				fenceMark = fence[1]!;
			} else if (raw.trim().startsWith(fenceMark)) {
				fenced = false;
			}
			continue;
		}
		if (fenced) continue;

		const line = stripCode(raw);
		if (line.trim() === "") continue;
		const { cited, dangling } = citesACommand(raw, known);
		// A citation that resolves to no entry in this document is a claim pointing at
		// nothing, and it is reported by name whether or not the rest of the line would
		// otherwise be exempt: the defect is the pointer, not the figure.
		if (dangling.length > 0) {
			found.push({ file, line: i + 1, kind: "citation", text: `${raw.trim()} → no such entry: ${dangling.join(", ")}` });
			continue;
		}
		if (cited) continue;
		if (LOCATOR.test(line) || POSITION.test(line)) {
			found.push({ file, line: i + 1, kind: "position", text: raw.trim() });
			continue;
		}
		if (INVENTORY.test(line.replace(REFERENCE, " "))) {
			found.push({ file, line: i + 1, kind: "figure", text: raw.trim() });
		}
	}
	return found;
}

// ----------------------------------------------------------------- evidence

export type Entry = {
	file: string;
	line: number;
	repo?: string;
	revision?: string;
	observed?: string;
	command: string;
	output: string;
};

/** `**E07** \`command\` → \`expected\`` — the finance-hub shape. */
const E_ENTRY = /^\*\*E\d+\*\*\s+`([^`]+)`\s+→\s+`([^`]+)`/gm;
/** A fenced block ending in a bare number, whose body is `$ command` lines. */
const FENCED_ENTRY = /```[a-z]*\n((?:\$ [^\n]+\n)+)\n?(\d+)\n```/g;
/** A `_system` evidence fence: `repo:`/`revision:`/…/`command:`/`output:`. */
const EVIDENCE_FENCE = /```evidence\n([\s\S]*?)\n```/g;

/**
 * Every checkable entry in one document — the single entry point for both
 * shapes, so the merge (order, dedupe) has one home.
 */
export function figures(text: string, file = "<text>"): Entry[] {
	const lineOf = (index: number): number => text.slice(0, index).split("\n").length;
	const found: Entry[] = [];

	for (const m of text.matchAll(EVIDENCE_FENCE)) {
		const body = m[1] ?? "";
		const field = (name: string): string | undefined => {
			const mm = new RegExp(`^${name}:[ \\t]*(.*)$`, "m").exec(body);
			return mm?.[1]?.trim();
		};
		const command = field("command");
		if (command === undefined) continue;
		// `output:` runs to the end of the block; its lines are the recorded output.
		const idx = body.search(/^output:[ \t]*$/m);
		const output = idx === -1 ? "" : body.slice(idx).replace(/^output:[ \t]*\n?/, "").replace(/\s+$/, "");
		found.push({
			file,
			line: lineOf(m.index ?? 0),
			repo: field("repo"),
			revision: field("revision"),
			observed: field("observed"),
			command,
			output,
		});
	}

	for (const m of text.matchAll(E_ENTRY)) {
		found.push({ file, line: lineOf(m.index ?? 0), command: m[1]!, output: m[2]! });
	}

	for (const m of text.matchAll(FENCED_ENTRY)) {
		const commands = (m[1] ?? "")
			.split("\n")
			.filter((l) => l.startsWith("$ "))
			.map((l) => l.slice(2));
		found.push({ file, line: lineOf(m.index ?? 0), command: commands.join(" && "), output: m[2]! });
	}

	return found;
}

/** Order is discarded before comparing: `rg` over several operands varies its order. */
export function multiset(value: string): string[] {
	return value
		.split("\n")
		.map((l) => l.replace(/[`*_,]/g, "").replace(/\s+/g, " ").trim())
		.filter((l) => l !== "")
		.sort();
}

// ------------------------------------------------------------------- verify

/**
 * Paths that record one day's measurement: history, not a claim about now.
 *
 * Anchored at the start OR after a slash, because the CLI is given a bare relative path
 * (`research/x.md`) far more often than an absolute one, and a rule that only matched
 * `/research/` silently exempted nothing when invoked that way.
 */
const DATED =
	/(?:^|\/)(?:retro|research|runs|rca)\/|_(?:analysis|research|assessment|summary|retrospective|POSTMORTEM)\b|(?:^|\/)\d{4}-\d{2}-\d{2}/i;
export { DATED };

/**
 * A document that declares its own date in the header is a record too, even when its path
 * says nothing: `**Date:** 2026-08-20` or `**Revision date:** 2026-09-27`. finance-hub keeps
 * its run notes directly in `docs/` with no dated filename, and re-deriving one would
 * rewrite history — the same reason a `retro/` path is exempt.
 *
 * Only the first lines count. The `m` flag makes `^` match every line start, so an
 * unanchored rule exempted a whole document on finding a dated footnote in its body: a
 * figure at line 1 was never checked because line 3 mentioned a date.
 */
const HEADER_LINES = 10;
const HEADER_DATE =
	/^\*\*[^*]*\b(?:Date|Revision date|Observed|Measured|Provenance|Generated|Run)\b[^*]*\*\*:?[^\n]{0,40}?\d{4}-\d{2}-\d{2}/im;

/** True when a document is a dated record, by path or by its own header. */
export function isDatedRecord(file: string, text: string): boolean {
	if (DATED.test(file)) return true;
	const header = text.split("\n", HEADER_LINES).join("\n");
	return HEADER_DATE.test(header);
}

export type Problem = { kind: string; file: string; line: number; detail: string };

type Run = { ok: true; output: string } | { ok: false; code: number; reason: string };

/**
 * Run one entry's command under bash with pipefail, so a missing tool is an
 * error and never a figure of 0.
 */
function runCommand(command: string, cwd: string): Run {
	try {
		const output = execFileSync("/bin/bash", ["-c", `set -o pipefail\n${command}`], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 30_000,
			maxBuffer: 32 * 1024 * 1024,
		});
		return { ok: true, output };
	} catch (e) {
		const err = e as { status?: number | null; signal?: string | null };
		if (err.signal === "SIGTERM") return { ok: false, code: EXIT_UNRUNNABLE, reason: "timed out after 30s" };
		// `rg` exits 1 on "no matches", which is a real answer: the count is 0.
		if (err.status === 1) return { ok: true, output: "0" };
		return { ok: false, code: EXIT_UNRUNNABLE, reason: `command exited ${err.status ?? "unknown"}` };
	}
}

/** True when the tool a command starts with resolves on PATH. */
function hasTool(tool: string): boolean {
	try {
		execFileSync("/bin/bash", ["-c", `command -v ${tool}`], { stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
		return true;
	} catch {
		return false;
	}
}

const FIRST_TOOL = /^\s*(?:[A-Z_][A-Z0-9_]*=\S+\s+)*([a-z][\w.+-]*)\s/;

/** Verify one document. `reposRoot` maps `repo:` to a checkout. */
export function verify(file: string, reposRoot: string): { problems: Problem[]; unreadable: string | null } {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return { problems: [], unreadable: file };
	}
	// A dated record asserts what a command printed on a day. Re-running it would report
	// drift on a correct historical statement, so both modes skip it — by path or by the
	// document's own header date.
	if (isDatedRecord(file, text)) return { problems: [], unreadable: null };

	const problems: Problem[] = [];
	for (const entry of figures(text, file)) {
		const where = { file: entry.file, line: entry.line };

		// A path in the command is relative to `repo:`; two forms are rejected by
		// name rather than silently resolved, because both only work here.
		const abs = /(?:^|[\s"'=])(\/[\w./-]+)/.exec(entry.command);
		if (abs) {
			problems.push({ ...where, kind: "absolute-path", detail: `absolute path in command: ${abs[1]}` });
			continue;
		}
		if (entry.repo !== undefined) {
			const doubled = new RegExp(`(?:^|[\\s"'=])${entry.repo}/(?=[\\w./-])`).exec(entry.command);
			if (doubled) {
				problems.push({ ...where, kind: "repo-prefixed-path", detail: `path already prefixed with its repo: ${entry.repo}/` });
				continue;
			}
		}

		const root = entry.repo === undefined ? reposRoot : join(reposRoot, entry.repo);
		if (entry.repo !== undefined && !existsSync(root)) {
			problems.push({ ...where, kind: "missing-repo", detail: `repo: ${entry.repo} does not resolve against ${reposRoot}` });
			continue;
		}

		// Resolution before the tool probe, so a bad revision names its own cause.
		let cwd = root;
		if (entry.revision !== undefined) {
			const files = pathOperands(entry.command);
			if (files.length === 1 && isSingleBlob(root, entry.revision, files[0]!)) {
				const blob = gitShow(root, entry.revision, files[0]!);
				if (blob === null) {
					problems.push({ ...where, kind: "missing-revision", detail: `revision ${entry.revision} or ${files[0]} not found` });
					continue;
				}
				const res = runWithPiped(entry.command, files[0]!, blob, root);
				if (!res.ok) {
					problems.push({ ...where, kind: "unrunnable", detail: res.reason });
					continue;
				}
				compare(problems, where, entry.output, res.output);
				continue;
			}
			const extracted = extract(root, entry.revision);
			if (extracted === null) {
				problems.push({ ...where, kind: "missing-revision", detail: `revision ${entry.revision} not found in ${root}` });
				continue;
			}
			cwd = extracted;
			try {
				const first = FIRST_TOOL.exec(entry.command)?.[1];
				if (first !== undefined && !hasTool(first)) {
					problems.push({ ...where, kind: "missing-tool", detail: `\`${first}\` is not installed, so this entry cannot be checked` });
					continue;
				}
				const res = runCommand(entry.command, cwd);
				if (!res.ok) {
					problems.push({ ...where, kind: "unrunnable", detail: res.reason });
					continue;
				}
				compare(problems, where, entry.output, res.output);
			} finally {
				removeDir(extracted);
			}
			continue;
		}

		const first = FIRST_TOOL.exec(entry.command)?.[1];
		if (first !== undefined && !hasTool(first)) {
			problems.push({ ...where, kind: "missing-tool", detail: `\`${first}\` is not installed, so this entry cannot be checked` });
			continue;
		}
		const res = runCommand(entry.command, cwd);
		if (!res.ok) {
			problems.push({ ...where, kind: "unrunnable", detail: res.reason });
			continue;
		}
		compare(problems, where, entry.output, res.output);
	}

	return { problems, unreadable: null };
}

function compare(out: Problem[], where: { file: string; line: number }, expected: string, actual: string): void {
	const want = multiset(expected);
	const got = multiset(actual);
	if (want.length === 0) return;
	if (want.length === 1 && got.length === 1) {
		// A single value is the common case: a count, or one command's output.
		if (want[0] !== got[0]) out.push({ ...where, kind: "drift", detail: `expected ${want[0]}, printed ${got[0]}` });
		return;
	}
	// Multiset, not set: an identical line printed twice is two lines, and
	// collapsing duplicates would halve a count (AC11).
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

/** File operands named in a command: plain relative paths, no flags. */
function pathOperands(command: string): string[] {
	return command
		.split(/\s+/)
		.filter((t) => t !== "" && !t.startsWith("-") && /^[\w./-]+$/.test(t))
		.filter((t) => /\./.test(t) || t.includes("/"));
}

function isSingleBlob(root: string, rev: string, path: string): boolean {
	try {
		return execFileSync("git", ["cat-file", "-t", `${rev}:${path}`], { cwd: root, encoding: "utf8" }).trim() === "blob";
	} catch {
		return false;
	}
}

function gitShow(root: string, rev: string, path: string): string | null {
	try {
		return execFileSync("git", ["show", `${rev}:${path}`], { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
	} catch {
		return null;
	}
}

/** Feed the revision's blob to the entry's pipeline on stdin-equivalent paths. */
function runWithPiped(command: string, path: string, blob: string, cwd: string): Run {
	// The entry's command names the path; at a pin that file does not exist in the
	// checkout, so it is materialised beside a scratch copy for the duration.
	const scratch = mkScratch();
	try {
		const target = join(scratch, path);
		mkdirRecursive(dirname(target));
		writeFileSync(target, blob);
		return runCommand(command, scratch);
	} finally {
		removeDir(scratch);
	}
}

function extract(root: string, rev: string): string | null {
	const dir = mkScratch();
	try {
		// pipefail is load-bearing here too: a failed `git archive` leaves `tar`
		// exiting 0, and an empty directory turns a missing revision into a
		// measurement of 0 — the vacuous pass this mode exists to catch.
		execFileSync("/bin/bash", ["-c", `set -o pipefail\ngit archive ${JSON.stringify(rev)} | tar -x -C ${JSON.stringify(dir)}`], {
			cwd: root,
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 60_000,
		});
		return dir;
	} catch {
		removeDir(dir);
		return null;
	}
}

// ------------------------------------------------------------------- scratch

/**
 * Scratch goes under the project tree, never `/tmp`: the machine rule forbids
 * scratch outside it, and `_system/.gitignore` already covers `tmp/`.
 */
function mkScratch(): string {
	const base = join(process.cwd(), "tmp");
	mkdirRecursive(base);
	return mkdtempSync(join(base, "measure-check-"));
}

function mkdirRecursive(dir: string): void {
	mkdirSync(dir, { recursive: true });
}

function removeDir(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// Leaving scratch behind is not a reason to fail a check.
	}
}

// ---------------------------------------------------------------------- CLI

function main(argv: string[]): number {
	const mode = argv[0];
	const files = argv.slice(1);
	if (mode !== "lint" && mode !== "verify") {
		process.stderr.write("usage: measure-check <lint|verify> <files…>\n");
		return EXIT_UNRUNNABLE;
	}
	if (files.length === 0) {
		process.stderr.write(`usage: measure-check ${mode} <files…>\n`);
		return EXIT_UNRUNNABLE;
	}

	const reposRoot = process.env.MEASURE_REPOS_ROOT ?? resolve(process.cwd(), "..");
	let worst = EXIT_OK;

	for (const file of files) {
		if (!existsSync(file) || !statSync(file).isFile()) {
			process.stderr.write(`MISSING ${file}\n`);
			worst = EXIT_UNRUNNABLE;
			continue;
		}
		if (mode === "lint") {
			const text = readFileSync(file, "utf8");
			if (isDatedRecord(file, text)) continue;
			for (const hit of checkMeasurements(text, file)) {
				process.stdout.write(`${hit.file}:${hit.line}: ${hit.kind}: ${hit.text}\n`);
				if (worst === EXIT_OK) worst = EXIT_DIAGNOSTIC;
			}
			continue;
		}
		const { problems, unreadable } = verify(file, reposRoot);
		if (unreadable !== null) {
			process.stderr.write(`MISSING ${unreadable}\n`);
			worst = EXIT_UNRUNNABLE;
			continue;
		}
		for (const p of problems) {
			const line = `${p.file}:${p.line}: ${p.kind}: ${p.detail}\n`;
			if (p.kind === "missing-tool" || p.kind === "missing-revision" || p.kind === "missing-repo" || p.kind === "unrunnable") {
				process.stderr.write(line);
				if (worst !== EXIT_DIAGNOSTIC) worst = EXIT_UNRUNNABLE;
			} else {
				process.stdout.write(line);
				if (worst === EXIT_OK) worst = EXIT_DIAGNOSTIC;
			}
		}
	}

	return worst;
}

// Importable: a consumer imports the module, so the CLI runs only when invoked.
if (import.meta.main) {
	process.exit(main(process.argv.slice(2)));
}
