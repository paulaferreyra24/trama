# ADR-0001: Use TypeScript end to end, with one board package shared by server and browser

- **Status:** accepted
- **Date:** 2026-12-03

## Context

Trama's central promise is that every browser ends with the same board as the server
(vision, goal 1). With optimistic updates (ADR-0002) a browser applies its own changes
before the server confirms them, then replays them on top of the server's order. That only
converges if the browser and the server apply a change in exactly the same way. Two
implementations of the same rules — one per language — would drift, and every drift is a
board that silently differs.

The service is mostly I/O: many long-lived WebSocket connections, small messages, fan-out
to everyone on a board. It needs PostgreSQL, and later a way to talk between instances.

## Decision

- **TypeScript everywhere**, in one repository with npm workspaces:
  - `packages/board` — the board model and its rules. No dependencies, no I/O, no Node or
    browser APIs. The server and the web app import the same code.
  - `packages/protocol` — the messages exchanged over the WebSocket, with their runtime
    schemas (zod), shared by both ends.
  - `apps/server` — Node.js 24, Fastify for HTTP, `@fastify/websocket` (on `ws`) for the
    realtime channel, PostgreSQL through `pg` with plain SQL.
  - `apps/web` — React 19 built with Vite.
- **No build step for the server.** Node 24 runs TypeScript by stripping types, so the source
  uses only erasable syntax (`erasableSyntaxOnly`) and imports with `.ts` extensions. `tsc`
  only type-checks.
- **Tests:** Vitest everywhere; Testcontainers for a real PostgreSQL in integration tests;
  Playwright with several browser contexts for end-to-end tests.
- **Layer rules** are checked by dependency-cruiser on every run of `npm run check`.

## Alternatives considered

| Option                                              | Why not                                                                                                                                                     |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Java + Spring WebSocket, TypeScript client          | The board rules would exist twice. Java is already shown in another project.                                                                                |
| Go server, TypeScript client                        | Same duplication; excellent for many connections, but the shared model matters more here.                                                                   |
| Elixir + Phoenix Channels                           | Built for exactly this, but the rules would still be duplicated in the browser.                                                                             |
| Socket.IO instead of plain WebSockets               | Its own framing, rooms and acknowledgements hide the protocol this project exists to show; fallbacks to long-polling are not needed by any current browser. |
| A CRDT library (Yjs, Automerge) for the board       | Covered in ADR-0002.                                                                                                                                        |
| A build step with `tsc` or a bundler for the server | Extra output to keep in sync with the source; type stripping makes it unnecessary for a service with no decorators or enums.                                |

## Consequences

- One definition of "apply this change" runs in both places, so a test of the model is a
  test of both ends.
- TypeScript features that need code generation (`enum`, `namespace`, parameter properties)
  are not available; unions of string literals and plain objects replace them.
- The type checker stays on TypeScript 6 until typescript-eslint supports 7.
- Node's single thread is fine for I/O-heavy fan-out; CPU-heavy work (big exports,
  snapshots) must stay small or move off the event loop.
