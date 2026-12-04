import {
  type Author,
  LIMITS,
  type LocalRejection,
  NOTE_COLORS,
  type Note,
  type Operation,
  lengthOf,
  normalizeNoteText,
} from "@trama/board";
import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";
import { DragSender } from "../sync/drag.ts";
import { typingText } from "./people.ts";

export const NOTE_WIDTH = 200;
export const NOTE_HEIGHT = 140;
/** Pixels a pointer must travel before a press becomes a drag. */
const DRAG_THRESHOLD = 4;

interface Gesture {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly originX: number;
  readonly originY: number;
  readonly sender: DragSender;
  at: { x: number; y: number } | null;
}

const clamp = (value: number, max: number): number => Math.max(0, Math.min(Math.round(value), max));

/** Names drags apart; they only need to differ from each other. */
let nextGesture = 1;

export function NoteCard(props: {
  note: Note;
  editable: boolean;
  editing: boolean;
  overwrittenBy: Author | null;
  /** Makes a change; the moves of one drag share a `gesture` so they undo as one. */
  act: (op: Operation, gesture?: string) => LocalRejection | null;
  onEdit: (editing: boolean) => void;
  /** Other people typing in this note right now (US-07 AC2). */
  typing: readonly Author[];
  /** Whether my vote is on this note (US-08). */
  voted: boolean;
  onAcknowledge: () => void;
}) {
  const { note, editable, editing, act } = props;
  // A drag in progress is shown here, ahead of what has been sent (ADR-0006).
  const [dragAt, setDragAt] = useState<{ x: number; y: number } | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const position = dragAt ?? note;

  function pointerDown(event: PointerEvent<HTMLElement>): void {
    const target = event.target as HTMLElement;
    if (!editable || editing || event.button !== 0 || target.closest("button, textarea")) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    const key = `drag-${String(nextGesture++)}`;
    gesture.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: note.x,
      originY: note.y,
      sender: new DragSender((x, y) => {
        act({ type: "note.move", id: note.id, x, y }, key);
      }),
      at: null,
    };
  }

  function pointerMove(event: PointerEvent<HTMLElement>): void {
    const current = gesture.current;
    if (current?.pointerId !== event.pointerId) {
      return;
    }
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    if (current.at === null && Math.hypot(dx, dy) < DRAG_THRESHOLD) {
      return;
    }
    const at = {
      x: clamp(current.originX + dx, LIMITS.canvas.width - NOTE_WIDTH),
      y: clamp(current.originY + dy, LIMITS.canvas.height - NOTE_HEIGHT),
    };
    current.at = at;
    setDragAt(at);
    current.sender.move(at.x, at.y);
  }

  function pointerUp(event: PointerEvent<HTMLElement>): void {
    const current = gesture.current;
    if (current?.pointerId !== event.pointerId) {
      return;
    }
    gesture.current = null;
    if (current.at !== null) {
      current.sender.end(current.at.x, current.at.y);
    }
    setDragAt(null);
  }

  function keyDown(event: KeyboardEvent<HTMLElement>): void {
    if (!editable || editing || event.target !== event.currentTarget) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      props.onEdit(true);
    } else if (event.key === "Delete") {
      act({ type: "note.delete", id: note.id });
    }
  }

  return (
    <article
      className={`note note-${note.color}${dragAt === null ? "" : " dragging"}${editable ? " editable" : ""}`}
      style={{ left: position.x, top: position.y, width: NOTE_WIDTH, minHeight: NOTE_HEIGHT }}
      aria-label={`Note by ${note.author.name}`}
      data-note-id={note.id}
      tabIndex={0}
      onPointerDown={pointerDown}
      onPointerMove={pointerMove}
      onPointerUp={pointerUp}
      onPointerCancel={pointerUp}
      onKeyDown={keyDown}
      onDoubleClick={() => {
        if (editable && !editing) {
          props.onEdit(true);
        }
      }}
    >
      {editing ? (
        <NoteEditor
          text={note.text}
          onDone={(text) => {
            if (text !== null && text !== note.text) {
              act({ type: "note.edit", id: note.id, text });
            }
            props.onEdit(false);
          }}
        />
      ) : (
        <p className={note.text === "" ? "note-text empty" : "note-text"}>
          {note.text === "" ? "Empty note" : note.text}
        </p>
      )}
      <footer className="note-footer">
        {props.typing.length > 0 ? (
          <span className="typing" role="status">
            {typingText(props.typing)}
          </span>
        ) : (
          <span className="note-author">{note.author.name}</span>
        )}
        <Votes
          count={note.votes.length}
          voted={props.voted}
          editable={editable}
          onToggle={() => {
            act({ type: props.voted ? "vote.remove" : "vote.add", id: note.id });
          }}
        />
        {props.overwrittenBy !== null && (
          <span className="overwritten">
            Replaced by {props.overwrittenBy.name}
            <button type="button" onClick={props.onAcknowledge} aria-label="Got it">
              ✓
            </button>
          </span>
        )}
      </footer>
      {editable && !editing && (
        <div className="note-tools">
          {NOTE_COLORS.map((color) => (
            <button
              key={color}
              type="button"
              className={`swatch note-${color}`}
              aria-label={`Make it ${color}`}
              aria-pressed={note.color === color}
              onClick={() => {
                act({ type: "note.recolor", id: note.id, color });
              }}
            />
          ))}
          <button
            type="button"
            className="delete"
            aria-label="Delete note"
            onClick={() => {
              act({ type: "note.delete", id: note.id });
            }}
          >
            ×
          </button>
        </div>
      )}
    </article>
  );
}

/** The vote count, and on an edit link the button that gives or takes back my vote. */
function Votes(props: { count: number; voted: boolean; editable: boolean; onToggle: () => void }) {
  const { count, voted } = props;
  const label = `${String(count)} ${count === 1 ? "vote" : "votes"}`;
  if (!props.editable) {
    return count === 0 ? null : (
      <span className="votes" aria-label={label}>
        ▲ {count}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={voted ? "votes voted" : "votes"}
      aria-pressed={voted}
      aria-label={voted ? `Take back my vote (${label})` : `Vote (${label})`}
      onClick={props.onToggle}
    >
      ▲ {count}
    </button>
  );
}

/** Text is sent once, when editing ends (ADR-0006). `null` means cancelled. */
function NoteEditor(props: { text: string; onDone: (text: string | null) => void }) {
  const [draft, setDraft] = useState(props.text);
  const done = useRef(false);
  const length = lengthOf(draft.trim());
  const valid = normalizeNoteText(draft);

  function finish(text: string | null): void {
    if (!done.current) {
      done.current = true;
      props.onDone(text);
    }
  }

  return (
    <div className="note-editor">
      <textarea
        aria-label="Note text"
        value={draft}
        maxLength={LIMITS.noteTextLength.max}
        autoFocus
        onFocus={(event) => {
          const end = event.target.value.length;
          event.target.setSelectionRange(end, end);
        }}
        onChange={(event) => {
          setDraft(event.target.value);
        }}
        onBlur={() => {
          finish(valid);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            finish(null);
          } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            finish(valid);
          }
        }}
      />
      <span className={valid === null ? "counter problem" : "counter"}>
        {length}/{LIMITS.noteTextLength.max}
      </span>
    </div>
  );
}
