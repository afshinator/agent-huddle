/**
 * The room guard (D66): the operator's tool rules and the dispatch rule, enforced where a room's agents act.
 *
 * A room carried the operator's AGENTS.md by link (#150), and the seats still ran `cat` and `head` for file
 * contents, read a ticket body through `head -100` and lost the acceptance criteria past the cut, and answered
 * a peer without carrying that peer's handle. A prompt line cannot stop a call that has already been made; a
 * pi extension can: `tool_call` refuses the call, and `agent_before_settle` buys one more reply when the agent
 * ends a run naming a peer bare.
 *
 * Loaded as an extension from the room's own pi-config (`<room>/agents/pi-config/extensions/room-guard.ts`,
 * linked there at spawn), so it applies in every room and never in the operator's own session. The room sets
 * `AH_ROOM_HANDLES` (the roster's stripped handles) and `AH_AGENT_HANDLE` (the seat's own stripped handle,
 * falling back to `AH_AGENT_ID` when it is absent).
 *
 * shortcut: bash is classified by its command text, so a command hidden in a bare subshell `(...)`, an `xargs`
 * or an alias is not seen. Command substitutions and backtick bodies are inspected; a quoted heredoc body is
 * skipped, an unquoted heredoc body is scanned for expansions, and a shell comment is skipped through the
 * newline (#155). `cat` is refused even on a pipe, and `head`/`tail` reading stdin cite the pipe rule while a
 * file slice cites the read rule (#161). Upgrade by a sandbox or an AST-level shell parser if that matters.
 */

import { shellWord } from "./shell";

/** What a `tool_call` block says for the read-a-file rules. */
const READ_RULE = "use the `read` tool for file contents and slices, not `cat`, `head`, `tail` or `sed -n`";
const PIPE_RULE =
  "a pipeline reports its last step's status: run a gate or build step bare, or with `set -o pipefail` before the pipe; for anything else, remove the pipe.";
const RG_RULE = "use `rg`, not `grep -r`";
const FD_RULE = "use `fd`, not `find`";
const BUN_E_RULE = "use `bun -e`, not `node -e`";
const BUN_FILE_RULE = "use `bun <file>`, not `npx tsx`";

const REASON_PREFIX = "Operator tool rule: ";

/** Every rule with the key the escalation counts under (#175). */
const RULES: Array<{ key: string; text: string }> = [
  { key: "read", text: READ_RULE },
  { key: "pipe", text: PIPE_RULE },
  { key: "rg", text: RG_RULE },
  { key: "fd", text: FD_RULE },
  { key: "bun-e", text: BUN_E_RULE },
  { key: "bun-file", text: BUN_FILE_RULE },
];

/** The rule a refusal came from, so a repeat of the same rule is counted and a different one is not. */
export function ruleOf(violation: string): string {
  for (const rule of RULES) if (violation.startsWith(REASON_PREFIX + rule.text)) return rule.key;
  return "other";
}

/** The sentence a closed turn carries, so a seat knows why every call is refused. */
export const BASH_CLOSED_NOTE =
  "Bash is closed for the rest of this turn: the operator tool rules were refused twice. Use the `read` tool for file " +
  "contents and slices, the `grep` tool to search, and ask the human if a command is the only way.";

/** Producers whose output is only read, so capping it can hide nothing but lines (#175). */
const READ_ONLY_BINS = new Set(["rg", "fd", "ls", "wc", "grep", "echo", "true"]);
const READ_ONLY_GIT = new Set(["log", "show", "diff", "status", "grep"]);
const READ_ONLY_GH = new Set(["issue view", "issue list", "pr view", "pr list"]);
const READ_ONLY_BRANCH_FLAGS = new Set([
  "-a", "-r", "-v", "-vv", "--list", "--show-current", "--no-color", "--no-abbrev", "--no-column",
]);

/** A step whose exit status is the answer; piping one hides the status the rule exists to protect (#175). */
function isGateStep(bin: string, args: readonly string[]): boolean {
  const sub = args[0] ?? "";
  if (bin === "bun") return sub === "test" || sub === "run" || sub === "build";
  if (bin === "npm" || bin === "pnpm" || bin === "yarn") return sub === "test" || sub === "run";
  if (bin === "gh") return sub === "pr" && args[1] === "checks";
  if (bin === "cargo" || bin === "go") return sub === "test";
  return bin === "tsc" || bin === "vitest" || bin === "pytest" || bin === "make";
}

function isReadOnlyStep(bin: string, args: readonly string[]): boolean {
  if (bin === "git") {
    const sub = args[0] ?? "";
    if (sub === "branch") {
      return args.slice(1).every(
        (arg) =>
          READ_ONLY_BRANCH_FLAGS.has(arg) ||
          /^--(?:sort|format|contains|points-at|merged|no-merged|color)=/.test(arg),
      );
    }
    return READ_ONLY_GIT.has(sub);
  }
  if (bin === "gh") return READ_ONLY_GH.has(`${args[0] ?? ""} ${args[1] ?? ""}`);
  return READ_ONLY_BINS.has(bin);
}

/** The bare command name, so `/bin/cat` is judged as `cat`. */
function binaryOf(token: string): string {
  const base = token.split("/");
  return base[base.length - 1] ?? token;
}

interface SegmentPart {
  text: string;
  /** The separator ending this part (`;`, `|`, `||`, `&`, `&&`, `\n`, or `""` at the end). */
  separator: string;
}

/** Split at separators outside quotes, keeping the separator so a pipeline is told from `;`, `&&` and `||`. */
function splitSegments(command: string): SegmentPart[] {
  const out: SegmentPart[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "&" && command[i - 1] === ">") continue; // `2>&1` is a redirect, not a list separator
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      const pair = (ch === "|" || ch === "&") && command[i + 1] === ch;
      out.push({ text: command.slice(start, i), separator: pair ? ch + ch : ch });
      if (pair) i += 1;
      start = i + 1;
    }
  }
  out.push({ text: command.slice(start), separator: "" });
  return out;
}

/** The command cut at separators that stand outside quotes, so `echo "a; b"` stays one segment. */
export function segments(command: string): string[] {
  return splitSegments(command).map((part) => part.text);
}

/** The segment with everything inside quotes blanked out, for tests on flags and redirects. */
function masked(segment: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"') {
        out += "  ";
        i += 1;
        continue;
      }
      out += quote === ch ? ch : " ";
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

/** The words of a segment, keeping quotes and backslash escapes together (#161). */
function shellWords(segment: string): string[] {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\" && i + 1 < segment.length) {
        const next = segment[i + 1]!;
        if ('"\\$`\n'.includes(next)) {
          word += next;
          i += 1;
          continue;
        }
      }
      word += ch;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      started = true;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      started = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      word += segment[i + 1]!;
      started = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started || word !== "") {
        words.push(word);
        word = "";
        started = false;
      }
      continue;
    }
    word += ch;
    started = true;
  }
  if (started || word !== "") words.push(word);
  return words;
}

/** The first word of a segment after any `NAME=value` assignments, and the words after it. */
function head(segment: string): { bin: string; args: string[] } | null {
  const tokens = shellWords(segment);
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i += 1;
  if (i >= tokens.length) return null;
  return { bin: binaryOf(tokens[i]!), args: tokens.slice(i + 1) };
}

/** The first non-option file operand of cat. */
function firstFile(args: readonly string[]): string | null {
  for (const arg of args) {
    if (arg === "" || arg === "-" || arg.startsWith("-")) continue;
    return arg;
  }
  return null;
}

/** The last non-option file operand of sed. */
function lastFile(args: readonly string[]): string | null {
  let found: string | null = null;
  for (const arg of args) {
    if (arg === "" || arg === "-" || arg.startsWith("-")) continue;
    found = arg;
  }
  return found;
}

/** The line count of a head invocation, when one is stated. */
function headLimit(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if ((arg === "-n" || arg === "--lines") && /^\d+$/.test(args[i + 1] ?? "")) return args[i + 1]!;
    const match = /^-(?:n)?(\d+)$/.exec(arg) ?? /^--lines=(\d+)$/.exec(arg);
    if (match !== null) return match[1]!;
  }
  return null;
}

/** The read-tool arguments behind a refused file slice. */
function readHint(path: string | null, offset?: string, limit?: string): string {
  if (path === null) return "";
  const args = [`path=${JSON.stringify(path)}`];
  if (offset !== undefined) args.push(`offset=${offset}`);
  if (limit !== undefined) args.push(`limit=${limit}`);
  return `; call \`read\` with ${args.join(", ")}`;
}

/** One shell word, quoted through the shared rule only when it needs it, for a suggested replacement call. */
function shellArg(arg: string): string {
  return /^[A-Za-z0-9_./:@%+,-]+$/.test(arg) ? arg : shellWord(arg);
}

/** The exact call behind a refused pipeline: the gate run bare, or the producer with the pipe removed. */
function pipelineHint(producer: string | null, gate: boolean): string {
  if (producer === null) return "";
  return gate
    ? `; run \`${producer}\` bare, or with \`set -o pipefail\` before the pipe`
    : `; run \`${producer}\` without the pipe, or cap its output with its own flags`;
}

/** The `rg` call matching a refused `grep -r`. */
function rgHint(args: readonly string[]): string {
  const kept: string[] = [];
  for (const arg of args) {
    if (arg === "--recursive" || arg === "--dereference-recursive") continue;
    if (/^-[A-Za-z]+$/.test(arg) && /[rR]/.test(arg)) {
      const flags = arg.slice(1).replace(/[rR]/g, "");
      if (flags !== "") kept.push(`-${flags}`);
      continue;
    }
    kept.push(arg);
  }
  return `; run \`${["rg", ...kept].map(shellArg).join(" ")}\``;
}

/** The `fd` call matching a refused `find`. */
function fdHint(args: readonly string[]): string {
  const extras: string[] = [];
  const paths: string[] = [];
  let pattern: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-name" || arg === "-iname") {
      const glob = args[i + 1] ?? "";
      i += 1;
      const ext = /^\*\.([A-Za-z0-9_-]+)$/.exec(glob);
      if (ext !== null) extras.push("-e", ext[1]!);
      else {
        const regex = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
        pattern = `^${regex}$`;
      }
      continue;
    }
    if (arg === "-type" && args[i + 1] !== undefined) {
      extras.push("-t", args[i + 1]!);
      i += 1;
      continue;
    }
    if (arg === "-maxdepth" || arg === "-mindepth") {
      if (args[i + 1] !== undefined) {
        extras.push(arg === "-maxdepth" ? "--max-depth" : "--min-depth", args[i + 1]!);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      extras.push(arg);
      continue;
    }
    paths.push(arg);
  }
  const parts = ["fd", ...extras];
  if (pattern !== null) parts.push(pattern);
  parts.push(...paths);
  return `; run \`${parts.map(shellArg).join(" ")}\``;
}

/** The `bun` spelling of a refused `node -e`/`node -p` call, keeping the flag so print still prints. */
function bunEvalHint(args: readonly string[]): string {
  return `; run \`${["bun", ...args].map(shellArg).join(" ")}\``;
}

/** The `bun <file>` spelling of a refused `npx tsx` call. */
function bunFileHint(args: readonly string[]): string {
  const rest = args[0] === "tsx" ? args.slice(1) : args[0] === "--yes" && args[1] === "tsx" ? args.slice(2) : args;
  return `; run \`${["bun", ...rest].map(shellArg).join(" ")}\``;
}

/** The file operands of a head/tail segment, skipping options and shell redirections (#161). */
function fileOperands(args: readonly string[]): string[] {
  const files: string[] = [];
  let options = true;
  let pending: "" | "skip" | "file" = "";
  for (const arg of args) {
    if (pending === "skip") {
      pending = "";
      continue;
    }
    if (pending === "file") {
      pending = "";
      if (arg !== "") files.push(arg);
      continue;
    }
    if (options && arg === "--") {
      options = false;
      continue;
    }
    const output = /^(?:\d+|&)?(?:>>|>\||>&|>)(.*)$/.exec(arg);
    if (output !== null) {
      if (output[1] === "") pending = "skip";
      continue;
    }
    const input = /^(?:\d+)?<(?!<|&)(.*)$/.exec(arg);
    if (input !== null) {
      if (input[1] === "") pending = "file";
      else files.push(input[1]!);
      continue;
    }
    const heredoc = /^(?:\d+)?(?:<<<|<<-|<<)(.*)$/.exec(arg);
    if (heredoc !== null) {
      if (heredoc[1] === "") pending = "skip";
      continue;
    }
    const dup = /^(?:\d+)?<&(.*)$/.exec(arg);
    if (dup !== null) {
      if (dup[1] === "") pending = "skip";
      continue;
    }
    if (options && (arg === "-n" || arg === "-c" || arg === "--lines" || arg === "--bytes")) {
      pending = "skip";
      continue;
    }
    if (options && (/^-(?:n|c)\d+$/.test(arg) || /^--(?:lines|bytes)=/.test(arg) || /^-\d+$/.test(arg) || arg === "-")) continue;
    if (options && arg.startsWith("-")) continue;
    files.push(arg);
  }
  return files;
}

/** A heredoc introducer queued until the newline that ends its command line. */
interface Heredoc {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
}

/** The index of the `)` closing the `$(` whose `(` is at `open`, or -1. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let i = open;
  while (i < text.length) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        i += 1;
        continue;
      }
      if (ch === "$" && text[i + 1] === "(") {
        const nested = closingParen(text, i + 1);
        if (nested === -1) return -1;
        i = nested + 1;
        continue;
      }
      if (ch === "`") {
        const nested = closingBacktick(text, i + 1);
        if (nested === -1) return -1;
        i = nested + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      i += 1;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      i += 1;
      continue;
    }
    if (ch === "`") {
      const nested = closingBacktick(text, i + 1);
      if (nested === -1) return -1;
      i = nested + 1;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      const nested = closingParen(text, i + 1);
      if (nested === -1) return -1;
      i = nested + 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
      i += 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** The index of the unescaped backtick closing a backtick body, or -1. */
function closingBacktick(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i;
    i += 1;
  }
  return -1;
}

/** A `#` that starts a shell word begins a comment. */
function startsWord(text: string, index: number): boolean {
  if (index === 0) return true;
  return /[\s;&|()]/.test(text[index - 1]!);
}

/** A `<<`/`<<-` introducer and its delimiter word, or null when `<<` is not one. */
function readHeredocIntro(text: string, i: number): { heredoc: Heredoc; next: number } | null {
  let j = i + 2;
  let stripTabs = false;
  if (text[j] === "-") {
    stripTabs = true;
    j += 1;
  }
  while (text[j] === " " || text[j] === "\t") j += 1;
  let delimiter = "";
  let quoted = false;
  while (j < text.length) {
    const ch = text[j]!;
    if (/\s/.test(ch) || /[;&|()<>]/.test(ch)) break;
    if (ch === "'") {
      quoted = true;
      const end = text.indexOf("'", j + 1);
      if (end === -1) return null;
      delimiter += text.slice(j + 1, end);
      j = end + 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      let k = j + 1;
      let part = "";
      while (k < text.length && text[k] !== '"') {
        if (text[k] === "\\" && "\\$`\"\n".includes(text[k + 1] ?? "")) {
          part += text[k + 1];
          k += 2;
          continue;
        }
        part += text[k];
        k += 1;
      }
      if (k >= text.length) return null;
      delimiter += part;
      j = k + 1;
      continue;
    }
    if (ch === "\\") {
      quoted = true;
      if (j + 1 >= text.length) return null;
      delimiter += text[j + 1];
      j += 2;
      continue;
    }
    delimiter += ch;
    j += 1;
  }
  if (delimiter === "") return null;
  return { heredoc: { delimiter, quoted, stripTabs }, next: j };
}

/** Consume queued heredoc bodies starting at `start`, scanning unquoted ones; returns the index after them. */
function consumeHeredocs(text: string, start: number, pending: Heredoc[], out: string[]): number {
  let pos = start;
  for (const heredoc of pending) {
    let bodyEnd = text.length;
    let next = text.length;
    let cursor = pos;
    while (cursor < text.length) {
      const lineEnd = text.indexOf("\n", cursor);
      const end = lineEnd === -1 ? text.length : lineEnd;
      let line = text.slice(cursor, end);
      if (heredoc.stripTabs) line = line.replace(/^\t+/, "");
      if (line === heredoc.delimiter) {
        bodyEnd = cursor;
        next = lineEnd === -1 ? text.length : lineEnd + 1;
        break;
      }
      cursor = lineEnd === -1 ? text.length : lineEnd + 1;
    }
    const body = text.slice(pos, bodyEnd);
    if (!heredoc.quoted) scan(body, true, out);
    pos = next;
  }
  return pos;
}

/**
 * Collect the bodies of command substitutions in `text`: `$(...)` and backtick forms, honouring quotes,
 * backslash parity, comments and heredoc boundaries (#155).
 */
function scan(text: string, heredoc: boolean, out: string[], arithmetic = false): void {
  let quote: "'" | '"' | null = null;
  const pending: Heredoc[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      // One backslash escapes the next character; pairing left to right makes an odd run escape
      // the `$` or backtick and an even run leave it active.
      i += 2;
      continue;
    }

    if (!heredoc) {
      if (quote === '"') {
        if (ch === '"') {
          quote = null;
          i += 1;
          continue;
        }
      } else {
        if (ch === "'") {
          quote = "'";
          i += 1;
          continue;
        }
        if (ch === '"') {
          quote = '"';
          i += 1;
          continue;
        }
      }
    }

    if (!heredoc && !arithmetic && quote === null && ch === "#" && startsWord(text, i)) {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl;
      continue;
    }

    if (!heredoc && !arithmetic && quote === null && ch === "(" && text[i + 1] === "(") {
      // An arithmetic command's `<<` is a bit shift, not a heredoc introducer, and its
      // contents still contain executed command substitutions (#155).
      const close = closingParen(text, i);
      if (close !== -1) {
        scan(text.slice(i + 2, close - 1), false, out, true);
        i = close + 1;
        continue;
      }
    }

    if (!heredoc && !arithmetic && quote === null && ch === "<" && text[i + 1] === "<") {
      if (text[i + 2] === "<") {
        i += 3;
        continue;
      }
      const intro = readHeredocIntro(text, i);
      if (intro !== null) {
        pending.push(intro.heredoc);
        i = intro.next;
        continue;
      }
    }

    if (!heredoc && !arithmetic && quote === null && ch === "\n" && pending.length > 0) {
      i = consumeHeredocs(text, i + 1, pending, out);
      pending.length = 0;
      continue;
    }

    if (ch === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
      // Arithmetic expansion: `<<` there is a bit shift, not a heredoc introducer, and its
      // contents still contain executed command substitutions (#155).
      const close = closingParen(text, i + 1);
      if (close !== -1) {
        scan(text.slice(i + 3, close - 1), false, out, true);
        i = close + 1;
        continue;
      }
      i += 2;
      continue;
    }

    if (ch === "$" && text[i + 1] === "(") {
      const close = closingParen(text, i + 1);
      if (close !== -1) {
        out.push(text.slice(i + 2, close));
        i = close + 1;
        continue;
      }
      i += 2;
      continue;
    }

    if (ch === "`") {
      const close = closingBacktick(text, i + 1);
      if (close !== -1) {
        out.push(text.slice(i + 1, close));
        i = close + 1;
        continue;
      }
      i += 1;
      continue;
    }

    i += 1;
  }
  if (!heredoc && pending.length > 0) consumeHeredocs(text, i, pending, out);
}

/** The bodies of the command substitutions a bash command executes. */
function substitutions(command: string): string[] {
  const out: string[] = [];
  scan(command, false, out);
  return out;
}

/**
 * The one rule a bash command breaks, or `null` when it breaks none.
 *
 * Pure and per segment: `cd x && cat f` is split, so the `cat` segment is judged on its own. Command
 * substitutions and backticks in the command are judged first, by the same rules (#155).
 */
export function bashViolation(command: string): string | null {
  for (const body of substitutions(command)) {
    const inner = bashViolation(body);
    if (inner !== null) return inner;
  }
  // `set -o pipefail` makes the pipeline's status the first failing step's, which is the hazard the
  // pipe rule protects; a gate step run that way may be trimmed (#175). It is tracked per segment so a
  // later `set -o pipefail` cannot excuse an earlier unprotected pipeline (#181).
  let pipefail = false;
  let previous: string | null = null;
  let nextSeparator = "";
  for (const part of splitSegments(command)) {
    const segment = part.text.trim();
    if (segment === "") continue;
    const producer = previous === null ? null : head(previous);
    const producerText = previous === null ? null : previous.trim();
    const firstSegment = previous === null;
    const incomingSeparator = nextSeparator;
    const piped = incomingSeparator === "|";
    nextSeparator = part.separator;
    previous = segment;
    // A single `|` from a gate or build step hides its status whatever the consumer is (#181).
    if (piped && !pipefail && producer !== null && isGateStep(producer.bin, producer.args)) {
      return `${REASON_PREFIX}${PIPE_RULE}${pipelineHint(producerText, true)}`;
    }
    const flat = masked(segment);
    const first = head(segment);
    if (first === null) continue;
    const { bin, args } = first;
    if (bin === "set") {
      // A `set` runs in the parent shell only when it is not inside a pipeline or background step and
      // when nothing conditional precedes it: `false && set -o pipefail` may never run (#181).
      const inSubshell = piped || part.separator === "|" || part.separator === "&";
      const unconditional =
        firstSegment || incomingSeparator === ";" || incomingSeparator === "\n" || incomingSeparator === "&";
      const inParent = !inSubshell && unconditional;
      for (let i = 0; i < args.length - 1; i += 1) {
        if (args[i + 1] !== "pipefail") continue;
        if (args[i] === "-o") {
          if (inParent) pipefail = true;
        } else if (args[i] === "+o") {
          // An unconditional parent set disables it; a conditional one may have disabled it, so an earlier
          // enabled state cannot be trusted either way. A subshell cannot change the parent at all.
          if (!inSubshell) pipefail = false;
        }
      }
      continue;
    }
    if (bin === "cat") {
      // A redirect writes; a heredoc body is quoted data and is not inspected.
      if (!flat.includes(">") && !flat.includes("<<")) return `${REASON_PREFIX}${READ_RULE}${readHint(firstFile(args))}`;
      continue;
    }
    if (bin === "head" || bin === "tail") {
      const files = fileOperands(args);
      if (files.length > 0) {
        const limit = bin === "head" ? headLimit(args) : null;
        return `${REASON_PREFIX}${READ_RULE}${readHint(files[0]!, undefined, limit ?? undefined)}`;
      }
      // A redirect is not a trim: it writes, so it keeps the rule.
      const redirected = flat.includes(">") || flat.includes("<");
      if (!redirected && producer !== null) {
        if (isReadOnlyStep(producer.bin, producer.args)) continue;
        if (pipefail && isGateStep(producer.bin, producer.args)) continue;
      }
      return `${REASON_PREFIX}${PIPE_RULE}${pipelineHint(producerText, false)}`;
    }
    if (bin === "sed") {
      const quiet = args.some((a) => a === "-n" || a === "--quiet" || a === "--silent");
      const inPlace = args.some((a) => a.startsWith("--in-place") || /^-[a-zA-Z]*i/.test(a));
      if (quiet && !inPlace) {
        const path = lastFile(args);
        const range = args.map((a) => /^(\d+)(?:,(\d+))?p$/.exec(a)).find((m) => m !== null) ?? null;
        const offset = range ? range[1]! : undefined;
        const limit = range?.[2] !== undefined ? String(Number(range[2]) - Number(range[1]) + 1) : undefined;
        return `${REASON_PREFIX}${READ_RULE}${readHint(path, offset, limit)}`;
      }
      continue;
    }
    if (bin === "grep" && args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive" || a === "--dereference-recursive")) {
      return `${REASON_PREFIX}${RG_RULE}${rgHint(args)}`;
    }
    if (bin === "find") return `${REASON_PREFIX}${FD_RULE}${fdHint(args)}`;
    if (bin === "node" && args.some((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print")) {
      return `${REASON_PREFIX}${BUN_E_RULE}${bunEvalHint(args)}`;
    }
    if (bin === "npx" && (args[0] === "tsx" || (args[0] === "--yes" && args[1] === "tsx"))) {
      return `${REASON_PREFIX}${BUN_FILE_RULE}${bunFileHint(args)}`;
    }
  }
  return null;
}

/** The text blocks of a message's content. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block as { type?: unknown; text?: unknown } | null)?.type === "text" ? String((block as { text?: unknown }).text ?? "") : "")
    .filter((text) => text !== "")
    .join("\n");
}

/** The index of the last assistant message in a context, or -1. */
function lastAssistantIndex(messages: readonly unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: unknown } | null | undefined;
    if (message?.role === "assistant") return i;
  }
  return -1;
}

/** The text of the last assistant message in a context, or `""`. */
export function lastAssistantText(messages: readonly unknown[]): string {
  const index = lastAssistantIndex(messages);
  if (index === -1) return "";
  const message = messages[index] as { content?: unknown } | null | undefined;
  return contentText(message?.content);
}

/** Request cues that distinguish a peer hand-off from an acknowledgement or status reply (#163). */
const PEER_REQUEST = /\b(?:please|review|re-review|code-review|design\s+proposal|check|verify|confirm|fix|implement|respond|reply|answer|give|send|provide|state|summari[sz]e|tell|show|look|read|decide|sign[- ]?off)\b|(?:can|could|would|will)\s+you\b/i;

/** Peer verdict openers: a reply to a review handoff, not a fresh request (#183). */
const PEER_VERDICT_OPENER = /^(?:design holds\b|change holds on HEAD\b|blocking (?:design )?defect\s*:)/i;

/** The peer whose labelled request to this seat is the last user message before the reply, or null (#163). */
function peerRequestSender(messages: readonly unknown[], handles: readonly string[], self: string | null): string | null {
  if (self === null || self === "" || handles.length === 0) return null;
  const assistant = lastAssistantIndex(messages);
  if (assistant === -1) return null;
  let userText: string | null = null;
  for (let i = assistant - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: unknown; content?: unknown } | null | undefined;
    if (message?.role !== "user") continue;
    userText = contentText(message.content);
    break;
  }
  if (userText === null) return null;
  const trimmed = userText.trim();
  if (trimmed === "") return null;
  const match = /^@?([A-Za-z0-9_-]+)(?:\s+\([^)]*\))?:/.exec(trimmed);
  if (match === null) return null;
  const sender = match[1]!;
  if (sender === "lead" || sender === "supervisor" || sender === self) return null;
  if (!handles.includes(sender) || !mentionsHandle(trimmed, self)) return null;
  const body = trimmed
    .slice(match[0].length)
    .trimStart()
    .replace(/^(?:@[A-Za-z0-9_-]+[\s,]*)+/, "");
  if (PEER_VERDICT_OPENER.test(body)) return null;
  if (!PEER_REQUEST.test(trimmed) && !/\?["'”’]*$/.test(trimmed)) return null;
  return sender;
}

/** Escape a `@`-stripped handle for a regular expression. */
function escapeHandle(handle: string): string {
  return handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The reserved tokens the router expands to the whole roster. */
const BROADCAST_HANDLES = ["all", "everyone"];

/** True when `text` carries `@handle` as a router-visible token: not `@handle2` and not `@handle/pkg`. */
function mentionsHandle(text: string, handle: string): boolean {
  if (handle === "") return false;
  return new RegExp(`(?<![A-Za-z0-9_.-])@${escapeHandle(handle)}(?![A-Za-z0-9_-])(?!\\/)`).test(text);
}

/** True when `text` addresses somebody other than self: a peer's handle or a broadcast handle. */
function mentionsSomeoneElse(text: string, handles: readonly string[], self: string | null): boolean {
  if (BROADCAST_HANDLES.some((name) => mentionsHandle(text, name))) return true;
  return handles.some((handle) => handle !== "" && handle !== self && mentionsHandle(text, handle));
}

/** True when `text` carries any router-visible handle, including the author's own. */
function mentionsAnyHandle(text: string, handles: readonly string[], self: string | null): boolean {
  if (mentionsSomeoneElse(text, handles, self)) return true;
  return self !== null && mentionsHandle(text, self);
}

/** The text with fenced blocks, inline code spans and double-quoted strings blanked to spaces, keeping offsets. */
export function quotedMask(text: string): string {
  let fence: string | undefined;
  return text
    .split("\n")
    .map((line) => {
      const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence !== undefined) {
        if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
        return " ".repeat(line.length);
      }
      if (marker !== undefined) {
        fence = marker;
        return " ".repeat(line.length);
      }
      return line.replace(/`[^`]*`|"[^"]*"/g, (span) => " ".repeat(span.length));
    })
    .join("\n");
}

/** Peer handles whose every occurrence sits inside quoted evidence, a code span or a fence (#177). */
export function quotedPeerMentions(text: string, handles: readonly string[], self: string | null): string[] {
  if (text === "" || handles.length === 0) return [];
  const prose = quotedMask(text);
  return handles.filter(
    (handle) => handle !== "" && handle !== self && mentionsHandle(text, handle) && !mentionsHandle(prose, handle),
  );
}

/** Third-person markers after a bare peer name: a status reference, not an address (#157). */
const THIRD_PERSON_WORDS = new Set([
  "is",
  "are",
  "was",
  "were",
  "has",
  "have",
  "had",
  "does",
  "did",
  "will",
  "would",
  "can",
  "could",
  "should",
  "may",
  "might",
  "already",
  "still",
  "also",
  "found",
]);

/** Words that open status prose after a peer name (articles, determiners, pronouns), not a request (#157). */
const NON_ADDRESS_WORDS = new Set([
  "the",
  "a",
  "an",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "there",
  "here",
  "something",
  "nothing",
  "everything",
  "all",
  "some",
  "any",
  "no",
  "my",
  "our",
  "your",
  "their",
  "we",
  "they",
  "and",
]);

/** A handoff phrase at a clause boundary (optionally after a request opener) before a bare peer. */
const HANDOFF_PREFIX = new RegExp(
  `(?:^|[\\n.!?;]\\s*)(?:@[A-Za-z0-9_-]+\\s*,?\\s*)*(?:(?:please|then|can you|could you|would you)\\s+)?` +
    `(?:(?:ask|ping|tell|see|notify|assign|send)\\b|loop in\\b|hand off to\\b|over to\\b)\\s*$`,
  "i",
);

/** True when `text` directly addresses `peer` (or cues a hand-off to it) rather than naming it in third person. */
function handoffMention(text: string, peer: string): boolean {
  if (peer === "") return false;
  const re = new RegExp(`(^|[^A-Za-z0-9_@-])${escapeHandle(peer)}($|[^A-Za-z0-9_-])`, "g");
  for (const match of text.matchAll(re)) {
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    const before = text.slice(0, start);
    const after = text.slice(start + peer.length);
    // A possessive or contraction names the peer in the third person: dev3's three points.
    if (/^['’]/.test(after)) continue;
    const nextWord = (after.replace(/^[\s,:—\-]+/, "").match(/^([A-Za-z]+)/)?.[1] ?? "").toLowerCase();
    const explicitRequest =
      /^[\s,:—\-]*please\b/i.test(after) || /^[\s,:—\-]*(?:can|could|would)\s+you\b/i.test(after);
    const punct = /^[\s]*[,:—\-]/.test(after);
    const lineStart = /(?:^|[\n.!?;]\s*)$/.test(before);
    const handoffPhrase = HANDOFF_PREFIX.test(before);
    const thirdPerson =
      THIRD_PERSON_WORDS.has(nextWord) ||
      NON_ADDRESS_WORDS.has(nextWord) ||
      /(?:ed|ing)$/.test(nextWord) ||
      // A third-person singular verb ends in -s (reports, thinks, says); -ss/-us base verbs
      // (pass, address, discuss, focus) stay addressable (#157).
      (/s$/.test(nextWord) && !/(?:ss|us)$/.test(nextWord));
    // Explicit request cues override a modal/copula follower; punctuation alone does not (#157).
    if (explicitRequest || handoffPhrase) return true;
    if (thirdPerson) continue;
    if (punct || lineStart) return true;
  }
  return false;
}

/**
 * The peer a message directly addresses bare, when the message carries no peer handle; otherwise `null`.
 *
 * A bare name is a reference, and the room dispatches only on handles: a reply that names dev3 bare reaches
 * nobody only when it is a hand-off/address, not a third-person status reference (#157). The agent's own
 * name is skipped, and a peer handle or a broadcast handle anywhere in the message means somebody is already
 * addressed (#156).
 */
export function barePeerMention(text: string, handles: readonly string[], self: string | null): string | null {
  if (text === "" || handles.length === 0) return null;
  if (mentionsSomeoneElse(text, handles, self)) return null;
  const prose = quotedMask(text);
  for (const handle of handles) {
    if (handle === "" || handle === self) continue;
    if (handoffMention(prose, handle)) return handle;
  }
  return null;
}

/**
 * The author's own handle when a message carries it and no peer or broadcast handle, so the room
 * dispatched nobody (#156); otherwise `null`.
 */
export function selfOnlyMention(text: string, handles: readonly string[], self: string | null): string | null {
  if (text === "" || self === null || self === "" || handles.length === 0) return null;
  if (!handles.includes(self) || !mentionsHandle(text, self)) return null;
  if (mentionsSomeoneElse(text, handles, self)) return null;
  return self;
}

/** The note one continuation carries, addressed to the agent, phrasing one act per sentence. */
export function mentionNote(peer: string): string {
  return (
    `The room dispatches only on a handle, and your last message named ${peer} bare: nobody received it. ` +
    `If you meant to ask ${peer}, send one line that carries @${peer}; a status note naming ${peer} needs no reply.`
  );
}

/** The note when a reply carries no handle after a peer addressed this seat (#163). */
function replyNote(peer: string): string {
  return (
    `The room dispatches only on a handle, and your last message carried none: nobody received it. ` +
    `If you meant to answer ${peer}, send one line that carries @${peer}; if you meant the human, carry no handle; ` +
    `a status note needs no reply.`
  );
}

/** The note when the agent's message carried only its own handle and dispatched nobody (#156). */
export function selfMentionNote(handle: string): string {
  return (
    `The room dispatched nobody: your message carries only your own handle @${handle}. ` +
    `To ask a peer, write their handle.`
  );
}

/** The note when a peer handle appeared only inside quoted evidence, a code span or a fence (#177). */
export function quotedMentionNote(peers: readonly string[]): string {
  const handles = peers.map((peer) => `@${peer}`).join(", ");
  const names = peers.join(", ");
  return (
    `Your last message wrote ${handles} only inside quoted evidence or code, so the room dispatched ${names}. ` +
    `Write the name ${names} bare inside probes and fences when quoting evidence; a handle in quotes still calls that seat.`
  );
}

/**
 * The handles a resolved room config names: the lead when the room has one, then the agents. A handle is the
 * `@`-stripped name the room's messages use, so the guard can tell a bare name from a handle.
 */
export function roomHandlesFromConfig(config: unknown): string[] {
  const shape = config as { lead?: unknown; agents?: unknown } | null | undefined;
  const entries: unknown[] = [
    ...(shape?.lead !== undefined && shape?.lead !== null ? [shape.lead] : []),
    ...(Array.isArray(shape?.agents) ? shape.agents : []),
  ];
  const handles: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const { handle, id } = entry as { handle?: unknown; id?: unknown };
    const raw = typeof handle === "string" ? handle : typeof id === "string" ? id : "";
    const name = raw.replace(/^@/, "");
    if (name !== "" && !handles.includes(name)) handles.push(name);
  }
  return handles;
}

/** The part of pi's extension API the guard uses: `on` for the three events below. */
export interface RoomGuardApi {
  on(event: string, handler: (event: unknown) => unknown): void;
}

/** The three events the guard handles, as the shapes they carry. */
interface ToolCallEvent {
  toolName?: unknown;
  input?: { command?: unknown };
}
interface ToolResultEvent {
  toolName?: unknown;
  input?: { command?: unknown };
  content?: unknown;
  isError?: unknown;
}
interface BoundaryEvent {
  entries?: unknown[];
  context?: { contextMessages?: unknown };
}

/** The line a failed command's output carries the assertion detail; the last match in the tail wins. */
const FAILURE_DETAIL = /^(?:error:|AssertionError|FAIL\b|✗|not ok\b)/;
/** Bun's summary line naming the failed test, used only when no detail line is retained. */
const FAILURE_NAME = /^\(fail\)/;
const RESULT_TAIL_LINES = 10;
const EMPTY_ERROR = /^\(no output\)\n\nCommand exited with code (\d+)$/;
const EXIT_TRAILER = /\n\nCommand exited with code \d+$/;

/** The last non-empty segment's command, so `cd x && rg` is judged as `rg`. */
function lastCommandBin(command: string): string | null {
  let bin: string | null = null;
  for (const raw of segments(command)) {
    const segment = raw.trim();
    if (segment === "") continue;
    bin = head(segment)?.bin ?? bin;
  }
  return bin;
}

/** The rewrite a failed bash result gets on the way out, or `null` when it is left alone. */
export function bashErrorResult(event: ToolResultEvent): string | null {
  if (event.toolName !== "bash" || event.isError !== true) return null;
  const text = contentText(event.content);
  const empty = EMPTY_ERROR.exec(text);
  if (empty !== null) {
    const bin = lastCommandBin(String(event.input?.command ?? ""));
    const label = bin === "rg" || bin === "grep" || bin === "fd" ? "no matches" : "no output";
    return `${label} (exit ${empty[1]})`;
  }
  const trailer = EXIT_TRAILER.exec(text);
  if (trailer === null) return null;
  const body = text.slice(0, trailer.index);
  const lines = body.split("\n");
  const tail = lines.slice(-RESULT_TAIL_LINES);
  let hoist = tail.length - 1;
  const detail = tail.findLastIndex((line) => FAILURE_DETAIL.test(line));
  const name = detail === -1 ? tail.findLastIndex((line) => FAILURE_NAME.test(line)) : -1;
  if (detail !== -1) hoist = detail;
  else if (name !== -1) hoist = name;
  const first = tail[hoist]!;
  const rest = tail.filter((_, i) => i !== hoist);
  return `${[first, ...rest].join("\n")}${text.slice(trailer.index)}`;
}

export default function roomGuard(pi: RoomGuardApi): void {
  const handles = (process.env.AH_ROOM_HANDLES ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const rawSelf = process.env.AH_AGENT_HANDLE ?? process.env.AH_AGENT_ID ?? null;
  const self = rawSelf === null ? null : rawSelf.replace(/^@/, "");
  /** One nudge per run: a second reply naming a peer bare is the agent choosing the room's own rule. */
  let nudged = false;
  /** Refusals in the current turn, by rule, and whether bash is closed for the rest of it (#175). */
  const refusals = new Map<string, number>();
  let closed = false;

  pi.on("before_agent_start", () => {
    nudged = false;
    refusals.clear();
    closed = false;
  });

  pi.on("tool_call", (event) => {
    const call = event as ToolCallEvent;
    if (call.toolName !== "bash") return undefined;
    if (closed) return { block: true, reason: BASH_CLOSED_NOTE };
    const violation = bashViolation(String(call.input?.command ?? ""));
    if (violation === null) return undefined;
    // A rule the guard has already refused this turn is not a slip: close the channel, so a repeat
    // costs the seat its bash instead of one more call it will make again.
    const key = ruleOf(violation);
    const times = (refusals.get(key) ?? 0) + 1;
    refusals.set(key, times);
    if (times < 2) return { block: true, reason: `${violation} (refused once this turn)` };
    closed = true;
    return { block: true, reason: `${violation} (refused twice this turn) ${BASH_CLOSED_NOTE}` };
  });

  pi.on("tool_result", (event) => {
    const text = bashErrorResult(event as ToolResultEvent);
    if (text === null) return undefined;
    return { content: [{ type: "text", text }] };
  });

  pi.on("agent_before_settle", (event) => {
    if (nudged) return undefined;
    const boundary = event as BoundaryEvent;
    const messages = Array.isArray(boundary.context?.contextMessages) ? boundary.context.contextMessages : [];
    const text = lastAssistantText(messages);
    const peer = barePeerMention(text, handles, self);
    const ownHandle = peer === null ? selfOnlyMention(text, handles, self) : null;
    let content: string | null = null;
    const quoted = quotedPeerMentions(text, handles, self);
    if (peer !== null) content = mentionNote(peer);
    else if (ownHandle !== null) content = selfMentionNote(ownHandle);
    else if (quoted.length > 0) content = quotedMentionNote(quoted);
    else if (text.trim() !== "" && !mentionsAnyHandle(text, handles, self)) {
      const sender = peerRequestSender(messages, handles, self);
      if (sender !== null) content = replyNote(sender);
    }
    if (content === null) return undefined;
    nudged = true;
    return {
      entries: [
        ...(Array.isArray(boundary.entries) ? boundary.entries : []),
        {
          type: "custom_message",
          customType: "room-mention-reminder",
          content,
          display: false,
        },
      ],
      continue: true,
    };
  });
}
