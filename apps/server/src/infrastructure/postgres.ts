import {
  type BoardSnapshot,
  type ClientId,
  type ClientRecord,
  LIMITS,
  type Operation,
  type RejectionCode,
  type Sequenced,
  emptyBoard,
  fromSnapshot,
  toSnapshot,
} from "@trama/board";
import type {
  Announcement,
  Boards,
  Creations,
  Missed,
  OperationLog,
  Outcome,
  StoredBoard,
  StoredRoom,
} from "../application/ports.ts";
import { type Client, type Pool, transaction } from "./database.ts";

/** Snapshots kept per board; older ones are only a cache and can be rebuilt (ADR-0005). */
const SNAPSHOTS_KEPT = 3;

/** The NOTIFY channel instances talk on (ADR-0010). */
export const CHANNEL = "trama";

/** Advisory-lock class for "writing to a board", apart from other advisory locks. */
const BOARD_LOCK = 1;

/**
 * Takes the board's write lock until the transaction ends. Every write, lock and delete of
 * a board takes it first, so all instances write a board one at a time (ADR-0010).
 */
async function lockBoard(client: Client, boardId: string): Promise<void> {
  await client.query("select pg_advisory_xact_lock($1, hashtext($2))", [BOARD_LOCK, boardId]);
}

/** Sent when the transaction commits, never if it rolls back. */
async function announce(client: Client, announcement: Announcement): Promise<void> {
  await client.query("select pg_notify($1, $2)", [CHANNEL, JSON.stringify(announcement)]);
}

interface BoardRow {
  id: string;
  title: string;
  edit_hash: Buffer;
  view_hash: Buffer;
  facilitator_hash: Buffer;
  created_at: string;
  locked: boolean;
}

export class PostgresBoards implements Boards {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async create(board: StoredBoard): Promise<void> {
    await this.#pool.query(
      `insert into boards (id, title, edit_hash, view_hash, facilitator_hash, created_at, locked)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        board.id,
        board.title,
        board.editHash,
        board.viewHash,
        board.facilitatorHash,
        board.createdAt,
        board.locked,
      ],
    );
  }

  setLocked(id: string, locked: boolean): Promise<void> {
    return transaction(this.#pool, async (client) => {
      await lockBoard(client, id);
      const updated = await client.query("update boards set locked = $2 where id = $1", [
        id,
        locked,
      ]);
      if (updated.rowCount === 1) {
        await announce(client, { type: "locked", board: id, locked });
      }
    });
  }

  delete(id: string): Promise<void> {
    return transaction(this.#pool, async (client) => {
      await lockBoard(client, id);
      // Cascades to the log, the clients, the refusals and the snapshots (0001 migration).
      const deleted = await client.query("delete from boards where id = $1", [id]);
      if (deleted.rowCount === 1) {
        await announce(client, { type: "deleted", board: id });
      }
    });
  }

  async find(id: string): Promise<StoredBoard | null> {
    const result = await this.#pool.query<BoardRow>("select * from boards where id = $1", [id]);
    const row = result.rows[0];
    return row === undefined
      ? null
      : {
          id: row.id,
          title: row.title,
          editHash: row.edit_hash,
          viewHash: row.view_hash,
          facilitatorHash: row.facilitator_hash,
          createdAt: Number(row.created_at),
          locked: row.locked,
        };
  }
}

export class PostgresCreations implements Creations {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  tryRecord(address: Uint8Array, at: number, since: number, limit: number): Promise<boolean> {
    return transaction(this.#pool, async (client) => {
      // One creation at a time per address, so two requests cannot both fit under the limit.
      await client.query("select pg_advisory_xact_lock(hashtextextended(encode($1, 'hex'), 0))", [
        address,
      ]);
      await client.query("delete from board_creations where address = $1 and at <= $2", [
        address,
        since,
      ]);
      const recent = await client.query<{ count: string }>(
        "select count(*) from board_creations where address = $1",
        [address],
      );
      if (Number(recent.rows[0]?.count ?? 0) >= limit) {
        return false;
      }
      await client.query("insert into board_creations (address, at) values ($1, $2)", [
        address,
        at,
      ]);
      return true;
    });
  }
}

interface OperationRow {
  seq: string;
  client_id: string;
  client_seq: string;
  base: string;
  author_id: string;
  author_name: string;
  at: string;
  op: Operation;
}

function toEntry(row: OperationRow): Sequenced {
  return {
    seq: Number(row.seq),
    clientId: row.client_id,
    clientSeq: Number(row.client_seq),
    base: Number(row.base),
    change: { op: row.op, by: { id: row.author_id, name: row.author_name }, at: Number(row.at) },
  };
}

export class PostgresOperationLog implements OperationLog {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  load(boardId: string, retain: number): Promise<StoredRoom> {
    return transaction(
      this.#pool,
      async (client) => {
        const snapshot = await client.query<{ seq: string; board: BoardSnapshot }>(
          "select seq, board from snapshots where board_id = $1 order by seq desc limit 1",
          [boardId],
        );
        const latest = snapshot.rows[0];
        const boardSeq = latest === undefined ? 0 : Number(latest.seq);
        const last = await client.query<{ seq: string }>(
          "select coalesce(max(seq), 0) as seq from operations where board_id = $1",
          [boardId],
        );
        const from = Math.min(boardSeq, Number(last.rows[0]?.seq ?? 0) - retain);
        const operations = await client.query<OperationRow>(
          "select * from operations where board_id = $1 and seq > $2 order by seq",
          [boardId, from],
        );
        return {
          board: latest === undefined ? emptyBoard() : fromSnapshot(latest.board),
          boardSeq,
          entries: operations.rows.map(toEntry),
          clients: await this.#clients(client, boardId),
        };
      },
      { isolation: "repeatable read", readOnly: true },
    );
  }

  async since(boardId: string, seq: number): Promise<readonly Sequenced[]> {
    const operations = await this.#pool.query<OperationRow>(
      "select * from operations where board_id = $1 and seq > $2 order by seq",
      [boardId, seq],
    );
    return operations.rows.map(toEntry);
  }

  async #clients(client: Client, boardId: string): Promise<Map<ClientId, ClientRecord>> {
    const clients = await client.query<{ client_id: string; last_client_seq: string }>(
      "select client_id, last_client_seq from board_clients where board_id = $1",
      [boardId],
    );
    const rejections = await client.query<{
      client_id: string;
      client_seq: string;
      code: RejectionCode;
    }>("select client_id, client_seq, code from rejections where board_id = $1", [boardId]);
    const refused = new Map<ClientId, Map<number, RejectionCode>>();
    for (const row of rejections.rows) {
      const codes = refused.get(row.client_id) ?? new Map<number, RejectionCode>();
      codes.set(Number(row.client_seq), row.code);
      refused.set(row.client_id, codes);
    }
    return new Map(
      clients.rows.map((row) => [
        row.client_id,
        { last: Number(row.last_client_seq), rejected: refused.get(row.client_id) ?? new Map() },
      ]),
    );
  }

  write(
    boardId: string,
    after: { readonly seq: number; readonly clientId: ClientId },
    decide: (missed: Missed) => Outcome | null,
  ): Promise<boolean> {
    return transaction(this.#pool, async (client) => {
      await lockBoard(client, boardId);
      const board = await client.query<{ locked: boolean }>(
        "select locked from boards where id = $1",
        [boardId],
      );
      const row = board.rows[0];
      if (row === undefined) {
        return false;
      }
      const operations = await client.query<OperationRow>(
        "select * from operations where board_id = $1 and seq > $2 order by seq",
        [boardId, after.seq],
      );
      const outcome = decide({
        entries: operations.rows.map(toEntry),
        client: await this.#client(client, boardId, after.clientId),
        locked: row.locked,
      });
      if (outcome !== null) {
        await this.#store(client, boardId, outcome);
      }
      return true;
    });
  }

  /** One client's stored record, or null if it never sent anything to this board. */
  async #client(client: Client, boardId: string, clientId: ClientId): Promise<ClientRecord | null> {
    const record = await client.query<{ last_client_seq: string }>(
      "select last_client_seq from board_clients where board_id = $1 and client_id = $2",
      [boardId, clientId],
    );
    const row = record.rows[0];
    if (row === undefined) {
      return null;
    }
    const rejections = await client.query<{ client_seq: string; code: RejectionCode }>(
      "select client_seq, code from rejections where board_id = $1 and client_id = $2",
      [boardId, clientId],
    );
    return {
      last: Number(row.last_client_seq),
      rejected: new Map(rejections.rows.map((r) => [Number(r.client_seq), r.code])),
    };
  }

  async #store(client: Client, boardId: string, outcome: Outcome): Promise<void> {
    if (outcome.kind === "applied") {
      const { entry, snapshot } = outcome;
      await client.query(
        `insert into operations (board_id, seq, client_id, client_seq, base, author_id, author_name, at, op)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          boardId,
          entry.seq,
          entry.clientId,
          entry.clientSeq,
          entry.base,
          entry.change.by.id,
          entry.change.by.name,
          entry.change.at,
          JSON.stringify(entry.change.op),
        ],
      );
      await advance(client, boardId, entry.clientId, entry.clientSeq);
      if (snapshot !== null) {
        await client.query("insert into snapshots (board_id, seq, board) values ($1, $2, $3)", [
          boardId,
          entry.seq,
          JSON.stringify(toSnapshot(snapshot)),
        ]);
        await client.query(
          `delete from snapshots where board_id = $1 and seq not in
               (select seq from snapshots where board_id = $1 order by seq desc limit $2)`,
          [boardId, SNAPSHOTS_KEPT],
        );
      }
      await announce(client, { type: "applied", board: boardId, seq: entry.seq });
      return;
    }
    await advance(client, boardId, outcome.clientId, outcome.clientSeq);
    await client.query(
      "insert into rejections (board_id, client_id, client_seq, code) values ($1, $2, $3, $4)",
      [boardId, outcome.clientId, outcome.clientSeq, outcome.code],
    );
    await client.query(
      "delete from rejections where board_id = $1 and client_id = $2 and client_seq <= $3",
      [boardId, outcome.clientId, outcome.clientSeq - LIMITS.pendingChanges],
    );
  }
}

/**
 * Moves a client's position forward by exactly one (ADR-0004). Fails if storage does not
 * hold the position the sequencer expected, which means something else wrote to the board.
 */
async function advance(
  client: Client,
  boardId: string,
  clientId: ClientId,
  clientSeq: number,
): Promise<void> {
  // `xmax = 0` holds for a freshly inserted row, so a new client must start at 1.
  const result = await client.query<{ inserted: boolean }>(
    `insert into board_clients (board_id, client_id, last_client_seq) values ($1, $2, $3)
     on conflict (board_id, client_id) do update set last_client_seq = excluded.last_client_seq
     where board_clients.last_client_seq = excluded.last_client_seq - 1
     returning (xmax = 0) as inserted`,
    [boardId, clientId, clientSeq],
  );
  const row = result.rows[0];
  if (row === undefined || (row.inserted && clientSeq !== 1)) {
    throw new Error(`client ${clientId} on board ${boardId} is not at ${String(clientSeq - 1)}`);
  }
}
