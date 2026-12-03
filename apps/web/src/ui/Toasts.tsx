import { useEffect } from "react";
import type { Notice } from "../sync/session.ts";
import { noticeText } from "./messages.ts";

/** How long a notice stays before it goes away on its own. */
export const TOAST_MS = 8_000;

interface Item {
  readonly id: string;
  readonly text: Notice | string;
  readonly dismiss: () => void;
}

function Toast(props: { item: Item }) {
  const { dismiss } = props.item;

  useEffect(() => {
    const timer = setTimeout(dismiss, TOAST_MS);
    return () => {
      clearTimeout(timer);
    };
    // The timer starts once per notice, not again when the parent re-renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { text } = props.item;
  return (
    <li className="toast">
      <span>{typeof text === "string" ? text : noticeText(text)}</span>
      <button type="button" aria-label="Dismiss" onClick={dismiss}>
        ×
      </button>
    </li>
  );
}

export function Toasts(props: { items: readonly Item[] }) {
  return (
    <ul className="toasts" aria-live="polite">
      {props.items.map((item) => (
        <Toast key={item.id} item={item} />
      ))}
    </ul>
  );
}
