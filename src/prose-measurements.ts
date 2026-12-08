import { readFile } from "node:fs/promises";
import process from "node:process";

export interface MeasurementDiagnostic {
  line: number;
  text: string;
  message: string;
}

const COUNTS = "(?:\\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|several|many)";
const SUBJECT = "(?:repo(?:sitory)?|codebase|tree|project|search|scan|query|run|test suite|claims?)";
const UNIT = "(?:files?|tests?|assertions?|rows?|hits?|claims?|matches?|results?|tool calls?|minutes?|hours?|lines?)";
const INVENTORY = new RegExp(
  `\\b(?:the )?${SUBJECT}\\s+(?:contains?|has|includes?|comprises?|returned|found|reported|matched|produced|consists of)\\s+(?:a total of )?${COUNTS}\\s+${UNIT}\\b|` +
    `\\bthere (?:are|were)\\s+${COUNTS}\\s+${UNIT}\\b|` +
    `\\b${COUNTS}\\s+${UNIT}\\s+(?:passed|failed|found|returned|matched|remain|currently)\\b|` +
    `\\b${COUNTS}\\s+${UNIT}\\s+(?:were|are)\\s+(?:checked|found|reported|returned)\\b`,
  "i",
);

/**
 * A bare digital count of a measured unit, as a summary line writes it: the run's total followed by `tests`,
 * `files`, `rows` or `lines` with no verb in front of it. No verb is why it needs its own pattern; it is tested
 * against the line with inline commands removed, because a command that *derives* the number is the fix, not the
 * defect. Digits only: a spelled number in ordinary prose is a fact about the design, not a measurement that moves
 * when the tree does.
 */
const BARE_COUNT = /\b\d+\s+(?:tests?|assertions?|rows?|files?|lines?)\b/i;

const LOCATOR = /\b(?:src|test|docs|rooms)\/[\w./-]+\.(?:ts|tsx|js|jsx|sh|md|json|yaml|yml):\d+(?:-\d+)?\b/i;
const POSITION = /\blines? +\d+(?:\s*(?:-|\u2013|to)\s*\d+)?\b/i;
// A position the line states as the assertion, not a locator. `exactly` and `assertions` are
// deliberately absent: both appear in ordinary prose beside a copied position, so either would
// excuse the defect this check exists to catch.
const ASSERTED_POSITION = /\b(?:line-is|expects?|expected|asserts?)\b/i;
const EVIDENCE_REVISION = /^[0-9a-f]{7,40}$/i;
const EVIDENCE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CODE_FENCES = new Set(["sh", "bash", "ts", "tsx", "js", "jsx", "json", "yaml", "yml", "claims"]);
const INLINE_COMMAND = /`\s*(?:bun|node|npm|pnpm|yarn|git|gh|rg|grep|fd|jq|awk|perl|python|tsc|ls|cat)\b[^`]*`/i;

function proseWithoutCommand(line: string): string {
  return line.replace(/`([^`]*)`/g, (whole, content: string) => (INLINE_COMMAND.test(whole) ? "" : content));
}

function inventoryLine(lines: string[], index: number): boolean {
  if (INVENTORY.test(lines[index]!)) return true;
  if (BARE_COUNT.test(proseWithoutCommand(lines[index]!))) return true;
  if (index + 1 < lines.length && /\b(?:repo(?:sitory)?|codebase|tree|project|search|scan|query|run|test suite|ticket|criterion|criteria|claim|claims|test)\b/i.test(lines[index]!)) {
    return INVENTORY.test(`${lines[index]} ${lines[index + 1]}`);
  }
  return false;
}

function evidenceValid(lines: string[]): boolean {
  const revisionAt = lines.findIndex((line) => line.startsWith("revision:"));
  const observedAt = lines.findIndex((line) => line.startsWith("observed:"));
  const commandAt = lines.findIndex((line) => line.startsWith("command:"));
  const output = lines.findIndex((line) => line === "output:");
  const revision = revisionAt < 0 ? "" : lines[revisionAt]!.slice("revision:".length).trim();
  const observed = observedAt < 0 ? "" : lines[observedAt]!.slice("observed:".length).trim();
  const command = commandAt < 0 ? "" : lines[commandAt]!.slice("command:".length).trim();
  const validDate = EVIDENCE_DATE.test(observed) && !Number.isNaN(Date.parse(observed)) &&
    new Date(`${observed}T00:00:00.000Z`).toISOString().slice(0, 10) === observed;
  return EVIDENCE_REVISION.test(revision) && validDate && command !== "" && output >= 0 &&
    revisionAt < output && observedAt < output && commandAt < output;
}

/** A bounded mutable-inventory lint, not a natural-language truth checker. */
export function checkMeasurements(markdown: string): MeasurementDiagnostic[] {
  const lines = markdown.split("\n");
  const diagnostics: MeasurementDiagnostic[] = [];
  let fence: { tag: string; line: number; evidence: string[] } | null = null;
  const exempt = new Set<number>();

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const opening = /^\s*```([^`]*)\s*$/.exec(line);
    if (opening) {
      if (fence === null) {
        fence = { tag: opening[1]!.trim().toLowerCase(), line: index + 1, evidence: [] };
        continue;
      }
      if (opening[1]!.trim() !== "") continue;
      if (fence.tag === "evidence") {
        if (evidenceValid(fence.evidence)) {
          for (let i = fence.line - 1; i <= index; i += 1) exempt.add(i);
        } else {
          diagnostics.push({ line: fence.line, text: lines[fence.line - 1]!, message: "historical evidence needs revision, observed, command and output metadata" });
        }
      } else if (CODE_FENCES.has(fence.tag)) {
        for (let i = fence.line - 1; i <= index; i += 1) exempt.add(i);
      }
      fence = null;
      continue;
    }
    if (fence?.tag === "evidence") fence.evidence.push(line);
  }

  if (fence?.tag === "evidence") {
    diagnostics.push({ line: fence.line, text: lines[fence.line - 1]!, message: "historical evidence fence is missing its closing fence" });
  }

  for (let index = 0; index < lines.length; index += 1) {
    if (exempt.has(index)) continue;
    const line = lines[index]!;
    const prose = proseWithoutCommand(line);
    if (LOCATOR.test(prose) || (POSITION.test(prose) && !ASSERTED_POSITION.test(prose)) || inventoryLine(lines, index)) {
      diagnostics.push({
        line: index + 1,
        text: line.trim(),
        message: "replace the changing value or source position with a scoped command or symbol/search; put measured output in a valid evidence fence",
      });
    }
  }
  return diagnostics;
}

async function main(args: string[]): Promise<number> {
  if (args.length === 0 || args.includes("--help")) {
    process.stderr.write("usage: bun src/prose-measurements.ts <markdown-file> [markdown-file ...]\n");
    return args.length === 0 ? 2 : 0;
  }
  let violations = 0;
  for (const path of args) {
    let markdown: string;
    try {
      markdown = await readFile(path, "utf8");
    } catch (error) {
      process.stderr.write(`measurement-check: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
    const diagnostics = checkMeasurements(markdown);
    if (diagnostics.length === 0) {
      process.stdout.write(`${path}: clean\n`);
      continue;
    }
    for (const diagnostic of diagnostics) {
      violations += 1;
      process.stderr.write(`${path}:${diagnostic.line}: ${diagnostic.message}\n  ${diagnostic.text}\n`);
    }
  }
  return violations > 0 ? 1 : 0;
}

if (import.meta.path === Bun.main) process.exit(await main(process.argv.slice(2)));
