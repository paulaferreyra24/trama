# Roadmap

| Milestone            | Content                                                                      | Stories             | Status |
| -------------------- | ---------------------------------------------------------------------------- | ------------------- | ------ |
| M0 — Foundation      | Rules, docs, ADRs, npm workspaces, dependency rules, CI                      | —                   | done   |
| M1 — Board model     | Notes, operations, conflict rules, optimistic rebase, convergence simulation | US-03 … US-05       | done   |
| M2 — Realtime server | WebSocket protocol, op log in PostgreSQL, acks, resume, snapshots, links     | US-01, US-02, US-06 | done   |
| M3 — Web client      | Canvas, notes, optimistic edits, offline queue, two-browser end-to-end tests | US-02 … US-06       | todo   |
| M4 — Facilitation    | Presence and cursors, votes, undo, Markdown export, lock and delete          | US-07 … US-11       | todo   |
| M5 — Scale out       | Two instances, fan-out between them, load test                               | US-12               | todo   |
| 1.0 — Release        | Deploy with a demo board                                                     | —                   | todo   |

Milestones are merged into `develop` one at a time; a story moves to `done` only after it
was checked by running the system (CLAUDE.md §7).
