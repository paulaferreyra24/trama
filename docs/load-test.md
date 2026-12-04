# Load test

`scripts/load.ts` (`npm run test:load`) starts two server instances on the local database
(`docker compose up -d`) and fills boards with simulated people, each a real WebSocket
client running the same replica code as the browser. People alternate between the two
instances, so on every board half of them are on each one (ADR-0010). Each person makes
changes at a steady rate (create, move, edit, recolor, vote) and moves their cursor 4 times
a second, which also keeps the connection alive. At the end everyone stops, the script waits
for every change to land, and a newcomer joins each board: every client must hold exactly
the board the newcomer received from the server.

It measures, for every change, the time from sending it to:

- **its author** receiving it back as applied: stored in PostgreSQL and broadcast;
- **people on the same instance** receiving it;
- **people on the other instance** receiving it, which adds `NOTIFY` and a read of the
  operations the instance missed.

```bash
docker compose up -d
npm run test:load -- --boards 10 --people 20 --rate 1 --seconds 30
```

## Results — 2026-12-04

AMD Ryzen 5 9600X (6 cores, 12 threads), 32 GB, Windows 11; PostgreSQL 18 in Docker
Desktop 29.7. The load generator, both instances and the database share the machine, so the
numbers include the generator's own work: in the first run its 200 clients decode about
20,000 messages a second, most of them cursors.

### Many boards: 10 boards × 20 people, 1 change/s each, 30 s

| Change reached               | Samples |   p50 |    p95 |    p99 |    max |
| ---------------------------- | ------: | ----: | -----: | -----: | -----: |
| its author (stored)          |   5,773 | 45 ms | 153 ms | 198 ms | 284 ms |
| people on the same instance  |  51,957 | 45 ms | 154 ms | 198 ms | 284 ms |
| people on the other instance |  57,730 | 63 ms | 172 ms | 207 ms | 300 ms |

192 changes stored per second; 0 refused, 0 connection errors; 200 of 200 clients equal to
the server.

### A full board: 1 board × 50 people, 2 changes/s each, 30 s

| Change reached               | Samples |    p50 |    p95 |    p99 |    max |
| ---------------------------- | ------: | -----: | -----: | -----: | -----: |
| its author (stored)          |   2,934 | 141 ms | 347 ms | 400 ms | 480 ms |
| people on the same instance  |  70,416 | 141 ms | 346 ms | 400 ms | 481 ms |
| people on the other instance |  73,350 | 149 ms | 353 ms | 407 ms | 481 ms |

98 changes stored per second on one board; 0 errors; 50 of 50 clients equal to the server.

### Past the limit: 1 board × 50 people, 4 changes/s each, 20 s

The board stores about 196 changes per second while 200 arrive, so a queue builds up and
changes take seconds to reach anyone (p50 6.0 s, p99 12.4 s). Nothing is lost: once the
people stop, every change lands and all 50 clients end equal to the server.

## What it shows

- **US-12 AC1 holds under load.** A change reaches people on the other instance within half
  a second at p99, even on a full board where everyone changes something twice a second —
  far more than people do in a retrospective.
- **The second instance costs little.** People on the other instance see a change 5–20 ms
  after people on the author's instance.
- **Writes to one board are the limit.** Each board's writes are serialized across instances
  by its advisory lock, and each takes several round trips to PostgreSQL (lock, read what was
  missed, store), so one board tops out at a little under 200 changes a second on this
  machine. Different boards do not wait for each other.
- **Convergence never depended on load.** In every run, overloaded or not, every client
  ended with the server's board, with no refusals and no errors.
