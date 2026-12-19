/**
 * The environment a room's agent is spawned with (#141).
 *
 * The spawn used to hand the child `{ ...process.env }`: every secret the human's shell exports reached
 * every seat in the room, and every command an agent chose to run. Nothing warned and nothing logged, so
 * the room looked identical whether an agent held one credential or thirty. The config directory was
 * already scoped for the same reason (D52) — this is the hole beside it.
 *
 * An allowlist, not a filter: the child's environment starts empty and each name is added deliberately,
 * because a name nobody added is visible here as a missing case rather than as a quiet inheritance.
 */

/**
 * What an agent's own tools read from the environment, and nothing else.
 *
 * Every name here is a case in `test/agent-env.test.ts`: adding one without a case, or removing one
 * while a tool still reads it, is the failure this list is one edit away from.
 *
 * The room's own variables are deliberately absent. `HERDR_ENV` is read by this repo — `src/index.ts`
 * and `src/launch-plan.ts` — and never by `pi`, so a child that inherited it would be holding a switch
 * over the room's panes: a tool that booted the room from inside an agent would take `1` as licence to
 * open panes that outlive the process. `PI_TEST_INTEGRATION` and `PI_CODING_AGENT_DIR` are the two a
 * child genuinely reads, and `agentEnv` sets both itself. `AH_AGENT_ID`, `AH_AGENT_HANDLE` and
 * `AH_ROOM_HANDLES` are the room guard's (D66): the room-owned extension loaded from the room's pi-config
 * needs to know its own id and handle and the roster it is dispatching among, and none is readable from
 * anywhere else in its process.
 */
export const AGENT_ENV_BASELINE = [
  // The shell an agent's `bash` tool runs commands in, and where it finds them.
  "PATH",
  "SHELL",
  // Identity and locale: `git` wants a committer, tools read `$HOME`, output is read as UTF-8.
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  // pi's own switch over managed-tool downloads (#140). It reads the child's environment, not the room's,
  // so without this name a room could not be asked to run offline at all.
  "PI_OFFLINE",
  // Scratch space and terminfo: a tool that writes a temp file, and a pane that renders.
  "TMPDIR",
  "TMP",
  "TEMP",
  "TERM",
] as const;

/** A name pi resolves a provider's key from: an uppercase identifier, per `getApiKeyEnvVars`. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * The provider key names a room's own `models.json` refers to by environment variable (#141).
 *
 * `pi` reads a provider's key from a per-provider environment variable before falling back to the stored
 * auth, so narrowing the environment would break a provider whose `apiKey` is an env *name* — `"OPENAI_API_KEY"`
 * rather than a literal `sk-…`. The names come from the room's config rather than a hardcoded list, so a
 * provider the operator adds later keeps working without an edit here.
 *
 * Unreadable or unexpected config yields no names: the room still boots, and the operator's auth file is
 * still linked (D52), so the failure lands at the provider with pi's own message rather than at boot.
 */
export function providerEnvNames(modelsJson: unknown): string[] {
  const providers = (modelsJson as { providers?: unknown } | null | undefined)?.providers;
  if (typeof providers !== "object" || providers === null) return [];
  const names = new Set<string>();
  for (const entry of Object.values(providers as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null) continue;
    const apiKey = (entry as { apiKey?: unknown }).apiKey;
    if (typeof apiKey === "string" && ENV_NAME.test(apiKey)) names.add(apiKey);
  }
  return [...names].sort();
}

export interface AgentEnvInput {
  /** The room process's own environment: the parent, read for the names that are chosen. */
  parent: Record<string, string | undefined>;
  /** `<room_dir>/agents/pi-config/`, the config directory this repo writes (D52). */
  agentDir: string;
  /** From `providerEnvNames`, so the room's own catalogue decides what a provider may read. */
  providerEnvNames: Iterable<string>;
  /** The agent this child is: the room guard reads it as `AH_AGENT_ID` so it skips the agent's own name. */
  agentId?: string;
  /** The agent's `@`-stripped handle: the guard reads it as `AH_AGENT_HANDLE` to recognise its own handle. */
  agentHandle?: string;
  /** The roster's `@`-stripped handles: the guard reads them as `AH_ROOM_HANDLES` to spot a bare peer name. */
  roomHandles?: readonly string[];
}

/**
 * The environment one agent child gets.
 *
 * Absent in the parent means absent in the child: a name the human's shell does not export is not invented
 * here, and a name the human does export reaches the child only because it was named. The room's own two
 * values are set last, so a parent that happens to carry either cannot override what the room decided.
 */
export function agentEnv({ parent, agentDir, providerEnvNames: providerNames, agentId, agentHandle, roomHandles }: AgentEnvInput): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...AGENT_ENV_BASELINE, ...providerNames]) {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  env.PI_TEST_INTEGRATION = "0";
  env.PI_CODING_AGENT_DIR = agentDir;
  // The room guard's three values (D66). An absent one stays absent: the guard then does the part its inputs
  // allow, and a room with no roster writes no note about a name it cannot check.
  if (agentId !== undefined) env.AH_AGENT_ID = agentId;
  if (agentHandle !== undefined) env.AH_AGENT_HANDLE = agentHandle;
  if (roomHandles !== undefined) env.AH_ROOM_HANDLES = roomHandles.join(",");
  return env;
}
