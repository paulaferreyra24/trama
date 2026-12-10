# Trama

A realtime board for retrospectives and brainstorms. Open a link, pick a name, and add,
move, edit and vote on sticky notes while everyone else's changes and cursors appear live.

> **Status:** M5 done — create a board, share its links, and work on notes live with others
> through dropped connections: see who is here and where they point, vote, undo and redo,
> export to Markdown, and lock or delete the board as its facilitator. The server runs as
> several instances behind a load balancer, and an instance can crash mid-session without
> losing a change. Next: release 1.0. See the [roadmap](docs/roadmap.md).

## What it guarantees

- **Everyone ends with the same board.** Each board's changes get one order; every browser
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
- **More than one server, and none is special.** Any instance serves any board; PostgreSQL
  orders each board's changes and tells the other instances about them, so people on
  different instances see each other within half a second, and a crashed instance's
  clients move to another with nothing lost or doubled. Measured in a
  [load test](docs/load-test.md) ([ADR-0010](docs/adr/0010-two-instances.md)).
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
npm run test:e2e            # several browsers on two instances (Playwright, needs Docker)
npm run dev:two             # two server instances behind a balancer on :4000, and the web app
npm run test:load           # load test over two instances on the local database
```

The server reads `PORT`, `HOST`, `DATABASE_URL` and `TRUST_PROXY` (set it to `true` behind a
reverse proxy) and applies its migrations at start.

"Try a demo board" on the home page opens a new board with a sample retro on it (US-13).

## Container images

Build both from the repository root. `apps/server/Dockerfile` runs one server instance on
:4000 (it needs `DATABASE_URL`, and `TRUST_PROXY=true` behind a proxy); run two or more.
`apps/web/Dockerfile` serves the web app on :80 with Caddy and spreads `/api` and `/ws` over
the instances in `TRAMA_SERVERS` (default `trama-server-1:4000 trama-server-2:4000`),
skipping any that fails its health check — in production Caddy takes the place of
`scripts/balancer.ts`. The production setup lives in the separate `deploy` repository.

`render/Dockerfile` puts the web app and one server instance in a single container, for hosts
that run one container per service (Render's free plan): Caddy listens on `PORT` and the
server on 127.0.0.1:4000. It needs only `DATABASE_URL`; a Neon pooled address is turned into
the direct one, since LISTEN/NOTIFY does not go through PgBouncer.

## Docs

- [Vision](docs/vision.md) — problem, goals, scope and non-goals
- [User stories](docs/user-stories.md) — acceptance criteria for every feature
- [Architecture](docs/architecture.md) — layers, the sync protocol, where each guarantee lives
- [Load test](docs/load-test.md) — latency between two instances, and where one board tops out
- [Decisions](docs/adr/) — ADRs for every hard-to-reverse choice
- [Repository rules](CLAUDE.md) — how work is done here
