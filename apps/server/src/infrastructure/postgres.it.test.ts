import {
  type Operation,
  type Sequencer,
  createSequencer,
  restoreSequencer,
  submit,
  toSnapshot,
} from "@trama/board";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Outcome } from "../application/ports.ts";
import { RETAIN, SNAPSHOT_EVERY } from "../application/rooms.ts";
import { migrate } from "./database.ts";
import { PostgresBoards, PostgresCreations, PostgresOperationLog } from "./postgres.ts";
import { type TestDatabase, startDatabase } from "./testing/database.ts";

const create = (id: string, x = 10): Operation => ({
  type: "note.create",
  id,
  x,
  y: 10,
  text: `note ${id}`,
  color: "yellow",
});
const move = (id: string, x: number): Operation => ({ type: "note.move", id, x, y: 20 });

describe("PostgreSQL storage", () => {
  let db: TestDatabase;
  let boards: PostgresBoards;
  let log: PostgresOperationLog;
  let made = 0;

  beforeAll(async () => {
    db = await startDatabase();
    boards = new PostgresBoards(db.pool);
    log = new PostgresOperationLog(db.pool);
  });

  afterAll(async () => {
    await db.stop();
  });

  async function newBoard(): Promise<string> {
    made++;
    const id = `board-${String(made)}`;
    await boards.create({
      id,
      title: "Retro",
      editHash: Uint8Array.of(1, 2, 3),
      viewHash: Uint8Array.of(4, 5, 6),
      facilitatorHash: Uint8Array.of(7, 8, 9),
      createdAt: 1_800_000_000_000,
      locked: false,
    });
    return id;
  }

  /** Stores an outcome as given, whatever the board looks like. */
  const store = (boardId: string, outcome: Outcome): Promise<boolean> =>
    log.write(boardId, { seq: 0, clientId: "test" }, () => outcome);

  /** Decides each operation with the sequencer and writes the outcome, the way Rooms does. */
  async function play(
    boardId: string,
    moves: readonly { readonly clientId: string; readonly op: Operation }[],
    start: Sequencer = createSequencer({ retain: RETAIN }),
  ): Promise<Sequencer> {
    let state = start;
    for (const { clientId, op } of moves) {
      const clientSeq = (state.clients.get(clientId)?.last ?? 0) + 1;
      const { sequencer, outcome } = submit(
        state,
        { clientId, clientSeq, base: state.seq, op },
        { id: clientId, name: clientId },
        1_800_000_000_000 + state.seq,
      );
      if (outcome.kind === "applied") {
        const snapshot = outcome.entry.seq % SNAPSHOT_EVERY === 0 ? sequencer.board : null;
        await store(boardId, { kind: "applied", entry: outcome.entry, snapshot });
      } else if (outcome.kind === "rejected") {
        await store(boardId, { kind: "rejected", clientId, clientSeq, code: outcome.code });
      } else {
        throw new Error(`unexpected ${outcome.kind}`);
      }
      state = sequencer;
    }
    return state;
  }

  async function restore(boardId: string, retain = RETAIN): Promise<Sequencer> {
    return restoreSequencer({ ...(await log.load(boardId, retain)), retain });
  }

  async function count(table: string, boardId: string): Promise<number> {
    const result = await db.pool.query<{ count: string }>(
      `select count(*) from ${table} where board_id = $1`,
      [boardId],
    );
    return Number(result.rows[0]?.count);
  }

  describe("migrations", () => {
    it("apply once", async () => {
      expect(db.migrated).toEqual(["0001-boards-and-log.sql", "0002-board-lock.sql"]);
      expect(await migrate(db.pool)).toEqual([]);
    });
  });

  describe("boards", () => {
    it("are found as they were stored", async () => {
      const id = await newBoard();

      const found = await boards.find(id);

      expect(found?.title).toBe("Retro");
      expect(found?.createdAt).toBe(1_800_000_000_000);
      expect(Array.from(found?.editHash ?? [])).toEqual([1, 2, 3]);
      expect(Array.from(found?.viewHash ?? [])).toEqual([4, 5, 6]);
      expect(Array.from(found?.facilitatorHash ?? [])).toEqual([7, 8, 9]);
      expect(await boards.find("missing")).toBeNull();
    });

    it("are locked and unlocked (US-11 AC1)", async () => {
      const id = await newBoard();

      await boards.setLocked(id, true);
      expect((await boards.find(id))?.locked).toBe(true);
      await boards.setLocked(id, false);
      expect((await boards.find(id))?.locked).toBe(false);
    });

    it("are deleted with their whole log, the one delete the log allows (US-11 AC2)", async () => {
      const id = await newBoard();
      const state = await play(id, [
        {
          clientId: "c1",
          op: { type: "note.create", id: "n1", x: 0, y: 0, text: "", color: "blue" },
        },
        { clientId: "c1", op: { type: "note.edit", id: "missing", text: "x" } },
      ]);
      expect(state.seq).toBe(1);

      await boards.delete(id);

      expect(await boards.find(id)).toBeNull();
      for (const table of ["operations", "board_clients", "rejections", "snapshots"]) {
        const left = await db.pool.query(`select 1 from ${table} where board_id = $1`, [id]);
        expect(left.rowCount, table).toBe(0);
      }
    });
  });

  describe("creations", () => {
    const creations = (): PostgresCreations => new PostgresCreations(db.pool);

    it("refuses an address over the limit, and forgets creations outside the window", async () => {
      const address = Uint8Array.of(1);
      const other = Uint8Array.of(2);

      expect(await creations().tryRecord(address, 100, 0, 2)).toBe(true);
      expect(await creations().tryRecord(address, 200, 0, 2)).toBe(true);
      expect(await creations().tryRecord(address, 300, 0, 2)).toBe(false);
      expect(await creations().tryRecord(other, 300, 0, 2)).toBe(true);
      // Once the window starts after the first creation, there is room again.
      expect(await creations().tryRecord(address, 400, 100, 2)).toBe(true);
      expect(await creations().tryRecord(address, 500, 100, 2)).toBe(false);
    });

    it("lets exactly the limit through when requests race", async () => {
      const address = Uint8Array.of(9, 9);

      const results = await Promise.all(
        Array.from({ length: 12 }, () => creations().tryRecord(address, 1_000, 0, 5)),
      );

      expect(results.filter(Boolean)).toHaveLength(5);
    });
  });

  describe("operation log", () => {
    it("restores exactly the board, order and client records that were written", async () => {
      const boardId = await newBoard();
      const state = await play(boardId, [
        { clientId: "ana", op: create("a") },
        { clientId: "ben", op: create("b") },
        { clientId: "ben", op: create("a") }, // note-exists: refused
        { clientId: "ana", op: move("b", 300) },
        { clientId: "cy", op: move("gone", 1) }, // note-gone: refused
        { clientId: "ana", op: { type: "vote.add", id: "b" } },
        { clientId: "ben", op: { type: "note.edit", id: "a", text: "edited" } },
        { clientId: "cy", op: { type: "note.delete", id: "a" } },
        { clientId: "ana", op: create("a") }, // deleted ids stay deleted: refused
      ]);

      const restored = await restore(boardId);

      expect(restored.seq).toBe(state.seq);
      expect(toSnapshot(restored.board)).toEqual(toSnapshot(state.board));
      expect(restored.log).toEqual(state.log);
      expect(restored.clients).toEqual(state.clients);
      expect(restored.clients.get("ben")?.rejected.get(2)).toBe("note-exists");
    });

    it("starts from the latest snapshot, keeps three, and still serves the retained log", async () => {
      const boardId = await newBoard();
      const moves = [
        ...Array.from({ length: 10 }, (_, i) => ({ clientId: "ana", op: create(`n${String(i)}`) })),
        ...Array.from({ length: 440 }, (_, i) => ({
          clientId: i % 2 === 0 ? "ben" : "cy",
          op: move(`n${String(i % 10)}`, i),
        })),
      ];
      const state = await play(boardId, moves);

      const short = await log.load(boardId, 10);
      const long = await log.load(boardId, 120);
      const restored = await restore(boardId);

      expect(state.seq).toBe(450);
      expect(short.boardSeq).toBe(400);
      expect(short.entries.map((entry) => entry.seq)).toEqual(
        Array.from({ length: 50 }, (_, i) => 401 + i),
      );
      expect(long.entries[0]?.seq).toBe(331);
      expect(await count("snapshots", boardId)).toBe(3);
      expect(toSnapshot(restored.board)).toEqual(toSnapshot(state.board));
    });

    it("refuses to move a client forward by more than one, and writes nothing then", async () => {
      const boardId = await newBoard();
      const state = await play(boardId, [{ clientId: "ana", op: create("a") }]);
      const { outcome } = submit(
        state,
        { clientId: "ana", clientSeq: 2, base: 1, op: create("b") },
        { id: "ana", name: "ana" },
        1,
      );
      if (outcome.kind !== "applied") {
        throw new Error("expected the operation to apply");
      }

      const skipped = { ...outcome.entry, clientSeq: 3 };
      const stranger = { ...outcome.entry, clientId: "new", clientSeq: 2 };

      await expect(
        store(boardId, { kind: "applied", entry: skipped, snapshot: null }),
      ).rejects.toThrow(/not at 2/);
      await expect(
        store(boardId, { kind: "applied", entry: stranger, snapshot: null }),
      ).rejects.toThrow(/not at 1/);
      await expect(
        store(boardId, { kind: "rejected", clientId: "ana", clientSeq: 1, code: "note-gone" }),
      ).rejects.toThrow(/not at 0/);
      expect(await count("operations", boardId)).toBe(1);
      expect(await count("rejections", boardId)).toBe(0);
    });

    it("refuses a hole in a board's order", async () => {
      const boardId = await newBoard();
      await play(boardId, [{ clientId: "ana", op: create("a") }]);

      await expect(
        db.pool.query(
          `insert into operations (board_id, seq, client_id, client_seq, base, author_id, author_name, at, op)
           values ($1, 3, 'ben', 1, 0, 'ben', 'ben', 0, '{}')`,
          [boardId],
        ),
      ).rejects.toThrow(/does not follow 1/);
    });

    it("is append-only: no update, delete or truncate, except when the board goes", async () => {
      const boardId = await newBoard();
      await play(boardId, [
        { clientId: "ana", op: create("a") },
        { clientId: "ana", op: move("a", 50) },
      ]);

      await expect(
        db.pool.query("update operations set at = 0 where board_id = $1", [boardId]),
      ).rejects.toThrow(/append-only/);
      await expect(
        db.pool.query("delete from operations where board_id = $1", [boardId]),
      ).rejects.toThrow(/append-only/);
      await expect(db.pool.query("truncate operations cascade")).rejects.toThrow(/append-only/);
      expect(await count("operations", boardId)).toBe(2);

      await db.pool.query("delete from boards where id = $1", [boardId]);

      expect(await count("operations", boardId)).toBe(0);
      expect(await count("board_clients", boardId)).toBe(0);
    });
  });
});
