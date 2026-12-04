import { useState } from "react";
import type { FacilitatorResult } from "../sync/api.ts";

/** What the facilitator key allows, bound to one board (US-11). */
export interface Facilitator {
  lock(locked: boolean): Promise<FacilitatorResult>;
  remove(): Promise<FacilitatorResult>;
}

function problemText(result: Exclude<FacilitatorResult, "ok">, what: string): string {
  return result === "not-found"
    ? `Could not ${what}: the facilitator key saved in this browser does not match the board.`
    : `Could not ${what}. Check your connection and try again.`;
}

/**
 * Lock, unlock and delete, shown only in the browser that holds the facilitator key
 * (ADR-0009). Deleting asks first: it cannot be undone.
 */
export function FacilitatorControls(props: {
  title: string;
  locked: boolean;
  facilitator: Facilitator;
  onProblem: (text: string) => void;
}) {
  const { title, locked, facilitator, onProblem } = props;
  const [busy, setBusy] = useState(false);

  async function run(what: string, request: () => Promise<FacilitatorResult>): Promise<void> {
    setBusy(true);
    const result = await request();
    setBusy(false);
    if (result !== "ok") {
      onProblem(problemText(result, what));
    }
  }

  return (
    <span className="facilitator">
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          void run(locked ? "unlock the board" : "lock the board", () => facilitator.lock(!locked));
        }}
      >
        {locked ? "Unlock" : "Lock"}
      </button>
      <button
        type="button"
        className="danger"
        disabled={busy}
        onClick={() => {
          if (
            window.confirm(
              `Delete "${title}" and all its notes for everyone? Its links will stop working. This cannot be undone.`,
            )
          ) {
            void run("delete the board", () => facilitator.remove());
          }
        }}
      >
        Delete board
      </button>
    </span>
  );
}
