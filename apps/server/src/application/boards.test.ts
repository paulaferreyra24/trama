import { LIMITS } from "@trama/board";
import { describe, expect, it } from "vitest";
import { CreateBoard, OpenBoard } from "./boards.ts";
import { FakeSecrets, FixedClock, MemoryBoards, MemoryCreations } from "./testing/fakes.ts";

function setUp() {
  const boards = new MemoryBoards();
  const creations = new MemoryCreations();
  const secrets = new FakeSecrets();
  const clock = new FixedClock();
  return {
    boards,
    creations,
    secrets,
    clock,
    create: new CreateBoard({ boards, creations, secrets, clock }),
    open: new OpenBoard({ boards, secrets }),
  };
}

describe("CreateBoard (US-01)", () => {
  it("creates a board with three different secrets and stores only their hashes", async () => {
    const { create, boards, secrets } = setUp();

    const result = await create.run({ title: "  Sprint 42   retro ", address: "203.0.113.9" });

    if (!result.ok) {
      throw new Error(result.reason);
    }
    const { id, title, editSecret, viewSecret, facilitatorKey } = result.board;
    expect(title).toBe("Sprint 42 retro");
    expect(new Set([editSecret, viewSecret, facilitatorKey]).size).toBe(3);
    const stored = boards.stored.get(id);
    expect(stored?.editHash).toEqual(secrets.hash(editSecret));
    expect(stored?.viewHash).toEqual(secrets.hash(viewSecret));
    expect(stored?.facilitatorHash).toEqual(secrets.hash(facilitatorKey));
    expect(Object.values(stored ?? {})).not.toContain(editSecret);
    expect(boards.stored.get(id)?.title).toBe("Sprint 42 retro");
  });

  it("refuses an empty title", async () => {
    const { create, boards } = setUp();

    expect(await create.run({ title: "   ", address: "a" })).toEqual({
      ok: false,
      reason: "invalid-title",
    });
    expect(boards.stored.size).toBe(0);
  });

  it(`allows ${LIMITS.boardsPerHour} boards per address per hour (US-01 AC4)`, async () => {
    const { create, clock, creations } = setUp();
    for (let i = 0; i < LIMITS.boardsPerHour; i++) {
      expect((await create.run({ title: "Retro", address: "a" })).ok).toBe(true);
    }

    expect(await create.run({ title: "Retro", address: "a" })).toEqual({
      ok: false,
      reason: "too-many",
    });
    expect((await create.run({ title: "Retro", address: "b" })).ok).toBe(true);

    clock.time += 60 * 60 * 1000;
    expect((await create.run({ title: "Retro", address: "a" })).ok).toBe(true);
    expect(creations.records.every((record) => record.address !== "a")).toBe(true);
  });
});

describe("OpenBoard", () => {
  it("tells the title and what the link allows", async () => {
    const { create, open } = setUp();
    const result = await create.run({ title: "Retro", address: "a" });
    if (!result.ok) {
      throw new Error(result.reason);
    }
    const { id, editSecret, viewSecret, facilitatorKey } = result.board;

    expect(await open.run(id, editSecret)).toEqual({ title: "Retro", role: "edit" });
    expect(await open.run(id, viewSecret)).toEqual({ title: "Retro", role: "view" });
    expect(await open.run(id, facilitatorKey)).toBeNull();
    expect(await open.run(id, "guess")).toBeNull();
    expect(await open.run("missing", editSecret)).toBeNull();
  });
});
