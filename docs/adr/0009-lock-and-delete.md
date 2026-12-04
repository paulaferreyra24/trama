# ADR-0009: Lock and delete through the room, and record refusals while locked

- **Status:** accepted
- **Date:** 2026-12-04

## Context

US-11 lets the facilitator, who holds the facilitator key (ADR-0003), lock a board so it
stays as it was, unlock it, and delete it. Changes may be in flight when the lock lands, and
a client's operation numbers must stay contiguous (ADR-0004) or its later operations would
be ignored as out of order.

## Decision

- **HTTP for the facilitator, the room for everyone else.** `POST /api/boards/:id/lock
{ key, locked }` and `POST /api/boards/:id/delete { key }`. A wrong key gets the same 404
  as a missing board. Keys travel in the body, never in the URL.
- **Ordered with the operations.** Locking runs inside the board's room, one at a time with
  operations: the new state is written to `boards.locked`, then the room switches and tells
  everyone `locked { locked }`. An operation the room handles after that is refused; one
  handled before it was already applied. The welcome carries `locked` too.
- **Refusals while locked go through the sequencer.** `submit` takes an outside reason,
  `locked`, and records it like any refusal, so the client's numbers stay contiguous and a
  resend gets the same answer. Changes waiting in a browser when the lock lands are refused
  and dropped from its view, with one notice.
- **Delete closes the room.** The board row is deleted (the log goes with it by cascade, the
  only delete the append-only trigger allows), everyone connected gets the error `deleted`
  and is disconnected, and the links answer 404 from then on. A join racing the delete
  reloads the board inside the room and finds it gone.
- **The browser shows facilitator controls only where the key is,** that is, in the browser
  that created the board.

## Alternatives considered

| Option                                | Why not                                                                                                     |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Lock as a board operation in the log  | Mixes access control into the board model shared with clients, and anyone with the edit link could send it. |
| Reject while locked without recording | The client's next number after unlocking would be out of order and silently ignored.                        |
| Lock and delete over the WebSocket    | The facilitator may not be on the board; HTTP works from anywhere with the key.                             |
| Soft delete (a flag)                  | Keeps content the facilitator asked to remove; the vision promises deletion.                                |

## Consequences

- A lock is immediate for everyone on the board and survives restarts.
- Losing the facilitator key means the board cannot be locked or deleted (ADR-0003).
- With two instances (M5) the lock must reach the instance that owns the room.
