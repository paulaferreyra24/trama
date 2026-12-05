import { LIMITS, restoreSequencer } from "@trama/board";
import { beforeEach, describe, expect, it } from "vitest";
import { CreateBoard } from "./boards.ts";
import { CreateDemoBoard, DEMO_TITLE } from "./demo.ts";
import {
  FakeSecrets,
  FixedClock,
  MemoryBoards,
  MemoryCreations,
  MemoryLog,
} from "./testing/fakes.ts";

let log: MemoryLog;
let create: CreateBoard;
let demo: CreateDemoBoard;

beforeEach(() => {
  const boards = new MemoryBoards();
  const secrets = new FakeSecrets();
  const clock = new FixedClock();
  log = new MemoryLog({ boards });
  create = new CreateBoard({ boards, creations: new MemoryCreations(), secrets, clock });
  demo = new CreateDemoBoard({ create, log, clock });
});

describe("a demo board (US-13)", () => {
  it("is a new board with a sample retro on it, stored like anyone's changes", async () => {
    const result = await demo.run({ address: "a" });
    if (!result.ok) {
      throw new Error(result.reason);
    }

    expect(result.board.title).toBe(DEMO_TITLE);
    const stored = await log.load(result.board.id, 1_000);
    const board = restoreSequencer({ ...stored, retain: 1_000 }).board;
    const notes = [...board.notes.values()];
    expect(notes).toHaveLength(8);
    expect(new Set(notes.map((n) => n.author.name))).toEqual(
      new Set(["Lucía", "Martín", "Sofía", "Trama"]),
    );
    expect(board.notes.get("demo-3")?.votes).toHaveLength(3);
    expect(stored.entries.map((e) => e.seq)).toEqual(
      Array.from({ length: stored.entries.length }, (_, i) => i + 1),
    );
  });

  it("counts towards the hourly limit on new boards (US-01 AC4)", async () => {
    for (let i = 0; i < LIMITS.boardsPerHour; i++) {
      expect((await create.run({ title: "Retro", address: "a" })).ok).toBe(true);
    }

    expect(await demo.run({ address: "a" })).toEqual({ ok: false, reason: "too-many" });
  });
});
