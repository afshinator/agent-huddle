/**
 * One room review readout for a `_run/<dir>`: message counts and user lines, reminders,
 * doubled replies, provider errors, guard refusals, and the spend readout from timings.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ticketChainFromAsk } from "./turn-loop";
import { formatRun, readRun, turnTimings, type TurnTiming } from "./timings";

type Json = Record<string, unknown>;

function readLines(path: string): string[] | null {
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function readJsonLines(path: string): Json[] | null {
  const lines = readLines(path);
  if (lines === null) return null;
  const out: Json[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null) out.push(parsed as Json);
    } catch {
      // a half-written record is skipped, not a reason to fail the readout
    }
  }
  return out;
}

function agentIds(runDir: string): string[] {
  const dir = join(runDir, "agents");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, "sessions")))
    .sort();
}

/** `summary.json` names each agent's id and handle; room.log records the handle. */
function summaryAgents(runDir: string): Array<{ id: string; handle: string | null }> {
  const path = join(runDir, "summary.json");
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) return [];
      const record = entry as Json;
      if (typeof record.agentId !== "string") return [];
      const handle = typeof record.handle === "string" ? record.handle.replace(/^@/, "") : null;
      return [{ id: record.agentId, handle }];
    });
  } catch {
    return [];
  }
}

/** The run's resolved config is the complete id/handle map; summary.json may be partial. */
function configAgents(runDir: string): Array<{ id: string; handle: string }> {
  for (const name of ["run.resolved.yaml", "run.yaml"]) {
    const path = join(runDir, name);
    if (!existsSync(path)) continue;
    try {
      const parsed = parseYaml(readFileSync(path, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null) continue;
      const root = parsed as { lead?: unknown; agents?: unknown };
      const entries = [...(Array.isArray(root.agents) ? root.agents : []), root.lead];
      const out: Array<{ id: string; handle: string }> = [];
      for (const entry of entries) {
        if (typeof entry !== "object" || entry === null) continue;
        const record = entry as Json;
        if (typeof record.id === "string" && typeof record.handle === "string") {
          out.push({ id: record.id, handle: record.handle.replace(/^@/, "") });
        }
      }
      if (out.length > 0) return out;
    } catch {
      // fall through to the next config spelling
    }
  }
  return [];
}

function sectionMessages(runDir: string, out: string[]): void {
  const messages = readJsonLines(join(runDir, "messages.jsonl"));
  if (messages === null) {
    out.push("messages: skipped (messages.jsonl not found)");
    return;
  }
  const counts: Record<string, number> = {};
  const users: Json[] = [];
  for (const message of messages) {
    const kind = typeof message.kind === "string" ? message.kind : "unknown";
    counts[kind] = (counts[kind] ?? 0) + 1;
    if (kind === "user") users.push(message);
  }
  out.push(`messages (from messages.jsonl): ${JSON.stringify(counts)}`);
  out.push(`user lines ${users.length}`);
  for (const user of users) {
    const ts = String(user.ts ?? "").slice(11, 19);
    const text = String(user.text ?? "").replace(/\s+/g, " ").slice(0, 70);
    out.push(`  ${ts} ${JSON.stringify(text)}`);
  }
}

function sectionReminders(runDir: string, out: string[]): void {
  const agents = agentIds(runDir);
  if (agents.length === 0) {
    out.push("reminders: skipped (agents/*/sessions not found)");
    return;
  }
  const counts: Record<string, number> = {};
  for (const agent of agents) {
    const sessionsDir = join(runDir, "agents", agent, "sessions");
    let count = 0;
    for (const name of readdirSync(sessionsDir).filter((file) => file.endsWith(".jsonl")).sort()) {
      const records = readJsonLines(join(sessionsDir, name)) ?? [];
      for (const record of records) {
        if (record.type === "custom_message" && record.customType === "room-mention-reminder") count += 1;
      }
    }
    counts[agent] = count;
  }
  out.push(`reminders (from agents/*/sessions): ${JSON.stringify(counts)}`);
}

function sectionDoubled(roomLog: string[] | null, runDir: string, out: string[]): void {
  if (roomLog === null) {
    out.push("doubled replies: skipped (room.log not found)");
    return;
  }
  const ids = new Set<string>(agentIds(runDir));
  const handleToId = new Map<string, string>();
  for (const agent of summaryAgents(runDir)) {
    ids.add(agent.id);
    if (agent.handle !== null) handleToId.set(agent.handle, agent.id);
  }
  for (const agent of configAgents(runDir)) {
    ids.add(agent.id);
    handleToId.set(agent.handle, agent.id);
  }
  for (const id of ids) {
    if (!handleToId.has(id) && ids.has(id)) handleToId.set(id, id);
  }
  const counts: Record<string, number> = {};
  for (const id of [...ids].sort()) counts[id] = 0;
  const resolveId = (handle: string): string => {
    const known = handleToId.get(handle);
    if (known !== undefined) return known;
    const suffix = /(\d+)$/.exec(handle)?.[1];
    if (suffix !== undefined) {
      const matches = [...ids].filter((id) => id.endsWith(suffix));
      if (matches.length === 1) return matches[0]!;
    }
    return handle;
  };
  for (const line of roomLog) {
    if (!/\[room\]/.test(line) || !/repeated its previous reply/.test(line)) continue;
    const match = /@([A-Za-z0-9_-]+)\s+repeated its previous reply/.exec(line);
    if (match === null) continue;
    const key = resolveId(match[1]!);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  out.push(`doubled replies (from room.log): ${JSON.stringify(counts)}`);
}

function sectionProviderErrors(runDir: string, roomLog: string[] | null, out: string[]): void {
  // The shape, not the phrase: a run whose subject is this sentence quotes it in prose, and a matcher on
  // the words counted the design discussion as transport failures (run 008 reported 8, all prose).
  if (roomLog !== null) {
    const hits = roomLog.filter((line) => ROOM_PROVIDER_ERROR.test(line));
    out.push(`provider errors (from room.log): ${hits.length}`);
    for (const hit of hits) out.push(`  ${hit.slice(0, 160)}`);
    return;
  }
  const messages = readJsonLines(join(runDir, "messages.jsonl"));
  if (messages === null) {
    out.push("provider errors: skipped (room.log and messages.jsonl not found)");
    return;
  }
  const hits = messages
    .filter((message) => message.kind === "notice" && NOTICE_PROVIDER_ERROR.test(String(message.text ?? "")))
    .map((message) => `${String(message.ts ?? "").slice(11, 19)} ${String(message.text ?? "")}`);
  out.push(`provider errors (from messages.jsonl): ${hits.length}`);
  for (const hit of hits) out.push(`  ${hit.slice(0, 160)}`);
}

/** `13:02:48 [room] · agent dev2: turn ended on a provider error: …`, and the notice it is appended from. */
const ROOM_PROVIDER_ERROR = /^\d{1,2}:\d{2}:\d{2} \[room\] · agent \S+: turn ended on a provider error/;
const NOTICE_PROVIDER_ERROR = /^agent \S+: turn ended on a provider error/;

/** What stopped the room, and on which hop: the two brakes are different promises, so they are counted apart. */
function sectionBrakes(runDir: string, out: string[]): void {
  const messages = readJsonLines(join(runDir, "messages.jsonl"));
  if (messages === null) {
    out.push("brakes: skipped (messages.jsonl not found)");
    return;
  }
  const ceiling = messages.filter(
    (message) => message.kind === "notice" && /^\d+ turns since you last spoke/.test(String(message.text ?? "")),
  );
  // #94 reuses the hop_limit_reached kind for a halt on an unreported agent. It is a different stop: the
  // cap means the room spent its budget, this one means a seat's turn came back with nothing in it.
  const stopped = messages.filter((message) => message.kind === "hop_limit_reached");
  const unreported = stopped.filter((message) => /^No report from /.test(String(message.text ?? "")));
  const hopCap = stopped.filter((message) => !/^No report from /.test(String(message.text ?? "")));
  const hops = messages.map((message) => Number(message.hop ?? 0)).filter((hop) => Number.isFinite(hop));
  const at = (list: Json[]): string => list.map((m) => String(m.hop ?? "?")).join(",") || "-";
  out.push(
    `brakes: ceiling ${ceiling.length} (hops ${at(ceiling)}), hop cap ${hopCap.length} (hops ${at(hopCap)}),` +
      ` unreported ${unreported.length} (hops ${at(unreported)}),` +
      ` highest hop ${hops.length === 0 ? "-" : Math.max(...hops)}`,
  );
}

/** Hops at each closing report, which is what sizes a chain against the ceiling. */
function sectionChain(runDir: string, out: string[]): void {
  const messages = readJsonLines(join(runDir, "messages.jsonl"));
  if (messages === null) {
    out.push("chain: skipped (messages.jsonl not found)");
    return;
  }
  const ask = messages.find((message) => message.kind === "user" && /in this order:/i.test(String(message.text ?? "")));
  const tickets = ask === undefined ? null : ticketChainFromAsk(String(ask.text ?? ""));
  const hops = messages.map((message) => Number(message.hop ?? 0)).filter((hop) => Number.isFinite(hop));
  const highest = hops.length === 0 ? 0 : Math.max(...hops);
  if (tickets === null) {
    out.push(`chain: no ordered ask in the transcript; highest hop ${highest === 0 ? "-" : highest}`);
    return;
  }
  const named = new Set(tickets);
  const closes = messages
    .filter((message) => named.has(Number(/#(\d+)\s+landed\s+and\s+closed/i.exec(String(message.text ?? ""))?.[1])))
    .map((message) => Number(/#(\d+)\s+landed\s+and\s+closed/i.exec(String(message.text ?? ""))![1]));
  const perTicket = highest === 0 ? 0 : Math.round((highest / tickets.length) * 10) / 10;
  out.push(
    `chain: ask names ${tickets.length} ticket(s) (${tickets.map((ticket) => `#${ticket}`).join(",")});` +
      ` highest hop ${highest}, ${perTicket} hops a ticket; closing reports seen for ${closes.length === 0 ? "none" : [...new Set(closes)].map((ticket) => `#${ticket}`).join(",")}`,
  );
}

/** Half of a run's notices were progress ticks; the share is what a heartbeat change is measured against. */
function sectionNotices(runDir: string, out: string[]): void {
  const messages = readJsonLines(join(runDir, "messages.jsonl"));
  if (messages === null) {
    out.push("notices: skipped (messages.jsonl not found)");
    return;
  }
  const notices = messages.filter((message) => message.kind === "notice");
  const working = notices.filter((message) => /^agent \S+: working —/.test(String(message.text ?? "")));
  out.push(`notices: ${notices.length}, of which progress ticks ${working.length}`);
}

/** Which seat found the defects, so a seat that never finds one is visible rather than assumed. */
function sectionDefects(runDir: string, out: string[]): void {
  const messages = readJsonLines(join(runDir, "messages.jsonl"));
  if (messages === null) {
    out.push("blocking defects: skipped (messages.jsonl not found)");
    return;
  }
  const agents = new Set<string>(agentIds(runDir));
  for (const message of messages) if (typeof message.from === "string" && message.kind === "agent") agents.add(message.from);
  const counts: Record<string, number> = {};
  for (const id of [...agents].sort()) counts[id] = 0;
  for (const message of messages) {
    if (message.kind !== "agent") continue;
    if (!/(^|\n)\s*@?\S+\s+blocking defect/i.test(String(message.text ?? ""))) continue;
    const from = String(message.from ?? "?");
    counts[from] = (counts[from] ?? 0) + 1;
  }
  out.push(`blocking defects named (from messages.jsonl): ${JSON.stringify(counts)}`);
}

function sectionGuardRefusals(runDir: string, out: string[]): void {
  const records = readJsonLines(join(runDir, "telemetry.jsonl"));
  if (records === null) {
    out.push("guard refusals: skipped (telemetry.jsonl not found)");
    return;
  }
  const byAgent: Record<string, number> = {};
  const byRule: Record<string, number> = {};
  for (const record of records) {
    if (record.kind !== "log" || record.level !== "error") continue;
    const attributes = (record.attributes ?? {}) as Json;
    const error = String(attributes.error ?? "");
    if (!error.startsWith("Operator tool rule") && !error.startsWith("Bash is closed")) continue;
    const agent = String(attributes.agentId ?? "?");
    byAgent[agent] = (byAgent[agent] ?? 0) + 1;
    const rule = error.startsWith("Bash is closed") ? "closed" : (error.split(":")[1]?.split(";")[0]?.trim() ?? error);
    byRule[rule] = (byRule[rule] ?? 0) + 1;
  }
  out.push(`guard refusals (from telemetry.jsonl): ${JSON.stringify(byAgent)} ${JSON.stringify(byRule)}`);
}

function sectionSpend(runDir: string, out: string[]): void {
  const logs = readRun(runDir);
  if (logs.size === 0) {
    out.push("spend: skipped (no agent logs under agents/)");
    return;
  }
  const timings = new Map<string, TurnTiming[]>();
  for (const [agent, lines] of logs) timings.set(agent, turnTimings(agent, lines));
  out.push("spend (from src/timings.ts):");
  const formatted = formatRun(timings);
  if (formatted !== "") out.push(formatted);
}

/** Render the whole review for one run directory; absent sources become skip lines. */
export function reviewRun(runDir: string): string {
  const roomLog = readLines(join(runDir, "room.log"));
  const out: string[] = [];
  sectionMessages(runDir, out);
  sectionReminders(runDir, out);
  sectionDoubled(roomLog, runDir, out);
  sectionProviderErrors(runDir, roomLog, out);
  sectionGuardRefusals(runDir, out);
  sectionBrakes(runDir, out);
  sectionChain(runDir, out);
  sectionNotices(runDir, out);
  sectionDefects(runDir, out);
  sectionSpend(runDir, out);
  return out.join("\n");
}

if (import.meta.path === Bun.main) {
  const runDir = process.argv[2];
  if (runDir === undefined) {
    console.error("usage: bun src/room-review.ts <run-dir>");
    process.exit(2);
  }
  if (!existsSync(runDir)) {
    console.error(`no run directory ${runDir}`);
    process.exit(2);
  }
  process.stdout.write(`${reviewRun(runDir)}\n`);
}
