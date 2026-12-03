/** Every limit a board enforces, in one place (CLAUDE.md §3). Lengths count code points. */
export const LIMITS = {
  titleLength: { min: 1, max: 80 },
  nameLength: { min: 1, max: 30 },
  noteTextLength: { max: 500 },
  notesPerBoard: 500,
  participantsPerBoard: 50,
  /** Notes live on a fixed canvas; positions are whole pixels of a note's top-left corner. */
  canvas: { width: 8000, height: 6000 },
  /** Operations one client may have waiting for the server (ADR-0004). */
  pendingChanges: 1000,
  /** Boards one address may create per hour (US-01 AC4). */
  boardsPerHour: 10,
} as const;

/** The fixed palette a note can use (US-03 AC2). */
export const NOTE_COLORS = ["yellow", "pink", "blue", "green", "orange", "purple"] as const;

export type NoteColor = (typeof NOTE_COLORS)[number];

export function isNoteColor(value: string): value is NoteColor {
  return (NOTE_COLORS as readonly string[]).includes(value);
}
