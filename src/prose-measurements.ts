import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

export interface MeasurementDiagnostic {
  line: number;
  text: string;
  message: string;
}

const AUDIT_NUMBER_WORD =
  "(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion|dozen|dozens|several|many|few)";
const AUDIT_COUNT = new RegExp(
  `\\b((?:${AUDIT_NUMBER_WORD})(?:[- ]${AUDIT_NUMBER_WORD})*)(?=\\s+[A-Za-z][\\w-]*)(?!\\s+(?:of|that|which|who|whom|whose|this|these|those|it|he|she|they|we|you|i|the|a|an|to|in|on|at|by|for|with|from|as|is|was|are|were|be|been|being|has|have|had|do|does|did|not|no|or|and|but|if|then|so|when|where|while|because|than|too|very|only|also)\\b)`,
  "gi",
);
const AUDIT_TIMESTAMP = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;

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

/**
 * Candidates for the number rule: prose digits, timestamps and count words outside
 * evidence/code fences. Allowed tokens (ticket ids, shas, run names, paths, code
 * identifiers and the Date/Dated header) are masked before matching.
 */
export function auditNumbers(markdown: string): MeasurementDiagnostic[] {
  const lines = markdown.split("\n");
  const exempt = new Set<number>();
  let fence: { tag: string; start: number } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const opening = /^\s*```([^`]*)\s*$/.exec(lines[index]!);
    if (opening) {
      const tag = opening[1]!.trim().toLowerCase();
      if (fence === null) fence = { tag, start: index };
      else if (tag === "") {
        if (fence.tag === "evidence" || CODE_FENCES.has(fence.tag)) {
          for (let i = fence.start; i <= index; i += 1) exempt.add(i);
        }
        fence = null;
      }
      continue;
    }
    if (fence !== null) continue;
  }
  if (fence !== null && (fence.tag === "evidence" || CODE_FENCES.has(fence.tag))) {
    for (let i = fence.start; i < lines.length; i += 1) exempt.add(i);
  }

  const diagnostics: MeasurementDiagnostic[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (exempt.has(index)) continue;
    const raw = lines[index]!;
    if (/^(?:Dated|Date):/.test(raw)) continue;
    let prose = proseWithoutCommand(raw.replace(/`[^`]*`/g, " "));
    prose = prose.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/https?:\/\/\S+/g, " ");
    prose = prose.replace(/\S*\/\S*/g, " ").replace(/§\s*\d+/g, " ");
    prose = prose.replace(/#\d+/g, " ").replace(/\b[0-9a-f]{7,40}\b/gi, " ");
    prose = prose.replace(/\b\d{3}-[A-Za-z0-9][\w.-]*\b/g, " ");
    prose = prose.replace(/\b[A-Za-z_][\w.-]*\d[\w.-]*\b/g, " ");
    const hits: Array<{ index: number; text: string }> = [];
    for (const match of prose.matchAll(AUDIT_TIMESTAMP)) hits.push({ index: match.index ?? 0, text: match[0] });
    const withoutTimes = prose.replace(AUDIT_TIMESTAMP, (match) => " ".repeat(match.length));
    for (const match of withoutTimes.matchAll(/\d+/g)) hits.push({ index: match.index ?? 0, text: match[0] });
    for (const match of prose.matchAll(AUDIT_COUNT)) hits.push({ index: match.index ?? 0, text: match[0] });
    if (hits.length === 0) continue;
    hits.sort((a, b) => a.index - b.index);
    const seen = new Set<string>();
    const tokens = hits.map((hit) => hit.text).filter((text) => (seen.has(text) ? false : (seen.add(text), true)));
    diagnostics.push({
      line: index + 1,
      text: raw.trim(),
      message: `prose number candidate: ${tokens.slice(0, 4).join(", ")}`,
    });
  }
  return diagnostics;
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

/** One body to check, wherever it comes from. */
export type BodySource =
  | { kind: "file"; path: string }
  | { kind: "stdin" }
  | { kind: "issue"; issue: number; repo: string | null };

/** What the argument list selected: bodies to check, a request for help, or a refusal to parse. */
export type Selection =
  | { kind: "sources"; sources: BodySource[]; audit: boolean }
  | { kind: "help" }
  | { kind: "usage"; message: string };

export const USAGE = [
  "usage: bun src/prose-measurements.ts <markdown-file> [markdown-file ...]",
  "       bun src/prose-measurements.ts --stdin",
  "       bun src/prose-measurements.ts --issue <n> [--repo <path>]",
  "       bun src/prose-measurements.ts --audit [markdown-file ...]",
].join("\n");

const usage = (message: string): Selection => ({ kind: "usage", message });

/**
 * The flags, parsed once.
 *
 * `--stdin` and `--issue` select one body, so they refuse a path argument rather than let one source
 * win silently: a body checked was the point, and a checker that quietly checks the wrong one is the
 * defect this tool exists to catch.
 */
export function parseArgs(args: readonly string[]): Selection {
  if (args.includes("--help")) return { kind: "help" };
  const paths: string[] = [];
  let stdin = false;
  let audit = false;
  let issueRaw: string | null = null;
  let repo: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--stdin") {
      stdin = true;
      continue;
    }
    if (arg === "--audit") {
      audit = true;
      continue;
    }
    const next = args[i + 1];
    const value = next === undefined || next.startsWith("--") ? null : next;
    if (arg === "--issue" || arg === "--repo") {
      if (value === null) return usage(`${arg} needs a value`);
      if (arg === "--issue") issueRaw = value;
      else repo = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) return usage(`unknown option ${arg}`);
    paths.push(arg);
  }
  if (stdin && issueRaw !== null) return usage("--stdin and --issue are exclusive; pass one source");
  if (stdin && paths.length > 0) return usage(`--stdin and a path are exclusive; got --stdin and ${paths.join(" ")}`);
  if (issueRaw !== null && paths.length > 0) return usage(`--issue and a path are exclusive; got --issue ${issueRaw} and ${paths.join(" ")}`);
  if (repo !== null && issueRaw === null) return usage("--repo needs --issue <n>");
  if (stdin) return { kind: "sources", sources: [{ kind: "stdin" }], audit };
  if (issueRaw !== null) {
    const issue = Number(issueRaw);
    if (!Number.isInteger(issue) || issue <= 0) return usage(`--issue needs a positive issue number, got ${issueRaw}`);
    return { kind: "sources", sources: [{ kind: "issue", issue, repo }], audit };
  }
  if (paths.length === 0) {
    if (audit) return { kind: "sources", sources: [], audit };
    return usage("no source: pass a markdown file, --stdin or --issue <n>");
  }
  return { kind: "sources", sources: paths.map((path) => ({ kind: "file", path })), audit };
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The body of one issue, through `gh`.
 *
 * `--json body` without `--jq`: the extraction stays here so a malformed answer is a refusal rather
 * than a body-shaped string that checks clean. Every failure is named, and only a failure: a body
 * that is legitimately empty is a read that succeeded, and `checkMeasurements("")` is clean, so an
 * issue with nothing in it reports clean rather than borrowing the refusal for a read that happened.
 *
 * `--repo` is the directory `gh` runs in, not `gh`'s own `--repo`, which takes `OWNER/REPO`: the
 * flag here names a checkout, and `gh` already resolves the repository from the working directory.
 */
function issueBody(issue: number, repo: string | null): string {
  const argv = ["issue", "view", String(issue), "--json", "body"];
  let raw: string;
  try {
    raw = execFileSync("gh", argv, { cwd: repo ?? undefined, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const detail = typeof stderr === "string" ? stderr.trim().split("\n")[0] : Buffer.isBuffer(stderr) ? stderr.toString("utf8").trim().split("\n")[0] : undefined;
    throw new Error(`cannot read issue #${issue}: ${detail === undefined || detail === "" ? reason(error) : detail}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`cannot read issue #${issue}: gh did not return JSON`);
  }
  const body = typeof parsed === "object" && parsed !== null ? (parsed as { body?: unknown }).body : undefined;
  if (typeof body !== "string") throw new Error(`cannot read issue #${issue}: gh returned no body field`);
  return body;
}

/** The bytes to check and the name to report them under. Throws a message that already names the source. */
export async function readBody(source: BodySource): Promise<{ label: string; markdown: string }> {
  if (source.kind === "file") {
    try {
      return { label: source.path, markdown: await readFile(source.path, "utf8") };
    } catch (error) {
      throw new Error(`cannot read ${source.path}: ${reason(error)}`);
    }
  }
  if (source.kind === "stdin") {
    try {
      return { label: "stdin", markdown: await Bun.stdin.text() };
    } catch (error) {
      throw new Error(`cannot read the body from stdin: ${reason(error)}`);
    }
  }
  return { label: `#${source.issue}`, markdown: issueBody(source.issue, source.repo) };
}

async function main(args: string[]): Promise<number> {
  const selection = parseArgs(args);
  if (selection.kind === "help") {
    process.stderr.write(`${USAGE}\n`);
    return 0;
  }
  if (selection.kind === "usage") {
    process.stderr.write(`measurement-check: ${selection.message}\n${USAGE}\n`);
    return 2;
  }
  let sources = selection.sources;
  if (selection.audit && sources.length === 0) {
    const runs = existsSync("docs/runs")
      ? readdirSync("docs/runs")
          .filter((name) => name.endsWith(".md"))
          .sort()
          .map((name) => join("docs/runs", name))
      : [];
    sources = [...runs, ...(existsSync("docs/chat-room-issues.md") ? ["docs/chat-room-issues.md"] : [])].map((path) => ({
      kind: "file" as const,
      path,
    }));
    if (sources.length === 0) {
      process.stderr.write("measurement-check: no docs/runs notes or docs/chat-room-issues.md to audit\n");
      return 2;
    }
  }
  let violations = 0;
  for (const source of sources) {
    let body: { label: string; markdown: string };
    try {
      body = await readBody(source);
    } catch (error) {
      process.stderr.write(`measurement-check: ${reason(error)}\n`);
      return 2;
    }
    const diagnostics = selection.audit ? auditNumbers(body.markdown) : checkMeasurements(body.markdown);
    if (diagnostics.length === 0) {
      process.stdout.write(`${body.label}: clean\n`);
      continue;
    }
    for (const diagnostic of diagnostics) {
      violations += 1;
      process.stderr.write(`${body.label}:${diagnostic.line}: ${diagnostic.message}\n  ${diagnostic.text}\n`);
    }
  }
  return violations > 0 ? 1 : 0;
}

if (import.meta.path === Bun.main) process.exit(await main(process.argv.slice(2)));
