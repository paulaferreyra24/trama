import {
  type Author,
  type Board,
  type ClientId,
  type LocalRejection,
  type NoteId,
  type Operation,
  type RejectionCode,
  type Replica,
  type ReplicaEvent,
  type Submission,
  act,
  createReplica,
  disconnect,
  emptyBoard,
  join,
  receive,
  view,
} from "@trama/board";
import {
  type ErrorCode,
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
    };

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
    };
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
   * Returns why it cannot be made, if `check` refuses it here already.
   */
  do(op: Operation): LocalRejection | null {
    if (this.#state.role === "view" || this.#state.status === "failed") {
      return "read-only";
    }
    const result = act(this.#replica, op, Date.now());
    if (result.rejected !== null) {
      return result.rejected;
    }
    this.#replica = result.replica;
    if (result.send !== null) {
      this.#send([result.send]);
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
    const result = receive(this.#replica, frame);
    this.#replica = result.replica;
    const welcome: Partial<SessionState> =
      frame.type === "welcome" ? { status: "online", role: frame.role, title: frame.title } : {};
    if (frame.type === "welcome") {
      this.#attempts = 0;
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
    this.#replica = disconnect(this.#replica);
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
    };
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
