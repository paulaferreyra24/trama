import {
  type Author,
  type ClientId,
  LIMITS,
  type Operation,
  type Sequencer,
  catchUp,
  normalizeName,
  restoreSequencer,
  submit,
} from "@trama/board";
import type { ErrorCode, Role } from "@trama/protocol";
import { roleFor } from "./boards.ts";
import type { Boards, Clock, OperationLog, Peer, Secrets } from "./ports.ts";

/** Operations a room keeps in memory for catching clients up; older clients get a snapshot. */
export const RETAIN = 1_000;
/** A snapshot is stored with every this-many operations (ADR-0005). */
export const SNAPSHOT_EVERY = 100;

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

export interface OpRequest {
  readonly clientSeq: number;
  readonly base: number;
  readonly op: Operation;
}

/** A live board: its sequencer and the people on it. Everything inside runs one at a time. */
class Room {
  readonly id: string;
  readonly title: string;
  readonly seats = new Set<Seat>();
  state: Sequencer | null = null;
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

  people(): Set<string> {
    return new Set([...this.seats].map((seat) => seat.author.id));
  }
}

/** The live boards of this process (ADR-0005). */
export class Rooms {
  readonly #boards: Boards;
  readonly #log: OperationLog;
  readonly #secrets: Secrets;
  readonly #clock: Clock;
  readonly #rooms = new Map<string, Room>();

  constructor(deps: { boards: Boards; log: OperationLog; secrets: Secrets; clock: Clock }) {
    this.#boards = deps.boards;
    this.#log = deps.log;
    this.#secrets = deps.secrets;
    this.#clock = deps.clock;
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
            room.state = restoreSequencer({
              ...(await this.#log.load(room.id, RETAIN)),
              retain: RETAIN,
            });
          } catch (error) {
            this.#drop(room);
            throw error;
          }
        }
        const people = room.people();
        if (!people.has(seat.author.id) && people.size >= LIMITS.participantsPerBoard) {
          return "room-full" as const;
        }
        peer.send({
          type: "welcome",
          role,
          title: room.title,
          catchUp: catchUp(room.state, request.since),
        });
        room.seats.add(seat);
        return seat;
      });
      if (result !== null) {
        return result;
      }
    }
  }

  /** An operation from a seat: decided, stored, then broadcast (ADR-0004, ADR-0005). */
  async submit(seat: Seat, request: OpRequest): Promise<void> {
    const room = this.#rooms.get(seat.boardId);
    if (room === undefined) {
      return;
    }
    await room.run(async () => {
      if (!room.seats.has(seat) || room.state === null) {
        return;
      }
      if (seat.role === "view") {
        seat.peer.send({ type: "rejected", clientSeq: request.clientSeq, code: "read-only" });
        return;
      }
      const { sequencer, outcome } = submit(
        room.state,
        { clientId: seat.clientId, ...request },
        seat.author,
        this.#clock.now(),
      );
      try {
        switch (outcome.kind) {
          case "applied": {
            const snapshot = outcome.entry.seq % SNAPSHOT_EVERY === 0 ? sequencer.board : null;
            await this.#log.write(room.id, { kind: "applied", entry: outcome.entry, snapshot });
            room.state = sequencer;
            for (const other of room.seats) {
              other.peer.send({ type: "applied", entry: outcome.entry });
            }
            return;
          }
          case "rejected":
            await this.#log.write(room.id, {
              kind: "rejected",
              clientId: seat.clientId,
              clientSeq: outcome.clientSeq,
              code: outcome.code,
            });
            room.state = sequencer;
            seat.peer.send({ type: "rejected", clientSeq: outcome.clientSeq, code: outcome.code });
            return;
          case "duplicate":
            seat.peer.send(
              outcome.rejected === null
                ? { type: "ack", clientSeq: outcome.clientSeq }
                : { type: "rejected", clientSeq: outcome.clientSeq, code: outcome.rejected },
            );
            return;
          case "out-of-order":
            return;
        }
      } catch (error) {
        // Memory may no longer match storage: everyone reconnects to a freshly loaded room.
        for (const other of room.seats) {
          other.peer.close("unavailable");
        }
        this.#drop(room);
        throw error;
      }
    });
  }

  /** A seat's connection closed. The last one out unloads the room. */
  async leave(seat: Seat): Promise<void> {
    const room = this.#rooms.get(seat.boardId);
    if (room === undefined) {
      return;
    }
    await room.run(() => {
      // A seat from a dropped room is not in the reloaded one, and must not unload it.
      if (room.seats.delete(seat) && room.seats.size === 0) {
        this.#drop(room);
      }
      return Promise.resolve();
    });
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
    if (this.#rooms.get(room.id) === room) {
      this.#rooms.delete(room.id);
    }
  }
}
