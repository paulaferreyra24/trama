import { LIMITS } from "./limits.ts";
import { type Author, type Board, emptyBoard } from "./model.ts";
import { type Change, type Operation, type RejectionCode, apply, check } from "./operations.ts";

/** A random id per browser tab; together with `clientSeq` it names one operation. */
export type ClientId = string;

/** An operation as a client sends it (ADR-0002, ADR-0004). */
export interface Submission {
  readonly clientId: ClientId;
  /** 1, 2, 3… per client, in the order the operations were made. */
  readonly clientSeq: number;
  /** The last sequence number the client had confirmed when it made the operation. */
  readonly base: number;
  readonly op: Operation;
}

/** An operation the server accepted, with its place in the board's order. */
export interface Sequenced {
  readonly seq: number;
  readonly clientId: ClientId;
  readonly clientSeq: number;
  readonly base: number;
  readonly change: Change;
}

export interface ClientRecord {
  /** The highest `clientSeq` processed for this client; every lower one was processed too. */
  readonly last: number;
  /** Codes of refused operations still within the client's possible queue (ADR-0004). */
  readonly rejected: ReadonlyMap<number, RejectionCode>;
}

/** The server's view of one board: the board, its order, and what each client has sent. */
export interface Sequencer {
  readonly board: Board;
  readonly seq: number;
  /** The most recent accepted operations, oldest first, at most `retain` of them. */
  readonly log: readonly Sequenced[];
  readonly retain: number;
  readonly clients: ReadonlyMap<ClientId, ClientRecord>;
}

export function createSequencer(options: { retain: number }): Sequencer {
  return { board: emptyBoard(), seq: 0, log: [], retain: options.retain, clients: new Map() };
}

/**
 * Rebuilds a sequencer from storage: a board as of some sequence number, the accepted
 * operations after it (at least the last `retain`, oldest first), and each client's record.
 */
export function restoreSequencer(stored: {
  readonly board: Board;
  readonly boardSeq: number;
  readonly entries: readonly Sequenced[];
  readonly retain: number;
  readonly clients: ReadonlyMap<ClientId, ClientRecord>;
}): Sequencer {
  let board = stored.board;
  let seq = stored.boardSeq;
  for (const entry of stored.entries) {
    if (entry.seq > seq) {
      if (entry.seq !== seq + 1) {
        throw new Error(`the stored log jumps from ${String(seq)} to ${String(entry.seq)}`);
      }
      board = apply(board, entry.change);
      seq = entry.seq;
    }
  }
  return {
    board,
    seq,
    log: stored.entries.slice(-stored.retain),
    retain: stored.retain,
    clients: stored.clients,
  };
}

export type Outcome =
  /** Accepted: broadcast to everyone on the board, the author included. */
  | { readonly kind: "applied"; readonly entry: Sequenced }
  /** Refused: tell the author. */
  | { readonly kind: "rejected"; readonly clientSeq: number; readonly code: RejectionCode }
  /** Seen before: tell the author what happened then; nothing changes. */
  | {
      readonly kind: "duplicate";
      readonly clientSeq: number;
      readonly rejected: RejectionCode | null;
    }
  /** Ahead of an operation not yet received: ignore; the client resends both in order. */
  | { readonly kind: "out-of-order"; readonly clientSeq: number };

const NEW_CLIENT: ClientRecord = { last: 0, rejected: new Map() };

function remember(record: ClientRecord, clientSeq: number, code: RejectionCode): ClientRecord {
  const oldest = clientSeq - LIMITS.pendingChanges;
  const rejected = new Map([...record.rejected].filter(([seq]) => seq > oldest));
  rejected.set(clientSeq, code);
  return { last: clientSeq, rejected };
}

/**
 * Decides what happens to an operation a client sent. `by` comes from the connection the
 * operation arrived on and `now` from the server's clock — never from the message.
 *
 * `refuse` turns down a new operation for a reason outside the board's rules, such as a
 * locked board (US-11). The refusal is remembered like any other, so the client's numbers
 * stay contiguous and a resend gets the same answer (ADR-0004).
 */
export function submit(
  sequencer: Sequencer,
  submission: Submission,
  by: Author,
  now: number,
  refuse: RejectionCode | null = null,
): { readonly sequencer: Sequencer; readonly outcome: Outcome } {
  const { clientId, clientSeq } = submission;
  const record = sequencer.clients.get(clientId) ?? NEW_CLIENT;

  if (!Number.isSafeInteger(clientSeq) || clientSeq < 1 || clientSeq > record.last + 1) {
    return { sequencer, outcome: { kind: "out-of-order", clientSeq } };
  }
  if (clientSeq <= record.last) {
    const rejected = record.rejected.get(clientSeq) ?? null;
    return { sequencer, outcome: { kind: "duplicate", clientSeq, rejected } };
  }

  const change: Change = { op: submission.op, by, at: now };
  const code = refuse ?? check(sequencer.board, change);
  if (code !== null) {
    const clients = new Map(sequencer.clients).set(clientId, remember(record, clientSeq, code));
    return { sequencer: { ...sequencer, clients }, outcome: { kind: "rejected", clientSeq, code } };
  }

  const seq = sequencer.seq + 1;
  const base = Number.isSafeInteger(submission.base)
    ? Math.min(Math.max(submission.base, 0), sequencer.seq)
    : 0;
  const entry: Sequenced = { seq, clientId, clientSeq, base, change };
  const clients = new Map(sequencer.clients).set(clientId, { ...record, last: clientSeq });
  return {
    sequencer: {
      ...sequencer,
      board: apply(sequencer.board, change),
      seq,
      log: [...sequencer.log, entry].slice(-sequencer.retain),
      clients,
    },
    outcome: { kind: "applied", entry },
  };
}

/**
 * Takes in what another server instance stored (ADR-0010): operations after this
 * sequencer's position, in order, and fresh records of some clients. Entries it already has
 * are skipped; a gap is a bug in the caller and throws.
 */
export function absorb(
  sequencer: Sequencer,
  entries: readonly Sequenced[],
  records: ReadonlyMap<ClientId, ClientRecord> = new Map(),
): Sequencer {
  let { board, seq } = sequencer;
  const log = [...sequencer.log];
  const clients = new Map(sequencer.clients);
  for (const entry of entries) {
    if (entry.seq <= seq) {
      continue;
    }
    if (entry.seq !== seq + 1) {
      throw new Error(`cannot absorb ${String(entry.seq)} after ${String(seq)}`);
    }
    board = apply(board, entry.change);
    seq = entry.seq;
    log.push(entry);
    const record = clients.get(entry.clientId) ?? NEW_CLIENT;
    if (entry.clientSeq > record.last) {
      clients.set(entry.clientId, { ...record, last: entry.clientSeq });
    }
  }
  for (const [clientId, record] of records) {
    clients.set(clientId, record);
  }
  if (seq === sequencer.seq && records.size === 0) {
    return sequencer;
  }
  return { ...sequencer, board, seq, log: log.slice(-sequencer.retain), clients };
}

/** What a client that confirmed up to `since` needs to be current. */
export type CatchUp =
  | { readonly kind: "entries"; readonly entries: readonly Sequenced[] }
  | { readonly kind: "snapshot"; readonly board: Board; readonly seq: number };

export function catchUp(sequencer: Sequencer, since: number): CatchUp {
  const first = sequencer.seq - sequencer.log.length;
  if (Number.isSafeInteger(since) && since >= first && since <= sequencer.seq) {
    return { kind: "entries", entries: sequencer.log.slice(since - first) };
  }
  return { kind: "snapshot", board: sequencer.board, seq: sequencer.seq };
}
