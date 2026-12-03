import { ERROR_CODES, type ErrorCode, decodeClientFrame, encodeServerFrame } from "@trama/protocol";
import type { WebSocket } from "@fastify/websocket";
import type { FastifyBaseLogger } from "fastify";
import type { Clock, Peer } from "../application/ports.ts";
import type { Rooms, Seat } from "../application/rooms.ts";

/** Frames per second a connection may send on average, and in a burst (a drag sends many). */
export const RATE = { perSecond: 30, burst: 60 } as const;
/** Largest frame accepted; a full note edit is far below it. */
export const MAX_FRAME_BYTES = 64 * 1024;
/** How often a silent connection is checked; one missed pong ends it. */
export const HEARTBEAT_MS = 30_000;

/** WebSocket close code for an error: 4000 plus its place in `ERROR_CODES`. */
export function closeCodeOf(code: ErrorCode): number {
  return 4000 + ERROR_CODES.indexOf(code);
}

/** Refills continuously; each frame takes one token. */
export class TokenBucket {
  #tokens: number;
  #at: number;
  readonly #perMs: number;
  readonly #burst: number;

  constructor(perSecond: number, burst: number, now: number) {
    this.#perMs = perSecond / 1000;
    this.#burst = burst;
    this.#tokens = burst;
    this.#at = now;
  }

  take(now: number): boolean {
    this.#tokens = Math.min(this.#burst, this.#tokens + (now - this.#at) * this.#perMs);
    this.#at = Math.max(this.#at, now);
    if (this.#tokens < 1) {
      return false;
    }
    this.#tokens -= 1;
    return true;
  }
}

/**
 * One WebSocket connection. Frames are handled one at a time, in arrival order, so an
 * operation never overtakes the join before it.
 */
export function serveConnection(
  socket: WebSocket,
  deps: { rooms: Rooms; clock: Clock; log: FastifyBaseLogger },
): void {
  const { rooms, clock, log } = deps;
  const bucket = new TokenBucket(RATE.perSecond, RATE.burst, clock.now());
  let seat: Seat | null = null;
  let joining = false;
  let ended = false;
  let queue: Promise<void> = Promise.resolve();

  const peer: Peer = {
    send(frame) {
      if (!ended && socket.readyState === socket.OPEN) {
        socket.send(encodeServerFrame(frame));
      }
    },
    close(code) {
      if (ended) {
        return;
      }
      if (socket.readyState === socket.OPEN) {
        socket.send(encodeServerFrame({ type: "error", code }));
        socket.close(closeCodeOf(code), code);
      }
      ended = true;
    },
  };

  const handle = async (raw: string): Promise<void> => {
    if (ended) {
      return;
    }
    const frame = decodeClientFrame(raw);
    if (frame === null) {
      peer.close("invalid-message");
      return;
    }
    if (frame.type === "join") {
      if (seat !== null || joining) {
        peer.close("already-joined");
        return;
      }
      joining = true;
      const result = await rooms.join(frame, peer);
      if (typeof result === "string") {
        peer.close(result);
        return;
      }
      seat = result;
      return;
    }
    if (seat === null) {
      peer.close("not-joined");
      return;
    }
    await rooms.submit(seat, frame);
  };

  let alive = true;
  const heartbeat = setInterval(() => {
    if (!alive) {
      socket.terminate();
      return;
    }
    alive = false;
    socket.ping();
  }, HEARTBEAT_MS);
  socket.on("pong", () => {
    alive = true;
  });

  socket.on("message", (data, isBinary) => {
    alive = true;
    if (ended) {
      return;
    }
    if (isBinary) {
      peer.close("invalid-message");
      return;
    }
    if (!bucket.take(clock.now())) {
      peer.close("too-fast");
      return;
    }
    const raw = Buffer.isBuffer(data)
      ? data.toString("utf8")
      : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]).toString("utf8");
    queue = queue
      .then(() => handle(raw))
      .catch((error: unknown) => {
        // Rooms has already closed everyone on the board; this connection follows.
        log.error({ err: error }, "could not handle a frame");
        peer.close("unavailable");
      });
  });

  socket.on("close", () => {
    ended = true;
    clearInterval(heartbeat);
    queue = queue
      .then(async () => {
        if (seat !== null) {
          await rooms.leave(seat);
          seat = null;
        }
      })
      .catch((error: unknown) => {
        log.error({ err: error }, "could not leave a room");
      });
  });
}
