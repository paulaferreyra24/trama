import { LIMITS, type LocalRejection, type NoteId, type Operation } from "@trama/board";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { randomId } from "../sync/identity.ts";
import type { BoardSession } from "../sync/session.ts";
import { Message } from "./Message.tsx";
import { NOTE_HEIGHT, NOTE_WIDTH, NoteCard } from "./NoteCard.tsx";
import { Toasts } from "./Toasts.tsx";
import { failureText, refusalText } from "./messages.ts";

/** Ids for notices made here; they only need to differ from each other. */
let nextLocal = 1;

const clamp = (value: number, max: number): number => Math.max(0, Math.min(Math.round(value), max));

/** The live board: header, connection banner, notes and notices. */
export function BoardView(props: { session: BoardSession }) {
  const { session } = props;
  const state = useSyncExternalStore(session.subscribe, session.getState);
  const [editing, setEditing] = useState<NoteId | null>(null);
  const [local, setLocal] = useState<{ id: number; text: string }[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  const editable = state.role === "edit";

  useEffect(() => {
    if (state.title !== null) {
      document.title = `${state.title} · Trama`;
    }
  }, [state.title]);

  // US-06 AC4: closing the tab would lose what has not reached the server.
  useEffect(() => {
    if (state.pending === 0) {
      return;
    }
    const warn = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
    };
  }, [state.pending]);

  function act(op: Operation): LocalRejection | null {
    const refused = session.do(op);
    if (refused !== null && refused !== "note-gone") {
      const id = nextLocal++;
      setLocal((shown) => [...shown, { id, text: refusalText(refused) }]);
    }
    return refused;
  }

  function addNote(x: number, y: number): void {
    const id = randomId();
    const color = "yellow";
    const op: Operation = {
      type: "note.create",
      id,
      x: clamp(x, LIMITS.canvas.width - NOTE_WIDTH),
      y: clamp(y, LIMITS.canvas.height - NOTE_HEIGHT),
      text: "",
      color,
    };
    if (act(op) === null) {
      setEditing(id);
    }
  }

  if (state.status === "failed") {
    const text = failureText(state.error);
    return <Message title={text.title}>{text.detail}</Message>;
  }

  const notes = [...state.board.notes.values()];
  return (
    <div className="board-page">
      <header className="board-header">
        <a className="brand" href="/">
          Trama
        </a>
        <h1 className="board-title">{state.title ?? "Opening…"}</h1>
        {state.role === "view" && <span className="badge">View only</span>}
        <span className={`status status-${state.status}`} role="status">
          {state.status === "online"
            ? "Live"
            : state.status === "connecting"
              ? "Connecting…"
              : "Offline"}
        </span>
        <span className="spacer" />
        <span className="muted">
          {notes.length} {notes.length === 1 ? "note" : "notes"}
        </span>
        {editable && (
          <button
            type="button"
            className="primary"
            onClick={() => {
              const area = scroller.current;
              addNote(
                (area?.scrollLeft ?? 0) + (area?.clientWidth ?? 0) / 2 - NOTE_WIDTH / 2,
                (area?.scrollTop ?? 0) + (area?.clientHeight ?? 0) / 2 - NOTE_HEIGHT / 2,
              );
            }}
          >
            Add note
          </button>
        )}
      </header>
      {state.status === "offline" && (
        <div className="banner" role="alert">
          You are offline.{" "}
          {state.pending === 0
            ? "Changes you make will be sent when the connection comes back."
            : `${String(state.pending)} ${state.pending === 1 ? "change is" : "changes are"} waiting and will be sent when the connection comes back.`}
        </div>
      )}
      <div className="board-scroller" ref={scroller}>
        <div
          className={editable ? "surface editable" : "surface"}
          style={{ width: LIMITS.canvas.width, height: LIMITS.canvas.height }}
          aria-label="Board"
          onDoubleClick={(event) => {
            // US-03 AC1: double-clicking an empty spot creates a note there.
            if (editable && event.target === event.currentTarget) {
              addNote(
                event.nativeEvent.offsetX - NOTE_WIDTH / 2,
                event.nativeEvent.offsetY - NOTE_HEIGHT / 4,
              );
            }
          }}
        >
          {state.board.notes.size === 0 && state.status === "online" && (
            <p className="empty-hint">
              {editable
                ? "Double-click anywhere to add a note."
                : "No notes yet. They will appear here as people add them."}
            </p>
          )}
          {notes.map((note) => (
            <NoteCard
              key={note.id}
              note={note}
              editable={editable}
              editing={editing === note.id}
              overwrittenBy={state.overwritten.get(note.id) ?? null}
              act={act}
              onEdit={(on) => {
                setEditing(on ? note.id : null);
              }}
              onAcknowledge={() => {
                session.acknowledge(note.id);
              }}
            />
          ))}
        </div>
      </div>
      <Toasts
        items={[
          ...state.notices.map((notice) => ({
            id: `n${String(notice.id)}`,
            text: notice,
            dismiss: () => {
              session.dismiss(notice.id);
            },
          })),
          ...local.map((item) => ({
            id: `l${String(item.id)}`,
            text: item.text,
            dismiss: () => {
              setLocal((shown) => shown.filter((other) => other.id !== item.id));
            },
          })),
        ]}
      />
    </div>
  );
}
