import { buildApp } from "./api/app.ts";
import { CreateBoard, OpenBoard } from "./application/boards.ts";
import { Facilitate } from "./application/facilitate.ts";
import { Rooms } from "./application/rooms.ts";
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
const rooms = new Rooms({ boards, log: new PostgresOperationLog(pool), secrets, clock });
const app = buildApp({
  logger: true,
  trustProxy,
  deps: {
    createBoard: new CreateBoard({
      boards,
      creations: new PostgresCreations(pool),
      secrets,
      clock,
    }),
    openBoard: new OpenBoard({ boards, secrets }),
    facilitate: new Facilitate({ boards, secrets, rooms }),
    rooms,
    clock,
  },
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app
      .close()
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}

await app.listen({ port, host });
