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

| Guarantee (vision)       | Where                                                                                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Everyone converges       | `apply` in `packages/board` is deterministic; the server's sequence is the only order; clients rebase pending operations on top of it                                 |
| No lost or doubled edits | `clientId` + `clientSeq` on every operation; the server acknowledges a repeat with its original sequence number; clients resend pending operations after reconnecting |
| Feels instant            | Pending operations are applied locally before the server answers                                                                                                      |
| History is kept          | Append-only op log; snapshots are a cache that can be rebuilt from it                                                                                                 |
| Scales out               | One sequencer per board, shared through PostgreSQL (M5)                                                                                                               |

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

## Sync protocol (sketch)

Messages are JSON over one WebSocket per tab, validated by `@trama/protocol` on both ends.
The message contents are fixed by `packages/board`; the framing and validation by M2.

```
client → server   join     { board, secret, participant, name, since }
server → client   welcome  { catch-up: operations after `since`, or a snapshot; role }
client → server   op       { clientId, clientSeq, base, op }
server → all      applied  { seq, clientId, clientSeq, base, author, at, op }
server → client   ack      { clientSeq }                     (a repeat of an applied operation)
server → client   rejected { clientSeq, code }               (refused, or a repeat of a refused one)
both              presence { cursor, editing }               (not stored, not sequenced; M4)
```

An `applied` message is also the acknowledgement for its author: a client recognises its
own operation by `clientId` and `clientSeq`. Any outcome for operation `n` settles every
waiting operation up to `n` (ADR-0004).
