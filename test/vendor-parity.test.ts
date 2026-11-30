// The vendored copy and the tool's source must not drift (#20).
//
// A repo's CI cannot reach `~/Documents/dev/_system`, so the code has to live in the
// repo. A copy without a parity check is two sources of truth, and the one CI runs is
// the one nobody edits — the failure `claim-check` records for its committed build.
//
// Skips when the tool directory is absent (a clone that never had `_system`), because
// a missing source is not a divergence.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// `HERE` is agent-huddle/test.
const HERE = import.meta.dir;
const VENDORED = join(HERE, "..", "src", "vendor", "measure-check.ts");
// The tool is in a sibling checkout, `_system`, under Documents/dev.
const SOURCE = join(HERE, "..", "..", "_system", "tools", "measure-check", "bin", "measure.ts");

test("the vendored measure-check is the tool's source, byte for byte", () => {
	if (!existsSync(SOURCE)) {
		console.log(`skip: ${SOURCE} is not on this machine, so there is nothing to compare against`);
		return;
	}
	const vendored = readFileSync(VENDORED, "utf8");
	const source = readFileSync(SOURCE, "utf8");
	expect(
		vendored === source,
		`${VENDORED} has drifted from ${SOURCE} — copy the source over it, do not edit the copy`,
	).toBe(true);
});
