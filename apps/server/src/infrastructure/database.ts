import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

export type Pool = pg.Pool;
export type Client = pg.PoolClient;

const MIGRATIONS = join(import.meta.dirname, "..", "..", "migrations");

export function createPool(connectionString: string): Pool {
  return new pg.Pool({ connectionString, max: 10 });
}

/** Runs `fn` in a transaction; commits if it returns, rolls back if it throws. */
export async function transaction<T>(
  pool: Pool,
  fn: (client: Client) => Promise<T>,
  options: { isolation?: "read committed" | "repeatable read"; readOnly?: boolean } = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    const mode = `isolation level ${options.isolation ?? "read committed"}${options.readOnly === true ? " read only" : ""}`;
    await client.query(`begin ${mode}`);
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Applies the SQL files in `migrations/` that have not run yet, in name order, each in its
 * own transaction. An advisory lock keeps two starting servers from racing.
 */
export async function migrate(pool: Pool): Promise<string[]> {
  const files = (await readdir(MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("select pg_advisory_lock(hashtext('trama-migrations'))");
    await client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    const done = await client.query<{ name: string }>("select name from schema_migrations");
    const seen = new Set(done.rows.map((row) => row.name));
    for (const file of files.filter((name) => !seen.has(name))) {
      const sql = await readFile(join(MIGRATIONS, file), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [file]);
        await client.query("commit");
        applied.push(file);
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    }
  } finally {
    await client
      .query("select pg_advisory_unlock(hashtext('trama-migrations'))")
      .catch(() => undefined);
    client.release();
  }
  return applied;
}
