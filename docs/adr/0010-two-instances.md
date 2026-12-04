# ADR-0010: Run any board on any instance, ordered and announced through PostgreSQL

- **Status:** accepted
- **Date:** 2026-12-04

## Context

US-12 asks for a second server instance behind the same address: two people connected to
different instances see each other's changes within half a second, and when one instance
stops its clients move to the other without losing or doubling a change. The vision keeps
the system to one Node.js service and one PostgreSQL database (goal 5).

Until now a board's room (ADR-0005) assumed it was the only writer: it decided each
operation from memory, then wrote it. The database already refuses two operations at the
same position or a client jumping a number, but two rooms on two instances would keep
tripping over that, and neither would hear about the other's changes, presence, locks or
deletes (ADR-0007, ADR-0009).

## Decision

- **Any instance may hold a room for any board.** A load balancer sends each connection to
  any instance; nothing is sticky. Clients do not change.
- **PostgreSQL orders the writes of a board.** Every write runs in one transaction that
  first takes the board's advisory lock, then reads what other instances wrote since the
  room last looked — new operations, whether the board is locked or still exists, and the
  record of the client whose operation this is — and only then lets the room decide, with
  the pure sequencer, on an up-to-date board. The outcome is stored before the lock is
  released. Locking and deleting take the same lock. So an instance never decides on a
  stale board, and the order is the database's, as before.
- **Announced in the same transaction.** A stored operation, a lock and a delete each send
  `NOTIFY trama` before commit, so other instances hear of it exactly when it becomes
  true. An instance that hears of operation `n` for a room it holds reads the operations it
  is missing and broadcasts them to its own connections, each once.
- **Presence goes over the same channel, never stored.** Changes are forwarded as they
  happen. Every 2 seconds each instance also sends the people it holds on each live board;
  people an instance has not confirmed for 5 seconds are dropped with `left`, so a crashed
  instance does not leave ghosts. The 50-person limit counts everyone on every instance.
- **A stopped instance is just a dropped connection.** Its clients reconnect through the
  balancer to another instance, which loads the board from PostgreSQL and recognises every
  resend (ADR-0004).
- **A small TCP balancer** in `scripts/balancer.ts` sends each new connection to the next
  instance that accepts it. It is for development and tests; production uses the platform's
  load balancer.

## Alternatives considered

| Option                                          | Why not                                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Sticky routing: one instance per board          | Needs the board in the URL and a balancer that hashes it; AC1 has people on different instances.              |
| One owner per board, others forward to it       | Needs instance-to-instance connections or a request/reply protocol over NOTIFY, plus handing ownership over.  |
| Redis pub/sub or a message broker               | A second service to run and keep consistent; PostgreSQL already has LISTEN/NOTIFY and holds the truth.        |
| Decide in memory, retry when the write collides | Works, but every collision closes connections with `unavailable`; taking the lock first costs one small read. |

## Consequences

- Each write reads a little more than before: operations after the room's position
  (usually none), one client row and the board's lock flag.
- Writes to one board are serialized across instances by its lock; different boards never
  wait for each other.
- NOTIFY messages are limited to 8000 bytes, so presence lists are sent in chunks.
- A notice lost while an instance's listening connection is down is caught up by the next
  one for that board, or when someone writes there.
