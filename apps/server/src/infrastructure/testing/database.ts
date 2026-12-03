// A throwaway PostgreSQL for integration tests (CLAUDE.md §4). Needs Docker.
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { type Pool, createPool, migrate } from "../database.ts";

export interface TestDatabase {
  readonly pool: Pool;
  readonly url: string;
  /** Migrations the first `migrate` applied. */
  readonly migrated: readonly string[];
  stop(): Promise<void>;
}

export async function startDatabase(): Promise<TestDatabase> {
  const container = await new PostgreSqlContainer("postgres:18-alpine").start();
  const url = container.getConnectionUri();
  const pool = createPool(url);
  const migrated = await migrate(pool);
  return {
    pool,
    url,
    migrated,
    async stop() {
      await pool.end();
      await container.stop();
    },
  };
}
