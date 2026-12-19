import { readFile } from "node:fs/promises";
import { leadIdOrNull, type AgentSpec, type LoadedConfig } from "./config";
import { errorMessage } from "./errors";

async function readSystemPrompt(agent: AgentSpec): Promise<string | null> {
  if (agent.system_prompt !== undefined) return agent.system_prompt;
  if (agent.system_prompt_file !== undefined) {
    try {
      return await readFile(agent.system_prompt_file, "utf8");
    } catch (e) {
      throw new Error(
        `cannot read system_prompt_file for "${agent.id}": ${errorMessage(e)}`,
      );
    }
  }
  return null;
}

/** `--system-prompt`: role + custom system prompt (+ lead block for the lead). */
export async function buildRolePrompt(
  agent: AgentSpec,
  config: LoadedConfig,
): Promise<string> {
  const parts: string[] = [agent.role];
  const custom = await readSystemPrompt(agent);
  if (custom !== null) parts.push(custom);
  const leadId = leadIdOrNull(config.config);
  if (leadId !== null && agent.id === leadId) parts.push(buildLeadPrompt(config));
  // Every agent is measured against the same bar, so every agent is told what it is; a dev that
  // has to guess it builds to its own (d65ff65). A room the human directs announces only a bar it
  // actually states, rather than telling every agent it is measured against "(none specified)" (#98).
  if (config.config.definition_of_done !== undefined || leadId !== null) parts.push(buildDonePrompt(config));
  return parts.join("\n\n");
}

/** The run's own bar, appended to every agent's prompt. */
export function buildDonePrompt(config: LoadedConfig): string {
  const dod = config.config.definition_of_done ?? "(none specified)";
  return `The definition of done for this run is: ${dod}`;
}

/** Lead-only block: coordinator instructions + the DONE signal. */
export function buildLeadPrompt(config: LoadedConfig): string {
  return [
    "You are the lead coordinator. Decompose the task, assign work via @handle,",
    "and integrate results. Do the specialist work yourself only as a last resort.",
    "When the definition of done is satisfied, end your reply with the line: DONE",
  ].join("\n");
}

/** `--append-system-prompt`: the shared-room social contract (§5 verbatim). */
export function buildSocialContract(agent: AgentSpec, config: LoadedConfig): string {
  const roomName = config.config.name;
  // #98: with no lead agent, "the lead" in the prose has to name who it means, or every rule about
  // deferring to it points at nobody.
  const boss = leadIdOrNull(config.config) === null ? "the human directing this room" : "the lead";
  const lines = [
    `You are ${agent.handle} in the shared room "${roomName}".`,
    "Every room message is shown to you as context.",
    // #107: the contract said what the agent receives and never what it sends, so a mention could be read
    // as a private aside. Both halves of the room's shape are stated here rather than left to a template's
    // prose, which only some rooms carry.
    "Everything you write is shown to every agent in the room; there is no private channel.",
    "A message that mentions nobody is context for everyone and starts nobody's turn.",
    `- If a message mentions you (${agent.handle}), respond from your lane: ${agent.role}.`,
    "- If a message mentions only other agents, read it and do not answer it; a turn already in progress still finishes and reports its work.",
    `- If ${boss} addresses you directly, respond from your lane.`,
    "- You may mention other agents with @handle to hand off work.",
  ];
  // `off` is a room where every direct message is the human's, so the acknowledgement is noise and
  // the contract says nothing about it rather than stating a rule the turn loop does not enforce.
  if (config.config.ack_scope === "off") return lines.join("\n");
  return [
    ...lines,
    config.config.ack_scope === "anyone"
      ? "- When any agent mentions you directly (one agent, not @all), begin your reply with"
      : `- When ${boss}${boss === "the lead" ? " or the supervisor" : ""} mentions you directly (one agent, not @all), begin`,
    "  your reply with one line: `Got it: <what you understood>`. Put no @handle in that",
    "  line — a mention there would dispatch the agent you are only quoting.",
  ].join("\n");
}
