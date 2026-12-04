import type { Boards, Secrets, StoredBoard } from "./ports.ts";
import type { Rooms } from "./rooms.ts";

/**
 * US-11: what the facilitator key allows. A wrong key and a missing board give the same
 * answer, like links do (ADR-0003, ADR-0009).
 */
export class Facilitate {
  readonly #boards: Boards;
  readonly #secrets: Secrets;
  readonly #rooms: Rooms;

  constructor(deps: { boards: Boards; secrets: Secrets; rooms: Rooms }) {
    this.#boards = deps.boards;
    this.#secrets = deps.secrets;
    this.#rooms = deps.rooms;
  }

  /** False if there is no such board or the key is wrong. */
  async lock(id: string, key: string, locked: boolean): Promise<boolean> {
    const board = await this.#authorize(id, key);
    if (board === null) {
      return false;
    }
    await this.#rooms.lock(board.id, board.title, locked);
    return true;
  }

  /** False if there is no such board or the key is wrong. */
  async delete(id: string, key: string): Promise<boolean> {
    const board = await this.#authorize(id, key);
    if (board === null) {
      return false;
    }
    await this.#rooms.delete(board.id, board.title);
    return true;
  }

  async #authorize(id: string, key: string): Promise<StoredBoard | null> {
    const board = await this.#boards.find(id);
    return board !== null && this.#secrets.matches(key, board.facilitatorHash) ? board : null;
  }
}
