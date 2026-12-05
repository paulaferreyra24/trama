import { buildApp } from "./api/app.ts";
import { CreateBoard, OpenBoard } from "./application/boards.ts";
import { CreateDemoBoard } from "./application/demo.ts";
import { Facilitate } from "./application/facilitate.ts";
import { HEARTBEAT_MS, Rooms } from "./application/rooms.ts";
import { PostgresBus } from "./infrastructure/bus.ts";
import { createPool, migrate } from "./infrastructure/database.ts";
import {
  PostgresBoards,
  PostgresCreations,
  PostgresOperationLog,
} from "./infrastructure/postgres.ts";
import { NodeSecrets, SystemClock } from "./infrastructure/system.ts";

const port = Number(process.env.PORT ?? 4000);
const host = process.env.HOST ?? "127.0.0.1";
const databaseUrl = process.env.DATABASE_URL ?? "postgres://trama:trama@localhost:5435/trama";
const trustProxy = process.env.TRUST_PROXY === "true";

const pool = createPool(databaseUrl);
await migrate(pool);

const boards = new PostgresBoards(pool);
const secrets = new NodeSecrets();
const clock = new SystemClock();
// Other instances may serve the same boards; they talk through PostgreSQL (ADR-0010).
const instance = secrets.random(6);
const bus = new PostgresBus(pool, databaseUrl, {
  warn: (details, message) => {
    app.log.warn(details, message);
  },
});
const log = new PostgresOperationLog(pool);
const rooms = new Rooms({
  boards,
  log,
  secrets,
  clock,
  bus,
  instance,
});
const createBoard = new CreateBoard({
  boards,
  creations: new PostgresCreations(pool),
  secrets,
  clock,
});
const app = buildApp({
  logger: true,
  trustProxy,
  deps: {
    createBoard,
    createDemoBoard: new CreateDemoBoard({ create: createBoard, log, clock }),
    openBoard: new OpenBoard({ boards, secrets }),
    facilitate: new Facilitate({ boards, secrets, rooms }),
    rooms,
    clock,
  },
});

await bus.listen((announcement) => {
  rooms.hear(announcement);
});
const heartbeat = setInterval(() => {
  rooms.heartbeat();
}, HEARTBEAT_MS);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearInterval(heartbeat);
    // Closing the sockets tells the other instances these people left.
    void app
      .close()
      .then(() => bus.close())
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}

await app.listen({ port, host });
app.log.info({ instance }, "instance started");
