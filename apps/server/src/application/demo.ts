import {
  type Author,
  type ClientId,
  type NoteColor,
  type Operation,
  absorb,
  createSequencer,
  submit,
} from "@trama/board";
import type { CreateBoard, CreateResult } from "./boards.ts";
import type { Clock, OperationLog } from "./ports.ts";
import { RETAIN, toStored } from "./rooms.ts";

export const DEMO_TITLE = "Sprint 42 retro (demo)";

const TRAMA: Author = { id: "demo-trama", name: "Trama" };
const LUCIA: Author = { id: "demo-lucia", name: "Lucía" };
const MARTIN: Author = { id: "demo-martin", name: "Martín" };
const SOFIA: Author = { id: "demo-sofia", name: "Sofía" };

const note = (id: string, x: number, y: number, color: NoteColor, text: string): Operation => ({
  type: "note.create",
  id,
  x,
  y,
  text,
  color,
});
const vote = (id: string): Operation => ({ type: "vote.add", id });

/** A retro three people already started, then a note on how to join in. */
const SCRIPT: readonly (readonly [Author, Operation])[] = [
  [LUCIA, note("demo-1", 40, 40, "green", "Deploys every day, no drama")],
  [MARTIN, note("demo-2", 440, 40, "pink", "The e2e suite is flaky on CI")],
  [SOFIA, note("demo-3", 840, 40, "blue", "Demo day every other Friday")],
  [LUCIA, note("demo-4", 40, 220, "green", "Pairing found the ledger bug in an hour")],
  [MARTIN, note("demo-5", 440, 220, "pink", "Stand-ups run past 20 minutes")],
  [SOFIA, note("demo-6", 840, 220, "blue", "Rotate who facilitates the retro")],
  [LUCIA, note("demo-7", 840, 400, "blue", "Quarantine flaky tests until they are fixed")],
  [
    TRAMA,
    note(
      "demo-8",
      40,
      400,
      "yellow",
      "Double-click the board to add a note, drag notes to move them, ▲ to vote. Open the edit link in a second window to watch it all sync live.",
    ),
  ],
  [MARTIN, vote("demo-2")],
  [MARTIN, vote("demo-3")],
  [SOFIA, vote("demo-2")],
  [SOFIA, vote("demo-3")],
  [SOFIA, vote("demo-7")],
  [LUCIA, vote("demo-3")],
  [LUCIA, vote("demo-1")],
];

/**
 * US-13: a board of one's own with a sample retro on it. Counts towards the hourly limit like
 * any new board, and its notes go through the sequencer and the log like anyone's changes.
 */
export class CreateDemoBoard {
  readonly #create: CreateBoard;
  readonly #log: OperationLog;
  readonly #clock: Clock;

  constructor(deps: { create: CreateBoard; log: OperationLog; clock: Clock }) {
    this.#create = deps.create;
    this.#log = deps.log;
    this.#clock = deps.clock;
  }

  async run(input: { address: string }): Promise<CreateResult> {
    const created = await this.#create.run({ title: DEMO_TITLE, address: input.address });
    if (!created.ok) {
      return created;
    }
    const boardId = created.board.id;
    let sequencer = createSequencer({ retain: RETAIN });
    const counts = new Map<ClientId, number>();
    for (const [author, op] of SCRIPT) {
      const clientId = author.id;
      const clientSeq = (counts.get(clientId) ?? 0) + 1;
      counts.set(clientId, clientSeq);
      await this.#log.write(boardId, { seq: sequencer.seq, clientId }, (missed) => {
        const current = absorb(
          sequencer,
          missed.entries,
          new Map([[clientId, missed.client ?? { last: 0, rejected: new Map() }]]),
        );
        const result = submit(
          current,
          { clientId, clientSeq, base: current.seq, op },
          author,
          this.#clock.now(),
        );
        if (result.outcome.kind !== "applied") {
          throw new Error(`the demo script was refused: ${result.outcome.kind}`);
        }
        sequencer = result.sequencer;
        return toStored(result.outcome, result.sequencer, clientId);
      });
    }
    return created;
  }
}
