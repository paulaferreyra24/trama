import { useSyncExternalStore } from "react";
import { type Route, routeOf } from "../sync/links.ts";

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
  };
}

let cached: { key: string; route: Route } | null = null;

function current(): Route {
  const key = window.location.pathname + window.location.hash;
  if (cached?.key !== key) {
    cached = { key, route: routeOf(window.location.pathname, window.location.hash) };
  }
  return cached.route;
}

/** The page the address bar points at. */
export function useRoute(): Route {
  return useSyncExternalStore(subscribe, current);
}

/** Moves to another page of the app without reloading. */
export function navigate(url: string): void {
  window.history.pushState(null, "", url);
  for (const listener of listeners) {
    listener();
  }
}
