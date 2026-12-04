import { describe, expect, it } from "vitest";
import { PERSON_COLORS, colorOf, peopleHere, typingIn, typingText } from "./people.ts";

const ana = { id: "ana", name: "Ana" };
const ben = { id: "ben", name: "Ben" };
const cy = { id: "cy", name: "Cy" };

const at = (clientId: string, person: typeof ana, editing: string | null = null) => ({
  clientId,
  person,
  cursor: null,
  editing,
});

describe("colorOf", () => {
  it("gives a person the same color every time, from the palette", () => {
    expect(colorOf("p-123")).toBe(colorOf("p-123"));
    expect(PERSON_COLORS).toContain(colorOf("p-123"));
  });

  it("spreads people over the palette", () => {
    const used = new Set(Array.from({ length: 40 }, (_, i) => colorOf(`person-${String(i)}`)));
    expect(used.size).toBeGreaterThan(PERSON_COLORS.length / 2);
  });
});

describe("peopleHere", () => {
  it("lists me first and everyone once, whatever their tabs", () => {
    expect(peopleHere(ana, [at("b1", ben), at("b2", ben), at("a2", ana), at("c", cy)])).toEqual([
      ana,
      ben,
      cy,
    ]);
  });
});

describe("typingIn", () => {
  it("groups people by note and leaves out my other tabs", () => {
    const typing = typingIn(ana, [at("a2", ana, "n1"), at("b", ben, "n1"), at("c", cy, "n2")]);

    expect(Object.fromEntries(typing)).toEqual({ n1: [ben], n2: [cy] });
  });
});

describe("typingText", () => {
  it("names one or two people and counts more", () => {
    expect(typingText([ben])).toBe("Ben is typing…");
    expect(typingText([ben, cy])).toBe("Ben and Cy are typing…");
    expect(typingText([ana, ben, cy])).toBe("3 people are typing…");
  });
});
