import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");

test("lint is wired into check and CI and exits green", () => {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const ci = readFileSync(join(repo, ".github", "workflows", "ci.yml"), "utf8");
  expect(pkg.scripts?.check).toContain("bun run lint");
  expect(pkg.scripts?.lint).toBe("biome lint .");
  expect(ci).toContain("- run: bun run lint");

  const result = Bun.spawnSync({
    cmd: [process.execPath, "run", "lint"],
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
});
