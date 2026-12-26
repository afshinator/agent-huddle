import { test, expect, describe } from "bun:test";
import { resolveMentions, extractMentions, isMentionOnly, maskedBroadcastTokens, mentionsBroadcast } from "../src/router";
import type { LoadedConfig } from "../src/config";

function makeConfig(leadHandle = "@lead"): LoadedConfig {
  const lead = { id: "lead", handle: leadHandle, role: "lead" };
  const dev1 = { id: "dev1", handle: "@dev1", role: "dev" };
  const dev2 = { id: "dev2", handle: "@dev2", role: "dev" };
  const reviewer = { id: "reviewer", handle: "@reviewer", role: "review" };
  const allAgents = [lead, dev1, dev2, reviewer];
  return {
    config: {
      name: "r",
      room_dir: "/r",
      max_hops: 12,
      turn_timeout_ms: 300_000,
      ack_scope: "lead",
    dispatch_scope: "anyone",
      lead,
      agents: [dev1, dev2, reviewer],
    },
    sourcePath: "/r/team.yaml",
    allAgents,
    agentById: new Map(allAgents.map((a) => [a.id, a])),
  };
}

describe("extractMentions", () => {
  const cfg = makeConfig();

  test("single @handle resolves to that agent id", () => {
    expect(extractMentions("@dev1 fix this", cfg)).toEqual(["dev1"]);
  });

  test("multiple mentions: deduped, first-occurrence order", () => {
    expect(extractMentions("@dev2 @dev1 @dev2", cfg)).toEqual(["dev2", "dev1"]);
  });

  test("@lead resolves to lead id", () => {
    expect(extractMentions("@lead status", cfg)).toEqual(["lead"]);
  });

  test("lead's custom handle and @lead both resolve to lead", () => {
    const cfg2 = makeConfig("@coordinator");
    expect(extractMentions("@coordinator go", cfg2)).toEqual(["lead"]);
    expect(extractMentions("@lead go", cfg2)).toEqual(["lead"]);
  });

  test("@all and @everyone target every agent", () => {
    const expected = ["lead", "dev1", "dev2", "reviewer"];
    expect(extractMentions("@all go", cfg)).toEqual(expected);
    expect(extractMentions("@everyone go", cfg)).toEqual(expected);
  });

  test("no mention targets nobody (D6)", () => {
    expect(extractMentions("just a status update", cfg)).toEqual([]);
    expect(extractMentions("", cfg)).toEqual([]);
  });

  test("unknown @handle is reported and targets nobody", () => {
    expect(extractMentions("@nobody do x", cfg)).toEqual([]);
    expect(resolveMentions("@nobody do x", cfg)).toEqual({
      targets: [],
      unknownHandles: ["@nobody"],
    });
  });

  test("a doubled @@handle dispatches once and reports the doubled token (#177)", () => {
    const resolution = resolveMentions("@@dev1 do x", cfg);
    expect(resolution.targets).toEqual(["dev1"]);
    expect(resolution.unknownHandles).toEqual(["@@dev1"]);
    expect(resolveMentions("@@dev1 @dev2", cfg)).toEqual({ targets: ["dev1", "dev2"], unknownHandles: ["@@dev1"] });
  });

  test("known + unknown mention: known kept and unknown reported", () => {
    expect(extractMentions("@dev1 @nobody", cfg)).toEqual(["dev1"]);
    expect(resolveMentions("@dev1 @nobody", cfg).unknownHandles).toEqual(["@nobody"]);
  });

  test("broadcast + specific mention dedupes", () => {
    expect(extractMentions("@all @dev1", cfg)).toEqual(["lead", "dev1", "dev2", "reviewer"]);
  });

  test("a scoped package name is not a mention", () => {
    // `@testing-library/react` reads as `@testing-library` to the handle grammar, so a ticket room
    // printed "unknown agent mention(s): @testing-library" three times in one run (9275c44).
    expect(resolveMentions("check @testing-library/react and @types/node", cfg)).toEqual({
      targets: [],
      unknownHandles: [],
    });
    expect(extractMentions("@testing-library/react", cfg)).toEqual([]);
  });

  test("an email address is not a mention", () => {
    expect(resolveMentions("write to dev1@example.com", cfg).unknownHandles).toEqual([]);
  });

  test("mention adjacent to punctuation", () => {
    expect(extractMentions("@dev1, please check.", cfg)).toEqual(["dev1"]);
  });

  describe("an @-token inside code or a quoted string", () => {
    test("a fenced CSS block is not a mention (#64)", () => {
      expect(resolveMentions("```css\n@page { margin: 0 }\n```", cfg).unknownHandles).toEqual([]);
    });

    test("an inline code span is not a mention (#64)", () => {
      expect(resolveMentions("see `@page` in globals.css", cfg).unknownHandles).toEqual([]);
    });

    test("a known handle in code still dispatches (#64)", () => {
      expect(resolveMentions("```\n@dev1 take this\n```", cfg).targets).toEqual(["dev1"]);
      expect(resolveMentions("run `@dev1` now", cfg).targets).toEqual(["dev1"]);
    });

    test("an unknown handle in prose is still reported (#64)", () => {
      expect(resolveMentions("@nobody do x", cfg).unknownHandles).toEqual(["@nobody"]);
    });

    test("a tilde fence is code too (#64)", () => {
      expect(resolveMentions("~~~\n@page { margin: 0 }\n~~~", cfg).unknownHandles).toEqual([]);
    });

    test("an unbalanced backtick does not swallow the rest of the line (#64)", () => {
      expect(resolveMentions("a lone ` tick and @nobody", cfg).unknownHandles).toEqual(["@nobody"]);
    });

    // #120: the live shape was a reply quoting the room's own notice text — `the code already says
    // "chain ended before @x had a turn"` — and the room reported `@x` as an address nobody carries.
    test("a handle inside a quoted string is not an address (#120)", () => {
      expect(resolveMentions('the code says "chain ended before @x had a turn" verbatim', cfg).unknownHandles).toEqual([]);
      expect(resolveMentions('it printed "unknown agent mention(s): @nobody" back at us', cfg).unknownHandles).toEqual([]);
    });

    test("a quoted handle the room can route to still dispatches (#120)", () => {
      expect(resolveMentions('I told it "@dev1 take this"', cfg).targets).toEqual(["dev1"]);
    });

    test("an unclosed quote does not swallow the rest of the line (#120)", () => {
      expect(resolveMentions('he wrote "half a sentence and @nobody', cfg).unknownHandles).toEqual(["@nobody"]);
    });

    test("an apostrophe is not a quote (#120)", () => {
      expect(resolveMentions("the line's own text names @nobody", cfg).unknownHandles).toEqual(["@nobody"]);
    });

    // #206: the live shape was a supervisor line addressed to one seat whose inline-code example held
    // `"text":"@all a line"`; every seat was dispatched, the third answered with an empty turn, and
    // #94 halted a finished chain. A broadcast speaks from prose; a peer handle in code still dispatches.
    test("a broadcast token in code or a fence dispatches nobody (#206)", () => {
      const cases: Array<[string, string[]]> = [
        ["@all stand down", ["lead", "dev1", "dev2", "reviewer"]],
        ["@dev1 do it; dev2 and dev3 stand down.", ["dev1"]],
        ['@dev1 do it. Append `{"text":"@all a line"}` to the copy.', ["dev1"]],
        ['@dev1 do it.\n\n```json\n{"text":"@all a line"}\n```', ["dev1"]],
        ["@dev1 do it. Quote `@dev2` in the report.", ["dev1", "dev2"]],
        // A broadcast outside the code span on the same line still counts.
        ['@all the example is `{"text":"@all a line"}`', ["lead", "dev1", "dev2", "reviewer"]],
      ];
      for (const [text, targets] of cases) expect(resolveMentions(text, cfg).targets).toEqual(targets);
    });

    // The acknowledgement rule asks the same question, so it answers it the same way (#206): a line whose
    // only broadcast is an example owes the ack a direct mention owes.
    test("mentionsBroadcast reads prose only (#206)", () => {
      expect(mentionsBroadcast("@all go")).toBe(true);
      expect(mentionsBroadcast("```\n@all\n```")).toBe(false);
      expect(mentionsBroadcast("say `@all` once")).toBe(false);
      expect(mentionsBroadcast('the line said "@all" verbatim')).toBe(false);
    });

    // #207: masked broadcast tokens are the ones resolution skipped, and only they earn the notice.
    test("maskedBroadcastTokens names only broadcasts outside prose", () => {
      expect(maskedBroadcastTokens("`@all` go")).toEqual(["@all"]);
      expect(maskedBroadcastTokens("```\n@everyone\n```")).toEqual(["@everyone"]);
      expect(maskedBroadcastTokens('the line said "@all" verbatim')).toEqual(["@all"]);
      expect(maskedBroadcastTokens("@all go")).toEqual([]);
      expect(maskedBroadcastTokens("`@all` and @everyone go")).toEqual(["@all"]);
      expect(maskedBroadcastTokens("`@dev1` go")).toEqual([]);
      expect(maskedBroadcastTokens("`@all/pkg` go")).toEqual([]);
      expect(maskedBroadcastTokens("just a status update")).toEqual([]);
    });
  });

  describe("a reply that carries no report (#94)", () => {
    test("one mention or many, with punctuation and space, is no report", () => {
      for (const text of ["@lead", "  @lead  ", "@dev1, @lead", "@lead.", "@all", "@lead\n\n@dev1", ""]) {
        expect(isMentionOnly(text)).toBe(true);
      }
    });

    // The line the ticket draws: one real word is a report, however short.
    test("anything that is not a mention is a report", () => {
      for (const text of ["@lead ok", "@lead count is 28 rows", "@lead (done)", "DONE", "@lead@dev1", "fixed"]) {
        expect(isMentionOnly(text)).toBe(false);
      }
    });

    test("an email or a scoped package is not a mention to strip", () => {
      expect(isMentionOnly("dev1@example.com")).toBe(false);
      expect(isMentionOnly("@testing-library/react")).toBe(false);
    });
  });

  describe("a room with no lead (#98)", () => {
    const leadless = (): LoadedConfig => {
      const dev1 = { id: "dev1", handle: "@dev1", role: "dev" };
      return {
        config: {
          name: "r",
          room_dir: "/r",
          max_hops: 12,
          turn_timeout_ms: 300_000,
          ack_scope: "lead",
          dispatch_scope: "anyone",
          agents: [dev1],
        },
        sourcePath: "/r/room.yaml",
        allAgents: [dev1],
        agentById: new Map([[dev1.id, dev1]]),
      };
    };

    test("@lead is an unknown handle when nobody carries it", () => {
      const resolution = resolveMentions("@lead check this", leadless());
      expect(resolution.targets).toEqual([]);
      expect(resolution.unknownHandles).toEqual(["@lead"]);
    });

    test("a peer's handle still resolves in the same room", () => {
      expect(resolveMentions("@dev1 look", leadless()).targets).toEqual(["dev1"]);
    });
  });

  /**
   * #149: the room's prompts tell an agent to name a peer bare and to write `@dev1` only when calling them. That is a
   * claim about this module, so it is pinned here: if a later change made a code span or a fence an escape, the
   * prompts would be teaching a syntax that does not exist.
   */
  test("a handle dispatches from prose, a code span, a quote and a fenced block alike, and a bare name never does", () => {
    const cfg = makeConfig();
    const dispatches = [
      "@dev1 look at this",
      "`@dev1` is the name we use",
      '"@dev1" was the phrase',
      "> @dev1 said the check passes",
      "```\n@dev1\n```",
    ];
    for (const text of dispatches) expect(extractMentions(text, cfg)).toEqual(["dev1"]);
    // The forms the prompts tell an agent to use instead.
    for (const text of ["dev1 look at this", "dev1 said the check passes", "`dev1` is the name we use"]) {
      expect(extractMentions(text, cfg)).toEqual([]);
    }
  });
});
