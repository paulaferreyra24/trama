import { NOTE_COLORS } from "./limits.ts";
import { type Board, type Note, compareIds } from "./model.ts";

/**
 * Makes text safe inside a Markdown list item: every character Markdown may treat as syntax
 * is escaped with a backslash, so a note can never open a heading, a link, a code block or
 * HTML (US-10 AC2).
 */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()<>#+\-.!|~=:"'&]/gu, (character) => `\\${character}`);
}

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? "" : "s"}`;
}

/** A Markdown hard line break: a backslash at the end of a line. */
const BREAK = "\\\n  ";

function item(note: Note): string {
  // Leading spaces are dropped so an indented line cannot become a code block.
  const lines =
    note.text === ""
      ? ["(empty)"]
      : note.text
          .split("\n")
          .map((line) => escapeMarkdown(line.trimStart()))
          .filter((line) => line !== "");
  const meta = `— ${escapeMarkdown(note.author.name)}, ${plural(note.votes.length, "vote")}`;
  return `- ${[...lines, meta].join(BREAK)}`;
}

/**
 * The board as Markdown (US-10 AC1): one section per color in palette order, notes with the
 * most votes first, then oldest first. The same board always gives the same text.
 */
export function toMarkdown(board: Board, title: string): string {
  const notes = [...board.notes.values()];
  const sections = NOTE_COLORS.flatMap((color) => {
    const group = notes
      .filter((note) => note.color === color)
      .sort(
        (a, b) =>
          b.votes.length - a.votes.length || a.createdAt - b.createdAt || compareIds(a.id, b.id),
      );
    if (group.length === 0) {
      return [];
    }
    const heading = `${color.charAt(0).toUpperCase()}${color.slice(1)}`;
    return [`## ${heading} (${plural(group.length, "note")})\n\n${group.map(item).join("\n")}`];
  });
  const body = sections.length === 0 ? "_No notes._" : sections.join("\n\n");
  return `# ${escapeMarkdown(title)}\n\n${body}\n`;
}
