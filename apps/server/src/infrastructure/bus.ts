import pg from "pg";
import type { Announcement, Bus } from "../application/ports.ts";
import type { Pool } from "./database.ts";
import { CHANNEL } from "./postgres.ts";

/** PostgreSQL refuses NOTIFY payloads of 8000 bytes or more. */
const MAX_PAYLOAD_BYTES = 7_900;
/** How long to wait before listening again after the connection is lost. */
const RECONNECT_MS = 1_000;

interface Logger {
  warn(details: object, message: string): void;
}

function isAnnouncement(value: unknown): value is Announcement {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string" &&
    typeof (value as { board?: unknown }).board === "string"
  );
}

/**
 * Instances talk through PostgreSQL's LISTEN/NOTIFY (ADR-0010): no other service to run.
 * Stored changes are announced inside the transaction that stores them (`postgres.ts`);
 * this publishes the rest and listens on one dedicated connection. If that connection is
 * lost, it listens again and announces `resync`, because notices sent meanwhile are gone.
 */
export class PostgresBus implements Bus {
  readonly #pool: Pool;
  readonly #connectionString: string;
  readonly #log: Logger;
  #listener: ((announcement: Announcement) => void) | null = null;
  #client: pg.Client | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;

  constructor(pool: Pool, connectionString: string, log: Logger) {
    this.#pool = pool;
    this.#connectionString = connectionString;
    this.#log = log;
  }

  async listen(listener: (announcement: Announcement) => void): Promise<void> {
    this.#listener = listener;
    await this.#connect();
  }

  publish(announcement: Announcement): void {
    const payload = JSON.stringify(announcement);
    if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) {
      this.#log.warn({ type: announcement.type }, "announcement too large to send");
      return;
    }
    this.#pool.query("select pg_notify($1, $2)", [CHANNEL, payload]).catch((error: unknown) => {
      this.#log.warn({ err: error }, "could not publish an announcement");
    });
  }

  async close(): Promise<void> {
    this.#stopped = true;
    if (this.#retry !== null) {
      clearTimeout(this.#retry);
    }
    const client = this.#client;
    this.#client = null;
    await client?.end();
  }

  async #connect(): Promise<void> {
    const client = new pg.Client({ connectionString: this.#connectionString });
    client.on("notification", (message) => {
      if (message.channel !== CHANNEL || message.payload === undefined) {
        return;
      }
      let announcement: unknown;
      try {
        announcement = JSON.parse(message.payload);
      } catch {
        return;
      }
      if (isAnnouncement(announcement)) {
        this.#listener?.(announcement);
      }
    });
    const lost = (): void => {
      this.#lost(client);
    };
    client.on("error", lost);
    client.on("end", lost);
    await client.connect();
    await client.query(`listen ${CHANNEL}`);
    this.#client = client;
  }

  #lost(client: pg.Client): void {
    if (this.#client !== client || this.#stopped) {
      return;
    }
    this.#client = null;
    client.end().catch(() => undefined);
    this.#log.warn({}, "lost the announcement channel; listening again");
    const again = (): void => {
      this.#retry = setTimeout(() => {
        this.#retry = null;
        this.#connect()
          .then(() => {
            this.#listener?.({ type: "resync" });
          })
          .catch(() => {
            if (!this.#stopped) {
              again();
            }
          });
      }, RECONNECT_MS);
    };
    again();
  }
}
