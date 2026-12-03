// Where a board lives in the address bar (ADR-0003): /b/<id>#<secret>. The secret stays in
// the fragment, which browsers never send to a server.

const ID = /^[A-Za-z0-9_-]{1,64}$/u;
const SECRET = /^[A-Za-z0-9_-]{1,128}$/u;

export type Route =
  | { readonly page: "home" }
  | { readonly page: "board"; readonly id: string; readonly secret: string }
  | { readonly page: "not-found" };

export function routeOf(pathname: string, hash: string): Route {
  if (pathname === "/" || pathname === "") {
    return { page: "home" };
  }
  const match = /^\/b\/([^/]+)\/?$/u.exec(pathname);
  const id = match?.[1];
  const secret = hash.startsWith("#") ? hash.slice(1) : hash;
  if (id !== undefined && ID.test(id) && SECRET.test(secret)) {
    return { page: "board", id, secret };
  }
  return { page: "not-found" };
}

export function boardLink(origin: string, id: string, secret: string): string {
  return `${origin}/b/${id}#${secret}`;
}

/** The WebSocket address of the server that served this page. */
export function socketUrl(location: { protocol: string; host: string }): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
}
