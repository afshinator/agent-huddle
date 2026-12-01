import { test, expect, describe } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, AGENT_FIELDS } from "../src/config";
import { prepareRun } from "../src/room-run";

/**
 * A run's collateral is the resolved config plus the prompts that actually ran, beside the
 * ask. Nothing else may be needed to reproduce a run after the template changes, and the
 * room's runtime files land in the same directory, which is gitignored.
 */
const TEMPLATE = `
name: docs-audit
max_hops: 16
launch_guard: refuse
lead:
  id: lead
  handle: "@lead"
  role: "Lead coordinator"
  system_prompt_file: prompts/lead.md
  provider: commandcode
  model: deepseek/deepseek-v4-pro
agents:
  - id: dev1
    handle: "@dev1"
    role: "Audit"
    system_prompt_file: prompts/dev.md
    provider: commandcode
    model: deepseek/deepseek-v4.1-flash
`;

async function scaffold(): Promise<{ root: string; template: string; runDir: string; runPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "ah-run-"));
  const templateDir = join(root, "templates", "docs-audit");
  await mkdir(join(templateDir, "prompts"), { recursive: true });
  await writeFile(join(templateDir, "template.yaml"), TEMPLATE, "utf8");
  await writeFile(join(templateDir, "prompts", "lead.md"), "you are the lead", "utf8");
  await writeFile(join(templateDir, "prompts", "dev.md"), "you audit docs", "utf8");

  const runDir = join(root, "target", "_run", "2026-11-20-audit");
  await mkdir(runDir, { recursive: true });
  const runPath = join(runDir, "run.yaml");
  await writeFile(runPath, `template: ${join(templateDir, "template.yaml")}\ntask: "audit the docs"\n`, "utf8");
  return { root, template: join(templateDir, "template.yaml"), runDir, runPath };
}

describe("prepareRun", () => {
  test("writes a resolved config and a snapshot of the prompts that ran", async () => {
    const { root, runDir, runPath } = await scaffold();
    try {
      const prepared = await prepareRun(runPath);

      expect(prepared.runDir).toBe(runDir);
      const resolved = await readFile(prepared.configPath, "utf8");
      expect(resolved).toContain("prompts/lead.md");
      expect(resolved).toContain("prompts/dev1.md");
      // the snapshot no longer mentions the template, so it cannot drift with it
      expect(resolved).not.toContain("template:");

      expect(await readFile(join(runDir, "prompts", "lead.md"), "utf8")).toBe("you are the lead");
      expect(await readFile(join(runDir, "prompts", "dev1.md"), "utf8")).toBe("you audit docs");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the resolved config loads on its own and describes the same room", async () => {
    const { root, runDir, runPath } = await scaffold();
    try {
      const prepared = await prepareRun(runPath);
      const original = await loadConfig(runPath);
      const replay = await loadConfig(prepared.configPath);

      expect(replay.allAgents.map((a) => [a.id, a.model])).toEqual(
        original.allAgents.map((a) => [a.id, a.model]),
      );
      expect(replay.config.name).toBe("docs-audit");
      expect(replay.config.task).toBe("audit the docs");
      expect(replay.config.room_dir).toBe(runDir);
      expect(replay.agentById.get("lead")!.system_prompt_file).toBe(join(runDir, "prompts", "lead.md"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("every room setting survives the snapshot: nothing silently defaults", async () => {
    const { root, template, runDir, runPath } = await scaffold();
    try {
      // The template the room actually runs: the docs-audit one, with the settings that matter.
      const withSettings = (await readFile(template, "utf8")) +
        "task: \"\"\nturn_timeout_ms: 600000\nack_scope: anyone\ndispatch_scope: lead\ninterject: on\nunattended_turns: 6\n";
      await writeFile(template, withSettings, "utf8");

      const prepared = await prepareRun(runPath);
      const original = (await loadConfig(template)).config;
      const replay = (await loadConfig(prepared.configPath)).config;

      // A run that dropped `dispatch_scope` would silently route every mention, which is what
      // happened to the docs-audit room: the template said `lead`, the snapshot said nothing (#74).
      expect(replay.dispatch_scope).toBe(original.dispatch_scope);
      expect(replay.ack_scope).toBe(original.ack_scope);
      expect(replay.max_hops).toBe(original.max_hops);
      expect(replay.turn_timeout_ms).toBe(original.turn_timeout_ms);
      expect(replay.launch_guard).toBe(original.launch_guard);
      // #100/#101: a template that set these and a snapshot that dropped them ran the room on defaults —
      // no interjection, no ceiling — and the live run proved neither (#102).
      expect(replay.interject).toBe(true);
      expect(replay.unattended_turns).toBe(6);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /**
   * One sample value per agent field the snapshot copies generically.
   *
   * The two prompt fields are excluded because the writer overrides `system_prompt_file` with the copied
   * path, and inline `system_prompt` is written above the loop; a field added to `AGENT_FIELDS` without a
   * sample fails the coverage assertion below, so the round-trip cannot become a partial one.
   */
  const AGENT_SAMPLES: Record<string, string> = {
    provider: "commandcode",
    model: "deepseek/deepseek-v4.1-flash",
    thinking: "high",
    tools: '["bash", "edit"]',
    pane_writable: "false",
  };

  test("every agent field survives the snapshot: the writer reads the one list", async () => {
    const { root, template, runDir, runPath } = await scaffold();
    try {
      const covered = AGENT_FIELDS.filter((f) => f !== "system_prompt" && f !== "system_prompt_file");
      expect(Object.keys(AGENT_SAMPLES).sort()).toEqual([...covered].sort());

      const fields = Object.entries(AGENT_SAMPLES)
        .map(([key, value]) => `    ${key}: ${value}`)
        .join("\n");
      const withEveryField = (await readFile(template, "utf8")) +
        `  - id: dev2\n    handle: "@dev2"\n    role: "Second"\n    system_prompt: "you are dev2"\n${fields}\n`;
      await writeFile(template, withEveryField, "utf8");

      const prepared = await prepareRun(runPath);
      const original = (await loadConfig(template)).agentById.get("dev2")!;
      const replay = (await loadConfig(prepared.configPath)).agentById.get("dev2")!;

      // The whole record, not one field: a field the writer does not copy is the failure this guards.
      expect(replay).toEqual(original);
      expect(replay.system_prompt).toBe("you are dev2");
      // …while the agent with a prompt file records the copied file, never the template's absolute path.
      const lead = (await loadConfig(prepared.configPath)).agentById.get("lead")!;
      expect(lead.system_prompt_file).toBe(join(runDir, "prompts", "lead.md"));
      // On disk it is the relative path inside the run, which is what the snapshot promises.
      expect(await readFile(prepared.configPath, "utf8")).toContain("system_prompt_file: prompts/lead.md");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("re-preparing keeps the notes a human wrote", async () => {
    const { root, runDir, runPath } = await scaffold();
    try {
      const notes = join(runDir, "notes.md");
      await writeFile(notes, "what I expect to see", "utf8");
      await prepareRun(runPath);
      await prepareRun(runPath);
      expect(await readFile(notes, "utf8")).toBe("what I expect to see");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the ask is copied beside the collateral when it lives elsewhere", async () => {
    const { root, runDir, runPath } = await scaffold();
    try {
      const elsewhere = join(root, "ask.yaml");
      await writeFile(
        elsewhere,
        `template: ${join(root, "templates", "docs-audit", "template.yaml")}\ntask: "from elsewhere"\n`,
        "utf8",
      );
      const prepared = await prepareRun(elsewhere, { outDir: runDir });
      expect(await readFile(join(runDir, "run.yaml"), "utf8")).toContain("from elsewhere");
      expect(prepared.configPath).toBe(join(runDir, "run.resolved.yaml"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a room with no lead writes no lead, and the snapshot replays to the same roster (#98)", async () => {
    const root = await mkdtemp(join(tmpdir(), "ah-run-leadless-"));
    try {
      const runDir = join(root, "_run", "leadless");
      await mkdir(runDir, { recursive: true });
      const runPath = join(runDir, "run.yaml");
      await writeFile(
        runPath,
        'name: roundtable\nagents:\n  - id: dev1\n    handle: "@dev1"\n    role: "Debate"\n',
        "utf8",
      );

      const prepared = await prepareRun(runPath, { outDir: runDir });
      const snapshot = await readFile(prepared.configPath, "utf8");
      // Omitting it is the switch: a snapshot that wrote `lead: null` would be a third room shape.
      expect(snapshot).not.toMatch(/^lead:/m);

      const replayed = await loadConfig(prepared.configPath, root);
      expect(replayed.config.lead).toBeUndefined();
      expect(replayed.allAgents.map((a) => a.id)).toEqual(["dev1"]);
      expect(replayed.config.name).toBe("roundtable");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
