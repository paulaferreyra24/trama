/**
 * Protocol clients over real sockets for integration tests, driven by the same client code
 * the web app uses (`packages/board` replicas).
 */
import {
  type Operation,
  type Replica,
  act,
  createReplica,
  disconnect,
  join,
  receive,
} from "@trama/board";
import {
  type ClientFrame,
  type ServerFrame,
  decodeServerFrame,
  encodeClientFrame,
} from "@trama/protocol";

export interface Created {
  id: string;
  editSecret: string;
  viewSecret: string;
}

/** Resolves when `ready()` holds, checking every few milliseconds. */
export async function until(ready: () => boolean, what: string, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!ready()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export type PresenceFrame = Extract<ServerFrame, { type: "presence" | "left" }>;

/** A raw protocol client on a real WebSocket. Presence is read apart from everything else. */
export class Socket {
  readonly frames: ServerFrame[] = [];
  readonly presence: PresenceFrame[] = [];
  closeCode: number | null = null;
  readonly #socket: WebSocket;
  #read = 0;
  #readPresence = 0;

  constructor(url: string) {
    this.#socket = new WebSocket(url);
    this.#socket.addEventListener("message", (event) => {
      const frame = decodeServerFrame(String(event.data));
      if (frame === null) {
        return;
      }
      if (frame.type === "presence" || frame.type === "left") {
        this.presence.push(frame);
      } else {
        this.frames.push(frame);
      }
    });
    this.#socket.addEventListener("close", (event) => {
      this.closeCode = event.code;
    });
  }

  async open(): Promise<this> {
    await until(() => this.#socket.readyState === WebSocket.OPEN, "the socket to open");
    return this;
  }

  send(frame: ClientFrame): void {
    this.#socket.send(encodeClientFrame(frame));
  }

  async frame(): Promise<ServerFrame | undefined> {
    await until(() => this.frames.length > this.#read || this.closeCode !== null, "a frame");
    return this.frames[this.#read++];
  }

  async presenceFrame(timeout?: number): Promise<PresenceFrame | undefined> {
    await until(() => this.presence.length > this.#readPresence, "a presence frame", timeout);
    return this.presence[this.#readPresence++];
  }

  close(): void {
    this.#socket.close();
  }
}

/** One person in a browser tab: a replica of the board, kept in step over a socket. */
export class Person {
  replica: Replica;
  /** Where the next connection goes; a test may point it at another instance. */
  url: string;
  readonly #board: Created;
  #socket: WebSocket | null = null;
  #keepalive: ReturnType<typeof setInterval> | null = null;
  errors: string[] = [];

  constructor(url: string, board: Created, name: string) {
    this.url = url;
    this.#board = board;
    this.replica = createReplica(`${name}-tab`, { id: name, name });
  }

  connect(): void {
    const joined = join(this.replica);
    this.replica = joined.replica;
    const socket = new WebSocket(this.url);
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
      // A silent connection is closed after a few seconds (ADR-0007).
      this.#keepalive = setInterval(() => {
        socket.send(encodeClientFrame({ type: "presence", cursor: null, editing: null }));
      }, 1_500);
    });
    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket) {
        return;
      }
      const frame = decodeServerFrame(String(event.data));
      if (frame === null || frame.type === "error") {
        this.errors.push(frame === null ? "undecodable" : frame.code);
        return;
      }
      if (frame.type === "presence" || frame.type === "left" || frame.type === "locked") {
        return;
      }
      const result = receive(this.replica, frame);
      this.replica = result.replica;
      for (const submission of result.send) {
        this.#send(submission);
      }
    });
  }

  /** The connection drops: whatever was in flight is lost. */
  drop(): void {
    this.#stopKeepalive();
    this.#socket?.close();
    this.#socket = null;
    this.replica = disconnect(this.replica);
  }

  do(op: Operation): void {
    const result = act(this.replica, op, Date.now());
    this.replica = result.replica;
    if (result.send !== null) {
      this.#send(result.send);
    }
  }

  settled(): boolean {
    return this.replica.phase === "online" && this.replica.pending.length === 0;
  }

  close(): void {
    this.#stopKeepalive();
    this.#socket?.close();
  }

  #stopKeepalive(): void {
    if (this.#keepalive !== null) {
      clearInterval(this.#keepalive);
      this.#keepalive = null;
    }
  }

  #send(submission: { clientSeq: number; base: number; op: Operation }): void {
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
