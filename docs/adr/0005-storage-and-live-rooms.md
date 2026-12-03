# ADR-0005: Keep each live board in memory, and write every outcome to PostgreSQL before telling anyone

- **Status:** accepted
- **Date:** 2026-12-03

## Context

The sequencer from ADR-0002 and ADR-0004 is a pure value: a board, its sequence, a recent log
and what each client has sent. The server has to keep it somewhere while people are on the
board, survive restarts without losing or reordering anything, and keep the history (vision,
goal 4). Changes arrive one by one from many connections, and every client that saw a change
must still see it after the server restarts.

## Decision

- **A room per live board.** When the first person joins, the server loads the board into a
  room: the latest snapshot, the operations after it, and what every client has sent. When
  the last person leaves, the room is dropped. Within a room everything — joins, operations,
  leaves — runs one at a time, in arrival order.
- **Write first, then broadcast.** For each operation the room asks the pure sequencer what
  happens, writes the outcome to PostgreSQL in one transaction — the operation and the
  client's new position, or the refusal — and only after the commit updates its memory and
  tells anyone. A change nobody was told about can be lost in a crash; a change someone saw
  cannot.
- **If a write fails, start over.** The room closes every connection with `unavailable` and
  is dropped. Clients reconnect and resend; the next room loads from the database, which is
  the only truth, so a transaction that committed but looked failed is not applied twice
  (ADR-0004 recognises the repeat).
- **The log is append-only.** A trigger rejects `UPDATE` and `TRUNCATE` on `operations`, and
  `DELETE` except when it cascades from deleting the board (US-11). Every operation keeps its
  sequence number, author, time, base and the client that sent it.
- **Snapshots are a cache.** Every 100 operations the room stores the board as JSON with the
  same transaction as the operation. Loading starts from the latest snapshot; the three most
  recent are kept, and any of them can be rebuilt from the log.
- **One sequence per board in the database.** `(board_id, seq)` is the primary key and
  `(board_id, client_id, client_seq)` is unique, so even two server processes that both
  believed they owned a board could not write two different operations at the same position.

## Alternatives considered

| Option                                            | Why not                                                                                                                                 |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Load the board from the database for every change | A read of up to 500 notes for each move; the order still has to be decided one at a time per board.                                     |
| Broadcast first, write in the background          | Faster, but a crash loses changes that every client has already shown, and their boards then differ from the server's.                  |
| Store only the current board, no log              | Simple, but history is gone, a change cannot be traced to its author, and catching up always means a full snapshot.                     |
| Event store or Kafka for the log                  | One more system to run for a log that fits comfortably in one PostgreSQL table.                                                         |
| Redis for live state                              | Fast, but a second source of truth to keep consistent with PostgreSQL; the room's memory is enough while one process owns a board (M5). |

## Consequences

- Each change costs one small transaction before anyone sees it: a few milliseconds locally,
  well inside the half second of US-03 AC3.
- A room must be owned by exactly one process. That is trivially true with one instance; with
  two (M5) the board's traffic must reach the same process, or ownership must move safely.
- Memory grows with the number of live boards, not with all boards.
