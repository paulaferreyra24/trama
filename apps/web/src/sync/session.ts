import {
  type Author,
  type Blocked,
  type Board,
  type ClientId,
  type LocalRejection,
  type NoteId,
  type Operation,
  type RejectionCode,
  type Replica,
  type ReplicaEvent,
  type Step,
  type Submission,
  act,
  blocked,
  createReplica,
  disconnect,
  emptyBoard,
  join,
  mergeSteps,
  receive,
  stepFor,
  view,
} from "@trama/board";
import {
  type ErrorCode,
  type Point,
  type Presence,
  RETRYABLE,
  type Role,
  decodeServerFrame,
  encodeClientFrame,
} from "@trama/protocol";

/** First reconnect delay; it doubles up to `MAX_BACKOFF_MS` (ADR-0006). */
export const FIRST_BACKOFF_MS = 500;
export const MAX_BACKOFF_MS = 10_000;
/** A connection that leaves waiting changes unanswered this long is treated as dead. */
export const STALL_MS = 5_000;
/** A connected client says something at least this often, or the server drops it (ADR-0007). */
export const KEEPALIVE_MS = 1_500;
/** Cursor positions are sent at most this often. */
export const CURSOR_INTERVAL_MS = 100;
/** After moving a note, the cursor stays hidden this long: the note shows where it is. */
export const DRAG_QUIET_MS = 300;
/** Undo remembers this many of my changes (ADR-0008). */
export const UNDO_LIMIT = 100;

/** One connection attempt, whatever carries it. */
export interface Transport {
  send(data: string): void;
  close(): void;
}

export interface TransportEvents {
  open(): void;
  message(data: string): void;
  close(): void;
}

export type Connect = (events: TransportEvents) => Transport;

/** Connects with the browser's WebSocket. */
export function webSocket(url: string): Connect {
  return (events) => {
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => {
      events.open();
    });
    socket.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (typeof event.data === "string") {
        events.message(event.data);
      }
    });
    socket.addEventListener("close", () => {
      events.close();
    });
    return {
      send: (data) => {
        socket.send(data);
      },
      close: () => {
        socket.close();
      },
    };
  };
}

export type Status = "connecting" | "online" | "offline" | "failed";

/** Something the person should be told about. Refusals of deleted notes are never shown. */
export type Notice =
  | {
      readonly id: number;
      readonly type: "rejected";
      readonly op: Operation;
      readonly code: Exclude<RejectionCode, "note-gone">;
    }
  | {
      readonly id: number;
      readonly type: "overwritten";
      readonly noteId: NoteId;
      readonly by: Author;
    }
  | {
      readonly id: number;
      /** An undo or redo was skipped because the note changed since (US-09 AC2). */
      readonly type: "skipped";
      readonly action: "undo" | "redo";
      readonly blocked: Blocked;
    };

/** One entry of the undo or redo stack; `gesture` groups the moves of one drag. */
interface Entry {
  readonly step: Step;
  readonly gesture: string | null;
}

export interface SessionState {
  readonly status: Status;
  /** Why the session stopped, when `status` is "failed". */
  readonly error: ErrorCode | null;
  readonly role: Role | null;
  readonly title: string | null;
  /** What to show: the confirmed board with my waiting changes on top. */
  readonly board: Board;
  readonly pending: number;
  /** Notes whose text someone replaced without having seen mine (US-05 AC2). */
  readonly overwritten: ReadonlyMap<NoteId, Author>;
  readonly notices: readonly Notice[];
  /** Everyone else connected, one entry per tab; empty while offline. */
  readonly people: ReadonlyMap<ClientId, Presence>;
  /** The facilitator locked the board: nothing can be changed (US-11). */
  readonly locked: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

export interface SessionOptions {
  readonly board: string;
  readonly secret: string;
  readonly me: Author;
  readonly clientId: ClientId;
  readonly connect: Connect;
  /** For jitter; tests pass a constant. */
  readonly random?: () => number;
}

/**
 * One open board (ADR-0006): the connection, the replica, and reconnecting. Everything the
 * page shows comes from `state`, which is replaced, never changed, so React can compare it.
 */
export class BoardSession {
  readonly #options: SessionOptions;
  readonly #random: () => number;
  readonly #listeners = new Set<() => void>();
  #replica: Replica;
  #state: SessionState;
  #transport: Transport | null = null;
  /** Bumped per connection, so events from an old one are ignored. */
  #generation = 0;
  #lastError: ErrorCode | null = null;
  #attempts = 0;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #stall: ReturnType<typeof setTimeout> | null = null;
  #nextNotice = 1;
  #stopped = false;
  #cursor: Point | null = null;
  #editing: NoteId | null = null;
  #presenceSentAt = -Infinity;
  #movedAt = -Infinity;
  #cursorTimer: ReturnType<typeof setTimeout> | null = null;
  #keepalive: ReturnType<typeof setInterval> | null = null;
  #undo: Entry[] = [];
  #redo: Entry[] = [];

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#random = options.random ?? Math.random;
    this.#replica = createReplica(options.clientId, options.me);
    this.#state = {
      status: "connecting",
      error: null,
      role: null,
      title: null,
      board: emptyBoard(),
      pending: 0,
      overwritten: new Map(),
      notices: [],
      people: new Map(),
      locked: false,
      canUndo: false,
      canRedo: false,
    };
  }

  /** Who I am on this board. */
  get me(): Author {
    return this.#options.me;
  }

  get state(): SessionState {
    return this.#state;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly getState = (): SessionState => this.#state;

  /** Connects; after `stop`, connects again with the same replica (React may do this). */
  start(): void {
    this.#stopped = false;
    if (this.#transport === null && this.#retry === null && this.#state.status !== "failed") {
      this.#connect();
    }
  }

  stop(): void {
    this.#stopped = true;
    this.#clearTimers();
    this.#generation++;
    this.#transport?.close();
    this.#transport = null;
    this.#replica = disconnect(this.#replica);
  }

  /**
   * Makes a change: shown at once, sent when connected, resent until the server answers.
   * Returns why it cannot be made, if `check` refuses it here already. Changes passed the
   * same `gesture` (the moves of one drag) undo as one.
   */
  do(op: Operation, gesture: string | null = null): LocalRejection | null {
    const step = stepFor(view(this.#replica), op, this.#options.me.id);
    return this.#make(op, () => {
      if (step === null) {
        return;
      }
      const top = this.#undo.at(-1);
      if (gesture !== null && top?.gesture === gesture) {
        this.#undo[this.#undo.length - 1] = { step: mergeSteps(top.step, step), gesture };
      } else {
        this.#undo = [...this.#undo, { step, gesture }].slice(-UNDO_LIMIT);
      }
      this.#redo = [];
    });
  }

  /**
   * Reverts my last change, unless someone changed that note since: then the step is
   * dropped and I am told why (US-09, ADR-0008).
   */
  undo(): LocalRejection | null {
    return this.#travel("undo");
  }

  /** Makes again the change I last undid, on the same terms as `undo`. */
  redo(): LocalRejection | null {
    return this.#travel("redo");
  }

  #travel(action: "undo" | "redo"): LocalRejection | null {
    const from = action === "undo" ? this.#undo : this.#redo;
    const entry = from.at(-1);
    if (entry === undefined) {
      return null;
    }
    const guard = action === "undo" ? entry.step.after : entry.step.before;
    const why = blocked(view(this.#replica), guard, this.#options.me.id);
    if (why !== null) {
      from.pop();
      this.#update({
        notices: [
          ...this.#state.notices,
          { id: this.#nextNotice++, type: "skipped", action, blocked: why },
        ],
      });
      return null;
    }
    return this.#make(action === "undo" ? entry.step.undo : entry.step.redo, () => {
      from.pop();
      (action === "undo" ? this.#redo : this.#undo).push({ step: entry.step, gesture: null });
    });
  }

  /** Applies and sends a change; `remember` updates the undo stacks once it is made. */
  #make(op: Operation, remember: () => void): LocalRejection | null {
    if (this.#state.role === "view" || this.#state.status === "failed") {
      return "read-only";
    }
    if (this.#state.locked) {
      return "locked";
    }
    const result = act(this.#replica, op, Date.now());
    if (result.rejected !== null) {
      return result.rejected;
    }
    this.#replica = result.replica;
    remember();
    if (result.send !== null) {
      this.#send([result.send]);
    }
    if (op.type === "note.move") {
      this.#movedAt = Date.now();
      this.point(null);
    }
    if (op.type === "note.edit" && this.#state.overwritten.has(op.id)) {
      const overwritten = new Map(this.#state.overwritten);
      overwritten.delete(op.id);
      this.#update({ overwritten });
    } else {
      this.#update({});
    }
    return null;
  }

  /**
   * Where my pointer is on the surface, or null when it left. Sent at most every 100 ms, and
   * not while I am dragging a note (ADR-0007).
   */
  point(cursor: Point | null): void {
    if (cursor !== null && Date.now() - this.#movedAt < DRAG_QUIET_MS) {
      return;
    }
    if (cursor?.x === this.#cursor?.x && cursor?.y === this.#cursor?.y) {
      return;
    }
    this.#cursor = cursor;
    if (this.#cursorTimer === null) {
      const wait = this.#presenceSentAt + CURSOR_INTERVAL_MS - Date.now();
      if (wait <= 0) {
        this.#sendPresence();
      } else {
        this.#cursorTimer = setTimeout(() => {
          this.#cursorTimer = null;
          this.#sendPresence();
        }, wait);
      }
    }
  }

  /** The note I am typing in, or null; others see it at once. */
  editing(noteId: NoteId | null): void {
    if (noteId !== this.#editing) {
      this.#editing = noteId;
      this.#sendPresence();
    }
  }

  dismiss(noticeId: number): void {
    this.#update({ notices: this.#state.notices.filter((notice) => notice.id !== noticeId) });
  }

  /** Forgets that a note's text was replaced, once the person has seen it. */
  acknowledge(noteId: NoteId): void {
    if (this.#state.overwritten.has(noteId)) {
      const overwritten = new Map(this.#state.overwritten);
      overwritten.delete(noteId);
      this.#update({ overwritten });
    }
  }

  #connect(): void {
    this.#retry = null;
    this.#lastError = null;
    const generation = ++this.#generation;
    const joined = join(this.#replica);
    this.#replica = joined.replica;
    const current = (): boolean => generation === this.#generation;
    this.#transport = this.#options.connect({
      open: () => {
        if (!current()) {
          return;
        }
        this.#transport?.send(
          encodeClientFrame({
            type: "join",
            board: this.#options.board,
            secret: this.#options.secret,
            participant: this.#options.me,
            clientId: this.#options.clientId,
            since: joined.since,
          }),
        );
      },
      message: (data) => {
        if (current()) {
          this.#receive(data);
        }
      },
      close: () => {
        if (current()) {
          this.#closed();
        }
      },
    });
  }

  #receive(data: string): void {
    const frame = decodeServerFrame(data);
    if (frame === null) {
      this.#drop();
      return;
    }
    this.#clearStall();
    if (frame.type === "error") {
      this.#lastError = frame.code;
      return;
    }
    if (frame.type === "presence" || frame.type === "left") {
      const people = new Map(this.#state.people);
      if (frame.type === "left") {
        people.delete(frame.clientId);
      } else if (frame.clientId !== this.#options.clientId) {
        const { clientId, person, cursor, editing } = frame;
        people.set(clientId, { clientId, person, cursor, editing });
      }
      this.#update({ people });
      return;
    }
    if (frame.type === "locked") {
      this.#update({ locked: frame.locked });
      return;
    }
    const result = receive(this.#replica, frame);
    this.#replica = result.replica;
    const welcome: Partial<SessionState> =
      frame.type === "welcome"
        ? {
            status: "online",
            role: frame.role,
            title: frame.title,
            locked: frame.locked,
            people: new Map(
              frame.people
                .filter((person) => person.clientId !== this.#options.clientId)
                .map((person) => [person.clientId, person]),
            ),
          }
        : {};
    if (frame.type === "welcome") {
      this.#attempts = 0;
      this.#startKeepalive();
    }
    this.#update({ ...welcome, ...this.#events(result.events) });
    if (result.events.some((event) => event.type === "out-of-sync")) {
      this.#drop();
      return;
    }
    this.#send(result.send);
    this.#watch();
  }

  #events(events: readonly ReplicaEvent[]): Pick<SessionState, "notices" | "overwritten"> {
    let notices = this.#state.notices;
    let overwritten = this.#state.overwritten;
    for (const event of events) {
      // Changes waiting when a lock lands are all refused; one notice says it (ADR-0009).
      const repeated =
        event.type === "rejected" &&
        event.code === "locked" &&
        notices.some((notice) => notice.type === "rejected" && notice.code === "locked");
      if (repeated) {
        continue;
      }
      if (event.type === "rejected" && event.code !== "note-gone") {
        notices = [
          ...notices,
          { id: this.#nextNotice++, type: "rejected", op: event.op, code: event.code },
        ];
      } else if (event.type === "overwritten") {
        overwritten = new Map(overwritten).set(event.noteId, event.by);
        notices = [
          ...notices,
          { id: this.#nextNotice++, type: "overwritten", noteId: event.noteId, by: event.by },
        ];
      }
    }
    return { notices, overwritten };
  }

  #send(submissions: readonly Submission[]): void {
    if (this.#transport === null || submissions.length === 0) {
      return;
    }
    for (const submission of submissions) {
      this.#transport.send(
        encodeClientFrame({
          type: "op",
          clientSeq: submission.clientSeq,
          base: submission.base,
          op: submission.op,
        }),
      );
    }
    this.#watch();
  }

  /** Tells the others where I point and what I type in, if I am on the board. */
  #sendPresence(): void {
    if (this.#transport === null || this.#replica.phase !== "online") {
      return;
    }
    this.#presenceSentAt = Date.now();
    this.#transport.send(
      encodeClientFrame({
        type: "presence",
        cursor: this.#cursor,
        // A view link never shows as typing (ADR-0007).
        editing: this.#state.role === "edit" ? this.#editing : null,
      }),
    );
  }

  /** Says where I am now, and keeps saying it so the server knows I am still here. */
  #startKeepalive(): void {
    this.#stopKeepalive();
    if (this.#cursor !== null || this.#editing !== null) {
      this.#sendPresence();
    }
    this.#keepalive = setInterval(() => {
      this.#sendPresence();
    }, KEEPALIVE_MS);
  }

  #stopKeepalive(): void {
    if (this.#keepalive !== null) {
      clearInterval(this.#keepalive);
      this.#keepalive = null;
    }
  }

  /** While changes wait for an answer, a silent connection is presumed dead. */
  #watch(): void {
    if (
      this.#stall === null &&
      this.#replica.phase === "online" &&
      this.#replica.pending.length > 0
    ) {
      this.#stall = setTimeout(() => {
        this.#stall = null;
        this.#drop();
      }, STALL_MS);
    }
  }

  /** Gives up on the current connection and reconnects. */
  #drop(): void {
    this.#generation++;
    this.#transport?.close();
    this.#closed();
  }

  #closed(): void {
    this.#transport = null;
    this.#clearStall();
    this.#stopKeepalive();
    this.#replica = disconnect(this.#replica);
    // Whoever was here may have left meanwhile; the next welcome says who is.
    if (this.#state.people.size > 0) {
      this.#update({ people: new Map() });
    }
    if (this.#stopped) {
      return;
    }
    const error = this.#lastError;
    if (error !== null && !RETRYABLE.has(error)) {
      this.#update({ status: "failed", error });
      return;
    }
    const delay = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** this.#attempts);
    this.#attempts++;
    this.#retry = setTimeout(
      () => {
        this.#connect();
      },
      delay * (0.5 + this.#random() / 2),
    );
    this.#update({ status: "offline" });
  }

  #clearStall(): void {
    if (this.#stall !== null) {
      clearTimeout(this.#stall);
      this.#stall = null;
    }
  }

  #clearTimers(): void {
    this.#clearStall();
    this.#stopKeepalive();
    if (this.#cursorTimer !== null) {
      clearTimeout(this.#cursorTimer);
      this.#cursorTimer = null;
    }
    if (this.#retry !== null) {
      clearTimeout(this.#retry);
      this.#retry = null;
    }
  }

  #update(changes: Partial<SessionState>): void {
    this.#state = {
      ...this.#state,
      ...changes,
      board: view(this.#replica),
      pending: this.#replica.pending.length,
      canUndo: this.#undo.length > 0,
      canRedo: this.#redo.length > 0,
    };
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
