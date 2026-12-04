import { beforeEach, describe, expect, it } from "vitest";
import { CreateBoard, type CreatedBoard } from "./boards.ts";
import { Facilitate } from "./facilitate.ts";
import { Rooms } from "./rooms.ts";
import {
  FakeSecrets,
  FixedClock,
  MemoryBoards,
  MemoryCreations,
  MemoryLog,
} from "./testing/fakes.ts";

let boards: MemoryBoards;
let facilitate: Facilitate;
let board: CreatedBoard;

beforeEach(async () => {
  boards = new MemoryBoards();
  const secrets = new FakeSecrets();
  const clock = new FixedClock();
  const rooms = new Rooms({ boards, log: new MemoryLog({ boards }), secrets, clock });
  facilitate = new Facilitate({ boards, secrets, rooms });
  const created = await new CreateBoard({
    boards,
    creations: new MemoryCreations(),
    secrets,
    clock,
  }).run({ title: "Retro", address: "a" });
  if (!created.ok) {
    throw new Error(created.reason);
  }
  board = created.board;
});

describe("Facilitate (US-11)", () => {
  it("locks, unlocks and deletes with the facilitator key", async () => {
    expect(await facilitate.lock(board.id, board.facilitatorKey, true)).toBe(true);
    expect(boards.stored.get(board.id)?.locked).toBe(true);
    expect(await facilitate.lock(board.id, board.facilitatorKey, false)).toBe(true);
    expect(boards.stored.get(board.id)?.locked).toBe(false);

    expect(await facilitate.delete(board.id, board.facilitatorKey)).toBe(true);
    expect(boards.stored.has(board.id)).toBe(false);
  });

  it("does nothing with any other key, not even the edit link's", async () => {
    for (const key of [board.editSecret, board.viewSecret, "guess", ""]) {
      expect(await facilitate.lock(board.id, key, true)).toBe(false);
      expect(await facilitate.delete(board.id, key)).toBe(false);
    }
    expect(boards.stored.get(board.id)?.locked).toBe(false);
    expect(await facilitate.delete("missing", board.facilitatorKey)).toBe(false);
  });
});
