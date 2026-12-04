import { describe, expect, it } from "vitest";
import { fileNameOf } from "./download.ts";

describe("fileNameOf", () => {
  it("keeps letters and digits, drops accents, and joins the rest with dashes", () => {
    expect(fileNameOf("Retro Sprint 12 — Equipo Núcleo!")).toBe("retro-sprint-12-equipo-nucleo");
  });

  it("never gives an empty name", () => {
    expect(fileNameOf("🎉 ✨")).toBe("board");
  });
});
