# Trama

A realtime board for retrospectives and brainstorms. Open a link, pick a name, and add,
move, edit and vote on sticky notes while everyone else's changes and cursors appear live.

> **Status:** M4 done — create a board, share its links, and work on notes live with others
> through dropped connections: see who is here and where they point, vote, undo and redo,
> export to Markdown, and lock or delete the board as its facilitator. Next: two server
> instances (M5). See the [roadmap](docs/roadmap.md).

## What it guarantees

- **Everyone ends with the same board.** One server orders every change; every browser
  applies changes with the same code and rebases its own pending changes on top of that
  order ([ADR-0002](docs/adr/0002-sync-model.md)).
- **No lost or doubled edits.** Changes made while offline are sent when the connection
  returns and applied exactly once, even if the first attempt reached the server
  ([ADR-0004](docs/adr/0004-exactly-once-operations.md)).
- **Survives bad networks, tested on the wire.** End-to-end tests run several browsers on
  one board and cut connections or drop the server's answers mid-change; every change still
  arrives exactly once, and the page says what is waiting
  ([ADR-0006](docs/adr/0006-web-client.md)).
- **Tested by trying to break it.** A seeded simulation runs a dozen people making thousands
  of changes over connections that drop, deliver late and repeat themselves, and checks that
  every copy of the board ends equal to the server's and no change was applied twice. Bugs
  injected on purpose — forgetting repeats, skipping a confirmation, a random number in
  `apply` — each make it fail.
- **Nothing seen is ever lost.** Every change is committed to an append-only log in
  PostgreSQL before anyone is told about it; triggers refuse edits, deletions and holes in
  the log ([ADR-0005](docs/adr/0005-storage-and-live-rooms.md)).
- **No accounts needed.** A board is shared with an edit link and a view link whose secrets
  are stored only as hashes ([ADR-0003](docs/adr/0003-access-by-link.md)).

## Architecture

TypeScript end to end in npm workspaces: a pure `board` package with the rules, shared by a
Node.js server (Fastify, WebSockets, PostgreSQL) and a React web app
([ADR-0001](docs/adr/0001-stack.md)). Layer rules are checked by dependency-cruiser. Details
in [docs/architecture.md](docs/architecture.md).

## Run it

Needs Node 24 and Docker.

```bash
npm ci
docker compose up -d        # PostgreSQL on :5435
npm run dev                 # server on :4000 and web app on http://localhost:5173
npm run check               # format, lint, types, dependency rules, unit tests, build
npm run test:integration    # adapters and the whole server against a real PostgreSQL
npm run test:e2e            # several browsers on one board (Playwright, needs Docker)
```

The server reads `PORT`, `HOST`, `DATABASE_URL` and `TRUST_PROXY` (set it to `true` behind a
reverse proxy) and applies its migrations at start.

## Docs

- [Vision](docs/vision.md) — problem, goals, scope and non-goals
- [User stories](docs/user-stories.md) — acceptance criteria for every feature
- [Architecture](docs/architecture.md) — layers, the sync protocol, where each guarantee lives
- [Decisions](docs/adr/) — ADRs for every hard-to-reverse choice
- [Repository rules](CLAUDE.md) — how work is done here
