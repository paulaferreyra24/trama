import { LIMITS, lengthOf } from "@trama/board";
import { type SyntheticEvent, useState } from "react";
import { type CreateResult, type CreatedBoard, createBoard, createDemoBoard } from "../sync/api.ts";
import { Identity } from "../sync/identity.ts";
import { boardLink } from "../sync/links.ts";
import { CopyButton } from "./CopyButton.tsx";
import { navigate } from "./navigation.ts";

const PROBLEMS = {
  "invalid-title": `A title needs 1 to ${String(LIMITS.titleLength.max)} characters.`,
  "too-many": `You created ${String(LIMITS.boardsPerHour)} boards in the last hour. Try again later.`,
  network: "The server could not be reached. Check your connection and try again.",
} as const;

/** US-01: create a board and get its links. */
export function Home() {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedBoard | null>(null);

  async function submit(event: SyntheticEvent): Promise<void> {
    event.preventDefault();
    await open(() => createBoard(title));
  }

  async function open(create: () => Promise<CreateResult>): Promise<void> {
    setBusy(true);
    setProblem(null);
    const result = await create();
    setBusy(false);
    if (!result.ok) {
      setProblem(PROBLEMS[result.reason]);
      return;
    }
    new Identity(localStorage).rememberFacilitatorKey(result.board.id, result.board.facilitatorKey);
    setCreated(result.board);
  }

  if (created !== null) {
    const edit = boardLink(window.location.origin, created.id, created.editSecret);
    const view = boardLink(window.location.origin, created.id, created.viewSecret);
    return (
      <main className="page">
        <a className="brand" href="/">
          Trama
        </a>
        <h1>{created.title} is ready</h1>
        <p className="muted">
          Share these links. They are shown only now, so keep them somewhere safe; anyone who has
          one can open the board.
        </p>
        <section className="links" aria-label="Board links">
          <div className="link-row">
            <label htmlFor="edit-link">Edit link — anyone with it can change the board</label>
            <div className="link-field">
              <input
                id="edit-link"
                readOnly
                value={edit}
                onFocus={(e) => {
                  e.target.select();
                }}
              />
              <CopyButton text={edit} label="Copy edit link" />
            </div>
          </div>
          <div className="link-row">
            <label htmlFor="view-link">View link — watch it live without changing anything</label>
            <div className="link-field">
              <input
                id="view-link"
                readOnly
                value={view}
                onFocus={(e) => {
                  e.target.select();
                }}
              />
              <CopyButton text={view} label="Copy view link" />
            </div>
          </div>
        </section>
        <button
          type="button"
          className="primary"
          onClick={() => {
            navigate(`/b/${created.id}#${created.editSecret}`);
          }}
        >
          Open the board
        </button>
      </main>
    );
  }

  const length = lengthOf(title.trim());
  return (
    <main className="page">
      <a className="brand" href="/">
        Trama
      </a>
      <h1>Think together on one board</h1>
      <p className="muted">
        A realtime board for retrospectives and brainstorms. Create a board, share the link, and add
        and move sticky notes with up to {LIMITS.participantsPerBoard} people at once. No accounts.
      </p>
      <form
        className="create"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <label htmlFor="title">Board title</label>
        <div className="create-row">
          <input
            id="title"
            value={title}
            placeholder="Sprint 12 retro"
            autoComplete="off"
            onChange={(event) => {
              setTitle(event.target.value);
            }}
          />
          <button
            type="submit"
            className="primary"
            disabled={busy || length < 1 || length > LIMITS.titleLength.max}
          >
            {busy ? "Creating…" : "Create board"}
          </button>
        </div>
        {length > LIMITS.titleLength.max && (
          <p className="problem">
            {length} of {LIMITS.titleLength.max} characters.
          </p>
        )}
        {problem !== null && (
          <p className="problem" role="alert">
            {problem}
          </p>
        )}
      </form>
      <section className="demo" aria-label="Demo">
        <h2>Just looking?</h2>
        <p className="muted">
          Open a board with a sample retro already on it. Open its edit link in a second window to
          watch changes and cursors sync live.
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void open(createDemoBoard);
          }}
        >
          {busy ? "Opening…" : "Try a demo board"}
        </button>
      </section>
    </main>
  );
}
