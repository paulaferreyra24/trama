import { LIMITS, type LocalRejection } from "@trama/board";
import type { ErrorCode } from "@trama/protocol";
import type { Notice } from "../sync/session.ts";

/** What to tell a person when a change of theirs cannot be made. */
export function refusalText(code: LocalRejection): string {
  switch (code) {
    case "board-full":
      return `This board is full: it holds at most ${String(LIMITS.notesPerBoard)} notes.`;
    case "too-many-pending":
      return "Too many changes are waiting to be sent. Wait for the connection to come back.";
    case "read-only":
      return "This link can only view the board.";
    case "note-exists":
    case "note-gone":
      return "That note was changed by someone else meanwhile; your change was not made.";
    case "invalid-id":
    case "invalid-position":
    case "invalid-text":
    case "invalid-color":
      return "That change was not allowed.";
  }
}

export function noticeText(notice: Notice): string {
  return notice.type === "overwritten"
    ? `${notice.by.name} replaced the text you wrote on a note.`
    : refusalText(notice.code);
}

/** Why a board cannot be shown, for errors that end the session. */
export function failureText(code: ErrorCode | null): { title: string; detail: string } {
  switch (code) {
    case "not-found":
      return {
        title: "Board not found",
        detail: "This board does not exist, or the link is not complete. Ask for the link again.",
      };
    case "room-full":
      return {
        title: "This board is full",
        detail: `${String(LIMITS.participantsPerBoard)} people are on it already. Try again when someone leaves.`,
      };
    case "invalid-name":
      return { title: "That name cannot be used", detail: "Pick a name of 1 to 30 characters." };
    default:
      return {
        title: "Something went wrong",
        detail: "The connection to the board ended unexpectedly. Reload the page to try again.",
      };
  }
}
