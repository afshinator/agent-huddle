import { leadIdOrNull, type LoadedConfig } from "./config";

/** Handle grammar: `@` plus word characters. Config validation uses it too. */
const HANDLE_CHARS = "[A-Za-z0-9_-]+";
export const HANDLE_RE = new RegExp(`^@${HANDLE_CHARS}$`);
// A mention is `@handle` on its own: not the tail of an email (`dev1@example.com`) and not the head
// of a scoped package (`@testing-library/react`, `@types/node`), which the handle grammar would
// otherwise take for an agent and report as unknown (9275c44).
const MENTION_RE = new RegExp(`(?<![A-Za-z0-9_.-])@${HANDLE_CHARS}`, "g");
/** Tokens the router expands to the whole roster. */
export const BROADCAST_TOKENS = new Set(["@all", "@everyone"]);
/** Token the router resolves to the lead. */
export const LEAD_TOKEN = "@lead";
/** Intercepted before the handle map, so no agent may hold one (the lead keeps `@lead`). */
export const RESERVED_HANDLES = new Set([...BROADCAST_TOKENS, LEAD_TOKEN]);

/**
 * Extract explicit `@mentions` as ordered, deduplicated agent ids.
 * Returns `[]` when the text mentions nobody (no lead fallback).
 *
 * - `@handle` → that agent's id (first-occurrence order).
 * - `@lead` (or the lead's handle) → lead id.
 * - `@all` / `@everyone` → every agent (lead + specialists).
 * - unknown `@handle` → skipped (never throws).
 */
export interface MentionResolution {
  targets: string[];
  unknownHandles: string[];
}

/**
 * The text with fenced blocks, inline code spans and double-quoted strings blanked to spaces, keeping
 * every offset, so an `@` inside any of them is not read as a handle. A lone backtick is not a span and
 * an unclosed quote is not a quote; only a closed pair is (#120).
 *
 * The quote is what a reply does when it repeats the room's own words back — a notice it was shown, a line
 * the human typed — and a handle inside those words was addressed to nobody by nobody (run `012-repo-dev`).
 * An apostrophe is left alone: it is punctuation inside a word, not a quotation.
 */
export function proseOnly(text: string): string {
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

export function resolveMentions(text: string, config: LoadedConfig): MentionResolution {
  const handleToId = new Map<string, string>();
  for (const a of config.allAgents) handleToId.set(a.handle, a.id);

  const leadId = leadIdOrNull(config.config);
  const allIds = config.allAgents.map((a) => a.id);

  const targets: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      targets.push(id);
    }
  };

  const unknownHandles: string[] = [];
  // A mention is reported as unknown only when it sits in prose, not inside code; targets still read
  // the raw text, so a backticked `@dev1` dispatches.
  const proseText = proseOnly(text);
  const prose = new Set([...proseText.matchAll(MENTION_RE)].map((m) => m.index));
  for (const m of text.matchAll(MENTION_RE)) {
    const token = m[0];
    // `@testing-library/react` stops at the slash; the rest of the path is what makes it a package
    // rather than an agent, and a lookahead here backtracks into `@testing-librar` (9275c44).
    if (text[m.index + token.length] === "/") continue;
    if (BROADCAST_TOKENS.has(token)) {
      // #206: a broadcast is an instruction to every seat, so it speaks only from prose. The live shape
      // was a line addressed to one seat whose inline-code example contained `"text":"@all …"`; it
      // dispatched all three, and an empty turn from the third halted the chain on #94. A peer handle in
      // code still dispatches (#64, #120); only the broadcast refuses to be quoted.
      if (!prose.has(m.index)) continue;
      for (const id of allIds) add(id);
      continue;
    }
    if (token === LEAD_TOKEN) {
      // #98: a room with no lead has no `@lead` to resolve, so the token falls through to the unknown
      // handle notice like any other name nobody carries.
      if (leadId !== null) {
        add(leadId);
        continue;
      }
    }
    const id = handleToId.get(token);
    if (id !== undefined) add(id);
    else if (prose.has(m.index) && !unknownHandles.includes(token)) unknownHandles.push(token);
  }

  // `@@handle` still targets the inner handle once (the raw match above), and the doubled token is
  // reported so the room hears about the typo instead of silently misreading it (#177).
  for (const m of proseText.matchAll(/(?<![A-Za-z0-9_.-])@@[A-Za-z0-9_-]+/g)) {
    if (!unknownHandles.includes(m[0])) unknownHandles.push(m[0]);
  }
  return { targets, unknownHandles };
}

/**
 * True when a reply carries no report: after its mentions are removed, nothing is left but punctuation.
 *
 * The acknowledgement guard already treats an empty reply as "said nothing"; `@lead` is not empty, so it
 * passed, and under `dispatch_scope: lead` it was then handed to the lead as a report (live run, #94).
 * Stripping mentions rather than splitting on them keeps `@lead (done)` a report.
 */
export function isMentionOnly(text: string): boolean {
  return text.replace(MENTION_RE, "").replace(/[\s\p{P}\p{S}]+/gu, "") === "";
}

/**
 * True when the text carries a broadcast token in prose (`@all` / `@everyone`), whatever the roster size.
 *
 * Prose only, for the same reason resolution is (#206): a token inside a fence, an inline code span or a
 * quoted string is an example, and a line whose only broadcast is an example owes the acknowledgement a
 * direct mention owes.
 */
export function mentionsBroadcast(text: string): boolean {
  for (const m of proseOnly(text).matchAll(MENTION_RE)) {
    if (BROADCAST_TOKENS.has(m[0])) return true;
  }
  return false;
}

/**
 * Broadcast tokens that sit only in code or a quote (#207): present in the raw text, absent from
 * `proseOnly`, so resolution skipped them. A line whose only broadcast is one of these resolved to nobody.
 */
export function maskedBroadcastTokens(text: string): string[] {
  const prose = new Set([...proseOnly(text).matchAll(MENTION_RE)].map((m) => m.index));
  const tokens: string[] = [];
  for (const m of text.matchAll(MENTION_RE)) {
    const token = m[0];
    if (text[m.index + token.length] === "/") continue;
    if (!BROADCAST_TOKENS.has(token) || prose.has(m.index)) continue;
    if (!tokens.includes(token)) tokens.push(token);
  }
  return tokens;
}

/** Routing entry point: explicit mentions, else nothing (§6.1/§6.4, D6). */
export function extractMentions(text: string, config: LoadedConfig): string[] {
  return resolveMentions(text, config).targets;
}
