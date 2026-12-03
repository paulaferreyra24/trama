# Architecture

## Overview

```
  browser                                   server                                 storage
 ┌──────────────────────────┐   WebSocket  ┌─────────────────────────────────┐   SQL  ┌────────────┐
 │ React UI                 │◀────────────▶│ api: HTTP routes, WS protocol   │       │            │
 │   │                      │   (JSON)     │   │                              │       │ PostgreSQL │
 │ sync engine              │              │ application: use cases, ports   │──────▶│ op log,    │
 │   confirmed + pending    │              │   │                              │       │ snapshots  │
 │   │                      │              │ infrastructure: pg adapters     │       │            │
 │ @trama/board (apply)     │              │ @trama/board (apply, validate)  │       └────────────┘
 └──────────────────────────┘              └─────────────────────────────────┘
               └──────────── same package: @trama/protocol, @trama/board ────────────┘
```

One Node.js service and one PostgreSQL database. The board rules live in one package that
both ends import (ADR-0001); the server orders every change and the browser rebases its own
pending changes on top (ADR-0002).

```
packages/
├── board/       # domain: board, notes, operations, apply, limits — no dependencies, no I/O
└── protocol/    # WebSocket messages and their zod schemas, shared by server and web
apps/
├── server/src/
│   ├── application/     # use cases + ports.ts (interfaces the use cases need)
│   ├── infrastructure/  # adapters: PostgreSQL op log and snapshots, clock, random ids
│   └── api/             # Fastify app, HTTP routes, WebSocket protocol (composition root)
└── web/src/
    ├── sync/            # sync engine: connection, pending queue, rebase — no React
    └── ui/              # React components
```

| Part                    | Holds                                  | May depend on                      |
| ----------------------- | -------------------------------------- | ---------------------------------- |
| `packages/board`        | Board model and rules. Pure functions. | Nothing                            |
| `packages/protocol`     | Message types and runtime schemas.     | `board`, `zod`                     |
| `server/application`    | Use cases and the ports they need.     | `board`, `protocol`                |
| `server/infrastructure` | Port implementations.                  | `application`, `board`, `pg`, Node |
| `server/api`            | HTTP and WebSocket adapters, wiring.   | everything in the server, Fastify  |
| `web/sync`              | Connection, queue, rebase.             | `board`, `protocol`, browser APIs  |
| `web/ui`                | Components.                            | `web/sync`, `board`, React         |

These rules are enforced by dependency-cruiser (`.dependency-cruiser.cjs`) as part of
`npm run check`.

## Where each guarantee lives

| Guarantee (vision)       | Where                                                                                                                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Everyone converges       | `apply` in `packages/board` is deterministic; the server's sequence is the only order; clients rebase pending operations on top of it                                                                     |
| No lost or doubled edits | `clientId` + `clientSeq` on every operation; the server answers a repeat with `ack` or its original refusal, and storage refuses to apply one twice; clients resend pending operations after reconnecting |
| Feels instant            | Pending operations are applied locally before the server answers                                                                                                                                          |
| History is kept          | Append-only op log; snapshots are a cache that can be rebuilt from it                                                                                                                                     |
| Scales out               | One sequencer per board, shared through PostgreSQL (M5)                                                                                                                                                   |

## The board model

Everything that decides what a board looks like is in `packages/board`, as pure functions
over immutable values:

| File                      | Decides                                                                          |
| ------------------------- | -------------------------------------------------------------------------------- |
| `operations`              | `check` (is this change allowed on this board?) and `apply` (the board after it) |
| `sequencer`               | The server's side: order, repeats, refusals, catch-up or snapshot (ADR-0004)     |
| `replica`                 | A client's side: confirmed board, waiting operations, rebase, events for the UI  |
| `model`, `text`, `limits` | Notes, canonical snapshots, text rules and every limit                           |

`apply` is total: a change `check` refuses leaves the board unchanged. That is what lets a
client re-apply its waiting operations on top of whatever the server confirmed — a waiting
edit to a note someone just deleted simply does nothing. Deleted ids are kept, so no late
operation can bring a note back.

`convergence.test.ts` runs the sequencer and a dozen replicas over a simulated network and
checks that they agree at the end; see US-05 AC3 for what it covers.

## HTTP API

| Route                       | Body         | Answers                                                                               |
| --------------------------- | ------------ | ------------------------------------------------------------------------------------- |
| `POST /api/boards`          | `{ title }`  | `201 { id, title, editSecret, viewSecret, facilitatorKey }`, `400`, `429` (US-01 AC4) |
| `POST /api/boards/:id/open` | `{ secret }` | `200 { title, role }`, or `404` for a missing board and a wrong secret alike          |
| `GET /api/health`           | —            | `200 { status: "ok" }`                                                                |

Secrets are shown once and stored only as SHA-256 hashes, compared in constant time; a
link carries its secret in the URL fragment, which browsers never send (ADR-0003). The
creation limit counts a hash of the client address, never the address itself.

## Sync protocol

Messages are JSON over one WebSocket per tab (`/ws`), validated by `@trama/protocol` on both
ends. The contents come from `packages/board`; `@trama/protocol` adds framing and zod schemas
that bound every size.

```
client → server   join     { board, secret, participant, clientId, since }
server → client   welcome  { role, title, catchUp }       catchUp: operations after `since`, or a snapshot
client → server   op       { clientSeq, base, op }
server → all      applied  { entry: { seq, clientId, clientSeq, base, change } }
server → client   ack      { clientSeq }                  a repeat of an applied operation
server → client   rejected { clientSeq, code }            refused, or a repeat of a refused one
server → client   error    { code }                       then the socket closes with 4000 + index
both              presence { cursor, editing }            not stored, not sequenced (M4)
```

An `applied` message is also the acknowledgement for its author: a client recognises its
own operation by `clientId` and `clientSeq`. Any outcome for operation `n` settles every
waiting operation up to `n` (ADR-0004).

Errors end the connection. `unavailable` (storage failed) and `too-fast` are worth a
reconnect; the others are not:

| Code              | Close | When                                                                 |
| ----------------- | ----- | -------------------------------------------------------------------- |
| `invalid-message` | 4000  | Not JSON, not a known message, a binary frame, or over 64 KiB        |
| `not-joined`      | 4001  | An operation before `join`                                           |
| `already-joined`  | 4002  | A second `join` on the same connection                               |
| `not-found`       | 4003  | No such board, or the wrong secret — the same answer on purpose      |
| `invalid-name`    | 4004  | A display name outside 1–30 characters                               |
| `room-full`       | 4005  | 50 people already on the board (US-02 AC4)                           |
| `too-fast`        | 4006  | More than 30 frames per second on average (bursts of 60 are fine)    |
| `unavailable`     | 4007  | An outcome could not be stored; every connection on the board closes |

A connection that misses a ping for 30 seconds is closed. Frames from one connection are
handled one at a time, so an operation never overtakes the `join` before it.

## Live rooms and storage

`application/rooms.ts` keeps one room per live board (ADR-0005): its sequencer and the
people on it. Joins, operations and leaves on a room run one at a time. For every operation
the room asks the pure sequencer for the outcome, writes it to PostgreSQL, and only after the
commit updates memory and broadcasts. If a write fails, everyone on the board is closed with
`unavailable` and the room is dropped; the next join reloads it from the database.

```
boards          id, title, edit/view/facilitator hashes, created_at
operations      (board_id, seq) primary key, client_id, client_seq, base, author, at, op (jsonb)
board_clients   last client_seq per client — every lower one was processed
rejections      refused client_seq and code, within the last 1000 per client
snapshots       board as JSON every 100 operations; the latest three are kept
board_creations address hash and time, for the hourly creation limit
```

The database holds the same guarantees as the sequencer, so a bug or a second process cannot
break them silently:

- `operations` is append-only: a trigger refuses `UPDATE`, `TRUNCATE` and `DELETE`, except a
  delete that cascades from deleting the board.
- A second trigger refuses a sequence number that is not the next one, so the log has no holes.
- Storing an outcome moves the client's `last_client_seq` forward by exactly one, and a new
  client must start at 1; anything else rolls the transaction back.

Migrations are plain SQL files in `apps/server/migrations/`, applied in name order at start
under an advisory lock. Integration tests (`*.it.test.ts`, `npm run test:integration`) run
the adapters and the whole server over real sockets against PostgreSQL in Docker
(Testcontainers), including three clients converging while one keeps dropping.

## Web client

The browser side follows ADR-0006. `web/src/sync` is plain TypeScript; `web/src/ui` is React.

| File               | Holds                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `sync/session.ts`  | `BoardSession`: the socket, the replica, reconnecting with backoff, and an immutable state |
| `sync/drag.ts`     | Sends a drag at most every 50 ms, and always its final position                            |
| `sync/links.ts`    | `/b/<id>#<secret>` and the WebSocket address                                               |
| `sync/identity.ts` | Name, participant id and facilitator keys in `localStorage`                                |
| `sync/api.ts`      | `POST /api/boards` and `/api/boards/:id/open`                                              |
| `ui/*`             | Pages and components; they read `session.state` with `useSyncExternalStore`                |

Components never change notes: they call `session.do(op)` and render `state.board`, which
is always `view(replica)`. The only state they keep is a gesture in progress — the position
of a note being dragged, the text being typed. A connection that closes, or leaves changes
unanswered for 5 seconds, is replaced after 0.5 s doubling to 10 s; fatal errors
(`not-found`, `room-full`) end the session with a message instead.

Tests at three levels: `session.test.ts` drives sessions against an in-memory server built
on the real sequencer; component tests render the pages with that server; and the
Playwright suite in `e2e/` starts PostgreSQL, the server and Vite, then runs several browser
contexts on one board, cutting connections with `routeWebSocket`.
