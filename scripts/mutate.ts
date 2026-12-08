#!/usr/bin/env bun
/**
 * Falsify a fix by mutation, in one call (#135).
 *
 * The whole dance the repo's convention describes — mutate, run, restore, re-run — with both halves
 * reported. The logic is `src/mutate.ts`, so `tsc` checks it; this file only parses a command line.
 *
 *   bun scripts/mutate.ts --file src/chat-stream.ts --from '<exact substring>' --to '<replacement>' \
 *     -- bun test test/chat-stream.test.ts
 */
import process from "node:process";
import { spawnSync } from "node:child_process";
import { describeVerdict, MutationRefusal, runMutation } from "../src/mutate";

const USAGE = [
  "usage: bun scripts/mutate.ts --file <path> --from '<substring>' --to '<replacement>' -- <command ...>",
  "",
  "  The substring must occur exactly once in the file. Exits 0 when the command goes red with the",
  "  mutation and green without it, 1 when it does not (a vacuous case, or a tree left broken), 2 when",
  "  the request was refused before anything was written.",
].join("\n");

function parse(argv: string[]): { file: string; from: string; to: string; command: string[] } {
  const separator = argv.indexOf("--");
  if (separator < 0) throw new MutationRefusal("refused: no command after `--` to run");
  const flags = argv.slice(0, separator);
  const command = argv.slice(separator + 1);
  if (command.length === 0) throw new MutationRefusal("refused: no command after `--` to run");
  const values = new Map<string, string>();
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i]!;
    if (!["--file", "--from", "--to"].includes(flag)) throw new MutationRefusal(`refused: unknown option ${flag}`);
    const value = flags[i + 1];
    if (value === undefined) throw new MutationRefusal(`refused: ${flag} needs a value`);
    values.set(flag, value);
    i += 1;
  }
  const file = values.get("--file");
  const from = values.get("--from");
  const to = values.get("--to");
  if (file === undefined) throw new MutationRefusal("refused: --file is required");
  if (from === undefined) throw new MutationRefusal("refused: --from is required");
  if (to === undefined) throw new MutationRefusal("refused: --to is required");
  return { file, from, to, command };
}

let request: ReturnType<typeof parse>;
try {
  request = parse(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`);
  process.exit(2);
}

const verdict = runMutation(request, (command) => {
  const result = spawnSync(command[0]!, command.slice(1), { stdio: "inherit" });
  if (result.error !== undefined) {
    process.stderr.write(`mutate: could not run ${command[0]}: ${result.error.message}\n`);
    return 127;
  }
  return result.status ?? 1;
});

const report = describeVerdict(verdict);
process[report.exit === 0 ? "stdout" : "stderr"].write(`${report.text}\n`);
process.exit(report.exit);
