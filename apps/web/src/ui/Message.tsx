import type { ReactNode } from "react";

/** A full page with one message, for missing boards and errors. */
export function Message(props: { title: string; children: ReactNode }) {
  return (
    <main className="page">
      <a className="brand" href="/">
        Trama
      </a>
      <h1>{props.title}</h1>
      <p className="muted">{props.children}</p>
      <p>
        <a href="/">Create a new board</a>
      </p>
    </main>
  );
}
