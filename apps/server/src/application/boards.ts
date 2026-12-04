import { LIMITS, normalizeTitle } from "@trama/board";
import type { Role } from "@trama/protocol";
import type { Boards, Clock, Creations, Secrets, StoredBoard } from "./ports.ts";

const ID_BYTES = 16;
const SECRET_BYTES = 32;
const HOUR = 60 * 60 * 1000;

/** What a secret gives access to on a board, or null for a wrong one (ADR-0003). */
export function roleFor(board: StoredBoard, secret: string, secrets: Secrets): Role | null {
  // Compare with both hashes every time, so timing does not tell which one matched.
  const edit = secrets.matches(secret, board.editHash);
  const view = secrets.matches(secret, board.viewHash);
  return edit ? "edit" : view ? "view" : null;
}

export interface CreatedBoard {
  readonly id: string;
  readonly title: string;
  readonly editSecret: string;
  readonly viewSecret: string;
  readonly facilitatorKey: string;
}

export type CreateResult =
  | { readonly ok: true; readonly board: CreatedBoard }
  | { readonly ok: false; readonly reason: "invalid-title" | "too-many" };

/** US-01: a new board and its links, for anyone under the hourly limit. */
export class CreateBoard {
  readonly #boards: Boards;
  readonly #creations: Creations;
  readonly #secrets: Secrets;
  readonly #clock: Clock;

  constructor(deps: { boards: Boards; creations: Creations; secrets: Secrets; clock: Clock }) {
    this.#boards = deps.boards;
    this.#creations = deps.creations;
    this.#secrets = deps.secrets;
    this.#clock = deps.clock;
  }

  async run(input: { title: string; address: string }): Promise<CreateResult> {
    const title = normalizeTitle(input.title);
    if (title === null) {
      return { ok: false, reason: "invalid-title" };
    }
    const now = this.#clock.now();
    // Only a hash of the address is stored.
    const address = this.#secrets.hash(input.address);
    if (!(await this.#creations.tryRecord(address, now, now - HOUR, LIMITS.boardsPerHour))) {
      return { ok: false, reason: "too-many" };
    }
    const board: CreatedBoard = {
      id: this.#secrets.random(ID_BYTES),
      title,
      editSecret: this.#secrets.random(SECRET_BYTES),
      viewSecret: this.#secrets.random(SECRET_BYTES),
      facilitatorKey: this.#secrets.random(SECRET_BYTES),
    };
    await this.#boards.create({
      id: board.id,
      title,
      editHash: this.#secrets.hash(board.editSecret),
      viewHash: this.#secrets.hash(board.viewSecret),
      facilitatorHash: this.#secrets.hash(board.facilitatorKey),
      createdAt: now,
      locked: false,
    });
    return { ok: true, board };
  }
}

/** The title and role a link opens, or null — whether the board is missing or the secret wrong. */
export class OpenBoard {
  readonly #boards: Boards;
  readonly #secrets: Secrets;

  constructor(deps: { boards: Boards; secrets: Secrets }) {
    this.#boards = deps.boards;
    this.#secrets = deps.secrets;
  }

  async run(id: string, secret: string): Promise<{ title: string; role: Role } | null> {
    const board = await this.#boards.find(id);
    const role = board === null ? null : roleFor(board, secret, this.#secrets);
    return board === null || role === null ? null : { title: board.title, role };
  }
}
