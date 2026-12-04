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
import type { ErrorCode, Point, Presence, Role, ServerFrame } from "@trama/protocol";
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

/** A live board: its sequencer and the people on it. Everything inside runs one at a time. */
class Room {
  readonly id: string;
  readonly title: string;
  readonly seats = new Set<Seat>();
  /** The latest presence of each seat that has sent one. */
  readonly presence = new Map<Seat, PresenceRequest>();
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

  people(): Set<string> {
    return new Set([...this.seats].map((seat) => seat.author.id));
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

  /** Sends `frame` to every seat but `except`. */
  tellOthers(except: Seat, frame: ServerFrame): void {
    for (const other of this.seats) {
      if (other !== except) {
        other.peer.send(frame);
      }
    }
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
        }
        const here = room.people();
        if (!here.has(seat.author.id) && here.size >= LIMITS.participantsPerBoard) {
          return "room-full" as const;
        }
        // One entry per tab: an older connection of this same tab is about to time out.
        const people = new Map<ClientId, Presence>();
        for (const other of room.seats) {
          if (other.clientId !== seat.clientId) {
            people.set(other.clientId, room.presenceOf(other));
          }
        }
        peer.send({
          type: "welcome",
          role,
          title: room.title,
          locked: room.locked,
          people: [...people.values()],
          catchUp: catchUp(room.state, request.since),
        });
        room.seats.add(seat);
        room.tellOthers(seat, { type: "presence", ...room.presenceOf(seat) });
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
        // Recorded like any refusal, so the client's numbers stay contiguous (ADR-0009).
        room.locked ? "locked" : null,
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

  /**
   * US-11 AC1: locks or unlocks a board, in order with its operations: everything handled
   * after this is refused, and everyone on the board is told at once (ADR-0009).
   */
  async lock(boardId: string, title: string, locked: boolean): Promise<void> {
    await this.#exclusive(boardId, title, async (room) => {
      await this.#boards.setLocked(boardId, locked);
      const changed = room.locked !== locked;
      room.locked = locked;
      if (changed) {
        for (const seat of room.seats) {
          seat.peer.send({ type: "locked", locked });
        }
      }
    });
  }

  /** US-11 AC2: deletes a board; everyone on it is told and disconnected. */
  async delete(boardId: string, title: string): Promise<void> {
    await this.#exclusive(boardId, title, async (room) => {
      await this.#boards.delete(boardId);
      for (const seat of room.seats) {
        seat.peer.close("deleted");
      }
      this.#drop(room);
    });
  }

  /**
   * Runs `task` inside the board's room, loaded or not, so it is ordered with joins and
   * operations. A room made only for this is dropped again afterwards.
   */
  async #exclusive(id: string, title: string, task: (room: Room) => Promise<void>): Promise<void> {
    for (;;) {
      const room = this.#room(id, title);
      const done = await room.run(async () => {
        if (room.closed) {
          return false;
        }
        try {
          await task(room);
        } finally {
          if (room.seats.size === 0) {
            this.#drop(room);
          }
        }
        return true;
      });
      if (done) {
        return;
      }
    }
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
    room.tellOthers(seat, { type: "presence", ...room.presenceOf(seat) });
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
      if (room.seats.size === 0) {
        this.#drop(room);
      } else if (![...room.seats].some((other) => other.clientId === seat.clientId)) {
        room.tellOthers(seat, { type: "left", clientId: seat.clientId });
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
    room.presence.clear();
    if (this.#rooms.get(room.id) === room) {
      this.#rooms.delete(room.id);
    }
  }
}
