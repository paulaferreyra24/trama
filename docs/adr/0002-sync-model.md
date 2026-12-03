# ADR-0002: Order every change on the server and rebase optimistic changes on the client

- **Status:** accepted
- **Date:** 2026-12-03

## Context

Several people change the same board at the same time, over connections that are slow,
reorder nothing within one WebSocket but lose everything in flight when they drop, and
reconnect to the server at arbitrary moments. We need:

- every client to end with the same board (convergence);
- my own changes to show at once, without waiting for a round trip;
- a change sent twice — once before a drop, once after — to count once;
- rules that can be stated and tested: "who wins when two people move the same note?"

The board is structured data — notes with a position, a text, a color, votes — not one
long text document.

## Decision

**A central sequencer with client-side rebase.**

1. **Operations, not states.** Every change is an operation describing intent:
   `note.create`, `note.move`, `note.edit`, `note.recolor`, `note.delete`, `vote.add`,
   `vote.remove` (more may follow). A pure function in `packages/board` applies an
   operation to a board and returns a new board: `apply(board, op) → board`. It is
   deterministic and total — an operation that no longer makes sense (editing a deleted
   note) leaves the board unchanged instead of failing.
2. **The server decides the order.** Each board has one sequence. The server validates an
   operation (access, limits, shape), gives it the next sequence number, stores it, and
   broadcasts it to everyone on the board, including its author.
3. **Clients keep two things:** the _confirmed_ board (every operation from the server, in
   sequence order) and a queue of their own _pending_ operations. What the user sees is
   `pending.reduce(apply, confirmed)`. When an operation arrives from the server it is
   applied to the confirmed board; if it is the client's own, it is removed from the head
   of the queue. Pending operations are re-applied on top — that is the rebase.
4. **Exactly once.** Each tab has a random `clientId` and numbers its operations
   (`clientSeq`). The server remembers, per board and client, the highest `clientSeq` it
   has applied. A resent operation at or below it is acknowledged again with its original
   sequence number and not applied twice.
5. **Resume, don't reload.** A reconnecting client sends the last sequence number it
   confirmed; the server sends only what came after (or a snapshot if that is too old), and
   the client resends its pending queue.
6. **Conflict rules**, all following from "the server's order wins":
   - Position, text and color are last-writer-wins per field, by sequence number.
   - Delete wins over any later change to the note; changes to a deleted note are no-ops.
   - Votes are a set of participant ids per note, so adding the same vote twice is one vote,
     and concurrent votes from different people never overwrite each other.
   - A note's text is replaced as a whole; the client that lost a concurrent edit is told
     (US-05 AC2).

## Alternatives considered

| Option                             | Why not                                                                                                                                                                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CRDT library (Yjs, Automerge)      | Converges without a server, which we do not need, and makes validation and access control harder because any peer's update is valid by construction. It would also hide the part of the system this project exists to show. Worth revisiting if character-level text merging becomes a goal. |
| Operational transformation         | Designed for concurrent text editing; transforming every pair of operation types for structured data is a lot of code for little benefit when the server already orders everything.                                                                                                          |
| Send whole states, last write wins | Simple, but a slow client overwrites everyone's newer changes to unrelated notes.                                                                                                                                                                                                            |
| Lock a note while someone edits it | Feels sluggish, and a client that drops while holding a lock blocks others until a timeout. Presence (US-07 AC4) gives the same warning without blocking.                                                                                                                                    |
| Peer-to-peer (WebRTC)              | No single order, no place to validate or store, and NAT traversal problems.                                                                                                                                                                                                                  |

## Consequences

- The rules are pure functions and can be tested by simulation: many simulated clients, a
  network that delays, duplicates and drops messages, and a check that everyone ends equal
  to the server.
- The server is on the path of every change; scaling out (M5) needs one sequencer per board,
  not per instance.
- Concurrent edits of one note's text lose one side. That is acceptable for short sticky
  notes and is stated in the vision's non-goals.
- Operations must be small and self-contained, and `apply` must never read the clock or
  random numbers: ids and times are chosen by whoever creates the operation.
