import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { initialState } from "../app/state.ts";
import { testCore } from "../test/core.ts";
import { probability } from "../test/wasm.ts";
import { readReply } from "./answer.ts";
import {
  ANY_CARD,
  KINDS,
  MAX_DECK,
  goalRows,
  type FormState,
  type GoalGroupRow,
  type GoalRow,
} from "./model.ts";
import {
  cleanName,
  drawsThrough,
  lastPlayableTurn,
  parseForm,
  parseWhole,
  splitAlso,
  typeLabels,
  typeNames,
  type FieldId,
} from "./parse.ts";
import { buildRequest } from "./request.ts";

const base: FormState = initialState().form;

function issues(form: FormState): Record<string, string> {
  const parsed = parseForm(form, testCore);
  return parsed.ok ? {} : Object.fromEntries(parsed.issues.map((i) => [i.field, i.message]));
}

/** Goal lines as kinds of good game, in one of three shapes. */
function shape(how: "all" | "any" | "mixed", rows: GoalRow[]): GoalGroupRow[] {
  if (how === "all") return [{ id: "k0", rules: rows }];
  if (how === "any" || rows.length < 2) return rows.map((r, i) => ({ id: `k${String(i)}`, rules: [r] }));
  return [
    { id: "k0", rules: rows.slice(0, 2) },
    { id: "k1", rules: rows.slice(2) },
  ].filter((g) => g.rules.length > 0);
}

function withType(patch: Partial<FormState["types"][number]>, index = 0): FormState {
  return { ...base, types: base.types.map((t, i) => (i === index ? { ...t, ...patch } : t)) };
}

function withLine(patch: Partial<GoalRow>, index = 0): FormState {
  const rows = goalRows(base).map((g, i) => (i === index ? { ...g, ...patch } : g));
  return { ...base, goal: [{ id: "k", rules: rows }] };
}

describe("small helpers", () => {
  it("cleans names like Python's split/casefold for keyboard text", () => {
    expect(cleanName("  Mana   ROCK ")).toBe("mana rock");
    expect(splitAlso(" Land, ,REMOVAL ,")).toEqual(["land", "removal"]);
  });

  it("reads whole numbers only", () => {
    expect(parseWhole(" 24 ")).toBe(24);
    for (const bad of ["", "-1", "2.5", "1e3", "twelve", "0x10", "9".repeat(20)]) {
      expect(parseWhole(bad)).toBeNull();
    }
  });

  it("counts draws as the game does (going first skips turn 1)", () => {
    expect(drawsThrough({ goFirst: true, drawsPerTurn: 1, drawOn: [] }, 3)).toBe(2);
    expect(drawsThrough({ goFirst: false, drawsPerTurn: 1, drawOn: [] }, 3)).toBe(3);
    expect(drawsThrough({ goFirst: false, drawsPerTurn: 2, drawOn: [] }, 0)).toBe(0);
  });

  it("counts exact draws on listed turns, even turn 1 when going first", () => {
    const drawOn = [
      { turn: 1, cards: 1 },
      { turn: 3, cards: 3 },
      { turn: 4, cards: 0 },
    ];
    expect(drawsThrough({ goFirst: true, drawsPerTurn: 1, drawOn }, 1)).toBe(1);
    expect(drawsThrough({ goFirst: true, drawsPerTurn: 1, drawOn }, 3)).toBe(1 + 1 + 3);
    expect(drawsThrough({ goFirst: false, drawsPerTurn: 2, drawOn }, 5)).toBe(1 + 2 + 3 + 0 + 2);
  });

  it("finds the last playable turn when some turns draw more or less", () => {
    const play = { goFirst: true, drawsPerTurn: 1, drawOn: [{ turn: 3, cards: 3 }] };
    // 7 + (0 + 1 + 3) = 11 on turn 3; turn 4 would need 12.
    expect(lastPlayableTurn(play, 11)).toBe(3);
    expect(lastPlayableTurn(play, 10)).toBe(2);
    expect(lastPlayableTurn({ ...play, drawOn: [{ turn: 2, cards: 0 }] }, 8)).toBe(3);
  });

  it("knows the last turn a deck has cards for", () => {
    expect(lastPlayableTurn({ goFirst: true, drawsPerTurn: 1, drawOn: [] }, 10)).toBe(4); // 7 + 3
    expect(lastPlayableTurn({ goFirst: false, drawsPerTurn: 1, drawOn: [] }, 10)).toBe(3);
    expect(lastPlayableTurn({ goFirst: true, drawsPerTurn: 0, drawOn: [] }, 7)).toBe(20);
  });

  it("offers types, their 'also' names, then any card", () => {
    expect(
      typeNames([
        { name: "MDFC", also: "land, removal" },
        { name: "land", also: "" },
      ]),
    ).toEqual(["mdfc", "land", "removal", ANY_CARD]);
  });
});

describe("labels and notes", () => {
  it("shows names as first typed, matched without regard to case", () => {
    expect(
      typeLabels([
        { name: " Lightning   Bolt ", also: "LAND, Mana Rock" },
        { name: "land", also: "" },
      ]),
    ).toEqual({
      "lightning bolt": "Lightning Bolt",
      land: "LAND",
      "mana rock": "Mana Rock",
    });
  });

  it("notes 'also counts as' names that are not card types, without blocking", () => {
    const form = {
      ...base,
      types: base.types.map((t, i) => (i === 0 ? { ...t, also: "removal, land ramp, ramp" } : t)),
    };
    const parsed = parseForm(form, testCore);
    expect(parsed.ok).toBe(true);
    expect(parsed.notes.map((n) => n.message)).toEqual([
      "“land ramp” and “ramp” are not in your list of card types, so they become new types. To use several types, separate them with commas.",
    ]);
  });
});

describe("parseForm", () => {
  it("accepts the opening example", () => {
    const parsed = parseForm(base, testCore);
    expect(parsed.ok).toBe(true);
  });

  it.each([
    ["", "Enter how many cards are in your deck."],
    ["sixty", "Use a whole number, like 60."],
    ["0", "A deck needs at least 7 cards, enough for an opening hand."],
    ["6", "A deck needs at least 7 cards, enough for an opening hand."],
    [String(MAX_DECK + 1), `Use ${MAX_DECK} cards or fewer.`],
  ])("explains a bad deck size %j", (deckSize, message) => {
    expect(issues({ ...base, deckSize })["deckSize"]).toBe(message);
  });

  it("explains card-type names", () => {
    const id = base.types[0]?.id ?? "";
    expect(issues(withType({ name: " " }))[`type:${id}:name`]).toMatch(/Give this card type a name/u);
    expect(issues(withType({ name: "Any Card" }))[`type:${id}:name`]).toMatch(/calculator uses/u);
    expect(issues(withType({ name: "(other)" }))[`type:${id}:name`]).toMatch(/calculator uses/u);
    const second = base.types[1]?.id ?? "";
    expect(issues(withType({ name: "LAND" }, 1))[`type:${second}:name`]).toBe(
      "You already have a card type called “land”.",
    );
    expect(issues(withType({ also: "land, any card" }))[`type:${id}:also`]).toMatch(/calculator uses/u);
  });

  it("explains counts and totals", () => {
    const id = base.types[0]?.id ?? "";
    expect(issues(withType({ count: "-2" }))[`type:${id}:count`]).toBe("Use a whole number, 0 or more.");
    expect(issues(withType({ count: "70" }))["types"]).toBe(
      "Your card types add up to 76 cards, but your deck has 60. Lower a number or raise the deck size.",
    );
  });

  it("explains draws", () => {
    expect(issues({ ...base, drawsPerTurn: "11" })["drawsPerTurn"]).toMatch(/from 0 to 10/u);
    expect(issues({ ...base, drawsPerTurn: "" })["drawsPerTurn"]).toMatch(/usually 1/u);
  });

  it("explains goal lines", () => {
    const id = goalRows(base)[0]?.id ?? "";
    expect(issues(withLine({ amount: "x" }))[`goal:${id}:amount`]).toBe("Use a whole number, 0 or more.");
    expect(issues(withLine({ kind: "none", amount: "x" }))).toEqual({}); // no amount for "no"
    expect(issues(withLine({ cardType: "ramp" }))[`goal:${id}:cardType`]).toBe(
      "Pick a card type from the list.",
    );
    expect(issues(withLine({ turn: "99" }))[`goal:${id}:turn`]).toBe("Pick a turn from the list.");
    expect(
      issues({
        ...base,
        deckSize: "10",
        goal: base.goal.map((g) => ({ ...g, rules: g.rules.map((r) => ({ ...r, turn: "6" })) })),
      })[`goal:${id}:turn`],
    ).toBe("Your deck runs out of cards after turn 4. Pick turn 4 or earlier.");
    expect(issues({ ...base, goal: [] })["goal"]).toMatch(/Add a line/u);
  });

  describe("How many should I play?", () => {
    const hm: FormState = { ...base, question: "howmany" };
    const share: FormState = {
      ...hm,
      hmMode: "share",
      hmVary: [
        { id: "v1", cardType: "land", low: "14", high: "30" },
        { id: "v2", cardType: "removal", low: "2", high: "8" },
      ],
      hmSlots: "30",
    };
    const question = (form: FormState) => {
      const parsed = parseForm(form, testCore);
      return parsed.ok ? parsed.setup.question : undefined;
    };

    it("needs a target only when aiming for one", () => {
      expect(issues({ ...hm, hmTarget: "x" })["hmTarget"]).toMatch(/Choose a target/u);
      expect(issues({ ...hm, hmAim: "best", hmTarget: "x" })).toEqual({});
      expect(question({ ...hm, hmAim: "best" })).toMatchObject({ mode: "one", aim: "best", room: 54 });
    });

    it("checks that the 'from' numbers fit next to the card types that stay", () => {
      const tooMany = { ...hm, hmVary: [{ id: "v1", cardType: "land", low: "55", high: "58" }] };
      expect(issues(tooMany)["howmany"]).toBe(
        "The 'from' numbers add up to 55 cards, but your other card types leave room for only 54.",
      );
      expect(issues({ ...tooMany, hmAim: "best" })["howmany"]).toMatch(/room for only 54/u);
    });

    it("checks the cards allowed when sharing, with either aim", () => {
      expect(question(share)).toMatchObject({ mode: "share", aim: "target", slots: 30, room: 60 });
      for (const hmAim of ["best", "target"] as const) {
        expect(issues({ ...share, hmAim, hmSlots: "10" })["hmSlots"]).toBe(
          "The 'from' numbers add up to 16 cards, more than the 10 allowed.",
        );
        expect(issues({ ...share, hmAim, hmSlots: "61" })["hmSlots"]).toMatch(/more than the 60 cards/u);
        expect(issues({ ...share, hmAim, hmSlots: "" })["hmSlots"]).toMatch(/whole number/u);
      }
      // A single card type ignores the cards allowed.
      expect(issues({ ...hm, hmSlots: "" })).toEqual({});
    });
  });

  it("reads the turns where you draw a different number", () => {
    const parsed = parseForm(
      {
        ...base,
        drawRows: [
          { id: "d1", turn: "3", cards: "2" },
          { id: "d2", turn: "1", cards: "0" },
        ],
      },
      testCore,
    );
    expect(parsed.ok && parsed.setup.play.drawOn).toEqual([
      { turn: 3, cards: 2 },
      { turn: 1, cards: 0 },
    ]);
  });

  it.each([
    [{ turn: "0", cards: "1" }, "draw:d1:turn", "Use a whole number of a turn, from 1 to 20."],
    [{ turn: "x", cards: "1" }, "draw:d1:turn", "Use a whole number of a turn, from 1 to 20."],
    [{ turn: "21", cards: "1" }, "draw:d1:turn", "Use a whole number of a turn, from 1 to 20."],
    [{ turn: "3", cards: "" }, "draw:d1:cards", "Use a whole number from 0 to 10."],
    [{ turn: "3", cards: "11" }, "draw:d1:cards", "Use a whole number from 0 to 10."],
  ])("explains a bad turn row %j", (row, field, message) => {
    expect(issues({ ...base, drawRows: [{ id: "d1", ...row }] })[field]).toBe(message);
  });

  it("points at the second row when a turn is listed twice", () => {
    const found = issues({
      ...base,
      drawRows: [
        { id: "d1", turn: "3", cards: "2" },
        { id: "d2", turn: " 3", cards: "1" },
      ],
    });
    expect(found).toEqual({ "draw:d2:turn": "Turn 3 is already in the list." });
  });

  it("still sees a repeated turn when the first row's number of cards is wrong", () => {
    const found = issues({
      ...base,
      drawRows: [
        { id: "d1", turn: "3", cards: "x" },
        { id: "d2", turn: "3", cards: "1" },
      ],
    });
    expect(found).toEqual({
      "draw:d1:cards": "Use a whole number from 0 to 10.",
      "draw:d2:turn": "Turn 3 is already in the list.",
    });
  });

  it("counts the cards of a listed turn when working out the last turn", () => {
    // 7 + (0 + 1 + 5) = 13 cards by turn 3 does not fit a 12-card deck, so turn 3 is not playable.
    const form = { ...base, deckSize: "12", drawRows: [{ id: "d1", turn: "3", cards: "5" }] };
    expect(
      issues({
        ...form,
        goal: [{ id: "k", rules: [{ id: "r", kind: "at least", amount: "1", cardType: "land", turn: "3" }] }],
      }),
    ).not.toEqual({});
  });

  it("reports every problem at once, each in its own place", () => {
    const fields = Object.keys(issues({ ...base, deckSize: "", drawsPerTurn: "x", goal: [] })) as FieldId[];
    expect(fields.sort()).toEqual(["deckSize", "drawsPerTurn", "goal"]);
  });
});

describe("whatever the form accepts, the engine accepts (property)", () => {
  const name = fc.constantFrom("land", "Ramp", " card  draw ", "removal", "Mana Rock", "bomb");
  const form = fc
    .record({
      // Small decks are where the edge cases are (fewer cards than an opening hand, ...).
      deckSize: fc.oneof(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 120 })),
      types: fc.array(
        fc.record({
          name,
          count: fc.integer({ min: 0, max: 40 }),
          also: fc.subarray(["land", "ramp", "draw"]),
        }),
        { maxLength: 4 },
      ),
      goFirst: fc.boolean(),
      draws: fc.integer({ min: 0, max: 3 }),
      lines: fc.array(
        fc.record({
          kind: fc.constantFrom(...KINDS),
          amount: fc.integer({ min: 0, max: 8 }),
          pick: fc.nat(),
          turn: fc.integer({ min: 0, max: 20 }),
        }),
        { minLength: 1, maxLength: 3 },
      ),
      combine: fc.constantFrom("all" as const, "any" as const, "mixed" as const),
    })
    .map((r): FormState => {
      const types = r.types.map((t, i) => ({
        id: `t${i}`,
        name: t.name,
        count: String(t.count),
        also: t.also.join(", "),
      }));
      const names = typeNames(types);
      return {
        deckMode: "types",
        decklist: "",
        useRule: false,
        rule: "",
        question: "chances",
        drawsType: "",
        lastTurn: "5",
        mulligans: false,
        keep: [],
        protect: [],
        maxMulligans: "2",
        freeFirst: false,
        hmMode: "one",
        hmAim: "target",
        hmVary: [],
        hmTarget: "90",
        hmSlots: "20",
        deckSize: String(r.deckSize),
        types,
        goFirst: r.goFirst,
        drawsPerTurn: String(r.draws),
        drawRows: [],
        // "all": one kind with every line; "any": one kind per line; "mixed": two kinds.
        goal: shape(
          r.combine,
          r.lines.map((l, i) => ({
            id: `g${i}`,
            kind: l.kind,
            amount: String(l.amount),
            cardType: names[l.pick % names.length] ?? ANY_CARD,
            turn: String(l.turn),
          })),
        ),
      };
    });

  it("gives an answer between 0 and 1 for every form it accepts", () => {
    let accepted = 0;
    fc.assert(
      fc.property(form, (f) => {
        const parsed = parseForm(f, testCore);
        if (!parsed.ok) return;
        accepted += 1;
        const reply = probability(JSON.stringify(buildRequest(parsed.setup)));
        const view = readReply(parsed.setup.goal, reply);
        expect(view.kind, reply).toBe("answer");
        if (view.kind === "answer") expect(view.probability.num <= view.probability.den).toBe(true);
      }),
      { numRuns: 400 },
    );
    expect(accepted).toBeGreaterThan(50); // the generator must exercise the happy path
  });
});
