import type { Author, NoteId } from "@trama/board";
import type { Presence } from "@trama/protocol";

/** Strong colors, readable as white text and distinct from the pale note colors. */
export const PERSON_COLORS = [
  "#c2255c",
  "#1971c2",
  "#2f9e44",
  "#e8590c",
  "#7048e8",
  "#0c8599",
  "#9c36b5",
  "#5c940d",
] as const;

/** The same color for the same person in every browser, with nothing to sync (ADR-0007). */
export function colorOf(personId: string): string {
  // FNV-1a: cheap, and spreads similar ids apart.
  let hash = 0x811c9dc5;
  for (let i = 0; i < personId.length; i++) {
    hash ^= personId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return PERSON_COLORS[(hash >>> 0) % PERSON_COLORS.length] ?? PERSON_COLORS[0];
}

/** Everyone on the board, me first, each person once however many tabs they have open. */
export function peopleHere(me: Author, others: Iterable<Presence>): Author[] {
  const people = new Map<string, Author>([[me.id, me]]);
  for (const presence of others) {
    if (!people.has(presence.person.id)) {
      people.set(presence.person.id, presence.person);
    }
  }
  return [...people.values()];
}

/** Who else is typing in each note; my other tabs do not count. */
export function typingIn(me: Author, others: Iterable<Presence>): Map<NoteId, Author[]> {
  const typing = new Map<NoteId, Author[]>();
  for (const presence of others) {
    const note = presence.editing;
    if (note === null || presence.person.id === me.id) {
      continue;
    }
    const list = typing.get(note) ?? [];
    if (!list.some((person) => person.id === presence.person.id)) {
      typing.set(note, [...list, presence.person]);
    }
  }
  return typing;
}

/** "Ben is typing…", "Ben and Cy are typing…", "3 people are typing…". */
export function typingText(people: readonly Author[]): string {
  const [first, second] = people;
  if (first === undefined) {
    return "";
  }
  if (people.length === 1) {
    return `${first.name} is typing…`;
  }
  if (people.length === 2 && second !== undefined) {
    return `${first.name} and ${second.name} are typing…`;
  }
  return `${String(people.length)} people are typing…`;
}
