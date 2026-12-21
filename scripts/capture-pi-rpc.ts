/**
 * Captures the real RPC record sequence pi emits when an `agent_before_settle` hook returns a custom message
 * with `continue: true`, the boundary a guard reminder makes. Prints the kept records to stdout so the caller
 * can redirect them into `test/fixtures/pi-rpc/settle-custom.jsonl`.
 *
 * Recapture with:
 *   mkdir -p test/fixtures/pi-rpc
 *   perl -e 'alarm 120; exec @ARGV' -- bun scripts/capture-pi-rpc.ts > test/fixtures/pi-rpc/settle-custom.jsonl
 *
 * The extension it loads is written inline below, so the capture points at nothing outside this file. Run it
 * when pi's record shapes change; a fixture nobody can recapture is the same guess the fixture exists to
 * replace (#168).
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const dir = join(process.cwd(), "probes", "settle-capture");
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, "sessions"), { recursive: true });

const child = spawn(
  "pi",
  [
    "--mode", "rpc",
    "--session-dir", join(dir, "sessions"),
    "--session-id", "capture",
    "--provider", "commandcode",
    "--model", "z-ai/glm-5.3-flashx",
    "--thinking", "off",
    "-e", join(process.cwd(), "scripts", "pi-rpc-probe-extension.ts"),
    "--no-tools",
    "--system-prompt", "Answer with one short sentence.",
  ],
  { cwd: dir, stdio: ["pipe", "pipe", "pipe"] },
);

const keep: string[] = [];
const DROP = new Set(["response", "extension_ui_request", "turn_start"]);
let buffer = "";
child.stdout.on("data", (chunk: Buffer) => {
  buffer += chunk.toString("utf8");
  let nl = buffer.indexOf("\n");
  while (nl !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (line === "") continue;
    let rec: { type?: string };
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type !== undefined && DROP.has(rec.type)) continue;
    keep.push(JSON.stringify(rec));
  }
});
child.stderr.on("data", (d: Buffer) => process.stderr.write(d));

setTimeout(() => {
  child.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: "Say OK.", streamingBehavior: "followUp" }) + "\n");
}, 2000);

setTimeout(() => {
  child.kill("SIGTERM");
  process.stdout.write(keep.join("\n") + "\n");
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}, 50_000);
