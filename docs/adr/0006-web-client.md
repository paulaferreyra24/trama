# ADR-0006: Keep the board session outside React and render notes as DOM elements

- **Status:** accepted
- **Date:** 2026-12-03

## Context

The web client has to show a board that changes many times a second — someone dragging a
note sends a stream of moves — while my own changes appear at once, waiting changes survive
a dropped connection, and the view always equals `view(replica)` from `packages/board`
(ADR-0002). The client also has to decide how often to send, when a connection is dead, and
how to come back.

## Decision

- **One `BoardSession` per open board, in `web/src/sync`, with no React.** It owns the
  WebSocket, the replica and reconnection, and publishes an immutable state (status, role,
  title, the board as shown, how many changes wait, notices). React reads it with
  `useSyncExternalStore`. The session is tested with a fake socket and fake timers.
- **The board shown is always `view(replica)`.** Components never change notes themselves
  (R6); they call `session.do(op)`, which runs the same `check` the server runs and shows the
  change at once. The only local state in components is a gesture in progress: a note being
  dragged, or text being typed.
- **Send what a person decides, not every keystroke or pixel.** A drag sends a move at most
  every 50 ms while it lasts and always the final position, so others see it move (US-04
  AC1) and a long drag stays far below the server's limit of 30 frames per second. Text is
  sent when editing ends (blur or Ctrl+Enter), since a note's text is replaced as a whole.
- **Reconnect on its own.** A connection that closes without a fatal error, or stays silent
  for 5 seconds while changes wait for an answer, is replaced after a backoff of 0.5 s
  doubling to 10 s, with jitter. Each new connection joins with the last confirmed sequence
  number and resends what waits (ADR-0004). `not-found`, `room-full` and other fatal errors
  stop the session and are shown.
- **Notes are DOM elements on a fixed-size surface.** The 8000 × 6000 board is a scrollable
  element with absolutely positioned notes; pointer events handle mouse and touch.
- **Two routes, no router library.** `/` creates a board; `/b/<id>#<secret>` opens one. The
  display name, a random participant id and the facilitator keys live in `localStorage`;
  waiting changes do not (vision non-goal), so closing the tab with changes waiting asks
  first (US-06 AC4).

## Alternatives considered

| Option                                  | Why not                                                                                                  |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Board state in React (context, reducer) | Ties the sync rules to rendering, and the rules could no longer be tested without a DOM (R4).            |
| A state library (Redux, Zustand)        | The replica already is the store; a second one would only copy it.                                       |
| `<canvas>` or SVG rendering             | Text editing, focus, accessibility and testing by role all come free with DOM; 500 notes is a small DOM. |
| Send every pointer move                 | Hits the server's rate limit within seconds and fills the waiting queue on a slow connection.            |
| Send text on every keystroke            | Many operations for one decision, and others would see half-typed words replace their own.               |
| Keep waiting changes in IndexedDB       | Survives closing the tab, but that is a non-goal for 1.0 and brings a second copy to keep consistent.    |

## Consequences

- Everything the user sees can be tested by driving `BoardSession` with frames, and the
  components stay thin.
- Others see a drag at 20 updates per second rather than every frame; smooth enough for
  grouping notes, and cursors (US-07) will travel through a separate, unsequenced channel.
- Two people typing in the same note at once still end with one text; the one replaced is
  told (US-05 AC2).
