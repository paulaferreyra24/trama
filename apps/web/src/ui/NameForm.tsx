import { LIMITS, normalizeName } from "@trama/board";
import type { Role } from "@trama/protocol";
import { useState } from "react";

/** US-02 AC1: a display name, asked once and remembered in this browser. */
export function NameForm(props: { title: string; role: Role; onDone: (name: string) => void }) {
  const [raw, setRaw] = useState("");
  const name = normalizeName(raw);

  return (
    <main className="page">
      <a className="brand" href="/">
        Trama
      </a>
      <h1>{props.title}</h1>
      <p className="muted">
        {props.role === "edit"
          ? "Pick a name so others know who wrote each note."
          : "You can watch this board live. Pick a name so others know you are here."}
      </p>
      <form
        className="create"
        onSubmit={(event) => {
          event.preventDefault();
          if (name !== null) {
            props.onDone(name);
          }
        }}
      >
        <label htmlFor="name">Your name</label>
        <div className="create-row">
          <input
            id="name"
            value={raw}
            maxLength={LIMITS.nameLength.max * 2}
            autoComplete="nickname"
            autoFocus
            onChange={(event) => {
              setRaw(event.target.value);
            }}
          />
          <button type="submit" className="primary" disabled={name === null}>
            Join the board
          </button>
        </div>
        {raw.trim() !== "" && name === null && (
          <p className="problem">A name needs 1 to {LIMITS.nameLength.max} characters.</p>
        )}
      </form>
    </main>
  );
}
