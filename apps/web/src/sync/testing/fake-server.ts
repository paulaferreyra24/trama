// A server in memory, built on the same sequencer as the real one, for session tests. Frames
// wait in each connection until the test calls `process()`, so tests decide the timing.
import { type Sequencer, catchUp, createSequencer, submit } from "@trama/board";
import {
  type ClientFrame,
  type ErrorCode,
  type Presence,
  type Role,
  type ServerFrame,
  decodeClientFrame,
  encodeServerFrame,
} from "@trama/protocol";
import type { Connect, Transport, TransportEvents } from "../session.ts";

export class FakeConnection implements Transport {
  readonly inbox: string[] = [];
  closed = false;
  joined: { clientId: string; author: { id: string; name: string } } | null = null;
  /** Presence messages this connection sent, oldest first. */
  readonly presence: Omit<Extract<ClientFrame, { type: "presence" }>, "type">[] = [];
  readonly #events: TransportEvents;

  constructor(events: TransportEvents) {
    this.#events = events;
  }

  send(data: string): void {
    if (!this.closed) {
      this.inbox.push(data);
    }
  }

  /** The client gave up on this connection; the browser would not report it back. */
  close(): void {
    this.closed = true;
  }

  open(): void {
    this.#events.open();
  }

  deliver(frame: ServerFrame): void {
    if (!this.closed) {
      this.#events.message(encodeServerFrame(frame));
    }
  }

  /** The network drops the connection. */
  cut(): void {
    if (!this.closed) {
      this.closed = true;
      this.#events.close();
    }
  }

  fail(code: ErrorCode): void {
    this.deliver({ type: "error", code });
    this.cut();
  }
}

export class FakeServer {
  state: Sequencer = createSequencer({ retain: 100 });
  readonly connections: FakeConnection[] = [];
  role: Role = "edit";
  title = "Retro";
  /** Locked boards refuse every change (ADR-0009). */
  locked = false;
  /** Who else the welcome says is on the board. */
  people: Presence[] = [];
  /** When set, `join` answers with this error instead of a welcome. */
  refuse: ErrorCode | null = null;
  /** When false, operations are applied but no answer is sent (a lost answer). */
  answer = true;

  readonly connect: Connect = (events) => {
    const connection = new FakeConnection(events);
    this.connections.push(connection);
    return connection;
  };

  get last(): FakeConnection {
    const connection = this.connections.at(-1);
    if (connection === undefined) {
      throw new Error("nobody connected");
    }
    return connection;
  }

  /** Opens every pending connection and handles everything received, until quiet. */
  process(): void {
    for (let busy = true; busy;) {
      busy = false;
      for (const connection of this.connections) {
        const frames = connection.inbox.splice(0);
        busy ||= frames.length > 0;
        for (const raw of frames) {
          this.#handle(connection, raw);
        }
      }
    }
  }

  #handle(connection: FakeConnection, raw: string): void {
    const frame = decodeClientFrame(raw);
    if (frame === null || connection.closed) {
      return;
    }
    if (frame.type === "join") {
      if (this.refuse !== null) {
        connection.fail(this.refuse);
        return;
      }
      connection.joined = { clientId: frame.clientId, author: frame.participant };
      connection.deliver({
        type: "welcome",
        role: this.role,
        title: this.title,
        locked: this.locked,
        people: this.people,
        catchUp: catchUp(this.state, frame.since),
      });
      return;
    }
    const joined = connection.joined;
    if (joined === null) {
      return;
    }
    if (frame.type === "presence") {
      connection.presence.push({ cursor: frame.cursor, editing: frame.editing });
      return;
    }
    const { sequencer, outcome } = submit(
      this.state,
      { clientId: joined.clientId, clientSeq: frame.clientSeq, base: frame.base, op: frame.op },
      joined.author,
      1_800_000_000_000 + this.state.seq,
      this.locked ? "locked" : null,
    );
    this.state = sequencer;
    if (!this.answer) {
      return;
    }
    switch (outcome.kind) {
      case "applied":
        for (const other of this.connections) {
          if (other.joined !== null) {
            other.deliver({ type: "applied", entry: outcome.entry });
          }
        }
        return;
      case "rejected":
        connection.deliver({ type: "rejected", clientSeq: outcome.clientSeq, code: outcome.code });
        return;
      case "duplicate":
        connection.deliver(
          outcome.rejected === null
            ? { type: "ack", clientSeq: outcome.clientSeq }
            : { type: "rejected", clientSeq: outcome.clientSeq, code: outcome.rejected },
        );
        return;
      case "out-of-order":
        return;
    }
  }
}
