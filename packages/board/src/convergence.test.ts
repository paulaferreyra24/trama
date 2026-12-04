/**
 * US-05 AC3 and US-06: a randomized simulation of many people editing one board over a bad
 * network. Each run is reproducible from its seed.
 *
 * The network is what a WebSocket gives: messages on one connection arrive in order, after a
 * random delay. Connections drop at random. When one drops, everything the server was sending
 * on it is lost, and a random prefix of what the client had sent still reaches the server —
 * late, possibly after the client has reconnected and resent the same operations on a new
 * connection. The server keeps only a short log, so clients that were away long catch up from
 * a snapshot.
 *
 * At the end every client must show exactly the server's board, with nothing waiting, and
 * every operation must have been applied at most once and in its author's order.
 */
import { describe, expect, it } from "vitest";
import { LIMITS, NOTE_COLORS } from "./limits.ts";
import { type Author, type Board, toSnapshot } from "./model.ts";
import type { Operation, RejectionCode } from "./operations.ts";
import {
  type Replica,
  type ServerMessage,
  act,
  createReplica,
  disconnect,
  join,
  receive,
  view,
} from "./replica.ts";
import { type Sequenced, type Submission, catchUp, createSequencer, submit } from "./sequencer.ts";

/** mulberry32: small, fast and seeded, so a failing run can be replayed exactly. */
class Random {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  }

  int(max: number): number {
    return Math.floor(this.next() * max);
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  pick<T>(items: readonly T[]): T {
    const item = items[this.int(items.length)];
    if (item === undefined) {
      throw new Error("pick from an empty list");
    }
    return item;
  }

  shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
    }
    return copy;
  }
}

interface Scenario {
  readonly name: string;
  readonly seed: number;
  readonly clients: number;
  /** Ticks during which people make changes and connections drop. */
  readonly ticks: number;
  /** Chance per person per tick of making a change. */
  readonly actRate: number;
  /** Chance per connected person per tick of losing the connection. */
  readonly dropRate: number;
  /** Chance per offline person per tick of reconnecting. */
  readonly reconnectRate: number;
  /** Largest one-way delay of a message, in ticks. */
  readonly latency: number;
  /** Share of changes that create a note. */
  readonly createShare: number;
  /** Operations the server keeps for catching up; older clients get a snapshot. */
  readonly retain: number;
}

type ToServer =
  | { readonly type: "join"; readonly since: number }
  | { readonly type: "submit"; readonly submission: Submission };

interface InFlight<T> {
  at: number;
  readonly message: T;
}

interface Connection {
  readonly person: Person;
  open: boolean;
  /** The server has processed this connection's join, so it knows who is on it. */
  joined: boolean;
  readonly toServer: InFlight<ToServer>[];
  readonly toClient: InFlight<ServerMessage>[];
}

interface Person {
  readonly author: Author;
  replica: Replica;
  connection: Connection | null;
  created: number;
}

interface Stats {
  made: number;
  refusedHere: number;
  applied: number;
  rejected: Partial<Record<RejectionCode, number>>;
  duplicates: number;
  outOfOrder: number;
  drops: number;
  lateDeliveries: number;
  catchUps: number;
  snapshots: number;
  overwritten: number;
  outOfSync: number;
}

const TEXTS = [
  "",
  "Idea",
  "Más café ☕",
  "Ship it 🚀",
  "line one\nline two",
  "x".repeat(LIMITS.noteTextLength.max),
  " untrimmed",
  "y".repeat(LIMITS.noteTextLength.max + 1),
];

function randomOperation(random: Random, board: Board, person: Person, share: number): Operation {
  const ids = [...board.notes.keys()];
  const gone = [...board.deleted.keys()];
  const position = random.chance(0.02)
    ? { x: -1, y: random.int(100) }
    : { x: random.int(LIMITS.canvas.width + 1), y: random.int(LIMITS.canvas.height + 1) };

  if (ids.length === 0 || random.chance(share)) {
    const id =
      gone.length > 0 && random.chance(0.02)
        ? random.pick(gone)
        : `${person.replica.clientId}-${String(person.created++)}`;
    const color = random.pick(NOTE_COLORS);
    return { type: "note.create", id, ...position, text: random.pick(TEXTS), color };
  }

  const id = gone.length > 0 && random.chance(0.05) ? random.pick(gone) : random.pick(ids);
  const roll = random.next();
  if (roll < 0.3) {
    return { type: "note.move", id, ...position };
  }
  if (roll < 0.55) {
    return { type: "note.edit", id, text: random.pick(TEXTS) };
  }
  if (roll < 0.65) {
    return { type: "note.recolor", id, color: random.pick(NOTE_COLORS) };
  }
  if (roll < 0.75) {
    return { type: "note.delete", id };
  }
  if (roll < 0.8) {
    // Undoing a deletion: usually a deleted note, sometimes one that is back already.
    return {
      type: "note.restore",
      id: gone.length > 0 && random.chance(0.8) ? random.pick(gone) : id,
    };
  }
  return random.chance(0.6) ? { type: "vote.add", id } : { type: "vote.remove", id };
}

function simulate(scenario: Scenario) {
  const random = new Random(scenario.seed);
  let server = createSequencer({ retain: scenario.retain });
  let connections: Connection[] = [];
  const people: Person[] = Array.from({ length: scenario.clients }, (_, i) => {
    const author = { id: `p${String(i)}`, name: `Person ${String(i)}` };
    return {
      author,
      replica: createReplica(`tab${String(i)}`, author),
      connection: null,
      created: 0,
    };
  });
  const stats: Stats = {
    made: 0,
    refusedHere: 0,
    applied: 0,
    rejected: {},
    duplicates: 0,
    outOfOrder: 0,
    drops: 0,
    lateDeliveries: 0,
    catchUps: 0,
    snapshots: 0,
    overwritten: 0,
    outOfSync: 0,
  };
  const made = new Set<string>();
  const appliedLog: Sequenced[] = [];
  const refusedByServer = new Map<string, RejectionCode>();
  let now = 0;

  const key = (clientId: string, clientSeq: number): string => `${clientId}#${String(clientSeq)}`;

  function enqueue<T>(queue: InFlight<T>[], message: T): void {
    const previous = queue.at(-1)?.at ?? 0;
    queue.push({ at: Math.max(previous, now + 1 + random.int(scenario.latency)), message });
  }

  function toClient(connection: Connection, message: ServerMessage): void {
    if (connection.open) {
      enqueue(connection.toClient, message);
    }
  }

  function connect(person: Person): void {
    const connection: Connection = {
      person,
      open: true,
      joined: false,
      toServer: [],
      toClient: [],
    };
    connections.push(connection);
    const { replica, since } = join(person.replica);
    person.replica = replica;
    person.connection = connection;
    enqueue(connection.toServer, { type: "join", since });
  }

  function drop(person: Person): void {
    const connection = person.connection;
    if (connection === null) {
      return;
    }
    stats.drops++;
    connection.open = false;
    connection.toClient.length = 0;
    // A prefix of what was sent still arrives, late.
    connection.toServer.splice(random.int(connection.toServer.length + 1));
    let previous = 0;
    for (const inFlight of connection.toServer) {
      inFlight.at = Math.max(previous, inFlight.at + random.int(scenario.latency * 20));
      previous = inFlight.at;
    }
    person.replica = disconnect(person.replica);
    person.connection = null;
  }

  function serverReceives(connection: Connection, message: ToServer): void {
    const { person } = connection;
    if (!connection.open) {
      stats.lateDeliveries++;
    }
    if (message.type === "join") {
      connection.joined = true;
      const result = catchUp(server, message.since);
      if (result.kind === "snapshot") {
        stats.snapshots++;
      } else {
        stats.catchUps++;
      }
      toClient(connection, { type: "welcome", catchUp: result });
      return;
    }
    if (!connection.joined) {
      return;
    }
    const { sequencer, outcome } = submit(server, message.submission, person.author, now);
    server = sequencer;
    switch (outcome.kind) {
      case "applied":
        stats.applied++;
        appliedLog.push(outcome.entry);
        for (const other of connections) {
          if (other.joined) {
            toClient(other, { type: "applied", entry: outcome.entry });
          }
        }
        break;
      case "rejected":
        stats.rejected[outcome.code] = (stats.rejected[outcome.code] ?? 0) + 1;
        refusedByServer.set(key(message.submission.clientId, outcome.clientSeq), outcome.code);
        toClient(connection, {
          type: "rejected",
          clientSeq: outcome.clientSeq,
          code: outcome.code,
        });
        break;
      case "duplicate":
        stats.duplicates++;
        toClient(
          connection,
          outcome.rejected === null
            ? { type: "ack", clientSeq: outcome.clientSeq }
            : { type: "rejected", clientSeq: outcome.clientSeq, code: outcome.rejected },
        );
        break;
      case "out-of-order":
        stats.outOfOrder++;
        break;
    }
  }

  function personReceives(person: Person, message: ServerMessage): void {
    const result = receive(person.replica, message);
    person.replica = result.replica;
    for (const submission of result.send) {
      if (person.connection !== null) {
        enqueue(person.connection.toServer, { type: "submit", submission });
      }
    }
    for (const event of result.events) {
      if (event.type === "overwritten") {
        stats.overwritten++;
      } else if (event.type === "out-of-sync") {
        stats.outOfSync++;
      }
    }
  }

  function makeChange(person: Person): void {
    const op = randomOperation(random, view(person.replica), person, scenario.createShare);
    const id = key(person.replica.clientId, person.replica.nextClientSeq);
    const result = act(person.replica, op, now);
    person.replica = result.replica;
    if (result.rejected !== null) {
      stats.refusedHere++;
      return;
    }
    stats.made++;
    made.add(id);
    if (result.send !== null && person.connection !== null) {
      enqueue(person.connection.toServer, { type: "submit", submission: result.send });
    }
  }

  function deliver(): void {
    for (const connection of random.shuffle(connections)) {
      for (let next = connection.toServer[0]; next !== undefined && next.at <= now;) {
        connection.toServer.shift();
        serverReceives(connection, next.message);
        next = connection.toServer[0];
      }
      for (let next = connection.toClient[0]; next !== undefined && next.at <= now;) {
        connection.toClient.shift();
        personReceives(connection.person, next.message);
        next = connection.open ? connection.toClient[0] : undefined;
      }
    }
    connections = connections.filter(
      (connection) => connection.open || connection.toServer.length > 0,
    );
  }

  const quiet = (): boolean =>
    connections.every((c) => c.toServer.length === 0 && c.toClient.length === 0) &&
    people.every((p) => p.replica.phase === "online" && p.replica.pending.length === 0);

  for (const person of people) {
    connect(person);
  }
  for (; now < scenario.ticks; now++) {
    deliver();
    for (const person of random.shuffle(people)) {
      if (person.connection === null) {
        if (random.chance(scenario.reconnectRate)) {
          connect(person);
        }
      } else if (random.chance(scenario.dropRate)) {
        drop(person);
      }
      if (random.chance(scenario.actRate)) {
        makeChange(person);
      }
    }
  }
  // Everyone stops typing and gets back online; let the network drain.
  const limit = now + 100_000;
  for (; !quiet(); now++) {
    if (now > limit) {
      throw new Error("the simulation did not settle");
    }
    for (const person of people) {
      if (person.connection === null) {
        connect(person);
      }
    }
    deliver();
  }

  return { server, people, stats, made, appliedLog, refusedByServer };
}

function checkRun(result: ReturnType<typeof simulate>): void {
  const { server, people, stats, made, appliedLog, refusedByServer } = result;
  const expected = toSnapshot(server.board);

  // Everyone converged on the server's board, with nothing left waiting.
  for (const person of people) {
    expect(person.replica.pending).toEqual([]);
    expect(person.replica.seq).toBe(server.seq);
    expect(toSnapshot(view(person.replica))).toEqual(expected);
  }
  expect(stats.outOfSync).toBe(0);
  // A correct client never skips ahead (ADR-0004); late messages are only ever repeats.
  expect(stats.outOfOrder).toBe(0);

  // Every operation was applied at most once, and has exactly one outcome.
  const appliedKeys = appliedLog.map((entry) => `${entry.clientId}#${String(entry.clientSeq)}`);
  const appliedSet = new Set(appliedKeys);
  expect(appliedSet.size).toBe(appliedKeys.length);
  for (const key of made) {
    const wasApplied = appliedSet.has(key);
    const wasRefused = refusedByServer.has(key);
    expect(wasApplied !== wasRefused, `${key} applied ${String(wasApplied)}`).toBe(true);
  }
  expect(appliedKeys.length + refusedByServer.size).toBe(made.size);

  // In each author's own order.
  const lastSeen = new Map<string, number>();
  for (const entry of appliedLog) {
    expect(entry.clientSeq).toBeGreaterThan(lastSeen.get(entry.clientId) ?? 0);
    lastSeen.set(entry.clientId, entry.clientSeq);
  }

  // The board itself is sound.
  expect(server.board.notes.size).toBeLessThanOrEqual(LIMITS.notesPerBoard);
  for (const note of server.board.notes.values()) {
    expect(server.board.deleted.has(note.id)).toBe(false);
    expect([...note.votes].sort()).toEqual(note.votes);
    expect(new Set(note.votes).size).toBe(note.votes.length);
  }
}

const BASE = {
  clients: 12,
  ticks: 400,
  actRate: 0.25,
  dropRate: 0.01,
  reconnectRate: 0.05,
  latency: 5,
  createShare: 0.3,
  retain: 40,
} as const;

const SCENARIOS: readonly Scenario[] = [
  ...[1, 2, 3, 4, 5, 6].map((seed) => ({ ...BASE, name: "flaky", seed })),
  { ...BASE, name: "crowded board", seed: 7, ticks: 700, createShare: 0.7 },
  { ...BASE, name: "terrible network", seed: 8, dropRate: 0.05, latency: 20 },
  {
    ...BASE,
    name: "few people, many conflicts",
    seed: 9,
    clients: 3,
    actRate: 0.8,
    createShare: 0.05,
  },
];

describe("convergence simulation (US-05 AC3, US-06)", () => {
  const totals: Stats[] = [];

  it.each(SCENARIOS)("$name, seed $seed: everyone ends with the server's board", (scenario) => {
    const result = simulate(scenario);
    checkRun(result);
    totals.push(result.stats);
  });

  it("is reproducible from its seed", () => {
    const scenario: Scenario = { ...BASE, name: "replay", seed: 1 };
    expect(toSnapshot(simulate(scenario).server.board)).toEqual(
      toSnapshot(simulate(scenario).server.board),
    );
  });

  it("actually exercised every hard case", () => {
    const sum = (pick: (stats: Stats) => number): number =>
      totals.reduce((total, stats) => total + pick(stats), 0);

    expect(totals).toHaveLength(SCENARIOS.length);
    expect(sum((s) => s.applied)).toBeGreaterThan(5_000);
    expect(sum((s) => s.drops)).toBeGreaterThan(100);
    expect(sum((s) => s.lateDeliveries)).toBeGreaterThan(0);
    expect(sum((s) => s.duplicates)).toBeGreaterThan(0);
    expect(sum((s) => s.snapshots)).toBeGreaterThan(0);
    expect(sum((s) => s.catchUps)).toBeGreaterThan(0);
    expect(sum((s) => s.overwritten)).toBeGreaterThan(0);
    expect(sum((s) => s.rejected["note-gone"] ?? 0)).toBeGreaterThan(0);
    expect(sum((s) => s.rejected["board-full"] ?? 0)).toBeGreaterThan(0);
    expect(sum((s) => s.refusedHere)).toBeGreaterThan(0);
  });
});
