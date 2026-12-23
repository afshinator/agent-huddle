import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import roomGuard, {
  barePeerMention,
  bashViolation,
  mentionNote,
  quotedMask,
  quotedMentionNote,
  quotedPeerMentions,
  lastAssistantText,
  selfMentionNote,
  selfOnlyMention,
  roomHandlesFromConfig,
  type RoomGuardApi,
} from "../src/room-guard";
import { noticeSummary } from "../src/chat-stream";
import { proseOnly } from "../src/router";
import { RealPiAgentClient } from "../src/real/pi-agent-client-real";
import { waitUntil } from "./helpers";
import type { AgentSpec } from "../src/config";

const mismatch: AgentSpec = { id: "agent-2", handle: "@dev2", role: "dev" };

describe("the tool rule in a bash command", () => {
  test("file slices with cat, head, tail or sed -n name the read tool", () => {
    for (const command of [
      "cat i18n/routing.ts",
      "head -30 app/page.tsx",
      "tail -20 node_modules/pkg/README.md",
      "sed -n '1,60p' node_modules/next/types.d.ts",
      "cd app && cat layout.tsx",
    ]) {
      expect(bashViolation(command)).toContain("`read` tool");
    }
    expect(bashViolation("cat package.json")).toContain('`read` with path="package.json"');
    expect(bashViolation("head -n 20 file.ts")).toContain('`read` with path="file.ts", limit=20');
    expect(bashViolation("tail -20 build.log")).toContain('`read` with path="build.log"');
    expect(bashViolation("sed -n '1,60p' path/file.ts")).toContain('`read` with path="path/file.ts", offset=1, limit=60');
  });

  test("pipe and stdin truncation name the command's own flags, not the read tool (#161)", () => {
    for (const command of [
      "nl -ba file | tail -35",
      "head -n 20",
      "head -20 -",
      "git log | head -20 > out.txt",
      "head -20 2>/dev/null",
      'git log | head -20 > "out file"',
      "head -20 <&0",
      "head -20 <& 0",
      "head -20 <<EOF",
      "head -20 << EOF",
      "head -20 <<-EOF",
      "head -20 <<- EOF",
      "head -20 <<< data",
      "head -20 <<<data",
      "head -20 0<&0",
      "head -20 0<& 0",
      "head -20 0<<EOF",
      "head -20 0<<< data",
    ]) {
      expect(bashViolation(command)).toContain("pipeline reports its last step's status");
      expect(bashViolation(command)).not.toContain("`read` tool");
      expect(bashViolation(command)).toContain("remove the pipe");
    }
    expect(bashViolation("git log -n 20")).toBeNull();
  });

  test("a pipe on a read-only producer is allowed, because capping it risks nothing (#175)", () => {
    for (const command of [
      "git log | head -20",
      "git log | tail -20",
      "rg foo | head -5",
      "ls -a | head -3",
      "git log --oneline | head -5",
      "git log || head -20",
      "git show --stat HEAD | head -20",
      "git diff --stat | head -5",
      "wc -l docs/decisions.md; rg -n 'D[0-9]' docs/decisions.md | tail -5",
      "cd src && rg -n 'pipe' . | head -40",
    ]) {
      expect(bashViolation(command)).toBeNull();
    }
  });

  test("gh viewers and branch listings are read-only producers, while branch mutations stay refused (#185)", () => {
    for (const command of [
      "gh issue view 162 --json state,comments,closedAt | head -40",
      "gh issue list --state open | tail -20",
      "gh pr view 42 --json body | head -20",
      "gh pr list | head -20",
      "git branch | tail -10",
      "git branch -r | head -20",
      "git branch -vv | head -20",
      "git branch --sort=-committerdate | head -10",
      "git branch --show-current | head -1",
    ]) {
      expect(bashViolation(command)).toBeNull();
    }
    for (const command of [
      "git branch pwn | head -20",
      "git branch --track origin/main x | head -5",
      "git branch -df topic | head -5",
      "git branch -D topic | head -5",
      "git branch -r -D topic | head -5",
      "gh pr merge 1 | head -5",
    ]) {
      expect(bashViolation(command)).toContain("pipeline reports its last step's status");
    }
  });

  test("a pipe on a gate step stays refused, and set -o pipefail is the way through (#175)", () => {
    for (const command of [
      "bun test 2>&1 | tail -20",
      "bun run check | head -20",
      "npm test | tail -5",
      "pnpm test | tail -5",
      "tsc --noEmit | tail -5",
      "vitest run | tail -5",
      "gh pr checks | tail -3",
      "gh pr checks | head -5",
      "make test | tail -5",
    ]) {
      expect(bashViolation(command)).toContain("pipeline reports its last step's status");
    }
    for (const command of [
      "set -o pipefail; bun test 2>&1 | tail -20",
      "set -o pipefail && bun run check | head -20",
    ]) {
      expect(bashViolation(command)).toBeNull();
    }
  });

  test("a gate piped into any consumer is refused, and pipefail only covers later pipelines (#181)", () => {
    for (const command of [
      "bun test 2>&1 | rg pass",
      "bun test 2>&1 | grep pass",
      "bun test 2>&1 | tee log",
      "bun test 2>&1 | tail -5",
      "bun test 2>&1 | rg pass; set -o pipefail",
      "bun test 2>&1 | tee log && set -o pipefail",
      "bun test 2>&1 | head -5; set -o pipefail",
      "set -o pipefail | true; bun test 2>&1 | rg pass",
      "true | set -o pipefail; bun test 2>&1 | rg pass",
      "false && set -o pipefail; bun test 2>&1 | rg pass",
      "false || set -o pipefail; bun test 2>&1 | rg pass",
      "set -o pipefail; true && set +o pipefail; bun test 2>&1 | rg pass",
    ]) {
      expect(bashViolation(command)).toContain("pipeline reports its last step's status");
    }
    for (const command of [
      "set -o pipefail; bun test 2>&1 | rg pass",
      "set -o pipefail; bun test 2>&1 | tail -20",
      "set -o pipefail && bun run check | head -20",
      "set -o pipefail; bun test 2>&1 | tee log",
      "rg foo | head -5",
      "git log | tail -20",
    ]) {
      expect(bashViolation(command)).toBeNull();
    }
    expect(bashViolation("bun run check | head -20")).toContain("; run `bun run check` bare, or with `set -o pipefail` before the pipe");
    expect(bashViolation("bun test 2>&1 | tail -20")).toContain("; run `bun test 2>&1` bare");
  });

  test("a producer the guard cannot place is still refused (#175)", () => {
    for (const command of ["nl -ba file | tail -35", "mytool --x | head -5", "bun -e 'console.log(1)' | head -3"]) {
      expect(bashViolation(command)).toContain("pipeline reports its last step's status");
    }
    expect(bashViolation("nl -ba file | tail -35")).toContain("; run `nl -ba file` without the pipe");
  });

  test("head and tail file slices keep the read-tool reason (#161)", () => {
    for (const command of [
      "head -30 app/page.tsx",
      "tail -20 node_modules/pkg/README.md",
      "head -20 file",
      "head -n 20 file",
      "tail -40 build.log",
      "tail -20 file",
      "git status && head -5 file",
      "git log | head -20 file",
      "head -20 file > out.txt",
      "head -20 < build.log",
      "head -20 <build.log",
      "head -20 0< build.log",
    ]) {
      expect(bashViolation(command)).toContain("`read` tool");
    }
  });

  test("grep -r is refused, a plain grep and rg are not", () => {
    expect(bashViolation("grep -r foo src")).toContain("`rg`");
    expect(bashViolation("grep -rn foo src")).toContain("`rg`");
    expect(bashViolation("grep -r foo src")).toContain("; run `rg foo src`");
    expect(bashViolation("grep -rn foo src")).toContain("; run `rg -n foo src`");
    expect(bashViolation("grep foo file.ts")).toBeNull();
    expect(bashViolation("rg foo src")).toBeNull();
  });

  test("find is refused and fd is not", () => {
    expect(bashViolation("find app -name '*.tsx'")).toContain("`fd`");
    expect(bashViolation("find app -name '*.tsx'")).toContain("; run `fd -e tsx app`");
    expect(bashViolation("find app -maxdepth 1 -name '*.tsx'")).toContain("; run `fd --max-depth 1 -e tsx app`");
    expect(bashViolation("fd -e tsx app")).toBeNull();
  });

  test("node -e and npx tsx name the bun spelling", () => {
    expect(bashViolation("node -e 'console.log(1)'")).toContain("`bun -e`");
    expect(bashViolation("node -e 'console.log(1)'")).toContain("; run `bun -e 'console.log(1)'`");
    expect(bashViolation("node -p '1+1'")).toContain("; run `bun -p 1+1`");
    expect(bashViolation("node --print '1+1'")).toContain("; run `bun --print 1+1`");
    expect(bashViolation("npx tsx scripts/build.ts")).toContain("`bun <file>`");
    expect(bashViolation("npx tsx scripts/build.ts")).toContain("; run `bun scripts/build.ts`");
    expect(bashViolation("bun -e 'console.log(1)'")).toBeNull();
    expect(bashViolation("node scripts/run.js")).toBeNull();
  });

  test("a write or a heredoc is not a read: cat with a redirect is allowed", () => {
    expect(bashViolation("cat > out.txt <<'EOF'\nhi\nEOF")).toBeNull();
    expect(bashViolation("sed -i 's/a/b/' file.ts")).toBeNull();
  });

  test("a quote hides a separator and a word: echo 'cat file' is one harmless segment", () => {
    expect(bashViolation("echo 'cat file'")).toBeNull();
    expect(bashViolation("cd x; echo hi")).toBeNull();
  });

  test("a forbidden read inside command substitution or backticks is refused (#155)", () => {
    for (const [command, reason] of [
      ["cat_out=$(cat .next/robots.txt)", "`read` tool"],
      ["x=$(head -1 f)", "`read` tool"],
      ['echo "$(tail f)"', "`read` tool"],
      ["echo $(cat f | sort)", "`read` tool"],
      ["x=`cat f | sort`", "`read` tool"],
      ["x=`cat f`", "`read` tool"],
      ['echo "`tail f`"', "`read` tool"],
      ["x=$(grep -r foo src)", "`rg`"],
      ["x=$(find . -name '*.ts')", "`fd`"],
      ["echo $(echo $(cat f))", "`read` tool"],
      ['echo hi <<< "$(cat f)"', "`read` tool"],
    ]) {
      expect(bashViolation(command)).toContain(reason);
    }
  });

  test("a harmless substitution, a quoted one and an escaped one stay allowed (#155)", () => {
    for (const command of [
      'echo "$(date)"',
      "x=$(git rev-parse HEAD)",
      "echo '$(cat f)'",
      'echo "\\$(cat f)"',
      "echo `date`",
    ]) {
      expect(bashViolation(command)).toBeNull();
    }
    expect(bashViolation('echo "\\\\$(cat f)"')).toContain("`read` tool");
  });

  test("a quoted heredoc body is data, an unquoted body expands (#155)", () => {
    for (const command of [
      "cat <<'EOF'\n$(cat f)\nEOF",
      'cat <<"EOF"\n$(cat f)\nEOF',
      "cat <<\\EOF\n$(cat f)\nEOF",
      "cat <<EOF\n\\$(cat f)\nEOF",
    ]) {
      expect(bashViolation(command)).toBeNull();
    }
    for (const command of [
      "cat <<EOF\n$(cat f)\nEOF",
      "cat <<EOF\n'$(cat f)'\nEOF",
      "cat <<EOF\n\\\\$(cat f)\nEOF",
    ]) {
      expect(bashViolation(command)).toContain("`read` tool");
    }
  });

  test("a <<- heredoc matches its terminator with leading tabs stripped (#155)", () => {
    expect(bashViolation("cat <<-EOF\n\tdata\n\tEOF\necho '$(cat f)'")).toBeNull();
    expect(bashViolation("cat <<-'EOF'\n\t$(cat f)\n\tEOF")).toBeNull();
    expect(bashViolation("cat <<-EOF\n\t\\$(cat f)\n\tEOF")).toBeNull();
    expect(bashViolation("cat <<-EOF\n\t$(cat f)\n\tEOF")).toContain("`read` tool");
  });

  test("arithmetic expansion's << is a shift, not a heredoc (#155)", () => {
    expect(bashViolation("echo $((1 << $(cat f)))")).toContain("`read` tool");
    expect(bashViolation("echo $((1 << 2))")).toBeNull();
    expect(bashViolation("echo $((1 << $(printf 2)))")).toBeNull();
    expect(bashViolation("echo $(( (1 + 2) * $(head -1 f) ))")).toContain("`read` tool");
    expect(bashViolation("((1 << $(cat f)))")).toContain("`read` tool");
    expect(bashViolation("((1 << 2))")).toBeNull();
  });

  test("a comment hides a substitution until the newline (#155)", () => {
    expect(bashViolation("echo ok # $(cat f)")).toBeNull();
    expect(bashViolation("echo ok # $(cat f)\ncat f")).toContain("`read` tool");
    expect(bashViolation("echo foo#$(cat f)")).toContain("`read` tool");
  });
});

describe("a bare peer name with no handle", () => {
  const handles = ["dev1", "dev2", "dev3"];

  test("a third-person status reference to a peer produces no reminder (#157)", () => {
    for (const status of [
      "Stale read — dev3's three points were already fixed",
      "File path settled before dev3's read",
      "dev3 is already pinged with the agreed design; holding for dev3's design answer before implementing.",
      "dev3 still withholds sign-off",
      "I asked dev3 to check",
      "I told dev3 to wait",
      "dev3, already pinged with the agreed design; holding for review",
      "I will send dev3 the draft",
      "dev3 can take it",
      "dev3: the revised sketch is already approved",
      "dev3 reports the revised sketch is done",
      "dev3 thinks the revised sketch is ready",
      "dev3 says the review is complete",
    ]) {
      expect(barePeerMention(status, handles, "dev1")).toBeNull();
    }
  });

  test("status verbs found and coordinated and do not read as bare addresses (#164)", () => {
    expect(barePeerMention("No. dev3 found a real defect on `49862a3`.", handles, "dev2")).toBeNull();
    expect(barePeerMention("No. dev1 and I have agreed on the #157 rules.", handles, "dev2")).toBeNull();
  });

  test("a bare peer name inside a code span, fence or quote is evidence, not an address (#183)", () => {
    const closing =
      "Ticket #179 landed and closed.\n\n- Gate: `AH_ROOM_HANDLES=dev1,dev2,dev3 bun test test/` exit 0.";
    expect(barePeerMention(closing, handles, "dev1")).toBeNull();
    expect(barePeerMention("```\ndev3, please review\n```", handles, "dev1")).toBeNull();
    expect(barePeerMention('The note said "dev3, please review" in quotes.', handles, "dev1")).toBeNull();
  });

  test("a genuine bare-peer hand-off still produces the reminder (#157)", () => {
    for (const handoff of [
      "dev3, please review the proposal",
      "dev3, review the proposal",
      "dev3: review the revised sketch",
      "dev3 take the next ticket",
      "dev3 pass the revised sketch",
      "dev3 address the review comments",
      "dev3 focus on the review",
      "ask dev3 to check",
      "send dev3 the draft",
      "please send dev3 the draft",
      "Can you send dev3 the draft",
      "Draft ready. send dev3 the draft",
      "hand off to dev3",
      "dev3 can you review the revised sketch",
      "dev3 could you check it",
      "dev3 would you take #17",
    ]) {
      expect(barePeerMention(handoff, handles, "dev1")).toBe("dev3");
    }
    expect(barePeerMention("see dev2", handles, "dev1")).toBe("dev2");
  });

  test("a message that already carries the peer's handle does not re-ping it (#157)", () => {
    expect(
      barePeerMention("@dev3 — #17 design; dev3 is already pinged with the agreed design", handles, "dev1"),
    ).toBeNull();
  });

  test("a message that carries a handle, or names only the sender, is left alone", () => {
    expect(barePeerMention("@dev3 — path settled", handles, "dev1")).toBeNull();
    expect(barePeerMention("hi @dev2 and dev3", handles, "dev1")).toBeNull();
    expect(barePeerMention("dev1 fixed it", handles, "dev1")).toBeNull();
    expect(barePeerMention("Nothing to report", handles, "dev1")).toBeNull();
  });

  test("a longer word with the name as a prefix does not match", () => {
    expect(barePeerMention("dev10 and dev2x", handles, "dev1")).toBeNull();
    expect(barePeerMention("see dev2", handles, "dev1")).toBe("dev2");
  });

  test("a message whose only handle is the author's own is addressed to nobody (#156)", () => {
    expect(barePeerMention("@dev2 next ticket is #16", handles, "dev2")).toBeNull();
    expect(selfOnlyMention("@dev2 next ticket is #16", handles, "dev2")).toBe("dev2");
    expect(barePeerMention("@dev2 … @dev1", handles, "dev2")).toBeNull();
    expect(selfOnlyMention("@dev2 … @dev1", handles, "dev2")).toBeNull();
    expect(barePeerMention("@dev2 ask dev3", handles, "dev2")).toBe("dev3");
    expect(selfOnlyMention("@dev20 next", handles, "dev2")).toBeNull();
    expect(selfOnlyMention("@dev2/pkg note", handles, "dev2")).toBeNull();
    expect(selfOnlyMention("@all @dev2 note", handles, "dev2")).toBeNull();
    expect(selfOnlyMention("@everyone @dev2 note", handles, "dev2")).toBeNull();
  });
});

describe("the note and the last message", () => {
  test("the note carries the handle and offers a way to end", () => {
    expect(mentionNote("dev3")).toContain("@dev3");
    expect(mentionNote("dev3")).toContain("nobody");
  });

  test("the mention note does not force a 'Nobody should act' closing (#157)", () => {
    const note = mentionNote("dev3");
    expect(note).toContain("@dev3");
    expect(note).not.toContain("say so and stop");
    expect(note).not.toContain("Nobody should act");
    expect(note).toContain("needs no reply");
  });

  test("the self-only note names the own handle and says nobody was dispatched (#156)", () => {
    const note = selfMentionNote("dev2");
    expect(note).toContain("dispatched nobody");
    expect(note).toContain("only your own handle @dev2");
    expect(note).toContain("write their handle");
  });

  test("the last assistant text is read past tool-call messages", () => {
    const messages = [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "I'll read it" }, { type: "toolCall", name: "bash" }] },
      { role: "toolResult", content: [{ type: "text", text: "ok" }] },
      { role: "assistant", content: [{ type: "text", text: "dev3's points are done" }] },
    ];
    expect(lastAssistantText(messages)).toBe("dev3's points are done");
    expect(lastAssistantText([])).toBe('');
  });

  test("the roster is read from the resolved config, lead included", () => {
    expect(roomHandlesFromConfig({ lead: { id: "lead", handle: "@lead" }, agents: [{ id: "dev1", handle: "@dev1" }, { id: "reviewer", handle: "@reviewer" }] })).toEqual(["lead", "dev1", "reviewer"]);
    expect(roomHandlesFromConfig(null)).toEqual([]);
    expect(roomHandlesFromConfig({ agents: "no" })).toEqual([]);
  });
});

describe("the extension registers the two guards", () => {
  function fakePi(): { api: RoomGuardApi; handlers: Record<string, (event: unknown) => unknown> } {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    return { api: { on: (event, handler) => { handlers[event] = handler; } }, handlers };
  }

  test("a bash call that reads a file with cat is blocked with the reason", () => {
    const { api, handlers } = fakePi();
    roomGuard(api);
    const tool = handlers.tool_call!;
    const blocked = tool({ toolName: "bash", input: { command: "cat f.ts" } });
    expect(blocked).toMatchObject({ block: true });
    expect(String((blocked as { reason: string }).reason)).toContain("`read`");
    expect(tool({ toolName: "bash", input: { command: "ls" } })).toBeUndefined();
    expect(tool({ toolName: "read", input: { path: "f.ts" } })).toBeUndefined();
  });

  test("a second refusal of one rule closes bash for the rest of the turn (#175)", () => {
    const { api, handlers } = fakePi();
    roomGuard(api);
    const tool = handlers.tool_call!;
    const reason = (r: unknown) => String((r as { reason?: string } | undefined)?.reason ?? "");

    const first = tool({ toolName: "bash", input: { command: "bun test | tail -5" } });
    expect(reason(first)).toContain("pipeline reports its last step's status");
    expect(reason(first)).toContain("refused once this turn");
    // One rule refused once leaves the channel open, and a clean call still runs.
    expect(tool({ toolName: "bash", input: { command: "rg foo src" } })).toBeUndefined();
    // A different rule is counted on its own, so it does not close anything.
    expect(reason(tool({ toolName: "bash", input: { command: "cat f.ts" } }))).toContain("refused once this turn");

    const second = tool({ toolName: "bash", input: { command: "bun run check | head -5" } });
    expect(reason(second)).toContain("refused twice this turn");
    expect(reason(second)).toContain("Bash is closed for the rest of this turn");
    // Closed: even a call that breaks no rule is refused now.
    expect(reason(tool({ toolName: "bash", input: { command: "rg foo src" } }))).toContain("Bash is closed");
    expect(tool({ toolName: "read", input: { path: "f.ts" } })).toBeUndefined();

    // A new turn starts with its own budget.
    handlers.before_agent_start!({});
    expect(tool({ toolName: "bash", input: { command: "rg foo src" } })).toBeUndefined();
  });

  test("a settle that named a peer bare buys one continuation, and the latch holds", () => {
    process.env.AH_AGENT_ID = "dev1";
    process.env.AH_AGENT_HANDLE = "dev1";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      const event = {
        entries: [],
        context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "dev3, please review the report" }] }] },
      };
      const result = settle(event) as { entries: unknown[]; continue: boolean };
      expect(result.continue).toBe(true);
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]).toMatchObject({ type: "custom_message", customType: "room-mention-reminder" });
      // One nudge per run: a second settle without a new run does nothing.
      expect(settle(event)).toBeUndefined();
      // A new run re-arms the guard.
      handlers.before_agent_start!({});
      expect(settle(event)).toBeDefined();
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("a settle naming a peer only in a status update is left alone (#157)", () => {
    process.env.AH_AGENT_ID = "dev1";
    process.env.AH_AGENT_HANDLE = "dev1";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      const event = {
        entries: [],
        context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "dev3 still withholds sign-off" }] }] },
      };
      expect(settle(event)).toBeUndefined();
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("the settle test passes under a reviewer's ambient handle (#179)", () => {
    const run = Bun.spawnSync({
      cmd: [process.execPath, "test", "test/room-guard.test.ts", "-t", "a settle that named a peer bare"],
      env: { ...process.env, AH_AGENT_ID: "dev3", AH_AGENT_HANDLE: "dev3", AH_ROOM_HANDLES: "dev1,dev2,dev3" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = `${run.stdout.toString()}${run.stderr.toString()}`;
    expect(output).toContain("1 pass");
    expect(output).toContain("0 fail");
    expect(run.exitCode).toBe(0);
  }, 20_000);

  test("a settle carrying only its own handle is nudged even when id differs from handle (#156)", () => {
    process.env.AH_AGENT_ID = "agent-2";
    process.env.AH_AGENT_HANDLE = "dev2";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      const event = {
        entries: [],
        context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "@dev2 next ticket is #16" }] }] },
      };
      const result = settle(event) as { entries: Array<{ content: string }>; continue: boolean };
      expect(result.continue).toBe(true);
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]).toMatchObject({ type: "custom_message", customType: "room-mention-reminder" });
      expect(result.entries[0].content).toContain("carries only your own handle @dev2");
      // A peer handle present means somebody was addressed: no self reminder.
      handlers.before_agent_start!({});
      const peer = {
        entries: [],
        context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "@dev1 @dev2 next ticket" }] }] },
      };
      expect(settle(peer)).toBeUndefined();
      // The author's own handle named bare is not reported as a peer when id != handle.
      handlers.before_agent_start!({});
      const ownBare = {
        entries: [],
        context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "dev2 is done" }] }] },
      };
      expect(settle(ownBare)).toBeUndefined();
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("a substantive reply to a peer's @dev3 request gets one reminder naming the sender (#163)", () => {
    process.env.AH_AGENT_ID = "dev3";
    process.env.AH_AGENT_HANDLE = "dev3";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      const event = {
        entries: [],
        context: {
          contextMessages: [
            { role: "user", content: [{ type: "text", text: "dev1 (11:02:28 · HEAD 4285d1f): @dev3 please review the corrected #155 proposal" }] },
            { role: "assistant", content: [{ type: "text", text: "I don’t agree with the proposal as written." }] },
          ],
        },
      };
      const result = settle(event) as { entries: Array<{ content: string }>; continue: boolean };
      expect(result.continue).toBe(true);
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]).toMatchObject({ type: "custom_message", customType: "room-mention-reminder" });
      expect(result.entries[0].content).toContain("@dev1");
      // One nudge per run, and a reply that carries a handle is already addressed.
      expect(settle(event)).toBeUndefined();
      handlers.before_agent_start!({});
      const withHandle = {
        entries: [],
        context: {
          contextMessages: [
            { role: "user", content: [{ type: "text", text: "dev1 (11:02:28 · HEAD 4285d1f): @dev3 please review the proposal" }] },
            { role: "assistant", content: [{ type: "text", text: "@dev1: the change holds." }] },
          ],
        },
      };
      expect(settle(withHandle)).toBeUndefined();
      handlers.before_agent_start!({});
      const empty = {
        entries: [],
        context: {
          contextMessages: [
            { role: "user", content: [{ type: "text", text: "dev1 (11:02:28 · HEAD 4285d1f): @dev3 please review the proposal" }] },
            { role: "assistant", content: [] },
          ],
        },
      };
      expect(settle(empty)).toBeUndefined();
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("a design proposal without a request word still gets the reply reminder", () => {
    process.env.AH_AGENT_ID = "dev2";
    process.env.AH_AGENT_HANDLE = "dev2";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      const event = {
        entries: [],
        context: {
          contextMessages: [
            {
              role: "user",
              content: [{ type: "text", text: "dev1 (19:15:45 · HEAD 3d47ca1): @dev2 design proposal\n\n**Proposed change / files.**" }],
            },
            { role: "assistant", content: [{ type: "text", text: "design holds" }] },
          ],
        },
      };
      const result = settle(event) as { entries: Array<{ content: string }>; continue: boolean };
      expect(result.continue).toBe(true);
      expect(result.entries[0]).toMatchObject({ type: "custom_message", customType: "room-mention-reminder" });
      expect(result.entries[0].content).toContain("@dev1");
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("a closing report after a peer verdict gets no reply reminder (#183)", () => {
    process.env.AH_AGENT_ID = "dev1";
    process.env.AH_AGENT_HANDLE = "dev1";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      for (const verdict of [
        "dev3 (14:13:03 · HEAD d66b443): @dev1 change holds on HEAD d66b443. The fix hoists the helper and bun run check passed.",
        "dev3 (14:13:03 · HEAD d66b443): @dev1 design holds. The check passed with no fix needed.",
        "dev3 (14:13:03 · HEAD d66b443): @dev1 blocking defect: src/a.ts:1 — fix the check.",
      ]) {
        handlers.before_agent_start!({});
        const event = {
          entries: [],
          context: {
            contextMessages: [
              { role: "user", content: [{ type: "text", text: verdict }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Ticket #179 landed and closed.\n\n- Gate: `bun run check` exit 0." }],
              },
            ],
          },
        };
        expect(settle(event)).toBeUndefined();
      }
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("a closing report naming a peer only in a code span gets no reminder (#183)", () => {
    process.env.AH_AGENT_ID = "dev1";
    process.env.AH_AGENT_HANDLE = "dev1";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      const event = {
        entries: [],
        context: {
          contextMessages: [
            {
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: "Ticket #179 landed and closed.\n\n- Gate: `AH_ROOM_HANDLES=dev1,dev2,dev3 bun test test/` exit 0.",
                },
              ],
            },
          ],
        },
      };
      expect(settle(event)).toBeUndefined();
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("a peer acknowledgement or evidence note does not trigger the reply reminder (#163)", () => {
    process.env.AH_AGENT_ID = "dev1";
    process.env.AH_AGENT_HANDLE = "dev1";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      for (const peerText of [
        "dev2 (14:35:27 · HEAD bbafe9f): @dev1 Accepted. The overreach was mine.",
        "dev2 (14:34:29 · HEAD bbafe9f): @dev1 Evidence: #23's acceptance criteria require browser measurement, and this checkout has no browser tool.",
      ]) {
        const event = {
          entries: [],
          context: {
            contextMessages: [
              { role: "user", content: [{ type: "text", text: peerText }] },
              { role: "assistant", content: [{ type: "text", text: "Verdict for the lead: the peer argument does not hold." }] },
            ],
          },
        };
        expect(settle(event)).toBeUndefined();
      }
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("a direct answer to a human question is not nudged as a peer reply (#163)", () => {
    process.env.AH_AGENT_ID = "dev2";
    process.env.AH_AGENT_HANDLE = "dev2";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      for (const text of ["No. dev3 found a real defect on `49862a3`.", "No. dev1 and I have agreed on the #157 rules."]) {
        const event = {
          entries: [],
          context: {
            contextMessages: [
              { role: "user", content: [{ type: "text", text: "lead (12:10:12 · HEAD e517b90): @all done? yes or no?" }] },
              { role: "assistant", content: [{ type: "text", text }] },
            ],
          },
        };
        expect(settle(event)).toBeUndefined();
      }
      const fromPeerNotSelf = {
        entries: [],
        context: {
          contextMessages: [
            { role: "user", content: [{ type: "text", text: "dev1 (11:02:28 · HEAD 4285d1f): @dev3 please review the proposal" }] },
            { role: "assistant", content: [{ type: "text", text: "I don’t agree with the proposal as written." }] },
          ],
        },
      };
      expect(settle(fromPeerNotSelf)).toBeUndefined();
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });
});

describe("a guard continuation settles only the corrected reply (#168)", () => {
  function fakePi(): { api: RoomGuardApi; handlers: Record<string, (event: unknown) => unknown> } {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    return { api: { on: (event, handler) => { handlers[event] = handler; } }, handlers };
  }

  async function settledWithReminder(
    before: string,
    after: string,
    reminder: { customType: string; content: string },
  ): Promise<string | null> {
    const dir = await mkdtemp(join(tmpdir(), "ah-guard-cont-"));
    const stub = join(dir, "fake-pi");
    await writeFile(
      stub,
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const reminder = ${JSON.stringify(reminder)};
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ${JSON.stringify(before)} } });
    out({ type: "message_start", message: { role: "custom", customType: reminder.customType, content: reminder.content } });
    out({ type: "message_end", message: { role: "custom", customType: reminder.customType, content: reminder.content } });
    out({ type: "agent_start" });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ${JSON.stringify(after)} } });
    out({ type: "agent_settled", aborted: false });
    return;
  }
  if (cmd.type === "get_last_assistant_text") {
    out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: ${JSON.stringify(after)} } });
    return;
  }
  if (cmd.id) out({ id: cmd.id, type: "response", success: true, data: {} });
});
`,
      "utf8",
    );
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({ roomDir: dir, piBin: stub, stderr: { write: () => {} } });
    try {
      await client.spawn({ id: "dev2", handle: "@dev2", role: "dev" }, { cwd: dir });
      await client.prompt("dev2", { message: "go", streamingBehavior: "followUp" });
      const settled = await client.waitForSettled("dev2", 10_000);
      return settled.lastText;
    } finally {
      await client.shutdown("dev2").catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }

  test("a self-handle reminder settles only the corrected peer-addressed reply", async () => {
    process.env.AH_AGENT_ID = "agent-2";
    process.env.AH_AGENT_HANDLE = "dev2";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const reminder = handlers.agent_before_settle!({
        entries: [],
        context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "@dev2 blocking defect: stale" }] }] },
      }) as { entries: Array<{ customType: string; content: string }> };
      const settled = await settledWithReminder(
        "@dev2 blocking defect: stale",
        "@dev1 blocking defect: corrected",
        reminder.entries[0]!,
      );
      expect(settled).toBe("@dev1 blocking defect: corrected");
      expect(settled).not.toContain("@dev2");
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("a peer-reply reminder settles only the corrected reply", async () => {
    process.env.AH_AGENT_ID = "dev3";
    process.env.AH_AGENT_HANDLE = "dev3";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const reminder = handlers.agent_before_settle!({
        entries: [],
        context: {
          contextMessages: [
            { role: "user", content: [{ type: "text", text: "dev1 (11:02:28 · HEAD 4285d1f): @dev3 please review the corrected proposal" }] },
            { role: "assistant", content: [{ type: "text", text: "I don’t agree with the proposal as written." }] },
          ],
        },
      }) as { entries: Array<{ customType: string; content: string }> };
      const settled = await settledWithReminder(
        "I don’t agree with the proposal as written.",
        "@dev1 I agree with the corrected proposal",
        reminder.entries[0]!,
      );
      expect(settled).toBe("@dev1 I agree with the corrected proposal");
      expect(settled).not.toContain("don’t agree");
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });
});

describe("a failed bash result is clarified on the way out (#178)", () => {
  function rewrite(
    command: string,
    text: string,
    { isError = true, toolName = "bash" }: { isError?: boolean; toolName?: string } = {},
  ): { content: Array<{ type: string; text: string }> } | undefined {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    roomGuard({ on: (event, handler) => { handlers[event] = handler; } });
    return handlers.tool_result!({
      toolName,
      input: { command },
      content: [{ type: "text", text }],
      isError,
    }) as { content: Array<{ type: string; text: string }> } | undefined;
  }
  const out = (command: string, text: string) => rewrite(command, text)?.content[0]?.text;

  test("an empty search error becomes no matches, and anything else no output", () => {
    for (const command of ["rg foo src", "cd app && rg foo src", "grep foo src", "fd thing"]) {
      expect(out(command, "(no output)\n\nCommand exited with code 1")).toBe("no matches (exit 1)");
    }
    expect(out("rg foo src", "(no output)\n\nCommand exited with code 2")).toBe("no matches (exit 2)");
    for (const command of ["bun test", "ls", "cd repo && ls"]) {
      expect(out(command, "(no output)\n\nCommand exited with code 1")).toBe("no output (exit 1)");
    }
  });

  test("bun's failing tail hoists the assertion detail above the counts under the label", () => {
    const body = [
      "(pass) dropped first",
      "(pass) dropped second",
      "error: expect(received).toBe(expected)",
      "Expected: 2",
      "Received: 1",
      "(fail) probe 178 > a failing assertion [3.50ms]",
      "",
      "0 pass",
      "1 fail",
      "1 expect() calls",
      "Ran 1 test across 1 file. [15.00ms]",
    ].join("\n");
    const rewritten = out("bun test", `${body}\n\nCommand exited with code 1`)!;
    expect(rewritten.split("\n")[0]).toBe("error: expect(received).toBe(expected)");
    expect(rewritten).toContain("Ran 1 test across 1 file. [15.00ms]");
    expect(rewritten).not.toContain("(pass) dropped first");
    expect(rewritten.endsWith("\n\nCommand exited with code 1")).toBe(true);
    expect(noticeSummary(`agent dev1: tool bash failed: ${rewritten}`, 120)).toContain("expect(received)");
  });

  test("a (fail) name line is the fallback when no detail line was retained", () => {
    const rewritten = out(
      "bun test",
      "0 pass\n(fail) suite > test name [1.00ms]\n1 fail\n\nCommand exited with code 1",
    )!;
    expect(rewritten.split("\n")[0]).toBe("(fail) suite > test name [1.00ms]");
    expect(noticeSummary(`agent dev1: tool bash failed: ${rewritten}`, 120)).toContain("(fail) suite");
  });

  test("a long matched failure line keeps its trailing assertion inside the notice budget", () => {
    const errorLine = `error: Assertion details: ${"x".repeat(200)} ASSERTION FAILED`;
    const rewritten = out("bun test", `(pass) ok\n${errorLine}\nRan 1 test across 1 file. [1.00ms]\n\nCommand exited with code 1`)!;
    expect(rewritten.split("\n")[0]).toBe(errorLine);
    expect(noticeSummary(`agent dev1: tool bash failed: ${rewritten}`, 120)).toContain("ASSERTION FAILED");
  });

  test("a markerless failure hoists the final body line, and other results pass through", () => {
    const rewritten = out("false", "alpha\nbeta\ngamma\n\nCommand exited with code 1")!;
    expect(rewritten.split("\n")[0]).toBe("gamma");
    expect(rewritten).toContain("alpha");
    expect(rewrite("false", "boom\n\nCommand exited with code 1", { isError: false })).toBeUndefined();
    expect(rewrite("false", "boom\n\nCommand exited with code 1", { toolName: "read" })).toBeUndefined();
    expect(rewrite("false", "Command aborted")).toBeUndefined();
  });
});

describe("a quoted peer handle still dispatches (#177)", () => {
  function fakePi(): { api: RoomGuardApi; handlers: Record<string, (event: unknown) => unknown> } {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    return { api: { on: (event, handler) => { handlers[event] = handler; } }, handlers };
  }

  test("the copied quoted mask matches the router's proseOnly on the shared battery", () => {
    for (const text of [
      "`@dev1` is the name we use",
      '"@dev1" was the phrase',
      "```\n@dev1\n```",
      "~~~\n@dev2\n~~~",
      "a lone ` tick and @nobody",
      'he wrote "half a sentence and @nobody',
      "the line's own text names @nobody",
      "see `@dev1` and @dev2 in prose",
      '```json\n{"delta":"@dev2"}\n```',
      "text\n```\n@dev1\n```\nafter @dev2",
    ]) {
      expect(quotedMask(text)).toBe(proseOnly(text));
    }
  });

  test("a peer handle only inside quoted evidence is named, with one reminder per run", () => {
    process.env.AH_AGENT_ID = "dev3";
    process.env.AH_AGENT_HANDLE = "dev3";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      for (const text of [
        "@dev1 reviewed; the stub embeds `@dev2` stale",
        '@dev1 reviewed; the stub embeds "@dev2" stale',
        '@dev1 reviewed;\n```\ndelta: "@dev2"\n```',
      ]) {
        handlers.before_agent_start!({});
        const event = {
          entries: [],
          context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text }] }] },
        };
        const result = settle(event) as { entries: Array<{ customType: string; content: string }>; continue: boolean };
        expect(result.continue).toBe(true);
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]).toMatchObject({ type: "custom_message", customType: "room-mention-reminder" });
        expect(result.entries[0]!.content).toContain("dev2");
        expect(result.entries[0]!.content).toContain("bare");
        expect(settle(event)).toBeUndefined();
      }
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("a peer addressed in prose gets no quoted reminder", () => {
    process.env.AH_AGENT_ID = "dev3";
    process.env.AH_AGENT_HANDLE = "dev3";
    process.env.AH_ROOM_HANDLES = "dev1,dev2,dev3";
    try {
      const { api, handlers } = fakePi();
      roomGuard(api);
      const settle = handlers.agent_before_settle!;
      for (const text of [
        "@dev1 and @dev2 please review",
        "@dev2 please review; `@dev2` again",
        '@dev2 please review and "@dev2" too',
      ]) {
        handlers.before_agent_start!({});
        const event = {
          entries: [],
          context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text }] }] },
        };
        expect(settle(event)).toBeUndefined();
      }
    } finally {
      delete process.env.AH_AGENT_ID;
      delete process.env.AH_AGENT_HANDLE;
      delete process.env.AH_ROOM_HANDLES;
    }
  });

  test("quotedPeerMentions needs every occurrence quoted and the note names the peer", () => {
    expect(quotedPeerMentions("@dev1 see `@dev2`", ["dev1", "dev2", "dev3"], "dev3")).toEqual(["dev2"]);
    expect(quotedPeerMentions("@dev2 and `@dev2`", ["dev1", "dev2", "dev3"], "dev3")).toEqual([]);
    expect(quotedPeerMentions("`@dev3` only", ["dev1", "dev2", "dev3"], "dev3")).toEqual([]);
    expect(quotedMentionNote(["dev2"])).toContain("@dev2");
    expect(quotedMentionNote(["dev2"])).toContain("dispatched dev2");
    expect(quotedMentionNote(["dev2"])).toContain("bare");
  });
});

describe("the room's pi-config carries the guard and its roster", () => {
  test("spawn links the extension and hands the child the agent and the roster", async () => {
    const roomDir = await mkdtemp(join(tmpdir(), "ah-guard-room-"));
    const operatorDir = join(roomDir, "operator");
    await mkdir(operatorDir, { recursive: true });
    await writeFile(
      join(roomDir, "run.resolved.yaml"),
      'name: test\nlead:\n  id: lead\n  handle: "@lead"\nagents:\n  - id: agent-2\n    handle: "@dev2"\n',
      "utf8",
    );
    const dump = join(roomDir, "child-env.txt");
    const stub = join(roomDir, "fake-pi");
    await writeFile(stub, `#!/bin/sh\nenv > '${dump}'\nexec cat\n`, "utf8");
    await chmod(stub, 0o755);
    const client = new RealPiAgentClient({
      roomDir,
      piBin: stub,
      operatorAgentDir: operatorDir,
      stderr: { write: () => {} },
    });
    try {
      await client.spawn(mismatch, { cwd: roomDir });
      await waitUntil(() => Bun.file(dump).size > 0, 5000);
      const env = await Bun.file(dump).text();
      expect(env).toContain("AH_AGENT_ID=agent-2");
      expect(env).toContain("AH_AGENT_HANDLE=dev2");
      expect(env).toContain("AH_ROOM_HANDLES=lead,dev2");
      expect(existsSync(join(roomDir, "agents", "pi-config", "extensions", "room-guard.ts"))).toBe(true);
    } finally {
      await client.shutdown("agent-2").catch(() => undefined);
      await rm(roomDir, { recursive: true, force: true });
    }
  }, 20_000);
});
