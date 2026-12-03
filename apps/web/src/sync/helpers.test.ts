import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DRAG_INTERVAL_MS, DragSender } from "./drag.ts";
import { Identity, randomId } from "./identity.ts";
import { boardLink, routeOf, socketUrl } from "./links.ts";

describe("DragSender", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the first position at once, then at most one per interval, then the end", () => {
    const sent: [number, number][] = [];
    const drag = new DragSender((x, y) => sent.push([x, y]));

    drag.move(1, 1);
    drag.move(2, 2);
    drag.move(3, 3);
    expect(sent).toEqual([[1, 1]]);

    vi.advanceTimersByTime(DRAG_INTERVAL_MS);
    expect(sent).toEqual([
      [1, 1],
      [3, 3],
    ]);

    drag.move(4, 4);
    drag.end(5, 5);
    vi.advanceTimersByTime(DRAG_INTERVAL_MS * 3);
    expect(sent).toEqual([
      [1, 1],
      [3, 3],
      [5, 5],
    ]);
  });

  it("does not resend a position that was already sent", () => {
    const sent: [number, number][] = [];
    const drag = new DragSender((x, y) => sent.push([x, y]));

    drag.move(1, 1);
    vi.advanceTimersByTime(DRAG_INTERVAL_MS * 3);
    drag.end(1, 1);

    expect(sent).toEqual([[1, 1]]);
  });
});

describe("links", () => {
  it("reads a board and its secret from the path and fragment", () => {
    expect(routeOf("/", "")).toEqual({ page: "home" });
    expect(routeOf("/b/abc_-1", "#s3cret")).toEqual({
      page: "board",
      id: "abc_-1",
      secret: "s3cret",
    });
    expect(routeOf("/b/abc", "")).toEqual({ page: "not-found" });
    expect(routeOf("/b/a%20b", "#s")).toEqual({ page: "not-found" });
    expect(routeOf("/elsewhere", "")).toEqual({ page: "not-found" });
  });

  it("builds links and the socket address", () => {
    expect(boardLink("https://trama.app", "b1", "s1")).toBe("https://trama.app/b/b1#s1");
    expect(socketUrl({ protocol: "https:", host: "trama.app" })).toBe("wss://trama.app/ws");
    expect(socketUrl({ protocol: "http:", host: "localhost:5173" })).toBe("ws://localhost:5173/ws");
  });
});

describe("Identity", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("remembers the name, a stable participant id and facilitator keys", () => {
    const identity = new Identity(localStorage);

    expect(identity.name()).toBeNull();
    identity.rememberName("Ana");
    identity.rememberFacilitatorKey("b1", "key");
    const id = identity.participantId;

    const again = new Identity(localStorage);
    expect(again.name()).toBe("Ana");
    expect(again.participantId).toBe(id);
    expect(again.facilitatorKey("b1")).toBe("key");
    expect(again.facilitatorKey("b2")).toBeNull();
  });

  it("makes ids the server accepts", () => {
    const ids = new Set(Array.from({ length: 100 }, () => randomId()));

    expect(ids.size).toBe(100);
    for (const id of ids) {
      expect(id).toMatch(/^[A-Za-z0-9_-]{16}$/u);
    }
  });
});
