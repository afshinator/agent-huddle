import { test, expect, describe } from "bun:test";
import { AGENT_MARK, AGENT_RGB, FALLBACK_MARKS, FALLBACK_RGB, STAMP_RGB, colorOf, markMentions, markOf, paintStamp, paintTag, speakerStyle, stripAnsi, colorEnabled } from "../src/colors";

const RED = "\u001b[38;2;255;0;0m";
const BLUE = "\u001b[38;2;0;0;255m";
const RESET = "\u001b[0m";

describe("colorOf", () => {
  test("a named agent gets its table entry; anyone else falls back by slot, stably", () => {
    const table = { lead: [255, 0, 0] as [number, number, number], dev1: [0, 0, 255] as [number, number, number] };
    expect(colorOf("lead", 0, table)).toBe("38;2;255;0;0");
    expect(colorOf("dev1", 1, table)).toBe("38;2;0;0;255");
    // an agent the file does not name still gets a colour, and always the same one
    expect(colorOf("extra", 0, table)).toBe(`38;2;${FALLBACK_RGB[0]!.join(";")}`);
    expect(colorOf("extra", 0, table)).toBe(colorOf("extra", 0, table));
  });

  test("the shipped table names the three docs-audit agents", () => {
    expect(Object.keys(AGENT_RGB)).toContain("lead");
    expect(Object.keys(AGENT_RGB)).toContain("dev1");
    expect(Object.keys(AGENT_RGB)).toContain("reviewer");
  });
});

describe("paintTag", () => {
  test("the message prefix takes the agent's colour", () => {
    expect(paintTag("@lead", () => "38;2;255;0;0")).toBe(`${RED}[lead]${RESET}`);
    expect(paintTag("@lead", () => null)).toBe("[lead]");
    // A handle without the `@` prints the same: the sigil is mention syntax, not part of the name.
    expect(paintTag("lead", () => null)).toBe("[lead]");
  });
});

describe("paintStamp", () => {
  test("the clock carries a colour of its own, not an agent's", () => {
    const clock = "\u001b[38;2;" + STAMP_RGB.join(";") + "m";
    expect(paintStamp("12:00:00")).toBe(`${clock}12:00:00${RESET}`);
  });

  test("that colour belongs to no agent, so a reader can tell time from speaker", () => {
    const spoken = [...Object.values(AGENT_RGB), ...FALLBACK_RGB];
    expect(spoken.some((rgb) => rgb.join(";") === STAMP_RGB.join(";"))).toBe(false);
  });
});

describe("the palette is the emoji palette", () => {
  test("each named agent's colour is its mark's colour, sampled from the system font", () => {
    // Measured, not chosen: the squares are drawn by the font, so the text has to match them. 🟨 🟦 🟪
    expect(AGENT_RGB.lead).toEqual([238, 180, 0]);
    expect(AGENT_RGB.dev1).toEqual([5, 93, 242]);
    expect(AGENT_RGB.reviewer).toEqual([185, 49, 255]);
    // and the fallbacks match theirs: 🟩 🟥 🟧
    expect(FALLBACK_RGB).toEqual([
      [0, 177, 0],
      [212, 33, 17],
      [255, 138, 4],
    ]);
  });

  test("every named agent has a mark, and every fallback colour a fallback mark", () => {
    for (const id of Object.keys(AGENT_RGB)) expect(AGENT_MARK[id]).toBeDefined();
    expect(FALLBACK_MARKS.length).toBe(FALLBACK_RGB.length);
  });
});

describe("markOf", () => {
  test("a named agent gets its mark; anyone else falls back by slot", () => {
    expect(markOf("lead", 0)).toBe("🟨");
    expect(markOf("reviewer", 2)).toBe("🟪");
    expect(markOf("extra", 0)).toBe("🟩");
  });

  // #114: dev2 was styled by the slot it happened to occupy, so the same room read differently after a
  // roster edit. Named means named: the table answers, wherever the agent sits.
  test("a named agent keeps its colour and mark wherever its slot puts it", () => {
    expect(colorOf("dev2", 0)).toBe(colorOf("dev2", 2));
    expect(markOf("dev2", 0)).toBe(markOf("dev2", 2));
    expect(AGENT_RGB.dev2).toBeDefined();
    expect(AGENT_MARK.dev2).toBeDefined();
  });
});

describe("speaker styles (#114)", () => {
  test("the supervisor speaks bold and teal, and nothing else is that colour", () => {
    expect(speakerStyle("supervisor")).toBe("1;38;2;0;168;168");
    // The tag drops the sigil, so a handle with one styles the same.
    expect(speakerStyle("@supervisor")).toBe("1;38;2;0;168;168");
    const spoken = [...Object.values(AGENT_RGB), ...FALLBACK_RGB].map((rgb) => rgb.join(";"));
    expect(spoken).not.toContain("0;168;168");
    expect(STAMP_RGB.join(";")).not.toBe("0;168;168");
  });

  test("the room speaks bold and uncoloured, so its tag carries no foreground", () => {
    expect(speakerStyle("room")).toBe("1");
  });

  test("an agent is not a speaker style, and an unknown name has none", () => {
    expect(speakerStyle("dev2")).toBeNull();
    expect(speakerStyle("nobody")).toBeNull();
  });
});

describe("markMentions", () => {
  const known = (h: string): boolean => ["@lead", "@dev1"].includes(h);

  test("a known handle is inverted in place, the rest of the line untouched", () => {
    expect(markMentions("@lead @dev1 verify the file", known)).toBe(
      "\u001b[7m@lead\u001b[0m \u001b[7m@dev1\u001b[0m verify the file",
    );
  });

  test("an unknown handle, an email and a longer handle are left alone", () => {
    expect(markMentions("@nobody look", known)).toBe("@nobody look");
    expect(markMentions("mail a@dev1.com", known)).toBe("mail a@dev1.com");
    expect(markMentions("@dev12 x", known)).toBe("@dev12 x");
  });

  test("punctuation after the handle stays outside the mark", () => {
    expect(markMentions("ask @dev1, then stop", known)).toBe("ask \u001b[7m@dev1\u001b[0m, then stop");
  });
});

describe("stripAnsi", () => {
  test("colour is removed for the transcript file", () => {
    expect(stripAnsi(`${RED}[lead]${RESET} ${RED}@dev1${RESET} go`)).toBe("[lead] @dev1 go");
  });
});

describe("colorEnabled", () => {
  test("AH_COLOR wins, NO_COLOR disables, otherwise the terminal decides", () => {
    expect(colorEnabled({ AH_COLOR: "1" }, false)).toBe(true);
    expect(colorEnabled({ AH_COLOR: "0" }, true)).toBe(false);
    expect(colorEnabled({ NO_COLOR: "1" }, true)).toBe(false);
    expect(colorEnabled({}, true)).toBe(true);
    expect(colorEnabled({}, false)).toBe(false);
  });
});
