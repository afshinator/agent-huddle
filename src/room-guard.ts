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
 * linked there at spawn), so it applies in every room and never in the operator's own session. The rules read
 * two variables the room sets: `AH_AGENT_ID` and `AH_ROOM_HANDLES`.
 *
 * shortcut: bash is classified by its command text, so a command hidden in a subshell, `xargs`, an alias or a
 * heredoc is not seen; `cat`/`head`/`tail` reading from a pipe rather than a file are refused too, because the
 * rule names the tools and not the source. Upgrade by a sandbox or an AST-level shell parser if that matters.
 */

/** What a `tool_call` block says for the read-a-file rules. */
const READ_RULE = "use the `read` tool for file contents and slices, not `cat`, `head`, `tail` or `sed -n`";
const RG_RULE = "use `rg`, not `grep -r`";
const FD_RULE = "use `fd`, not `find`";
const BUN_E_RULE = "use `bun -e`, not `node -e`";
const BUN_FILE_RULE = "use `bun <file>`, not `npx tsx`";

const REASON_PREFIX = "Operator tool rule: ";

/** The bare command name, so `/bin/cat` is judged as `cat`. */
function binaryOf(token: string): string {
  const base = token.split("/");
  return base[base.length - 1] ?? token;
}

/** The command cut at separators that stand outside quotes, so `echo "a; b"` stays one segment. */
export function segments(command: string): string[] {
  const out: string[] = [];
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
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      out.push(command.slice(start, i));
      start = i + 1;
    }
  }
  out.push(command.slice(start));
  return out;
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

/** The first word of a segment after any `NAME=value` assignments, and the words after it. */
function head(segment: string): { bin: string; args: string[] } | null {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i += 1;
  if (i >= tokens.length) return null;
  return { bin: binaryOf(tokens[i]!), args: tokens.slice(i + 1) };
}

/**
 * The one rule a bash command breaks, or `null` when it breaks none.
 *
 * Pure and per segment: `cd x && cat f` is split, so the `cat` segment is judged on its own.
 */
export function bashViolation(command: string): string | null {
  for (const raw of segments(command)) {
    const segment = raw.trim();
    if (segment === "") continue;
    const flat = masked(segment);
    const first = head(segment);
    if (first === null) continue;
    const { bin, args } = first;
    if (bin === "cat") {
      // A redirect writes; a heredoc body is quoted data and is not inspected.
      if (!flat.includes(">") && !flat.includes("<<")) return `${REASON_PREFIX}${READ_RULE}`;
      continue;
    }
    if (bin === "head" || bin === "tail") return `${REASON_PREFIX}${READ_RULE}`;
    if (bin === "sed") {
      const quiet = args.some((a) => a === "-n" || a === "--quiet" || a === "--silent");
      const inPlace = args.some((a) => a.startsWith("--in-place") || /^-[a-zA-Z]*i/.test(a));
      if (quiet && !inPlace) return `${REASON_PREFIX}${READ_RULE}`;
      continue;
    }
    if (bin === "grep" && args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive" || a === "--dereference-recursive")) {
      return `${REASON_PREFIX}${RG_RULE}`;
    }
    if (bin === "find") return `${REASON_PREFIX}${FD_RULE}`;
    if (bin === "node" && args.some((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print")) {
      return `${REASON_PREFIX}${BUN_E_RULE}`;
    }
    if (bin === "npx" && (args[0] === "tsx" || (args[0] === "--yes" && args[1] === "tsx"))) {
      return `${REASON_PREFIX}${BUN_FILE_RULE}`;
    }
  }
  return null;
}

/** The text of the last assistant message in a context, or `""`. */
export function lastAssistantText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: unknown; content?: unknown } | null | undefined;
    if (message?.role !== "assistant") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .map((block) => (block as { type?: unknown; text?: unknown } | null)?.type === "text" ? String((block as { text?: unknown }).text ?? "") : "")
      .filter((text) => text !== "")
      .join("\n");
  }
  return "";
}

/**
 * The peer a message names bare, when the message carries no handle at all; otherwise `null`.
 *
 * A bare name is a reference, and the room dispatches only on handles: a reply that names dev3 bare reaches
 * nobody. The agent's own name is skipped, and a handle anywhere in the message means it is already addressed.
 */
export function barePeerMention(text: string, handles: readonly string[], self: string | null): string | null {
  if (text === "" || handles.length === 0) return null;
  if (handles.some((h) => h !== "" && text.includes(`@${h}`))) return null;
  for (const handle of handles) {
    if (handle === "" || handle === self) continue;
    const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^A-Za-z0-9_@-])${escaped}($|[^A-Za-z0-9_-])`).test(text)) return handle;
  }
  return null;
}

/** The note one continuation carries, addressed to the agent, phrasing one act per sentence. */
export function mentionNote(peer: string): string {
  return (
    `The room dispatches only on a handle, and your last message named ${peer} bare: nobody received it. ` +
    `If ${peer} should act, send one line that carries @${peer}. If nobody should act, say so and stop.`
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
interface BoundaryEvent {
  entries?: unknown[];
  context?: { contextMessages?: unknown };
}

export default function roomGuard(pi: RoomGuardApi): void {
  const handles = (process.env.AH_ROOM_HANDLES ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const self = process.env.AH_AGENT_ID ?? null;
  /** One nudge per run: a second reply naming a peer bare is the agent choosing the room's own rule. */
  let nudged = false;

  pi.on("before_agent_start", () => {
    nudged = false;
  });

  pi.on("tool_call", (event) => {
    const call = event as ToolCallEvent;
    if (call.toolName !== "bash") return undefined;
    const violation = bashViolation(String(call.input?.command ?? ""));
    return violation === null ? undefined : { block: true, reason: violation };
  });

  pi.on("agent_before_settle", (event) => {
    if (nudged) return undefined;
    const boundary = event as BoundaryEvent;
    const messages = Array.isArray(boundary.context?.contextMessages) ? boundary.context.contextMessages : [];
    const peer = barePeerMention(lastAssistantText(messages), handles, self);
    if (peer === null) return undefined;
    nudged = true;
    return {
      entries: [
        ...(Array.isArray(boundary.entries) ? boundary.entries : []),
        { type: "custom_message", customType: "room-mention-reminder", content: mentionNote(peer), display: false },
      ],
      continue: true,
    };
  });
}
