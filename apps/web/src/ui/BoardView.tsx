import { LIMITS, type LocalRejection, type NoteId, type Operation, toMarkdown } from "@trama/board";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { randomId } from "../sync/identity.ts";
import type { BoardSession } from "../sync/session.ts";
import { Message } from "./Message.tsx";
import { NOTE_HEIGHT, NOTE_WIDTH, NoteCard } from "./NoteCard.tsx";
import { type Facilitator, FacilitatorControls } from "./FacilitatorControls.tsx";
import { Cursors, PeopleList } from "./Presence.tsx";
import { download, fileNameOf } from "./download.ts";
import { Toasts } from "./Toasts.tsx";
import { failureText, refusalText } from "./messages.ts";
import { peopleHere, typingIn } from "./people.ts";

/** Ids for notices made here; they only need to differ from each other. */
let nextLocal = 1;

const clamp = (value: number, max: number): number => Math.max(0, Math.min(Math.round(value), max));

interface LocalNotice {
  readonly id: number;
  readonly text: string;
}

/** Adds a toast for a change refused here; a change to a deleted note is dropped quietly. */
function toastFor(
  refused: LocalRejection | null,
  show: (update: (shown: LocalNotice[]) => LocalNotice[]) => void,
): void {
  if (refused !== null && refused !== "note-gone") {
    const id = nextLocal++;
    show((shown) => [...shown, { id, text: refusalText(refused) }]);
  }
}

/** The live board: header, connection banner, notes and notices. */
export function BoardView(props: { session: BoardSession; facilitator?: Facilitator | null }) {
  const { session, facilitator = null } = props;
  const state = useSyncExternalStore(session.subscribe, session.getState);
  const [editing, setEditing] = useState<NoteId | null>(null);
  const [local, setLocal] = useState<LocalNotice[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  // A locked board is read-only for everyone until the facilitator unlocks it (US-11 AC1).
  const editable = state.role === "edit" && !state.locked;

  // Others see which note I am typing in (US-07 AC2).
  const editingNow = editable ? editing : null;
  useEffect(() => {
    session.editing(editingNow);
  }, [session, editingNow]);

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

  function act(op: Operation, gesture?: string): LocalRejection | null {
    const refused = session.do(op, gesture ?? null);
    toastFor(refused, setLocal);
    return refused;
  }

  // US-09 AC1: Ctrl+Z undoes, Ctrl+Shift+Z (or Ctrl+Y) redoes, except while typing.
  useEffect(() => {
    if (!editable) {
      return;
    }
    const keyDown = (event: globalThis.KeyboardEvent): void => {
      const key = event.key.toLowerCase();
      if (!(event.ctrlKey || event.metaKey) || event.altKey || (key !== "z" && key !== "y")) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.closest("input, textarea, select") !== null)
      ) {
        return;
      }
      event.preventDefault();
      toastFor(key === "y" || event.shiftKey ? session.redo() : session.undo(), setLocal);
    };
    window.addEventListener("keydown", keyDown);
    return () => {
      window.removeEventListener("keydown", keyDown);
    };
  }, [session, editable]);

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
  const typing = typingIn(session.me, state.people.values());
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
        <PeopleList people={peopleHere(session.me, state.people.values())} me={session.me} />
        {facilitator !== null && state.status === "online" && (
          <FacilitatorControls
            title={state.title ?? "this board"}
            locked={state.locked}
            facilitator={facilitator}
            onProblem={(text) => {
              const id = nextLocal++;
              setLocal((shown) => [...shown, { id, text }]);
            }}
          />
        )}
        <button
          type="button"
          onClick={() => {
            // US-10: the board as everyone sees it now, as a Markdown file.
            const title = state.title ?? "Board";
            download(`${fileNameOf(title)}.md`, toMarkdown(state.board, title));
          }}
        >
          Export
        </button>
        <span className="muted">
          {notes.length} {notes.length === 1 ? "note" : "notes"}
        </span>
        {editable && (
          <span className="history">
            <button
              type="button"
              disabled={!state.canUndo}
              aria-label="Undo"
              title="Undo (Ctrl+Z)"
              onClick={() => {
                toastFor(session.undo(), setLocal);
              }}
            >
              ↶
            </button>
            <button
              type="button"
              disabled={!state.canRedo}
              aria-label="Redo"
              title="Redo (Ctrl+Shift+Z)"
              onClick={() => {
                toastFor(session.redo(), setLocal);
              }}
            >
              ↷
            </button>
          </span>
        )}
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
      {state.locked && (
        <div className="banner locked" role="status">
          The facilitator locked this board. You can look, but nothing can be changed.
        </div>
      )}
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
          onPointerMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            session.point({
              x: clamp(event.clientX - rect.left, LIMITS.canvas.width),
              y: clamp(event.clientY - rect.top, LIMITS.canvas.height),
            });
          }}
          onPointerLeave={() => {
            session.point(null);
          }}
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
              editing={editingNow === note.id}
              overwrittenBy={state.overwritten.get(note.id) ?? null}
              typing={typing.get(note.id) ?? []}
              voted={note.votes.includes(session.me.id)}
              act={act}
              onEdit={(on) => {
                setEditing(on ? note.id : null);
              }}
              onAcknowledge={() => {
                session.acknowledge(note.id);
              }}
            />
          ))}
          <Cursors people={state.people} />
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
