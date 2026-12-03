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

## Sync protocol (sketch)

Messages are JSON over one WebSocket per tab, validated by `@trama/protocol` on both ends.
The details are fixed in M2.

```
client → server   join     { board, secret, participant, name, since }
server → client   welcome  { board snapshot or operations after `since`, seq, role }
client → server   op       { clientId, clientSeq, op }
server → all      applied  { seq, clientId, clientSeq, author, op }
server → client   rejected { clientSeq, code }               (validation failed: limits, locked, read-only)
both              presence { cursor, editing }               (not stored, not sequenced; M4)
```

An `applied` message is also the acknowledgement for its author: a client recognises its
own operation by `clientId` and `clientSeq`.
