# Trama

A realtime board for retrospectives and brainstorms. Open a link, pick a name, and add,
move, edit and vote on sticky notes while everyone else's changes and cursors appear live.

> **Status:** M0 done — rules, docs, decisions, workspace, layer rules and CI. Next: the board
> model and its convergence simulation (M1). See the [roadmap](docs/roadmap.md).

## What it guarantees

- **Everyone ends with the same board.** One server orders every change; every browser
  applies changes with the same code and rebases its own pending changes on top of that
  order ([ADR-0002](docs/adr/0002-sync-model.md)).
- **No lost or doubled edits.** Changes made while offline are sent when the connection
  returns and applied exactly once, even if the first attempt reached the server.
- **No accounts needed.** A board is shared with an edit link and a view link whose secrets
  are stored only as hashes ([ADR-0003](docs/adr/0003-access-by-link.md)).

## Architecture

TypeScript end to end in npm workspaces: a pure `board` package with the rules, shared by a
Node.js server (Fastify, WebSockets, PostgreSQL) and a React web app
([ADR-0001](docs/adr/0001-stack.md)). Layer rules are checked by dependency-cruiser. Details
in [docs/architecture.md](docs/architecture.md).

## Run it

Needs Node 24.

```bash
npm ci
npm run check      # format, lint, types, dependency rules, unit tests, build
npm run dev        # server on :4000 and web app on http://localhost:5173
```

## Docs

- [Vision](docs/vision.md) — problem, goals, scope and non-goals
- [User stories](docs/user-stories.md) — acceptance criteria for every feature
- [Architecture](docs/architecture.md) — layers, the sync protocol, where each guarantee lives
- [Decisions](docs/adr/) — ADRs for every hard-to-reverse choice
- [Repository rules](CLAUDE.md) — how work is done here
