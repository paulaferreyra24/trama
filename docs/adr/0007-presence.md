# ADR-0007: Send presence beside the operations, unsequenced and unstored

- **Status:** accepted
- **Date:** 2026-12-04

## Context

US-07 asks for who is on the board, their live cursors, and who is typing in which note,
and for people who lose their connection to disappear within 5 seconds. Cursors change many
times a second and are worthless a moment later; the operation log (ADR-0005) is for
changes that must survive and converge.

## Decision

- **Presence is not an operation.** A client sends `presence { cursor, editing }`; the room
  keeps the latest one per connection in memory and forwards it to everyone else as
  `presence { clientId, person, cursor, editing }`. It is never sequenced, acknowledged,
  stored or replayed: a lost presence message is simply replaced by the next one.
- **The welcome lists who is there,** and `left { clientId }` is sent when a connection
  ends. Presence is per connection, so a person with two tabs has two cursors and is listed
  once.
- **Liveness by silence, not by ping.** The client sends a presence message at least every
  1.5 seconds while connected; the server closes a connection it has not heard from for
  4 seconds, which sends `left`. So someone whose Wi-Fi dies disappears within about 5
  seconds (AC3), and the client also notices dead connections sooner. This replaces the
  30-second ping.
- **Cheap on the wire.** A cursor is sent at most every 100 ms and not while dragging (the
  note shows where the pointer is). With drags at 20 per second, a client stays under the
  server's 30 frames per second.
- **Colors come from the person's id,** hashed onto a fixed palette on each client, so
  everyone sees the same color for the same person without the server choosing.
- A view link may send its cursor, but never `editing`.

## Alternatives considered

| Option                           | Why not                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------- |
| Cursors as sequenced operations  | Fills the log with thousands of worthless entries and delays real changes behind them.        |
| A second WebSocket for presence  | Twice the connections and two things to reconnect, for data that fits in the same frames.     |
| WebSocket ping/pong for liveness | Browsers answer pings without the page knowing, and a 30 s ping misses AC3 by far.            |
| Server-assigned colors           | One more thing in the protocol; a hash gives the same answer everywhere with nothing to sync. |

## Consequences

- Presence costs memory per connection, not storage, and disappears with the room.
- With two instances (M5) presence must be forwarded between them like operations are.
- A cursor is shown where the person points on the 8000 × 6000 surface, whatever part of it
  each viewer has scrolled to.
