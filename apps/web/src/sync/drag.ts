/** How often a drag in progress is sent to others (ADR-0006). */
export const DRAG_INTERVAL_MS = 50;

interface Point {
  readonly x: number;
  readonly y: number;
}

/**
 * Sends a drag at most once per interval: the first position at once, then the latest one
 * each interval, and always the final position when the drag ends.
 */
export class DragSender {
  readonly #send: (x: number, y: number) => void;
  readonly #interval: number;
  #latest: Point | null = null;
  #sent: Point | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(send: (x: number, y: number) => void, interval = DRAG_INTERVAL_MS) {
    this.#send = send;
    this.#interval = interval;
  }

  move(x: number, y: number): void {
    this.#latest = { x, y };
    if (this.#timer === null) {
      this.#flush();
      this.#timer = setTimeout(this.#tick, this.#interval);
    }
  }

  end(x: number, y: number): void {
    this.#latest = { x, y };
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#flush();
  }

  readonly #tick = (): void => {
    this.#timer = null;
    if (this.#flush()) {
      this.#timer = setTimeout(this.#tick, this.#interval);
    }
  };

  /** Sends the latest position if it was not sent yet; tells whether it sent. */
  #flush(): boolean {
    const latest = this.#latest;
    if (latest === null || (latest.x === this.#sent?.x && latest.y === this.#sent.y)) {
      return false;
    }
    this.#sent = latest;
    this.#send(latest.x, latest.y);
    return true;
  }
}
