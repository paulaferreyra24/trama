import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "./App.tsx";

describe("App", () => {
  it("introduces Trama with the limits from the shared board package", () => {
    render(<App />);

    expect(screen.getByRole("heading", { name: "Trama" })).toBeDefined();
    expect(screen.getByText(/up to 50 people at once/)).toBeDefined();
  });
});
