import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_ENV_BASELINE, agentEnv, providerEnvNames } from "../src/agent-env";
import { RealPiAgentClient } from "../src/real/pi-agent-client-real";
import { waitUntil } from "./helpers";
import type { AgentSpec } from "../src/config";

const dev1: AgentSpec = { id: "dev1", handle: "@dev1", role: "dev" };

// A variable nobody named. Its name is arbitrary on purpose: the test is that the allowlist decides,
// not that this particular secret is special-cased.
const MARKER = "AH_TEST_LEAK_MARKER";
const PROVIDER_VAR = "AH_TEST_PROVIDER_KEY";
const PROVIDER_KEY_VALUE = "vck_test_not_a_real_key";

describe("agent environment allowlist", () => {
  test("a variable present in the parent never reaches the child unless it is named", () => {
    // The failure #141 reports: every secret the human's shell exports was handed to every seat.
    const env = agentEnv({
      parent: { [MARKER]: "leaked", GITHUB_TOKEN: "leaked", PATH: "/usr/bin", HOME: "/home/x" },
      agentDir: "/room/agents/pi-config",
      providerEnvNames: [],
    });
    expect(env[MARKER]).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
  });

  test("every baseline name is copied when the parent has it, and none is invented when it does not", () => {
    // One case per name, in the parent's own terms: a name added to the list without a parent value has to
    // show up as absent rather than as an empty string, or `$HOME` would read as "" and `git` would look
    // for its config in the working directory.
    const filled = Object.fromEntries([...AGENT_ENV_BASELINE].map((name) => [name, `${name}-value`]));
    const copied = agentEnv({ parent: filled, agentDir: "/room/agents/pi-config", providerEnvNames: [] });
    for (const name of AGENT_ENV_BASELINE) expect(copied[name]).toBe(`${name}-value`);
    const empty = agentEnv({ parent: {}, agentDir: "/room/agents/pi-config", providerEnvNames: [] });
    for (const name of AGENT_ENV_BASELINE) expect(empty[name]).toBeUndefined();
  });

  test("the room's own two values are set, and a parent cannot override them", () => {
    const env = agentEnv({
      parent: { PI_TEST_INTEGRATION: "1", PI_CODING_AGENT_DIR: "/operator/pi" },
      agentDir: "/room/agents/pi-config",
      providerEnvNames: [],
    });
    // The live adapters open real panes; a parent that asks for them must not reach a room's agent.
    expect(env.PI_TEST_INTEGRATION).toBe("0");
    expect(env.PI_CODING_AGENT_DIR).toBe("/room/agents/pi-config");
  });

  test("the guard gets the agent's own id and handle separately (#156)", () => {
    const env = agentEnv({
      parent: { AH_AGENT_HANDLE: "parent-value" },
      agentDir: "/room/agents/pi-config",
      providerEnvNames: [],
      agentId: "agent-2",
      agentHandle: "dev2",
      roomHandles: ["lead", "dev2"],
    });
    expect(env.AH_AGENT_ID).toBe("agent-2");
    expect(env.AH_AGENT_HANDLE).toBe("dev2");
    expect(env.AH_ROOM_HANDLES).toBe("lead,dev2");
  });

  test("a provider key named by the environment is copied; a literal one asks for nothing", () => {
    // pi reads a provider's key from a per-provider variable before the stored auth, so narrowing must
    // carry the name the room's own catalogue refers to — and must not copy the variable a literal key
    // happens to be sitting in.
    const env = agentEnv({
      parent: { [PROVIDER_VAR]: PROVIDER_KEY_VALUE, [MARKER]: "leaked" },
      agentDir: "/room/agents/pi-config",
      providerEnvNames: [PROVIDER_VAR],
    });
    expect(env[PROVIDER_VAR]).toBe(PROVIDER_KEY_VALUE);
    expect(env[MARKER]).toBeUndefined();
  });
});

describe("provider key names from the room's catalogue", () => {
  test.each([
    [
      "an env name is copied, a literal key asks for nothing, and a provider with no key asks for nothing",
      {
        providers: {
          gateway: { apiKey: PROVIDER_VAR },
          commandcode: { apiKey: "sk-literal-not-a-name" },
          spare: { model: "x" },
        },
      },
      [PROVIDER_VAR],
    ],
    ["a config with no providers asks for nothing", {}, []],
    ["a config that is not an object asks for nothing", null, []],
    ["a provider entry that is not an object is skipped", { providers: { odd: "string" } }, []],
    ["a lowercase apiKey is a literal, not a name", { providers: { x: { apiKey: "openai_key" } } }, []],
  ])("%s", (_label, modelsJson, expected) => {
    expect(providerEnvNames(modelsJson)).toEqual(expected);
  });

  test("names are deduplicated and ordered, so two providers sharing a variable copy it once", () => {
    const names = providerEnvNames({
      providers: { b: { apiKey: PROVIDER_VAR }, a: { apiKey: PROVIDER_VAR }, c: { apiKey: "AH_OTHER_KEY" } },
    });
    expect(names).toEqual(["AH_OTHER_KEY", PROVIDER_VAR]);
  });
});

describe("the spawn hands the child that environment", () => {
  /** A stub `pi` that records the environment it was actually given, then lingers so the spawn settles. */
  async function spawnWithDump(operatorModels: string | null): Promise<{ env: string; cleanup: () => Promise<void> }> {
    const dir = await mkdtemp(join(tmpdir(), "ah-agent-env-"));
    const operatorDir = join(dir, "operator-pi");
    await mkdir(operatorDir, { recursive: true });
    if (operatorModels !== null) await writeFile(join(operatorDir, "models.json"), operatorModels, "utf8");
    const dump = join(dir, "child-env.txt");
    const stub = join(dir, "fake-pi");
    await writeFile(stub, `#!/bin/sh\nenv > '${dump}'\nexec cat\n`, "utf8");
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, operatorAgentDir: operatorDir, stderr: { write: () => {} } });
    const saved = { marker: process.env[MARKER], provider: process.env[PROVIDER_VAR], path: process.env.PATH };
    process.env[MARKER] = "leaked";
    process.env[PROVIDER_VAR] = PROVIDER_KEY_VALUE;
    try {
      await client.spawn(dev1, { cwd: dir });
      await waitUntil(() => Bun.file(dump).size > 0, 5000);
      const env = await Bun.file(dump).text();
      await client.shutdown("dev1").catch(() => undefined);
      return { env, cleanup: () => rm(dir, { recursive: true, force: true }) };
    } catch (error) {
      await client.shutdown("dev1").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
      throw error;
    } finally {
      for (const [name, value] of [[MARKER, saved.marker], [PROVIDER_VAR, saved.provider], ["PATH", saved.path]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  test("a marker in the room's own environment is absent in the child, through the seam that spawns it", async () => {
    const { env, cleanup } = await spawnWithDump(null);
    try {
      // The whole point of #141: this used to be `{ ...process.env }`, so every marker passed.
      expect(env).not.toContain(`${MARKER}=`);
      // And what an agent's own shell needs is still there, or the narrowing traded one silent failure for
      // another: `PATH` is named, so the room's search binaries stay reachable where they exist.
      expect(env).toContain("PATH=");
      expect(env).toContain("PI_TEST_INTEGRATION=0");
    } finally {
      await cleanup();
    }
  }, 20_000);

  test("a provider key named by the room's catalogue reaches the child, and a marker beside it does not", async () => {
    const { env, cleanup } = await spawnWithDump(JSON.stringify({ providers: { gateway: { apiKey: PROVIDER_VAR } } }));
    try {
      expect(env).toContain(`${PROVIDER_VAR}=${PROVIDER_KEY_VALUE}`);
      expect(env).not.toContain(`${MARKER}=`);
      // The old test's assertion, kept: a config directory of the room's own, not the operator's.
      expect(env).toContain("PI_CODING_AGENT_DIR=");
    } finally {
      await cleanup();
    }
  }, 20_000);

  test("a missing operator config narrows and still boots, rather than refusing to start", async () => {
    const { env, cleanup } = await spawnWithDump(null);
    try {
      // No `models.json` to read names from: the child gets the baseline and the room's own values, and the
      // turn fails later in pi's own words if a provider needed a variable — not as a room that will not boot.
      expect(env).toContain("PI_CODING_AGENT_DIR=");
      expect(env).not.toContain(`${PROVIDER_VAR}=`);
    } finally {
      await cleanup();
    }
  }, 20_000);
});
