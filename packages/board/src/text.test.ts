import { describe, expect, it } from "vitest";
import { lengthOf, normalizeName, normalizeTitle } from "./text.ts";

describe("normalizeTitle", () => {
  it.each([
    ["Sprint 42 retro", "Sprint 42 retro"],
    ["  Sprint   42\tretro \n", "Sprint 42 retro"],
    ["x", "x"],
    ["Retro 🚀", "Retro 🚀"],
  ])("reads %j as %j", (raw, title) => {
    expect(normalizeTitle(raw)).toBe(title);
  });

  it("composes accents so the same title is stored the same way", () => {
    expect(normalizeTitle("Reunio\u0301n")).toBe("Reunión");
  });

  it.each(["", "   ", "\n\t"])("refuses an empty title %j", (raw) => {
    expect(normalizeTitle(raw)).toBeNull();
  });

  it("accepts 80 characters and refuses 81", () => {
    expect(normalizeTitle("a".repeat(80))).toHaveLength(80);
    expect(normalizeTitle("a".repeat(81))).toBeNull();
  });

  it("counts an emoji as one character", () => {
    expect(normalizeTitle("🚀".repeat(80))).not.toBeNull();
  });

  it.each(["Retro\u0000", "Retro\u0007", "\u202eorter", "Retro\u2066x"])(
    "refuses control and direction-override characters in %j",
    (raw) => {
      expect(normalizeTitle(raw)).toBeNull();
    },
  );
});

describe("normalizeName", () => {
  it("trims and collapses whitespace", () => {
    expect(normalizeName("  Ana   Gómez ")).toBe("Ana Gómez");
  });

  it("accepts 30 characters and refuses 31", () => {
    expect(normalizeName("b".repeat(30))).not.toBeNull();
    expect(normalizeName("b".repeat(31))).toBeNull();
  });

  it("refuses an empty name", () => {
    expect(normalizeName(" ")).toBeNull();
  });
});

describe("lengthOf", () => {
  it("counts characters, not UTF-16 units", () => {
    expect(lengthOf("🚀a")).toBe(2);
    expect("🚀a").toHaveLength(3);
  });
});
