// Load test for two instances (US-12, ADR-0010). Starts two server instances on the local
// database, puts simulated people on several boards — alternating between the instances —
// and has each make changes and move their cursor for a while. Reports how long a change
// takes to reach the other people on the board, on the same instance and on the other one,
// then checks that every client ends with the board the server has.
//
//   docker compose up -d
//   node scripts/load.ts --boards 10 --people 20 --rate 1 --seconds 30
import { type ChildProcess, spawn } from "node:child_process";
import { join as joinPath } from "node:path";
import { parseArgs } from "node:util";
import {
  NOTE_COLORS,
  type Operation,
  type Replica,
  act,
  createReplica,
  join,
  receive,
  toSnapshot,
  view,
} from "@trama/board";
import { decodeServerFrame, encodeClientFrame } from "@trama/protocol";

const { values } = parseArgs({
  options: {
    boards: { type: "string", default: "10" },
    people: { type: "string", default: "20" },
    /** Changes per second per person. */
    rate: { type: "string", default: "1" },
    /** Cursor updates per second per person (they also keep the connection alive). */
    cursor: { type: "string", default: "4" },
    seconds: { type: "string", default: "30" },
    database: { type: "string", default: "postgres://trama:trama@localhost:5435/trama" },
  },
});
const BOARDS = Number(values.boards);
const PEOPLE = Number(values.people);
const RATE = Number(values.rate);
const CURSOR = Number(values.cursor);
const SECONDS = Number(values.seconds);
const PORTS = [4501, 4502] as const;
const ROOT = joinPath(import.meta.dirname, "..");

// ---- Measurements ----------------------------------------------------------------------

/** When each change was sent and through which instance, by `clientId:clientSeq`. */
const sentAt = new Map<string, { at: number; instance: number }>();
const latency = { own: [] as number[], same: [] as number[], other: [] as number[] };
const problems = { errors: new Map<string, number>(), rejected: 0, closed: 0 };

function count(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return Number.NaN;
  }
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;
}

// ---- A simulated person ----------------------------------------------------------------

interface Board {
  readonly id: string;
  readonly editSecret: string;
}

class Client {
  replica: Replica;
  readonly instance: number;
  readonly #board: Board;
  #socket: WebSocket | null = null;
  #timers: ReturnType<typeof setInterval>[] = [];

  constructor(board: Board, name: string, instance: number, tab = `${name}-tab`) {
    this.#board = board;
    this.instance = instance;
    this.replica = createReplica(tab, { id: name, name });
  }

  connect(): Promise<void> {
    const joined = join(this.replica);
    this.replica = joined.replica;
    const socket = new WebSocket(`ws://127.0.0.1:${String(PORTS[this.instance])}/ws`);
    this.#socket = socket;
    socket.addEventListener("open", () => {
      socket.send(
        encodeClientFrame({
          type: "join",
          board: this.#board.id,
          secret: this.#board.editSecret,
          participant: this.replica.me,
          clientId: this.replica.clientId,
          since: joined.since,
        }),
      );
    });
    socket.addEventListener("close", () => {
      if (this.#socket === socket) {
        problems.closed++;
      }
    });
    socket.addEventListener("message", (event) => {
      this.#receive(String(event.data));
    });
    return new Promise((resolve, reject) => {
      const check = setInterval(() => {
        if (this.replica.phase === "online") {
          clearInterval(check);
          resolve();
        } else if (socket.readyState === WebSocket.CLOSED) {
          clearInterval(check);
          reject(new Error(`${this.replica.me.name} could not join`));
        }
      }, 10);
    });
  }

  /** Makes changes at `RATE` and moves the cursor at `CURSOR` per second, starting at random. */
  start(): void {
    setTimeout(
      () => {
        this.#timers.push(
          setInterval(() => {
            this.#act();
          }, 1_000 / RATE),
        );
      },
      Math.random() * (1_000 / RATE),
    );
    this.#timers.push(
      setInterval(() => {
        this.#socket?.send(
          encodeClientFrame({
            type: "presence",
            cursor: { x: Math.floor(Math.random() * 2_000), y: Math.floor(Math.random() * 1_200) },
            editing: null,
          }),
        );
      }, 1_000 / CURSOR),
    );
  }

  /** Stops making changes; keeps the connection alive. */
  quiet(): void {
    for (const timer of this.#timers) {
      clearInterval(timer);
    }
    this.#timers = [
      setInterval(() => {
        this.#socket?.send(encodeClientFrame({ type: "presence", cursor: null, editing: null }));
      }, 1_000),
    ];
  }

  close(): void {
    for (const timer of this.#timers) {
      clearInterval(timer);
    }
    const socket = this.#socket;
    this.#socket = null;
    socket?.close();
  }

  settled(): boolean {
    return this.replica.phase === "online" && this.replica.pending.length === 0;
  }

  #act(): void {
    const board = view(this.replica);
    const notes = [...board.notes.values()];
    const note = notes[Math.floor(Math.random() * notes.length)];
    const roll = Math.random();
    const me = this.replica.me.id;
    let op: Operation;
    if (note === undefined || (roll < 0.15 && notes.length < 40)) {
      op = {
        type: "note.create",
        id: `${me}-${String(Date.now())}-${String(Math.floor(Math.random() * 1e6))}`,
        x: Math.floor(Math.random() * 2_000),
        y: Math.floor(Math.random() * 1_200),
        text: "load",
        color: "yellow",
      };
    } else if (roll < 0.6) {
      const x = Math.floor(Math.random() * 2_000);
      op = { type: "note.move", id: note.id, x, y: Math.floor(Math.random() * 1_200) };
    } else if (roll < 0.8) {
      op = { type: "note.edit", id: note.id, text: `edited by ${me} at ${String(Date.now())}` };
    } else if (roll < 0.9) {
      const color = NOTE_COLORS[Math.floor(Math.random() * NOTE_COLORS.length)] ?? "yellow";
      op = { type: "note.recolor", id: note.id, color };
    } else {
      op = { type: note.votes.includes(me) ? "vote.remove" : "vote.add", id: note.id };
    }
    const result = act(this.replica, op, Date.now());
    this.replica = result.replica;
    if (result.send !== null) {
      this.#send(result.send);
    }
  }

  #receive(raw: string): void {
    const frame = decodeServerFrame(raw);
    if (frame === null) {
      count(problems.errors, "undecodable");
      return;
    }
    switch (frame.type) {
      case "error":
        count(problems.errors, frame.code);
        return;
      case "presence":
      case "left":
      case "locked":
        return;
      case "rejected":
        problems.rejected++;
        break;
      case "applied": {
        const sent = sentAt.get(`${frame.entry.clientId}:${String(frame.entry.clientSeq)}`);
        if (sent !== undefined) {
          const took = performance.now() - sent.at;
          if (frame.entry.clientId === this.replica.clientId) {
            latency.own.push(took);
          } else {
            (sent.instance === this.instance ? latency.same : latency.other).push(took);
          }
        }
        break;
      }
      default:
        break;
    }
    const result = receive(this.replica, frame);
    this.replica = result.replica;
    for (const submission of result.send) {
      this.#send(submission);
    }
  }

  #send(submission: { clientSeq: number; base: number; op: Operation }): void {
    const key = `${this.replica.clientId}:${String(submission.clientSeq)}`;
    if (!sentAt.has(key)) {
      sentAt.set(key, { at: performance.now(), instance: this.instance });
    }
    this.#socket?.send(
      encodeClientFrame({
        type: "op",
        clientSeq: submission.clientSeq,
        base: submission.base,
        op: submission.op,
      }),
    );
  }
}

// ---- The run ---------------------------------------------------------------------------

async function until(ready: () => boolean | Promise<boolean>, what: string, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (!(await ready())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function healthy(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${String(port)}/api/health`)).ok;
  } catch {
    return false;
  }
}

function startInstance(port: number): ChildProcess {
  return spawn(process.execPath, ["apps/server/src/main.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      DATABASE_URL: values.database,
      // Each board is created from its own address, past the hourly limit (US-01 AC4).
      TRUST_PROXY: "true",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
}

async function createBoard(index: number): Promise<Board> {
  const response = await fetch(`http://127.0.0.1:${String(PORTS[index % 2])}/api/boards`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.${[0, 0, 0].map(() => String(Math.floor(Math.random() * 256))).join(".")}`,
    },
    body: JSON.stringify({ title: `Load ${String(index)}` }),
  });
  if (response.status !== 201) {
    throw new Error(`creating a board answered ${String(response.status)}`);
  }
  return (await response.json()) as Board;
}

const fmt = (ms: number): string => (Number.isNaN(ms) ? "—" : `${ms.toFixed(1)} ms`);

function row(name: string, samples: number[]): string {
  const sorted = [...samples].sort((x, y) => x - y);
  return `| ${name} | ${String(sorted.length)} | ${fmt(percentile(sorted, 50))} | ${fmt(
    percentile(sorted, 95),
  )} | ${fmt(percentile(sorted, 99))} | ${fmt(sorted.at(-1) ?? NaN)} |`;
}

const instances = PORTS.map(startInstance);
let failed: boolean;
try {
  await until(async () => (await Promise.all(PORTS.map(healthy))).every(Boolean), "the servers");
  const boards: Board[] = [];
  for (let i = 0; i < BOARDS; i++) {
    boards.push(await createBoard(i));
  }
  const clients = boards.flatMap((board, b) =>
    Array.from(
      { length: PEOPLE },
      (_, p) => [board, new Client(board, `b${String(b)}p${String(p)}`, p % 2)] as const,
    ),
  );
  await Promise.all(clients.map(([, client]) => client.connect()));
  console.log(
    `${String(clients.length)} people on ${String(BOARDS)} boards over 2 instances; ` +
      `${String(RATE)} change/s and ${String(CURSOR)} cursor/s each for ${String(SECONDS)} s`,
  );

  const started = performance.now();
  for (const [, client] of clients) {
    client.start();
  }
  await new Promise((resolve) => setTimeout(resolve, SECONDS * 1_000));
  for (const [, client] of clients) {
    client.quiet();
  }
  const elapsed = (performance.now() - started) / 1_000;
  await until(() => clients.every(([, client]) => client.settled()), "every change to land");

  // Every client on a board must end where a newcomer starts: the server's board.
  let diverged = 0;
  for (const board of boards) {
    const onBoard = clients.filter(([b]) => b === board).map(([, client]) => client);
    // Another tab of someone already there, so a full board lets it in (US-02 AC4).
    const first = onBoard[0]?.replica.me.id ?? "check";
    const newcomer = new Client(board, first, 0, `${first}-check`);
    await newcomer.connect();
    const truth = newcomer.replica;
    await until(
      () => onBoard.every((client) => client.replica.seq === truth.seq),
      "everyone to reach the server's position",
      15_000,
    ).catch(() => undefined);
    const expected = JSON.stringify(toSnapshot(view(truth)));
    diverged += onBoard.filter(
      (client) =>
        client.replica.seq !== truth.seq ||
        JSON.stringify(toSnapshot(view(client.replica))) !== expected,
    ).length;
    newcomer.close();
  }

  const applied = latency.own.length;
  console.log("");
  console.log("| Change reached | Samples | p50 | p95 | p99 | max |");
  console.log("| --- | --: | --: | --: | --: | --: |");
  console.log(row("its author (stored)", latency.own));
  console.log(row("people on the same instance", latency.same));
  console.log(row("people on the other instance", latency.other));
  console.log("");
  console.log(`Changes stored: ${String(applied)} (${(applied / elapsed).toFixed(0)}/s)`);
  console.log(`Refused by the board's rules: ${String(problems.rejected)}`);
  console.log(`Connection errors: ${JSON.stringify(Object.fromEntries(problems.errors))}`);
  console.log(`Clients not equal to the server: ${String(diverged)} of ${String(clients.length)}`);
  failed = diverged > 0 || problems.errors.size > 0;
  for (const [, client] of clients) {
    client.close();
  }
} catch (error) {
  console.error(error);
  failed = true;
} finally {
  for (const instance of instances) {
    instance.kill();
  }
}
process.exit(failed ? 1 : 0);
