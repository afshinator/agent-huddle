/**
 * Mutation verification in one call (#135).
 *
 * Falsifying a fix by mutation was a six-step shell dance — copy the file, edit it, run the suite, restore
 * with `cp`, delete the copy, run again to confirm green — and an interrupted run left a backup behind that
 * `.gitignore`'s `*.bak` hides from `git status`. This module does the dance: one exact substring, one named
 * command, both halves reported, and the original written back in a `finally`.
 *
 * The logic lives in `src/` rather than `scripts/` so `tsc` checks it; `scripts/mutate.ts` is the command
 * line the ticket names.
 */
import { mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/** A refusal: nothing was written, and the message names what the caller has to change. */
export class MutationRefusal extends Error {}

export type Verdict =
  /** The command failed with the mutation and passed without it: the case is falsified. */
  | { kind: "red-then-green"; file: string }
  /** The command passed with the mutation: the case is vacuous, which is the finding worth having. */
  | { kind: "green-with-mutation"; file: string }
  /** The command still fails after the file was restored: the tree was left broken. */
  | { kind: "red-after-restore"; file: string; commandExit: number }
  /** Nothing was touched; the message says why. */
  | { kind: "refused"; message: string };

/** Runs one command and reports its exit code. Injected so a test drives the dance without a real suite. */
export type Runner = (command: readonly string[]) => number;

/**
 * The path a mutation may write to, refusing anything outside the project tree.
 *
 * Resolved through `realpath`, so a symlink inside the tree that points out of it is refused too — the check is
 * about where the bytes land, not how the path was spelled. A path that does not resolve falls back to its
 * lexical form, which is still contained by the check below; such a file cannot be mutated anyway, because
 * reading it refuses first.
 */
export function insideTree(file: string, root: string): string {
  const realRoot = realpathSync(root);
  const settled = realpathOrSelf(resolve(realRoot, file));
  const rel = relative(realRoot, settled);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new MutationRefusal(`refused: ${file} resolves outside the project tree (${realRoot})`);
  }
  return settled;
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The text with exactly one occurrence of `from` replaced by `to`.
 *
 * Zero occurrences and more than one are both refusals, and both happen before anything is written. Zero is
 * the obvious one: a stale substring would test a file the author did not change. More than one is the one
 * worth insisting on — replacing the first match can mutate a different call site than the author meant, and
 * the suite that goes red then is evidence about the wrong line, which is the false confidence this whole
 * convention exists to catch.
 */
export function applyMutation(text: string, from: string, to: string, label = "the file"): string {
  if (from === "") throw new MutationRefusal(`refused: the substring to replace is empty, so ${label} is unchanged`);
  if (from === to) throw new MutationRefusal(`refused: the replacement is identical, so ${label} would be unchanged`);
  const occurrences = text.split(from).length - 1;
  if (occurrences === 0) throw new MutationRefusal(`refused: ${label} does not contain ${JSON.stringify(from)}`);
  if (occurrences > 1) {
    throw new MutationRefusal(
      `refused: ${label} contains ${JSON.stringify(from)} in more than one place; name a longer substring that occurs once`,
    );
  }
  return text.replace(from, to);
}

export interface MutationRequest {
  /** The file to mutate, relative to `root` or absolute inside it. */
  file: string;
  /** The exact substring to replace. It must occur exactly once. */
  from: string;
  to: string;
  /** The command whose verdict decides whether the mutation was falsified: `["bun", "test", "test/x.test.ts"]`. */
  command: readonly string[];
  /** The project root. Defaults to the working directory. */
  root?: string;
}

/** Where the original is kept while the mutation is in place: inside the tree, and under the ignored `_run/`. */
export function backupPath(file: string, root: string): string {
  return join(root, "_run", "mutations", `${relative(root, file).replace(/[\\/]/g, "__")}.bak`);
}

/**
 * Apply the mutation, run the command, restore, run it again — and report which half of the dance was wrong.
 *
 * The restore is in a `finally` against the bytes read at the start, never `git checkout`: the worktree may
 * hold a peer's uncommitted edit, and restoring from a copy of the file respects it. The backup file is
 * written before the mutation so a hard kill leaves something to recover from, and deleted in the same
 * `finally`, so a normal exit — including a command that dies — leaves nothing behind. A signal delivered to
 * *this* process is the one exception: `SIGKILL` cannot be caught by anything, and `SIGINT`/`SIGTERM` are
 * deliberately not handled, so Ctrl-C mid-run leaves the mutated file and its copy under `_run/mutations/` to
 * recover from by hand. The backup is inside the tree and gitignored, which is what makes that recoverable.
 */
export function runMutation(request: MutationRequest, run: Runner): Verdict {
  const root = realpathSync(request.root ?? process.cwd());
  let file: string;
  let mutated: string;
  let original: string;
  try {
    file = insideTree(request.file, root);
  } catch (error) {
    if (error instanceof MutationRefusal) return { kind: "refused", message: error.message };
    throw error;
  }
  try {
    original = readFileSync(file, "utf8");
  } catch (error) {
    // An absent or unreadable file is a refusal like every other bad input, not a stack trace: the CLI's other
    // refusals all say what to change, and a raw ENOENT says only that something threw.
    return { kind: "refused", message: `cannot read ${relative(root, file)}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    mutated = applyMutation(original, request.from, request.to, relative(root, file));
  } catch (error) {
    if (error instanceof MutationRefusal) return { kind: "refused", message: error.message };
    throw error;
  }

  const backup = backupPath(file, root);
  mkdirSync(dirname(backup), { recursive: true });
  writeFileSync(backup, original, "utf8");

  let mutatedExit: number;
  try {
    writeFileSync(file, mutated, "utf8");
    mutatedExit = run(request.command);
  } finally {
    writeFileSync(file, original, "utf8");
    rmSync(backup, { force: true });
    // The directory too, when it is now empty: a run that leaves nothing behind should leave no scaffolding
    // either, and the case that asserts it is what noticed the empty folder surviving the file's removal.
    try {
      rmdirSync(dirname(backup));
    } catch {
      // Not empty, or already gone: another mutation's copy is there, which is not this run's to remove.
    }
  }

  if (mutatedExit === 0) return { kind: "green-with-mutation", file };
  const restoredExit = run(request.command);
  if (restoredExit === 0) return { kind: "red-then-green", file };
  return { kind: "red-after-restore", file, commandExit: restoredExit };
}

/** The one line the caller prints, and the exit code the ticket's "non-zero if either half is wrong" means. */
export function describeVerdict(verdict: Verdict): { text: string; exit: number } {
  switch (verdict.kind) {
    case "red-then-green":
      return { text: `${verdict.file}: red with the mutation, green after restore`, exit: 0 };
    case "green-with-mutation":
      return {
        text: `${verdict.file}: GREEN with the mutation — the case is vacuous, it does not test what the mutation changes`,
        exit: 1,
      };
    case "red-after-restore":
      return { text: `${verdict.file}: still failing after restore (exit ${verdict.commandExit}) — the tree is broken`, exit: 1 };
    case "refused":
      return { text: verdict.message, exit: 2 };
  }
}
