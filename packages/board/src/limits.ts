/** Every limit a board enforces, in one place (CLAUDE.md §3). Lengths count characters as people see them. */
export const LIMITS = {
  titleLength: { min: 1, max: 80 },
  nameLength: { min: 1, max: 30 },
  noteTextLength: { max: 500 },
  notesPerBoard: 500,
  participantsPerBoard: 50,
} as const;

/** The fixed palette a note can use (US-03 AC2). */
export const NOTE_COLORS = ["yellow", "pink", "blue", "green", "orange", "purple"] as const;

export type NoteColor = (typeof NOTE_COLORS)[number];
