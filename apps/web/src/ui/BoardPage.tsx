import type { Role } from "@trama/protocol";
import { useEffect, useMemo, useState } from "react";
import { deleteBoard, lockBoard, openBoard } from "../sync/api.ts";
import { Identity, randomId } from "../sync/identity.ts";
import { socketUrl } from "../sync/links.ts";
import { BoardSession, webSocket } from "../sync/session.ts";
import { BoardView } from "./BoardView.tsx";
import type { Facilitator } from "./FacilitatorControls.tsx";
import { Message } from "./Message.tsx";
import { NameForm } from "./NameForm.tsx";
import { failureText } from "./messages.ts";

type Opening =
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly title: string; readonly role: Role }
  | { readonly state: "not-found" }
  | { readonly state: "network" };

/** `/b/<id>#<secret>`: checks the link, asks for a name once, then opens the live board. */
export function BoardPage(props: { id: string; secret: string }) {
  const { id, secret } = props;
  const identity = useMemo(() => new Identity(localStorage), []);
  const [opening, setOpening] = useState<Opening>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState<string | null>(() => identity.name());

  useEffect(() => {
    let live = true;
    void openBoard(id, secret).then((result) => {
      if (live) {
        setOpening(
          result.ok
            ? { state: "ready", title: result.title, role: result.role }
            : { state: result.reason },
        );
      }
    });
    return () => {
      live = false;
    };
  }, [id, secret, attempt]);

  switch (opening.state) {
    case "loading":
      return <p className="loading">Opening the board…</p>;
    case "not-found": {
      const text = failureText("not-found");
      return <Message title={text.title}>{text.detail}</Message>;
    }
    case "network":
      return (
        <main className="page">
          <h1>The server could not be reached</h1>
          <p className="muted">Check your connection and try again.</p>
          <button
            type="button"
            className="primary"
            onClick={() => {
              setOpening({ state: "loading" });
              setAttempt((n) => n + 1);
            }}
          >
            Try again
          </button>
        </main>
      );
    case "ready":
      if (name === null) {
        return (
          <NameForm
            title={opening.title}
            role={opening.role}
            onDone={(chosen) => {
              identity.rememberName(chosen);
              setName(chosen);
            }}
          />
        );
      }
      return <LiveBoard id={id} secret={secret} name={name} identity={identity} />;
  }
}

function LiveBoard(props: { id: string; secret: string; name: string; identity: Identity }) {
  const { id, secret, name, identity } = props;
  const participantId = identity.participantId;
  const session = useMemo(
    () =>
      new BoardSession({
        board: id,
        secret,
        me: { id: participantId, name },
        // One client per page load: waiting changes do not outlive the tab (ADR-0006).
        clientId: randomId(),
        connect: webSocket(socketUrl(window.location)),
      }),
    [id, secret, name, participantId],
  );

  useEffect(() => {
    session.start();
    return () => {
      session.stop();
    };
  }, [session]);

  // Only the browser that created the board holds its key (ADR-0003, ADR-0009).
  const facilitator = useMemo((): Facilitator | null => {
    const key = identity.facilitatorKey(id);
    return key === null
      ? null
      : {
          lock: (locked) => lockBoard(id, key, locked),
          remove: async () => {
            const result = await deleteBoard(id, key);
            if (result === "ok") {
              identity.forgetFacilitatorKey(id);
            }
            return result;
          },
        };
  }, [id, identity]);

  return <BoardView session={session} facilitator={facilitator} />;
}
