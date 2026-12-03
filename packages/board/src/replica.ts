import { LIMITS } from "./limits.ts";
import { type Author, type Board, type NoteId, emptyBoard } from "./model.ts";
import { type Operation, type RejectionCode, apply, check } from "./operations.ts";
import type { CatchUp, ClientId, Sequenced, Submission } from "./sequencer.ts";

/** What the server sends a client (the transport adds its own framing). */
export type ServerMessage =
  | { readonly type: "welcome"; readonly catchUp: CatchUp }
  | { readonly type: "applied"; readonly entry: Sequenced }
  | { readonly type: "ack"; readonly clientSeq: number }
  | { readonly type: "rejected"; readonly clientSeq: number; readonly code: RejectionCode };

/** An operation made here that the server has not settled yet. */
export interface Waiting {
  readonly clientSeq: number;
  readonly base: number;
  readonly op: Operation;
  readonly at: number;
}

export type Phase = "offline" | "joining" | "online";

/**
 * One client's copy of a board (ADR-0002): what the server confirmed, in its order, plus the
 * operations made here that are still waiting. The user sees the waiting ones applied on top.
 */
export interface Replica {
  readonly clientId: ClientId;
  readonly me: Author;
  readonly phase: Phase;
  readonly confirmed: Board;
  readonly seq: number;
  readonly pending: readonly Waiting[];
  readonly nextClientSeq: number;
  /** Per note, the sequence number of my latest confirmed text edit (US-05 AC2). */
  readonly myEdits: ReadonlyMap<NoteId, number>;
}

export type ReplicaEvent =
  /** The server refused one of my operations; it is no longer shown. */
  | { readonly type: "rejected"; readonly op: Operation; readonly code: RejectionCode }
  /** Someone who had not seen my text replaced it (US-05 AC2). */
  | { readonly type: "overwritten"; readonly noteId: NoteId; readonly by: Author }
  /** A gap in the server's order: this copy cannot continue and must join again. */
  | { readonly type: "out-of-sync" };

export type LocalRejection = RejectionCode | "too-many-pending";

export function createReplica(clientId: ClientId, me: Author): Replica {
  return {
    clientId,
    me,
    phase: "offline",
    confirmed: emptyBoard(),
    seq: 0,
    pending: [],
    nextClientSeq: 1,
    myEdits: new Map(),
  };
}

/** The board as this user sees it: confirmed, with their waiting operations on top. */
export function view(replica: Replica): Board {
  return replica.pending.reduce(
    (board, waiting) => apply(board, { op: waiting.op, by: replica.me, at: waiting.at }),
    replica.confirmed,
  );
}

function toSubmission(replica: Replica, waiting: Waiting): Submission {
  return {
    clientId: replica.clientId,
    clientSeq: waiting.clientSeq,
    base: waiting.base,
    op: waiting.op,
  };
}

/**
 * The user makes a change. It shows at once; it is sent now if online, or when the
 * connection is back. A change the board would refuse is refused here, before sending.
 */
export function act(
  replica: Replica,
  op: Operation,
  now: number,
): {
  readonly replica: Replica;
  readonly send: Submission | null;
  readonly rejected: LocalRejection | null;
} {
  if (replica.pending.length >= LIMITS.pendingChanges) {
    return { replica, send: null, rejected: "too-many-pending" };
  }
  const code = check(view(replica), { op, by: replica.me, at: now });
  if (code !== null) {
    return { replica, send: null, rejected: code };
  }
  const waiting: Waiting = { clientSeq: replica.nextClientSeq, base: replica.seq, op, at: now };
  const next: Replica = {
    ...replica,
    pending: [...replica.pending, waiting],
    nextClientSeq: replica.nextClientSeq + 1,
  };
  return {
    replica: next,
    send: replica.phase === "online" ? toSubmission(next, waiting) : null,
    rejected: null,
  };
}

/** Starts joining: the server answers with everything after `since`. */
export function join(replica: Replica): { readonly replica: Replica; readonly since: number } {
  return { replica: { ...replica, phase: "joining" }, since: replica.seq };
}

/** The connection is gone. Waiting operations stay and are resent after the next join. */
export function disconnect(replica: Replica): Replica {
  return { ...replica, phase: "offline" };
}

function settle(replica: Replica, clientSeq: number): Replica {
  const pending = replica.pending.filter((waiting) => waiting.clientSeq > clientSeq);
  return pending.length === replica.pending.length ? replica : { ...replica, pending };
}

function confirm(replica: Replica, entry: Sequenced, events: ReplicaEvent[]): Replica {
  if (entry.seq <= replica.seq) {
    // Already part of the confirmed board (it came in a snapshot); only settle it if mine.
    return entry.clientId === replica.clientId ? settle(replica, entry.clientSeq) : replica;
  }
  if (entry.seq !== replica.seq + 1) {
    events.push({ type: "out-of-sync" });
    return replica;
  }
  const { op, by } = entry.change;
  const mine = entry.clientId === replica.clientId;
  let myEdits = replica.myEdits;
  if (op.type === "note.edit") {
    if (mine) {
      myEdits = new Map(myEdits).set(op.id, entry.seq);
    } else {
      const myLast = myEdits.get(op.id);
      const before = replica.confirmed.notes.get(op.id);
      if (myLast !== undefined && entry.base < myLast && before?.text !== op.text) {
        events.push({ type: "overwritten", noteId: op.id, by });
      }
    }
  }
  const confirmed: Replica = {
    ...replica,
    confirmed: apply(replica.confirmed, entry.change),
    seq: entry.seq,
    myEdits,
  };
  return mine ? settle(confirmed, entry.clientSeq) : confirmed;
}

/** Handles one message from the server. */
export function receive(
  replica: Replica,
  message: ServerMessage,
): {
  readonly replica: Replica;
  readonly send: readonly Submission[];
  readonly events: readonly ReplicaEvent[];
} {
  const events: ReplicaEvent[] = [];
  if (replica.phase === "offline") {
    return { replica, send: [], events };
  }
  switch (message.type) {
    case "welcome": {
      let current = replica;
      if (message.catchUp.kind === "snapshot") {
        current = { ...current, confirmed: message.catchUp.board, seq: message.catchUp.seq };
      } else {
        for (const entry of message.catchUp.entries) {
          current = confirm(current, entry, events);
        }
      }
      const online: Replica = { ...current, phase: "online" };
      return {
        replica: online,
        send: online.pending.map((waiting) => toSubmission(online, waiting)),
        events,
      };
    }
    case "applied":
      return { replica: confirm(replica, message.entry, events), send: [], events };
    case "ack":
      return { replica: settle(replica, message.clientSeq), send: [], events };
    case "rejected": {
      const refused = replica.pending.find((waiting) => waiting.clientSeq === message.clientSeq);
      if (refused !== undefined) {
        events.push({ type: "rejected", op: refused.op, code: message.code });
      }
      return { replica: settle(replica, message.clientSeq), send: [], events };
    }
  }
}
