import {
  type Author,
  type ClientId,
  LIMITS,
  type Operation,
  type Outcome,
  type Sequencer,
  absorb,
  catchUp,
  normalizeName,
  restoreSequencer,
  submit,
} from "@trama/board";
import type { ErrorCode, Point, Presence, Role, ServerFrame } from "@trama/protocol";
import { roleFor } from "./boards.ts";
import type {
  Announcement,
  Boards,
  Bus,
  Clock,
  OperationLog,
  Peer,
  Secrets,
  Outcome as StoredOutcome,
} from "./ports.ts";

/** Operations a room keeps in memory for catching clients up; older clients get a snapshot. */
export const RETAIN = 1_000;
/** A snapshot is stored with every this-many operations (ADR-0005). */
export const SNAPSHOT_EVERY = 100;
/** How often each instance tells the others who it holds (ADR-0010). */
export const HEARTBEAT_MS = 2_000;
/** People on another instance not confirmed for this long are gone (ADR-0010). */
export const REMOTE_PRESENCE_MS = 5_000;
/** People per `people` announcement, well under PostgreSQL's 8000-byte NOTIFY limit. */
const PEOPLE_PER_ANNOUNCEMENT = 20;

/** One instance alone: nobody to tell. */
const NO_BUS: Bus = {
  publish: () => undefined,
};

/** One person's connection to a room. */
export interface Seat {
  readonly boardId: string;
  readonly peer: Peer;
  readonly role: Role;
  readonly author: Author;
  readonly clientId: ClientId;
}

export interface JoinRequest {
  readonly board: string;
  readonly secret: string;
  readonly participant: Author;
  readonly clientId: ClientId;
  readonly since: number;
}

/** What a connection last said about itself (ADR-0007). */
export interface PresenceRequest {
  readonly cursor: Point | null;
  readonly editing: string | null;
}

export interface OpRequest {
  readonly clientSeq: number;
  readonly base: number;
  readonly op: Operation;
}

/** Someone connected to another instance, as last heard from it. */
interface Remote {
  readonly presence: Presence;
  readonly from: string;
  readonly heard: number;
}

const samePresence = (a: Presence, b: Presence): boolean =>
  a.editing === b.editing &&
  a.person.name === b.person.name &&
  a.cursor?.x === b.cursor?.x &&
  a.cursor?.y === b.cursor?.y;

/** A live board: its sequencer and the people on it. Everything inside runs one at a time. */
class Room {
  readonly id: string;
  readonly title: string;
  readonly seats = new Set<Seat>();
  /** The latest presence of each seat that has sent one. */
  readonly presence = new Map<Seat, PresenceRequest>();
  /** People on the board through other instances, by tab (ADR-0010). */
  readonly remote = new Map<ClientId, Remote>();
  state: Sequencer | null = null;
  /** Locked by the facilitator: every change is refused (ADR-0009). */
  locked = false;
  /** Dropped from `Rooms`: a task that finds this must start over with a fresh room. */
  closed = false;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(id: string, title: string) {
    this.id = id;
    this.title = title;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  /** Everyone on the board, on any instance, by person. */
  people(): Set<string> {
    return new Set([
      ...[...this.seats].map((seat) => seat.author.id),
      ...[...this.remote.values()].map((remote) => remote.presence.person.id),
    ]);
  }

  presenceOf(seat: Seat): Presence {
    const latest = this.presence.get(seat);
    return {
      clientId: seat.clientId,
      person: seat.author,
      cursor: latest?.cursor ?? null,
      editing: latest?.editing ?? null,
    };
  }

  /** The people this instance holds, one per tab. */
  local(): Presence[] {
    const people = new Map<ClientId, Presence>();
    for (const seat of this.seats) {
      people.set(seat.clientId, this.presenceOf(seat));
    }
    return [...people.values()];
  }

  /** Everyone on the board but the tab `clientId`: an older connection of it may linger. */
  everyoneBut(clientId: ClientId): Presence[] {
    const people = new Map<ClientId, Presence>();
    for (const remote of this.remote.values()) {
      people.set(remote.presence.clientId, remote.presence);
    }
    for (const presence of this.local()) {
      people.set(presence.clientId, presence);
    }
    people.delete(clientId);
    return [...people.values()];
  }

  holds(clientId: ClientId): boolean {
    return [...this.seats].some((seat) => seat.clientId === clientId);
  }

  /** Whether the tab is on the board through any instance. */
  has(clientId: ClientId): boolean {
    return this.holds(clientId) || this.remote.has(clientId);
  }

  /** Sends `frame` to every seat but `except`. */
  tellOthers(except: Seat | null, frame: ServerFrame): void {
    for (const other of this.seats) {
      if (other !== except) {
        other.peer.send(frame);
      }
    }
  }

  /** Moves to `next`, telling everyone here about each operation it adds, once. */
  advance(next: Sequencer): void {
    const from = this.state?.seq ?? next.seq;
    for (const entry of next.log) {
      if (entry.seq > from) {
        this.tellOthers(null, { type: "applied", entry });
      }
    }
    this.state = next;
  }
}

/** A cursor off the surface is no cursor; whole pixels are enforced by the protocol. */
function onSurface(point: Point | null): Point | null {
  return point !== null &&
    point.x >= 0 &&
    point.y >= 0 &&
    point.x <= LIMITS.canvas.width &&
    point.y <= LIMITS.canvas.height
    ? point
    : null;
}

/** What of an outcome is stored: applied and rejected operations; repeats store nothing. */
export function toStored(
  outcome: Outcome,
  after: Sequencer,
  clientId: ClientId,
): StoredOutcome | null {
  switch (outcome.kind) {
    case "applied":
      return {
        kind: "applied",
        entry: outcome.entry,
        snapshot: outcome.entry.seq % SNAPSHOT_EVERY === 0 ? after.board : null,
      };
    case "rejected":
      return { kind: "rejected", clientId, clientSeq: outcome.clientSeq, code: outcome.code };
    case "duplicate":
    case "out-of-order":
      return null;
  }
}

/**
 * The live boards of this process (ADR-0005). Other instances may hold rooms for the same
 * boards; storage orders the writes and the bus carries the news between them (ADR-0010).
 */
export class Rooms {
  readonly #boards: Boards;
  readonly #log: OperationLog;
  readonly #secrets: Secrets;
  readonly #clock: Clock;
  readonly #bus: Bus;
  readonly #instance: string;
  readonly #rooms = new Map<string, Room>();

  constructor(deps: {
    boards: Boards;
    log: OperationLog;
    secrets: Secrets;
    clock: Clock;
    /** How to reach other instances; none by default. */
    bus?: Bus;
    /** This instance's name on the bus. */
    instance?: string;
  }) {
    this.#boards = deps.boards;
    this.#log = deps.log;
    this.#secrets = deps.secrets;
    this.#clock = deps.clock;
    this.#bus = deps.bus ?? NO_BUS;
    this.#instance = deps.instance ?? "local";
  }

  /** Boards currently loaded in memory. */
  get live(): number {
    return this.#rooms.size;
  }

  /**
   * US-02: joins a board and sends the welcome with everything the client is missing.
   * Returns the seat, or why joining was refused.
   */
  async join(request: JoinRequest, peer: Peer): Promise<Seat | ErrorCode> {
    const name = normalizeName(request.participant.name);
    if (name === null) {
      return "invalid-name";
    }
    const stored = await this.#boards.find(request.board);
    const role = stored === null ? null : roleFor(stored, request.secret, this.#secrets);
    if (stored === null || role === null) {
      return "not-found";
    }
    const seat: Seat = {
      boardId: stored.id,
      peer,
      role,
      author: { id: request.participant.id, name },
      clientId: request.clientId,
    };

    for (;;) {
      const room = this.#room(stored.id, stored.title);
      const result = await room.run(async () => {
        if (room.closed) {
          return null;
        }
        if (room.state === null) {
          try {
            // Read again inside the room: a delete or lock may have landed since (ADR-0009).
            const fresh = await this.#boards.find(room.id);
            if (fresh === null) {
              this.#drop(room);
              return "not-found" as const;
            }
            room.locked = fresh.locked;
            room.state = restoreSequencer({
              ...(await this.#log.load(room.id, RETAIN)),
              retain: RETAIN,
            });
          } catch (error) {
            this.#drop(room);
            throw error;
          }
          this.#bus.publish({ type: "hello", board: room.id, from: this.#instance });
        }
        if (request.since > room.state.seq) {
          // The client saw changes from another instance this room has not heard of yet.
          room.advance(absorb(room.state, await this.#log.since(room.id, room.state.seq)));
        }
        const here = room.people();
        if (!here.has(seat.author.id) && here.size >= LIMITS.participantsPerBoard) {
          return "room-full" as const;
        }
        peer.send({
          type: "welcome",
          role,
          title: room.title,
          locked: room.locked,
          people: room.everyoneBut(seat.clientId),
          catchUp: catchUp(room.state, request.since),
        });
        room.seats.add(seat);
        // A tab that moved here from another instance is now only here.
        room.remote.delete(seat.clientId);
        const presence = room.presenceOf(seat);
        room.tellOthers(seat, { type: "presence", ...presence });
        this.#bus.publish({ type: "presence", board: room.id, from: this.#instance, presence });
        return seat;
      });
      if (result !== null) {
        return result;
      }
    }
  }

  /**
   * An operation from a seat: decided on the board as stored, stored, then broadcast
   * (ADR-0004, ADR-0005, ADR-0010).
   */
  async submit(seat: Seat, request: OpRequest): Promise<void> {
    const room = this.#rooms.get(seat.boardId);
    if (room === undefined) {
      return;
    }
    await room.run(async () => {
      const state = room.state;
      if (!room.seats.has(seat) || state === null) {
        return;
      }
      if (seat.role === "view") {
        seat.peer.send({ type: "rejected", clientSeq: request.clientSeq, code: "read-only" });
        return;
      }
      const decided: { sequencer: Sequencer; outcome: Outcome; locked: boolean }[] = [];
      let exists: boolean;
      try {
        exists = await this.#log.write(
          room.id,
          { seq: state.seq, clientId: seat.clientId },
          (missed) => {
            // Catch up with what other instances stored, then decide on that board.
            const current = absorb(
              state,
              missed.entries,
              new Map([[seat.clientId, missed.client ?? { last: 0, rejected: new Map() }]]),
            );
            const { sequencer, outcome } = submit(
              current,
              { clientId: seat.clientId, ...request },
              seat.author,
              this.#clock.now(),
              // Recorded like any refusal, so the client's numbers stay contiguous (ADR-0009).
              missed.locked ? "locked" : null,
            );
            decided.push({ sequencer, outcome, locked: missed.locked });
            return toStored(outcome, sequencer, seat.clientId);
          },
        );
      } catch (error) {
        // Memory may no longer match storage: everyone reconnects to a freshly loaded room.
        this.#fail(room);
        throw error;
      }
      const result = decided[0];
      if (!exists || result === undefined) {
        this.#remove(room);
        return;
      }
      this.#setLocked(room, result.locked);
      room.advance(result.sequencer);
      const { outcome } = result;
      if (outcome.kind === "rejected") {
        seat.peer.send({ type: "rejected", clientSeq: outcome.clientSeq, code: outcome.code });
      } else if (outcome.kind === "duplicate") {
        seat.peer.send(
          outcome.rejected === null
            ? { type: "ack", clientSeq: outcome.clientSeq }
            : { type: "rejected", clientSeq: outcome.clientSeq, code: outcome.rejected },
        );
      }
    });
  }

  /**
   * US-11 AC1: locks or unlocks a board. Storage orders it with the board's operations on
   * every instance; everyone on the board is told at once (ADR-0009, ADR-0010).
   */
  async lock(boardId: string, locked: boolean): Promise<void> {
    await this.#boards.setLocked(boardId, locked);
    const room = this.#rooms.get(boardId);
    await room?.run(() => {
      this.#setLocked(room, locked);
      return Promise.resolve();
    });
  }

  /** US-11 AC2: deletes a board; everyone on it, on any instance, is told and disconnected. */
  async delete(boardId: string): Promise<void> {
    await this.#boards.delete(boardId);
    const room = this.#rooms.get(boardId);
    await room?.run(() => {
      this.#remove(room);
      return Promise.resolve();
    });
  }

  /**
   * Where a seat points and what it types in, forwarded to everyone else when it changes
   * (ADR-0007). Never stored or sequenced, so it does not wait behind operations.
   */
  presence(seat: Seat, request: PresenceRequest): void {
    const room = this.#rooms.get(seat.boardId);
    if (!room?.seats.has(seat)) {
      return;
    }
    const next: PresenceRequest = {
      cursor: onSurface(request.cursor),
      editing: seat.role === "edit" && !room.locked ? request.editing : null,
    };
    // Joining told everyone "no cursor, not typing"; keepalives repeat the last one.
    const last = room.presence.get(seat) ?? { cursor: null, editing: null };
    room.presence.set(seat, next);
    if (
      last.editing === next.editing &&
      last.cursor?.x === next.cursor?.x &&
      last.cursor?.y === next.cursor?.y
    ) {
      return;
    }
    const presence = room.presenceOf(seat);
    room.tellOthers(seat, { type: "presence", ...presence });
    this.#bus.publish({ type: "presence", board: room.id, from: this.#instance, presence });
  }

  /** A seat's connection closed. The last one out unloads the room. */
  async leave(seat: Seat): Promise<void> {
    const room = this.#rooms.get(seat.boardId);
    if (room === undefined) {
      return;
    }
    await room.run(() => {
      // A seat from a dropped room is not in the reloaded one, and must not unload it.
      if (!room.seats.delete(seat)) {
        return Promise.resolve();
      }
      room.presence.delete(seat);
      if (!room.holds(seat.clientId)) {
        this.#bus.publish({
          type: "left",
          board: room.id,
          from: this.#instance,
          clientId: seat.clientId,
        });
      }
      if (room.seats.size === 0) {
        this.#drop(room);
      } else if (!room.has(seat.clientId)) {
        room.tellOthers(seat, { type: "left", clientId: seat.clientId });
      }
      return Promise.resolve();
    });
  }

  /** News from the bus: from other instances, or this one's own stored changes. */
  hear(announcement: Announcement): void {
    if (announcement.type === "resync") {
      for (const room of this.#rooms.values()) {
        this.#refresh(room);
      }
      return;
    }
    const room = this.#rooms.get(announcement.board);
    if (room === undefined || room.state === null || room.closed) {
      return;
    }
    switch (announcement.type) {
      case "applied":
        if (announcement.seq > room.state.seq) {
          this.#refresh(room);
        }
        return;
      case "locked":
        void room.run(() => {
          this.#setLocked(room, announcement.locked);
          return Promise.resolve();
        });
        return;
      case "deleted":
        void room.run(() => {
          this.#remove(room);
          return Promise.resolve();
        });
        return;
      default:
        break;
    }
    if (announcement.from === this.#instance) {
      return;
    }
    switch (announcement.type) {
      case "hello":
        this.#announcePeople(room);
        return;
      case "presence":
        this.#seen(room, announcement.presence, announcement.from);
        return;
      case "people":
        for (const presence of announcement.people) {
          this.#seen(room, presence, announcement.from);
        }
        return;
      case "left": {
        const known = room.remote.get(announcement.clientId);
        if (known?.from === announcement.from) {
          this.#forget(room, announcement.clientId);
        }
        return;
      }
    }
  }

  /**
   * Every few seconds: tells other instances who is here, and forgets people on other
   * instances that stopped confirming they are there (ADR-0010).
   */
  heartbeat(): void {
    const now = this.#clock.now();
    for (const room of this.#rooms.values()) {
      if (room.state === null || room.closed) {
        continue;
      }
      for (const [clientId, remote] of room.remote) {
        if (now - remote.heard > REMOTE_PRESENCE_MS) {
          this.#forget(room, clientId);
        }
      }
      this.#announcePeople(room);
    }
  }

  #announcePeople(room: Room): void {
    const people = room.local();
    for (let i = 0; i < people.length; i += PEOPLE_PER_ANNOUNCEMENT) {
      this.#bus.publish({
        type: "people",
        board: room.id,
        from: this.#instance,
        people: people.slice(i, i + PEOPLE_PER_ANNOUNCEMENT),
      });
    }
  }

  /** Someone on another instance is (still) on the board. */
  #seen(room: Room, presence: Presence, from: string): void {
    // A tab that moved here is no longer there, whatever that instance still says.
    if (room.holds(presence.clientId)) {
      return;
    }
    const known = room.remote.get(presence.clientId);
    room.remote.set(presence.clientId, { presence, from, heard: this.#clock.now() });
    if (known === undefined || !samePresence(known.presence, presence)) {
      room.tellOthers(null, { type: "presence", ...presence });
    }
  }

  #forget(room: Room, clientId: ClientId): void {
    room.remote.delete(clientId);
    if (!room.has(clientId)) {
      room.tellOthers(null, { type: "left", clientId });
    }
  }

  /** Reads and broadcasts what other instances stored for this room since it last looked. */
  #refresh(room: Room): void {
    room
      .run(async () => {
        const state = room.state;
        if (room.closed || state === null) {
          return;
        }
        room.advance(absorb(state, await this.#log.since(room.id, state.seq)));
      })
      .catch(() => {
        this.#fail(room);
      });
  }

  #setLocked(room: Room, locked: boolean): void {
    if (!room.closed && room.locked !== locked) {
      room.locked = locked;
      room.tellOthers(null, { type: "locked", locked });
    }
  }

  /** The board was deleted: everyone here is told and disconnected. */
  #remove(room: Room): void {
    if (room.closed) {
      return;
    }
    for (const seat of room.seats) {
      seat.peer.close("deleted");
    }
    this.#drop(room);
  }

  /** Storage failed: everyone reconnects to a freshly loaded room (ADR-0005). */
  #fail(room: Room): void {
    for (const seat of room.seats) {
      seat.peer.close("unavailable");
    }
    this.#drop(room);
  }

  #room(id: string, title: string): Room {
    let room = this.#rooms.get(id);
    if (room === undefined) {
      room = new Room(id, title);
      this.#rooms.set(id, room);
    }
    return room;
  }

  #drop(room: Room): void {
    room.closed = true;
    room.seats.clear();
    room.presence.clear();
    room.remote.clear();
    if (this.#rooms.get(room.id) === room) {
      this.#rooms.delete(room.id);
    }
  }
}
