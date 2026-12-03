import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";

describe("app", () => {
  const app = buildApp({ logger: false });

  afterAll(async () => {
    await app.close();
  });

  it("answers the health check", async () => {
    const response = await app.inject({ method: "GET", url: "/api/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });

  it("answers 404 for an unknown route", async () => {
    const response = await app.inject({ method: "GET", url: "/api/nothing" });

    expect(response.statusCode).toBe(404);
  });
});
