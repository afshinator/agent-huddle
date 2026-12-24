import { test, expect } from "bun:test";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { HANDLE_RE } from "../src/router";

const roomsDir = join(import.meta.dir, "..", "rooms");
const templatesDir = join(roomsDir, "templates");

test("every shipped template loads and holds handles the router can match", async () => {
  const dirs = (await readdir(templatesDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  expect(dirs.length).toBeGreaterThan(0);

  const offenders: string[] = [];
  for (const dir of dirs) {
    const loaded = await loadConfig(join(templatesDir, dir, "template.yaml"), process.cwd());
    for (const agent of loaded.allAgents) {
      if (!HANDLE_RE.test(agent.handle)) offenders.push(`${dir}: ${agent.handle}`);
    }
  }
  expect(offenders).toEqual([]);
});

test("one launcher takes a template name, and no template ships its own", async () => {
  // Two copies of a 108-line script drifted the moment one of them was edited. The template is an
  // argument now, and a template that grows its own launcher has quietly forked the boot path.
  const dirs = (await readdir(templatesDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const forked: string[] = [];
  for (const dir of dirs) {
    for (const file of await readdir(join(templatesDir, dir))) {
      if (file.startsWith("launch")) forked.push(`${dir}/${file}`);
    }
  }
  expect(forked).toEqual([]);
  const shared = await stat(join(roomsDir, "launch.sh"));
  expect(shared.isFile()).toBe(true);
  // The launcher is run, not imported: without the executable bit it is `bash rooms/launch.sh`.
  expect(shared.mode & 0o111).toBeGreaterThan(0);
});

test("every shipped template is self-contained: its prompts sit in its own directory", async () => {
  const dirs = (await readdir(templatesDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const stray: string[] = [];
  for (const dir of dirs) {
    const loaded = await loadConfig(join(templatesDir, dir, "template.yaml"), process.cwd());
    for (const agent of loaded.allAgents) {
      if (agent.system_prompt_file === undefined) continue;
      const relative = agent.system_prompt_file.slice(join(templatesDir, dir).length);
      // A template that reaches into a sibling directory has collateral it does not own.
      if (!relative.startsWith("/")) stray.push(`${dir}: ${agent.id} -> ${agent.system_prompt_file}`);
    }
  }
  expect(stray).toEqual([]);
});

test("gate 1 asks both verifiers in one message, not one after the other (b675953)", async () => {
  const lead = await readFile(join(templatesDir, "ticket-resolver1", "prompts", "lead.md"), "utf8");
  const gate1 = lead.slice(lead.indexOf("Gate 1"), lead.indexOf("Gate 2"));
  // Both handles in one dispatch line: the room queues both from a single lead turn, so the lead is
  // not the thing the second verification waits on.
  expect(gate1).toMatch(/one message[^\n]*@dev1[^\n]*@reviewer/i);
  // The old wording made the reviewer wait for the dev's report; that waiting is the defect.
  expect(gate1).not.toMatch(/When @dev1 reports/i);
});

test("both verifiers are told what the database is for, so neither improvises a rule (8980ddf)", async () => {
  for (const role of ["dev1", "reviewer"]) {
    const text = await readFile(join(templatesDir, "ticket-resolver1", "prompts", `${role}.md`), "utf8");
    // Run 002: dev1 reached for psql on its own because the ticket's claims were counts. That turned
    // out to matter (it found the one false claim), so the permission is stated rather than guessed.
    expect(text).toMatch(/read-only `select`/i);
    expect(text).toMatch(/never applied|read, never applied|applying it is a human/i);
    expect(text).toMatch(/cannot check — needs the database/i);
  }
});

test("the roundtable says who the lead is and what ends a round, in every prompt (#102)", async () => {
  const dir = join(templatesDir, "roundtable");
  const loaded = await loadConfig(join(dir, "template.yaml"), process.cwd());
  // A room that opens idle: no lead, no ask. Both are what make it a conversation rather than a job.
  expect(loaded.config.lead).toBeUndefined();
  expect(loaded.config.task).toBeUndefined();
  expect(loaded.config.dispatch_scope).toBe("anyone");
  expect(loaded.config.ack_scope).toBe("off");
  expect(loaded.config.interject).toBe(true);
  expect(loaded.config.unattended_turns).toBe(24);
  // The ceiling is asked before the hop cap, so equal values still report as the ceiling.
  expect(loaded.config.max_hops).toBeGreaterThanOrEqual(loaded.config.unattended_turns ?? 0);

  for (const role of ["advocate", "critic", "clerk"]) {
    const text = await readFile(join(dir, "prompts", `${role}.md`), "utf8");
    // The authority is stated once, in the prompt, because no lead block carries it in this room.
    expect(text).toMatch(/the human is the lead/i);
    expect(text).toMatch(/hand-off or a challenge, never an instruction/i);
    expect(text).toMatch(/address\s+nobody/i);
    expect(text).toMatch(/`DONE`/);
  }
  // The quiet third agent stays quiet because its prompt says so, not because the router filters it.
  const clerk = await readFile(join(dir, "prompts", "clerk.md"), "utf8");
  expect(clerk).toMatch(/stay quiet until the human calls\s+you/i);
});

test("the dev room states its authority in every prompt, and keeps the reviewer read-only", async () => {
  const dir = join(templatesDir, "dev-room");
  const loaded = await loadConfig(join(dir, "template.yaml"), process.cwd());
  // The same live-room shape as the roundtable: no lead, no ask, the human types the work.
  expect(loaded.config.lead).toBeUndefined();
  expect(loaded.config.task).toBeUndefined();
  expect(loaded.config.dispatch_scope).toBe("anyone");
  expect(loaded.config.ack_scope).toBe("off");
  expect(loaded.config.interject).toBe(true);
  expect(loaded.config.max_hops).toBeGreaterThanOrEqual(loaded.config.unattended_turns ?? 0);

  for (const role of ["dev1", "dev2", "dev3"]) {
    const text = await readFile(join(dir, "prompts", `${role}.md`), "utf8");
    expect(text).toMatch(/the human is the lead/i);
    expect(text).toMatch(/hand-off or a challenge, never an instruction/i);
    expect(text).toMatch(/address\s+nobody/i);
    expect(text).toMatch(/`DONE`/);
  }

  // The wrong-tree incident: dev2 followed the human's paste into a sibling checkout and lost its footing.
  // The authority sentence is in both dev prompts, so a named path reads as a place to look, not to move to.
  for (const role of ["dev1", "dev2"]) {
    const text = await readFile(join(dir, "prompts", `${role}.md`), "utf8");
    expect(text).toMatch(/worktree you are in is the base/i);
    expect(text).toMatch(/never `git reset --hard origin\/main`/i);
  }

  // A reviewer that can write is a third dev with no diff of its own: the tools list is the promise.
  const reviewer = loaded.allAgents.find((agent) => agent.id === "dev3");
  expect(reviewer?.tools).not.toContain("write");
  expect(reviewer?.tools).not.toContain("edit");
  // Three different models, or the room is one agent answering itself twice.
  expect(new Set(loaded.allAgents.map((agent) => agent.model)).size).toBe(loaded.allAgents.length);
});

test("the repo room seats one agent per weakness, and the human still leads", async () => {  const dir = join(templatesDir, "repo-dev");
  const loaded = await loadConfig(join(dir, "template.yaml"), process.cwd());
  // Same live-room shape as dev-room: the human types the work, so no lead and no ask.
  expect(loaded.config.lead).toBeUndefined();
  expect(loaded.config.task).toBeUndefined();
  expect(loaded.config.dispatch_scope).toBe("anyone");
  expect(loaded.config.interject).toBe(true);
  expect(loaded.config.max_hops).toBeGreaterThanOrEqual(loaded.config.unattended_turns ?? 0);

  for (const role of ["dev1", "dev2", "reviewer"]) {
    const text = await readFile(join(dir, "prompts", `${role}.md`), "utf8");
    expect(text).toMatch(/the human is the lead/i);
    expect(text).toMatch(/hand-off or a challenge, never an instruction/i);
    expect(text).toMatch(/address\s+nobody/i);
    expect(text).toMatch(/`DONE`/);
    // The defect a whole run was spent on: an agent that wanders into a sibling checkout.
    expect(text).toMatch(/sibling worktree/i);
    // And the handle it kept addressing: this room has no `@lead`, so the notice was correct and useless.
    expect(text).toMatch(/never address a handle this room does not have/i);
  }

  // dev1's job is verification, and the failure it is told about is prose that caches a figure.
  const dev1 = await readFile(join(dir, "prompts", "dev1.md"), "utf8");
  expect(dev1).toMatch(/bun src\/prose-measurements\.ts/);
  expect(dev1).toMatch(/no count, no line number/i);
  // dev2's job is shape, decided against the ponytail document rather than invented.
  const dev2 = await readFile(join(dir, "prompts", "dev2.md"), "utf8");
  expect(dev2).toMatch(/ponytail/i);
  expect(dev2).toMatch(/shortcut: <the limit>/);
  // The reviewer's job is disbelief: the claim is not evidence.
  const reviewer = await readFile(join(dir, "prompts", "reviewer.md"), "utf8");
  expect(reviewer).toMatch(/confident and wrong/i);
  expect(reviewer).toMatch(/proves nothing/i);

  // Run 013: a reviewer that passed several paths to `grep` failed the call three times, and a dev1 that
  // quoted five-line repeats failed `edit` five times. Both are tool shapes, so both are prompt rules.
  expect(reviewer).toMatch(/one path per `grep` call/i);
  for (const text of [dev1, dev2]) {
    expect(text).toMatch(/`oldText` must be unique/i);
    expect(text).toMatch(/edits disjoint/i);
  }

  // A reviewer that can write is a third dev with no diff of its own.
  const reviewAgent = loaded.allAgents.find((agent) => agent.id === "reviewer");
  expect(reviewAgent?.tools).not.toContain("write");
  expect(reviewAgent?.tools).not.toContain("edit");
  // The seats are the ask: a cheaper catalogue entry per seat would silently undo the choice.
  const byId = new Map(loaded.allAgents.map((agent) => [agent.id, agent]));
  expect(byId.get("dev1")?.provider).toBe("deepseek");
  expect(byId.get("dev1")?.model).toBe("deepseek-flash");
  expect(byId.get("dev2")?.provider).toBe("commandcode");
  expect(byId.get("dev2")?.model).toBe("deepseek/deepseek-v4-pro");
  expect(byId.get("reviewer")?.provider).toBe("commandcode");
  expect(byId.get("reviewer")?.model).toBe("gpt-5.6-luna");
});

/**
 * #149 / #151: a handle is an instruction to that agent, so a prompt that refers to a peer as `@dev2` teaches a room to
 * dispatch when it means to mention. The rule the prompts state is pinned to the router in `test/router.test.ts`, and
 * the handles left in every template are pinned to a declared address in `test/prompt-handles.test.ts`.
 */
test("the dev-room-3 prompts name a peer bare, and write a handle only in the rule that explains it", async () => {
  const dir = join(templatesDir, "dev-room-3", "prompts");
  const rule = "Only a handle dispatches.";
  for (const role of ["dev1", "dev2", "dev3"]) {
    const text = await readFile(join(dir, `${role}.md`), "utf8");
    // Each prompt carries the rule, so an agent that only reads its own file still knows what calls whom.
    const ruleLines = text.split("\n").filter((line) => line.includes(rule));
    expect(ruleLines).toHaveLength(1);
    expect(ruleLines[0]).toContain("in backticks");
    expect(ruleLines[0]).toContain("fenced block");
    expect(ruleLines[0]).toContain("write the name bare");

    // And everywhere else the peer is named bare: a handle outside the rule line would dispatch.
    const offending = text
      .split("\n")
      .filter((line) => !line.includes(rule))
      .filter((line) => /@dev[0-9]\b/.test(line));
    expect(offending).toEqual([]);
  }
});

/**
 * A rule that only says what a handle does leaves the other half unsaid: a seat wrote "dev1 should fix it" and believed
 * it had handed the work over. Both live-conversation templates say which form is a hand-off, and the sentence names
 * the peers rather than the reader.
 */
test("the live-room templates say a peer acts only on a message that carries their handle", async () => {
  for (const template of ["dev-room-3", "dev-room-2", "dev-room-4"]) {
    const dir = join(templatesDir, template, "prompts");
    for (const role of ["dev1", "dev2", "dev3"]) {
      const text = await readFile(join(dir, `${role}.md`), "utf8");
      const lines = text.split("\n").filter((line) => line.includes("A peer acts only on a message that carries their handle"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("hand-off nobody receives");
      // The sentence has to name the other seats, not the one reading it.
      for (const peer of ["dev1", "dev2", "dev3"].filter((id) => id !== role)) expect(lines[0]).toContain(peer);
      expect(lines[0]).not.toContain(`you want ${role}`);
    }
  }
});

/**
 * Commit, merge, push and delete the branch are ordinary git actions: the prompt says nothing about them,
 * because a rule here is a rule the human has to fight. Closing the ticket whose change merged is
 * the user's chosen rule, so every dev prompt states it.
 */
test("the dev prompts stay out of the landing work and close a merged ticket", async () => {
  for (const template of ["dev-room-3", "dev-room-2", "dev-room-4", "dev-room"]) {
    for (const role of ["dev1", "dev2"]) {
      const text = await readFile(join(templatesDir, template, "prompts", `${role}.md`), "utf8");
      expect(text).not.toContain("the merge into `main` is the human's");
      expect(text).not.toContain("Landing it");
      expect(text).toContain("Close the ticket when its change merges");
    }
  }
});

/**
 * An all-seats broadcast carries actions that must happen once (sync ticket bodies, measure, merge, push,
 * close). Run 005-friday4 had all three seats race the same steps; the prompts assign dev1 as the owner
 * unless the human names another seat, and the wait names that owner generically (#158).
 */
test("a broadcast deliverable has one owner in every dev prompt (#158)", async () => {
  for (const template of ["dev-room", "dev-room-2", "dev-room-3", "dev-room-4"]) {
    for (const role of ["dev1", "dev2", "dev3"]) {
      const text = await readFile(join(templatesDir, template, "prompts", `${role}.md`), "utf8");
      const lines = text.split("\n").filter((line) => line.includes("A broadcast deliverable has one owner"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("dev1 owns it unless the human names another seat as the owner");
      expect(lines[0]).toContain("do not repeat the action");
      expect(lines[0]).toContain("wait for the owner's report");
      expect(lines[0]).not.toContain("wait for dev1's report");
    }
  }
});

/**
 * A ping to dev3 on an agreed solution is a design sign-off, not the post-commit review: run 005-friday4
 * had dev1 commit and push before dev3 answered the design (#159).
 */
test("dev1 knows a design ping is not a commit review (#159)", async () => {
  for (const template of ["dev-room-3", "dev-room-2", "dev-room-4", "dev-room"]) {
    const text = await readFile(join(templatesDir, template, "prompts", "dev1.md"), "utf8");
    const lines = text.split("\n").filter((line) => line.includes("that ping is the design, not the commit"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("When the ask says ping dev3 on the agreed solution");
    expect(lines[0]).toContain("make no commit");
    expect(lines[0]).toContain("implement only after dev3 agrees the design or the human says implement");
    if (template !== "dev-room") expect(text).toContain("Hand off the commit you want reviewed");
  }
});

/**
 * A seat waiting on a peer replied "Standing by." with no handle and reached nobody in run 005-friday4;
 * every dev prompt tells it to name the peer with a handle instead (#160).
 */
test("every dev prompt tells a waiting seat to name the peer with a handle (#160)", async () => {
  for (const template of ["dev-room", "dev-room-2", "dev-room-3", "dev-room-4"]) {
    for (const role of ["dev1", "dev2", "dev3"]) {
      const text = await readFile(join(templatesDir, template, "prompts", `${role}.md`), "utf8");
      const lines = text.split("\n").filter((line) => line.includes("If you are waiting on a peer, name them with their handle"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("say what you need");
      expect(lines[0]).toContain('"Standing by." dispatches nobody');
      expect(lines[0]).not.toContain("ends your turn");
    }
  }
});

/**
 * The full gate is minutes of build and test, and the 001-chat room ran it in all three seats because the ask was
 * broadcast. Each role now knows which run is its own: the builder's once-before-ready, the reviewer's single run as
 * evidence, and the second developer's only when it changed the tree.
 */
test("the gate runs once per seat that has a reason for it", async () => {
  for (const template of ["dev-room-3", "dev-room-2", "dev-room-4"]) {
    const at = async (role: string): Promise<string> =>
      readFile(join(templatesDir, template, "prompts", `${role}.md`), "utf8");
    expect(await at("dev1")).toContain("the repository's full gate runs once, before you say the change is ready");
    expect(await at("dev3")).toContain("The repository's full gate is the review's evidence");
    expect(await at("dev2")).toContain("only if you changed code after dev1's last run of it");
  }
});

/**
 * A ticket body read through `| head` loses the acceptance criteria past the cut: dev1 read #14 that way in run
 * 003-seo while dev2 read the body whole. The builder and the reviewer name the command that cannot truncate.
 */
test("every dev prompt reads a ticket body whole", async () => {
  for (const template of ["dev-room-3", "dev-room-2", "dev-room-4"]) {
    for (const role of ["dev1", "dev2", "dev3"]) {
      const text = await readFile(join(templatesDir, template, "prompts", `${role}.md`), "utf8");
      const lines = text.split("\n").filter((line) => line.includes("A ticket body is read whole"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("gh issue view <n> --json body -q .body");
      expect(lines[0]).toContain("nothing piped onto it");
    }
  }
});

/**
 * In run `003-seo` dev3 reviewed a commit one behind dev1's push three times over ("stale by one commit"). The
 * hand-off names the sha it wants reviewed, and the reviewer names the sha it actually read.
 */
test("dev1 hands off the sha, and dev3 reviews HEAD and names the sha", async () => {
  for (const template of ["dev-room-3", "dev-room-2", "dev-room-4"]) {
    const dev1 = await readFile(join(templatesDir, template, "prompts", "dev1.md"), "utf8");
    expect(dev1).toContain("Hand off the commit you want reviewed");
    expect(dev1).toContain("make no further commit until dev3 answers");
    const dev3 = await readFile(join(templatesDir, template, "prompts", "dev3.md"), "utf8");
    expect(dev3).toContain("Review HEAD, and name the sha you reviewed");
    expect(dev3).toContain("git rev-parse --short HEAD");
    expect(dev3).toContain("hand-off was stale");
  }
});

/**
 * A gate step reported green off a pipeline reports the last pipe's status instead. dev1 did exactly that in the
 * 001-chat room (`npm run lint | tail`), and dev3's review was spent finding it.
 */
test("every dev prompt says a gate step's status is the command's own", async () => {
  for (const template of ["dev-room-3", "dev-room-2", "dev-room-4"]) {
    for (const role of ["dev1", "dev2", "dev3"]) {
      const text = await readFile(join(templatesDir, template, "prompts", `${role}.md`), "utf8");
      const lines = text.split("\n").filter((line) => line.includes("A gate step's status is the command's own"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("pipefail");
    }
  }
});

/**
 * Run 005 closed all three tickets ahead of each run's failing verdict (#191). A landing prompt must read
 * the check run on the pushed commit and close only when it printed success.
 */
test("every landing prompt reads the check run before closing the ticket", async () => {
  for (const template of ["dev-room-4", "dev-room-5"]) {
    const text = await readFile(join(templatesDir, template, "prompts", "dev1.md"), "utf8");
    const lines = text.split("\n").filter((line) => line.includes("gh run list --commit"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      `gh run list --commit "$(git rev-parse HEAD)" --limit 1 --json conclusion,databaseId,headSha -q '.[0]'`,
    );
    expect(lines[0]).toContain("close only when that object's `conclusion` is `success`");
    expect(lines[0]).toContain("landing evidence in the same turn");
    expect(lines[0]).toContain(`gh issue close <n> --comment "Landed at <headSha>; check run <databaseId>: <conclusion>."`);
    expect(lines[0]).toContain("merged sha");
    expect(lines[0]).toContain("check-run id and conclusion");
    expect(lines[0]).toContain("keeps the ticket open");
    expect(lines[0]).toContain("closing report names the run");
  }
});

/**
 * Run 008 pushed the run branch and then `main`, so every landing sha had two check runs and
 * `gh run list --limit 1` showed the later main run as a close-before-green ambiguity (#203).
 */
test("the landing prompt pushes main and never the run branch (#203)", async () => {
  for (const template of ["dev-room-4", "dev-room-5"]) {
    const text = await readFile(join(templatesDir, template, "prompts", "dev1.md"), "utf8");
    const lines = text.split("\n").filter((line) => line.includes("do not push the run branch"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("merge this branch into `main` and push `main`");
    expect(lines[0]).toContain("leave `run/<slug>` local");
    expect(text).toContain("merging into `main` and pushing `main`, never by pushing the run branch");
    expect(text).toContain("After pushing `main`, run `gh run list --commit");
    expect(text).not.toContain("commit and push this worktree's branch");
    expect(text).not.toContain("push, delete the run branch");
  }
});

/**
 * Runs 005 and 008 left no tracked note, and run 007's note was written while the room was still taking
 * turns so its fences replayed as drift (#204). The note is a closing step with bounded fences.
 */
test("the closing prompt writes the run note with bounded fences (#204)", async () => {
  for (const template of ["dev-room-4", "dev-room-5"]) {
    const text = await readFile(join(templatesDir, template, "prompts", "dev1.md"), "utf8");
    const lines = text.split("\n").filter((line) => line.includes("docs/runs/<date>-<run>.md"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("After the room has stopped taking turns");
    expect(lines[0]).toContain("commit it with the closing job");
    expect(lines[0]).toContain("quote only output that cannot move");
    expect(lines[0]).toContain("bounded fences");
    expect(lines[0]).toContain("`AGENTS.md`");
    expect(lines[0]).toContain("Live-run evidence");
    expect(lines[0]).toContain("cutoff in the fence's own command");
    expect(text).not.toContain("AGENTS.md:17");
  }
});

test("dev-room-4 owns the serial ticket chain, compact verdicts, quoted evidence and a raised ceiling", async () => {
  const dir = join(templatesDir, "dev-room-4");
  const loaded = await loadConfig(join(dir, "template.yaml"), process.cwd());
  // D72: sized from `bun src/room-review.ts _run/<run>` hops a ticket (8.8 worst measured), covering six tickets.
  expect(loaded.config.unattended_turns).toBe(60);
  expect(loaded.config.max_hops).toBeGreaterThanOrEqual(loaded.config.unattended_turns ?? 0);
  expect(loaded.allAgents.find((agent) => agent.id === "dev3")?.tools).not.toContain("write");
  expect(loaded.allAgents.find((agent) => agent.id === "dev3")?.tools).not.toContain("edit");

  const dev1 = await readFile(join(dir, "prompts", "dev1.md"), "utf8");
  expect(dev1).toContain("The human does not poll you");
  expect(dev1).toContain("The serial chain is fixed.");
  expect(dev1).toContain("Compact proposal.");
  expect(dev1).toContain("closing report");
  expect(dev1).toContain("The closing report goes to the human only.");
  expect(dev1).toContain("It carries no peer handle: do not address dev3 with a");
  expect(dev1).toContain("Do not address dev3 with a status or pending-review note");
  expect(dev1).toContain("send the design handoff to dev3 only after dev2 says `design holds`.");

  const dev2 = await readFile(join(dir, "prompts", "dev2.md"), "utf8");
  expect(dev2).toContain("One design verdict per handoff.");
  expect(dev2).toContain("Reply with dev1's handle and exactly `design holds`");
  expect(dev2).toContain("reply with dev1's handle and `design holds` and stop");
  expect(dev2).toContain("Quote the output behind any defect.");
  expect(dev2).toContain("dev1 reports to the human");

  const dev3 = await readFile(join(dir, "prompts", "dev3.md"), "utf8");
  expect(dev3).toContain("Design review verdict.");
  expect(dev3).toContain("Code review verdict.");
  expect(dev3).toContain("Every finding quotes the command output that proves it.");
  expect(dev3).toContain("One verdict per handoff, then stop.");
  expect(dev3).toContain("dev1 reports to the human");
  expect(dev3).toContain("polling from a peer");
  expect(dev3).toContain("Answer a direct human message or an all-seats");
  expect(dev3).toContain("Never send an empty turn.");
  expect(dev3).toContain("no review is pending and you are waiting for dev1's handoff");
  expect(dev3).toContain(
    "A kickoff, human broadcast, peer status note or promise of a future handoff is context, not a handoff.",
  );
  expect(dev3).toContain(
    "not send `design holds`, a blocking defect, or a request for work until dev1 names you with an actual design",
  );
  expect(dev3).toContain("send one short no-handle line saying no review is");
});

test("every dev prompt says which pipeline hides a status and which one is allowed (#175)", async () => {
  for (const template of ["dev-room", "dev-room-2", "dev-room-3", "dev-room-4", "dev-room-free"]) {
    for (const role of ["dev1", "dev2", "dev3"]) {
      const text = await readFile(join(templatesDir, template, "prompts", `${role}.md`), "utf8");
      const lines = text.split("\n").filter((line) => line.includes("never pipe a gate or build step"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("set -o pipefail");
      expect(lines[0]).toContain("capping a read-only command's output");
      expect(text).not.toContain("never `| head`/`| tail`");
    }
  }
});

/**
 * The operator's substitution list lived in AGENTS.md only; the dev prompts named the positive command
 * without the refused one, and run 008 paid a `find` refusal (`bun src/room-review.ts _run/008-tickets-198-201`).
 */
test("every dev prompt names the replacement for each refused tool call (#202)", async () => {
  for (const template of ["dev-room", "dev-room-2", "dev-room-3", "dev-room-4", "dev-room-free"]) {
    for (const role of ["dev1", "dev2", "dev3"]) {
      const text = await readFile(join(templatesDir, template, "prompts", `${role}.md`), "utf8");
      const lines = text.split("\n").filter((line) => line.includes("never `grep -r`"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("Search with `rg`, never `grep -r`");
      expect(lines[0]).toContain("list files with `fd`, never `find`");
      expect(lines[0]).toContain("run one-liners with `bun -e`, not `node -e`");
      expect(lines[0]).toContain("run scripts with `bun <file>`, never `npx tsx`");
      expect(lines[0]).toContain("Use the `read` tool for file contents and slices, never `cat`, `head`, `tail` or `sed -n`");
    }
  }
});

test("every dev-room-4 prompt says quoted evidence still dispatches (#177)", async () => {
  for (const role of ["dev1", "dev2", "dev3"]) {
    const text = await readFile(join(templatesDir, "dev-room-4", "prompts", `${role}.md`), "utf8");
    expect(text.split("\n").filter((line) => line === QUOTED_EVIDENCE_LINE)).toHaveLength(1);
  }
});

test("every dev-room prompt forbids shell file reads and unknown lead handles", async () => {
  for (const template of ["dev-room", "dev-room-2", "dev-room-3", "dev-room-4", "dev-room-free", "dev-room-5"]) {
    for (const role of ["dev1", "dev2", "dev3"]) {
      const text = await readFile(join(templatesDir, template, "prompts", `${role}.md`), "utf8");
      expect(text).toContain("Bash does not read files or trim output.");
      expect(text).toContain("Use the `read` tool for file contents and slices");
      expect(text).toContain("Never address a handle this room does not have.");
      expect(text).toContain("The human has no handle");
      expect(text).toContain("`unknown agent mention(s): @lead`");
    }
  }
});

const QUOTED_EVIDENCE_LINE = "- **Quoted evidence still dispatches.** A peer's handle inside a probe string, an inline code span, a quote or a fenced block calls that seat; write the name bare inside quotes and fences when you are quoting evidence.";

/**
 * `dev-room-5` is `dev-room-4` with dev1 and dev2 moved to faster-serving models, so an edit to either copy
 * that is not that change is a divergence nobody declared. The prompts are pinned equal except for the one
 * declared #177 line in dev-room-4, because dev-room-5 is frozen for its test run; the roster is read back
 * through the loader so dev3 is held to the model it inherited rather than to whatever this file says.
 */
test("dev-room-5 is dev-room-4 with dev1 and dev2 moved to faster models and nothing else (#175 follow-up)", async () => {
  for (const role of ["dev1", "dev2", "dev3"]) {
    const four = await readFile(join(templatesDir, "dev-room-4", "prompts", `${role}.md`), "utf8");
    const five = await readFile(join(templatesDir, "dev-room-5", "prompts", `${role}.md`), "utf8");
    expect(four.split("\n").filter((line) => line !== QUOTED_EVIDENCE_LINE).join("\n")).toBe(five);
  }

  const four = await loadConfig(join(templatesDir, "dev-room-4", "template.yaml"), process.cwd());
  const five = await loadConfig(join(templatesDir, "dev-room-5", "template.yaml"), process.cwd());
  const seat = (cfg: typeof four, id: string) => cfg.allAgents.find((agent) => agent.id === id);

  expect(seat(five, "dev1")?.provider).toBe("commandcode");
  expect(seat(five, "dev1")?.model).toBe("deepseek/deepseek-v4.1-flash-fast");
  expect(seat(five, "dev2")?.provider).toBe("commandcode");
  expect(seat(five, "dev2")?.model).toBe("z-ai/glm-5.3-flashx");
  for (const id of ["dev1", "dev2"]) {
    expect(seat(five, id)?.thinking).toBe(seat(four, id)?.thinking);
  }
  expect(seat(five, "dev3")?.model).toBe(seat(four, "dev3")?.model);
  expect(seat(five, "dev3")?.thinking).toBe(seat(four, "dev3")?.thinking);
  expect(five.config.max_hops).toBe(four.config.max_hops);
  expect(five.config.turn_timeout_ms).toBe(four.config.turn_timeout_ms);
  expect(five.config.unattended_turns).toBe(four.config.unattended_turns);
});
