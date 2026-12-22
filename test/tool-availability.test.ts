import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readlink, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  describeToolAbsence,
  isManagedToolExhausted,
  linkOperatorTools,
  toolResolves,
} from "../src/tool-availability";
import { AGENT_ENV_BASELINE, agentEnv } from "../src/agent-env";
import { RealPiAgentClient } from "../src/real/pi-agent-client-real";
import { waitUntil } from "./helpers";
import type { AgentSpec } from "../src/config";

const dev1: AgentSpec = { id: "dev1", handle: "@dev1", role: "dev" };

// pi's own words, from `grep.js`/`find.js` in the installed package. The room matches this sentence to
// know a managed tool was not resolved at all; changing it here without changing pi is a lie, so it is
// written once and reused.
const RG_EXHAUSTED = "ripgrep (rg) is not available and could not be downloaded";
const FD_EXHAUSTED = "fd is not available and could not be downloaded";
// A PATH whose entries do not exist, for the cases that need a tool the agent cannot resolve. It used to be
// `/usr/bin:/bin`, which made those cases depend on the host: on a runner that ships ripgrep the tool resolves
// and the clause is correctly withheld, so the assertion fails (#186's CI run went red for exactly that).
const BARE_PATH = "/nonexistent:/also-absent";

/** A fixture operator `bin` with executable files in it, and one that is not executable. */
async function operatorBin(names: readonly string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ah-operator-bin-"));
  for (const name of names) {
    const path = join(dir, name);
    await writeFile(path, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(path, 0o755);
  }
  return dir;
}

describe("linking the operator's managed tools into the room", () => {
  test("each executable in the operator's bin becomes a link the room resolves, with no copy and no fetch", async () => {
    const bin = await operatorBin(["rg", "fd", "other-tool"]);
    const roomDir = await mkdtemp(join(tmpdir(), "ah-room-bin-"));
    try {
      const agentDir = join(roomDir, "agents", "pi-config");
      const linked = linkOperatorTools({ agentDir, operatorBinDir: bin });
      expect(linked.sort()).toEqual(["fd", "rg"]);
      // A link, not a copy: the operator's file stays the one file, so an upgrade reaches the room.
      expect(await readlink(join(agentDir, "bin", "rg"))).toBe(join(bin, "rg"));
      await expect(readlink(join(agentDir, "bin", "other-tool"))).rejects.toThrow();
      // And resolvable the way pi resolves it: the room's own bin first.
      expect(toolResolves("rg", agentDir, "/nonexistent")).toBe(join(agentDir, "bin", "rg"));
      expect(toolResolves("fd", agentDir, "/nonexistent")).toBe(join(agentDir, "bin", "fd"));
    } finally {
      await rm(roomDir, { recursive: true, force: true });
      await rm(bin, { recursive: true, force: true });
    }
  });

  test("a file the shell could not execute is not linked, and neither is a directory", async () => {
    const bin = await operatorBin(["rg"]);
    const roomDir = await mkdtemp(join(tmpdir(), "ah-room-bin-"));
    try {
      await writeFile(join(bin, "notes.txt"), "not a binary\n", "utf8");
      await chmod(join(bin, "notes.txt"), 0o644);
      await mkdir(join(bin, "subdir"));
      const linked = linkOperatorTools({ agentDir: join(roomDir, "agents", "pi-config"), operatorBinDir: bin });
      // The failure this closes: a non-executable link in the room's bin looks resolvable to a lookup and
      // fails only when the tool runs.
      expect(linked).toEqual(["rg"]);
    } finally {
      await rm(roomDir, { recursive: true, force: true });
      await rm(bin, { recursive: true, force: true });
    }
  });

  test("a link does not rewrite the operator's own file mode", async () => {
    // `chmod` follows a symlink, so a chmod after `symlinkSync` changes the operator's copy on their machine —
    // a 0700 file turned 0755. The room must not modify what it links; the case pins the mode, not the call.
    const bin = await operatorBin(["rg"]);
    const roomDir = await mkdtemp(join(tmpdir(), "ah-room-bin-"));
    try {
      await chmod(join(bin, "rg"), 0o700);
      const agentDir = join(roomDir, "agents", "pi-config");
      expect(linkOperatorTools({ agentDir, operatorBinDir: bin })).toEqual(["rg"]);
      expect((await stat(join(bin, "rg"))).mode & 0o777).toBe(0o700);
      // And the link is still executable through, which is what pi and the agent's shell need.
      expect((await stat(join(agentDir, "bin", "rg"))).mode & 0o111).not.toBe(0);
    } finally {
      await rm(roomDir, { recursive: true, force: true });
      await rm(bin, { recursive: true, force: true });
    }
  });

  test("only the managed tools are linked, not everything executable in the operator's bin", async () => {
    // #140 names `rg` and `fd`. Exposing the rest of the operator's bin to every seat in the room is a
    // least-privilege hole nobody asked for, so only the named tools are linked.
    const bin = await operatorBin(["rg", "fd", "deploy-script", "aws"]);
    const roomDir = await mkdtemp(join(tmpdir(), "ah-room-bin-"));
    try {
      const linked = linkOperatorTools({ agentDir: join(roomDir, "agents", "pi-config"), operatorBinDir: bin });
      expect(linked.sort()).toEqual(["fd", "rg"]);
    } finally {
      await rm(roomDir, { recursive: true, force: true });
      await rm(bin, { recursive: true, force: true });
    }
  });

  test("an operator with no bin directory links nothing and does not refuse the room", async () => {
    const roomDir = await mkdtemp(join(tmpdir(), "ah-room-bin-"));
    try {
      const agentDir = join(roomDir, "agents", "pi-config");
      expect(linkOperatorTools({ agentDir, operatorBinDir: join(roomDir, "absent") })).toEqual([]);
      // The directory still exists, so pi's first lookup is a miss rather than a broken path.
      expect((await stat(join(agentDir, "bin"))).isDirectory()).toBe(true);
    } finally {
      await rm(roomDir, { recursive: true, force: true });
    }
  });
});

describe("the clause the room adds when a managed tool is missing", () => {
  const agentDir = "/room/agents/pi-config";
  const operatorBinDir = "/operator/pi/agent/bin";

  test("a result that is not pi failing to resolve a tool is passed through untouched", () => {
    // The room's existing report of `tool bash failed: /bin/bash: rg: command not found` must not be
    // rewritten, or a failure the agent caused reads as the room's (#140's "nothing changes for a room
    // whose tools are already reachable").
    for (const result of ["/bin/bash: rg: command not found", "tool write failed: refused", ""]) {
      expect(describeToolAbsence({ result, tool: "bash", agentDir, path: "/usr/bin", operatorBinDir, offline: false })).toBe(result);
    }
  });

  test("offline and nothing linked names the switch that stopped the download", () => {
    const clause = describeToolAbsence({
      result: RG_EXHAUSTED,
      tool: "ripgrep (rg)",
      agentDir,
      path: BARE_PATH,
      operatorBinDir,
      offline: true,
    });
    expect(clause).toContain("PI_OFFLINE is set");
    // The tool the agent called and the binary it needs are named as the different things they are.
    expect(clause).toContain("ripgrep (rg) needs rg");
    expect(clause).toContain(`nothing at ${join(agentDir, "bin", "rg")}`);
    expect(clause).toContain(operatorBinDir);
  });

  test("online and nothing linked says pi fetched without reporting why, and where to see it", () => {
    const clause = describeToolAbsence({
      result: FD_EXHAUSTED,
      tool: "fd",
      agentDir,
      path: BARE_PATH,
      operatorBinDir,
      offline: false,
    });
    // Deliberately not "unsupported platform" or a download cause: rpc mode discards pi's status callback,
    // so naming either would be a copy of a table the room cannot see. The interactive mode is where pi
    // passes the callback, so that is the pointer the row gives.
    expect(clause).toContain("did not report why");
    expect(clause).toContain("`pi` interactively");
    expect(clause).not.toContain("unsupported");
  });

  test("a tool that resolves is never described as missing, whatever pi said", async () => {
    // pi rejects, but the binary is on the PATH the child was given: the cause is not this ticket's, so
    // the room must not claim the tool is missing. A real directory, because the whole check is a stat.
    const pathDir = await mkdtemp(join(tmpdir(), "ah-on-path-"));
    try {
      await writeFile(join(pathDir, "rg"), "#!/bin/sh\nexit 0\n", "utf8");
      await chmod(join(pathDir, "rg"), 0o755);
      const clause = describeToolAbsence({
        result: RG_EXHAUSTED,
        tool: "ripgrep (rg)",
        agentDir,
        path: `/usr/bin:${pathDir}`,
        operatorBinDir,
        offline: false,
      });
      expect(clause).toBe(RG_EXHAUSTED);
    } finally {
      await rm(pathDir, { recursive: true, force: true });
    }
  });

  test("a binary found on the agent's PATH is enough, and a missing PATH segment is not a crash", () => {
    const clause = describeToolAbsence({
      result: RG_EXHAUSTED,
      tool: "ripgrep (rg)",
      agentDir,
      path: undefined,
      operatorBinDir,
      offline: false,
    });
    expect(clause).toContain("did not report why");
    expect(describeToolAbsence({
      result: RG_EXHAUSTED,
      tool: "ripgrep (rg)",
      agentDir,
      path: "/nonexistent::/also-absent",
      operatorBinDir,
      offline: false,
    })).toContain("did not report why");
  });

  test("a non-executable PATH file is not mistaken for a resolved managed tool", async () => {
    const pathDir = await mkdtemp(join(tmpdir(), "ah-nonexec-path-"));
    try {
      await writeFile(join(pathDir, "rg"), "not executable\n", "utf8");
      await chmod(join(pathDir, "rg"), 0o644);
      const clause = describeToolAbsence({
        result: RG_EXHAUSTED,
        tool: "ripgrep (rg)",
        agentDir,
        path: pathDir,
        operatorBinDir,
        offline: false,
      });
      expect(clause).toContain("did not report why");
    } finally {
      await rm(pathDir, { recursive: true, force: true });
    }
  });

  test("the binary is read from pi's message, not from the event's tool name", () => {
    // The event says `grep` and `find`; the binaries are `rg` and `fd`. Looking up the tool name would find
    // `/usr/bin/grep` on a machine where the search tool is genuinely missing and call it resolved — the
    // defect this case exists for.
    const clause = describeToolAbsence({
      result: RG_EXHAUSTED,
      tool: "grep",
      agentDir,
      path: BARE_PATH,
      operatorBinDir,
      offline: false,
    });
    expect(clause).toContain(join(agentDir, "bin", "rg"));
    expect(clause).toContain("no rg on the agent's PATH");
    // The sentence may name the tool the agent called; the lookup must not have been keyed on it.
    expect(clause).not.toContain("no grep on the agent's PATH");
  });

  test("pi's sentence is matched in one place, so a wording change falls back to the generic row", () => {
    // A string contract with a vendored dist: the room leans on pi's own words to know a managed tool was
    // not resolved. If pi rewords it, the room must report the generic failure, never crash and never
    // silently pass.
    expect(isManagedToolExhausted(RG_EXHAUSTED)).toBe(true);
    expect(isManagedToolExhausted(FD_EXHAUSTED)).toBe(true);
    expect(isManagedToolExhausted("ripgrep could not be started")).toBe(false);
    expect(isManagedToolExhausted("")).toBe(false);
  });
});

describe("PI_OFFLINE reaches the child, or the ticket's offline run tests nothing", () => {
  test("PI_OFFLINE is in the allowlist and is copied when the room's environment sets it", () => {
    // #141 narrowed the environment to named values; without this name a room asked to run offline would
    // have the switch dropped, and a live offline run would pass without testing offline mode at all.
    expect([...AGENT_ENV_BASELINE]).toContain("PI_OFFLINE");
    expect(agentEnv({ parent: { PI_OFFLINE: "1" }, agentDir: "/room/agents/pi-config", providerEnvNames: [] }).PI_OFFLINE).toBe("1");
    expect(agentEnv({ parent: {}, agentDir: "/room/agents/pi-config", providerEnvNames: [] }).PI_OFFLINE).toBeUndefined();
  });
});

describe("a spawned agent's room links the tools", () => {
  test("the child's scoped bin resolves the operator's tools through the spawn, not through this machine", async () => {
    const operatorDir = await mkdtemp(join(tmpdir(), "ah-operator-"));
    const roomDir = await mkdtemp(join(tmpdir(), "ah-linked-room-"));
    const stub = join(roomDir, "fake-pi");
    try {
      await mkdir(join(operatorDir, "bin"), { recursive: true });
      for (const name of ["rg", "fd"]) {
        await writeFile(join(operatorDir, "bin", name), "#!/bin/sh\nexit 0\n", "utf8");
        await chmod(join(operatorDir, "bin", name), 0o755);
      }
      await writeFile(stub, "#!/bin/sh\nexec cat\n", "utf8");
      await chmod(stub, 0o755);
      const client = new RealPiAgentClient({ roomDir, piBin: stub, operatorAgentDir: operatorDir, stderr: { write: () => {} } });
      try {
        await client.spawn(dev1, { cwd: roomDir });
        await waitUntil(() => true, 10);
        const binDir = join(roomDir, "agents", "pi-config", "bin");
        // The link is what makes a fresh room's first search a lookup rather than a fetch. The operator
        // directory here is a fixture, so this proves the seam without depending on the machine's own.
        expect(await readlink(join(binDir, "rg"))).toBe(join(operatorDir, "bin", "rg"));
        expect(await readlink(join(binDir, "fd"))).toBe(join(operatorDir, "bin", "fd"));
      } finally {
        await client.shutdown("dev1").catch(() => undefined);
      }
    } finally {
      await rm(roomDir, { recursive: true, force: true });
      await rm(operatorDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("the operator's user instructions are linked into the room's config dir (#150)", async () => {
    const operatorDir = await mkdtemp(join(tmpdir(), "ah-operator-ctx-"));
    const roomDir = await mkdtemp(join(tmpdir(), "ah-ctx-room-"));
    const stub = join(roomDir, "fake-pi");
    try {
      // pi's loader reads `<agent dir>/AGENTS.md` as user instructions applied across working directories, and
      // prefers an `AGENTS.override.md` beside it. A room scopes that directory, so the file has to be here.
      await writeFile(join(operatorDir, "AGENTS.md"), "operator rules: never use cat\n", "utf8");
      await writeFile(stub, "#!/bin/sh\nexec cat\n", "utf8");
      await chmod(stub, 0o755);
      const client = new RealPiAgentClient({ roomDir, operatorAgentDir: operatorDir, piBin: stub, stderr: { write: () => {} } });
      try {
        await client.spawn(dev1, { cwd: roomDir });
        const configDir = join(roomDir, "agents", "pi-config");
        expect(await readlink(join(configDir, "AGENTS.md"))).toBe(join(operatorDir, "AGENTS.md"));
        // The room's own settings stay the room's: nothing else from the operator's config is inherited.
        expect(existsSync(join(configDir, "settings.json"))).toBe(true);
        expect(() => readlinkSync(join(configDir, "settings.json"))).toThrow();
      } finally {
        await client.shutdown("dev1").catch(() => undefined);
      }
    } finally {
      await rm(roomDir, { recursive: true, force: true });
      await rm(operatorDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("an override wins when the operator has both, and nothing is linked when they have neither (#150)", async () => {
    const operatorDir = await mkdtemp(join(tmpdir(), "ah-operator-override-"));
    const roomDir = await mkdtemp(join(tmpdir(), "ah-override-room-"));
    const bareOperator = await mkdtemp(join(tmpdir(), "ah-operator-bare-"));
    const bareRoom = await mkdtemp(join(tmpdir(), "ah-bare-room-"));
    const stub = join(roomDir, "fake-pi");
    const stubBare = join(bareRoom, "fake-pi");
    try {
      await writeFile(join(operatorDir, "AGENTS.md"), "base\n", "utf8");
      await writeFile(join(operatorDir, "AGENTS.override.md"), "override\n", "utf8");
      for (const s of [stub, stubBare]) {
        await writeFile(s, "#!/bin/sh\nexec cat\n", "utf8");
        await chmod(s, 0o755);
      }

      const withBoth = new RealPiAgentClient({ roomDir, operatorAgentDir: operatorDir, piBin: stub, stderr: { write: () => {} } });
      try {
        await withBoth.spawn(dev1, { cwd: roomDir });
        const configDir = join(roomDir, "agents", "pi-config");
        expect(await readlink(join(configDir, "AGENTS.override.md"))).toBe(join(operatorDir, "AGENTS.override.md"));
        // One file only: first match wins, exactly as pi's loader decides it.
        expect(existsSync(join(configDir, "AGENTS.md"))).toBe(false);
      } finally {
        await withBoth.shutdown("dev1").catch(() => undefined);
      }

      const none = new RealPiAgentClient({ roomDir: bareRoom, operatorAgentDir: bareOperator, piBin: stubBare, stderr: { write: () => {} } });
      try {
        await none.spawn(dev1, { cwd: bareRoom });
        const configDir = join(bareRoom, "agents", "pi-config");
        for (const file of ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) {
          expect(existsSync(join(configDir, file))).toBe(false);
        }
      } finally {
        await none.shutdown("dev1").catch(() => undefined);
      }
    } finally {
      for (const d of [roomDir, operatorDir, bareRoom, bareOperator]) await rm(d, { recursive: true, force: true });
    }
  }, 30_000);
});
