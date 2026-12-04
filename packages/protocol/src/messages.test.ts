import { type Sequenced, apply, emptyBoard, toSnapshot } from "@trama/board";
import { describe, expect, it } from "vitest";
import {
  type ClientFrame,
  type ServerFrame,
  decodeClientFrame,
  decodeServerFrame,
  encodeClientFrame,
  encodeServerFrame,
} from "./messages.ts";

const ANA = { id: "p-ana", name: "Ana" };

const entry: Sequenced = {
  seq: 1,
  clientId: "tab-a",
  clientSeq: 1,
  base: 0,
  change: {
    op: { type: "note.create", id: "n1", x: 10, y: 20, text: "Idea", color: "blue" },
    by: ANA,
    at: 1_700_000_000_000,
  },
};

describe("client frames", () => {
  const join: ClientFrame = {
    type: "join",
    board: "b1",
    secret: "s3cret",
    participant: ANA,
    clientId: "tab-a",
    since: 0,
  };

  it.each<ClientFrame>([
    join,
    { type: "op", clientSeq: 1, base: 0, op: entry.change.op },
    { type: "op", clientSeq: 2, base: 1, op: { type: "vote.add", id: "n1" } },
    { type: "op", clientSeq: 3, base: 1, op: { type: "note.restore", id: "n1" } },
    { type: "presence", cursor: { x: 10, y: 20 }, editing: "n1" },
    { type: "presence", cursor: null, editing: null },
  ])("round-trips $type", (frame) => {
    expect(decodeClientFrame(encodeClientFrame(frame))).toEqual(frame);
  });

  it("drops fields it does not know", () => {
    expect(decodeClientFrame(JSON.stringify({ ...join, admin: true }))).toEqual(join);
  });

  it.each([
    ["not JSON", "{"],
    ["an unknown type", JSON.stringify({ type: "hello" })],
    ["a missing field", JSON.stringify({ ...join, clientId: undefined })],
    ["a bad id", JSON.stringify({ ...join, clientId: "a b" })],
    ["a negative sequence", JSON.stringify({ ...join, since: -1 })],
    ["a fractional sequence", JSON.stringify({ ...join, since: 1.5 })],
    ["a huge secret", JSON.stringify({ ...join, secret: "x".repeat(201) })],
    [
      "an unknown operation",
      JSON.stringify({ type: "op", clientSeq: 1, base: 0, op: { type: "note.burn", id: "n1" } }),
    ],
    [
      "a color outside the palette",
      JSON.stringify({
        type: "op",
        clientSeq: 1,
        base: 0,
        op: { type: "note.recolor", id: "n1", color: "red" },
      }),
    ],
    [
      "a number as text",
      JSON.stringify({
        type: "op",
        clientSeq: "1",
        base: 0,
        op: { type: "note.delete", id: "n1" },
      }),
    ],
    ["null", "null"],
  ])("refuses %s", (_, raw) => {
    expect(decodeClientFrame(raw)).toBeNull();
  });
});

describe("server frames", () => {
  it.each<ServerFrame>([
    {
      type: "welcome",
      role: "edit",
      title: "Retro",
      locked: false,
      people: [
        {
          clientId: "tab-b",
          person: { id: "p2", name: "Ben" },
          cursor: { x: 5, y: 6 },
          editing: "n1",
        },
        { clientId: "tab-c", person: { id: "p3", name: "Cy" }, cursor: null, editing: null },
      ],
      catchUp: { kind: "entries", entries: [entry] },
    },
    {
      type: "presence",
      clientId: "tab-b",
      person: { id: "p2", name: "Ben" },
      cursor: { x: 120, y: 40 },
      editing: null,
    },
    { type: "left", clientId: "tab-b" },
    { type: "locked", locked: true },
    { type: "error", code: "deleted" },
    { type: "rejected", clientSeq: 5, code: "locked" },
    { type: "applied", entry },
    { type: "ack", clientSeq: 3 },
    { type: "rejected", clientSeq: 3, code: "board-full" },
    { type: "rejected", clientSeq: 4, code: "read-only" },
    { type: "error", code: "not-found" },
  ])("round-trips $type", (frame) => {
    expect(decodeServerFrame(encodeServerFrame(frame))).toEqual(frame);
  });

  it("sends a snapshot as plain JSON and turns it back into a board", () => {
    const board = apply(emptyBoard(), entry.change);
    const frame: ServerFrame = {
      type: "welcome",
      role: "view",
      title: "Retro",
      locked: true,
      people: [],
      catchUp: { kind: "snapshot", board, seq: 1 },
    };

    const wire: unknown = JSON.parse(encodeServerFrame(frame));
    const decoded = decodeServerFrame(encodeServerFrame(frame));

    expect(wire).toMatchObject({ catchUp: { board: toSnapshot(board) } });
    expect(decoded).toEqual(frame);
  });

  it("refuses an unknown error code", () => {
    expect(decodeServerFrame(JSON.stringify({ type: "error", code: "oops" }))).toBeNull();
  });
});
