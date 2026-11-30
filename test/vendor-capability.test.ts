// Does the shared tool flag at least what the existing module flags? (#20)
//
// Before replacing `src/prose-measurements.ts`, the three callers must pass against the
// shared tool. This runs both over the same maintained docs and requires the shared
// tool to flag a superset of what the module flags — a shared gate that is weaker than
// the module it replaces is a regression dressed as consolidation.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { checkMeasurements as sharedLint } from "../src/vendor/measure-check";
import { checkMeasurements as moduleLint } from "../src/prose-measurements";

const repo = new URL("..", import.meta.url).pathname;

const maintainedDocs = (): string[] => {
	const templates = (readdirSync(`${repo}rooms/templates`, { recursive: true, withFileTypes: true }) as Dirent[])
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => `${entry.parentPath}/${entry.name}`.replace(repo, ""));
	return ["AGENTS.md", "README.md", "docs/SPEC.md", "docs/STATUS.md", "docs/RUNBOOK.md", ...templates].map(
		(file) => `${repo}${file}`,
	);
};

describe("the shared tool is at least as strict as the module it will replace", () => {
	for (const file of maintainedDocs()) {
		test(`${file.replace(repo, "")}`, () => {
			const text = readFileSync(file, "utf8");
			const moduleLines = new Set(moduleLint(text).map((d) => d.line));
			const sharedLines = new Set(sharedLint(text, file).map((d) => d.line));
			const missed = [...moduleLines].filter((line) => !sharedLines.has(line));
			expect(
				missed,
				`the shared tool misses line(s) the module flags in ${file}: ${missed.join(", ")}`,
			).toEqual([]);
		});
	}
});
