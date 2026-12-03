import type { Role } from "@trama/protocol";

export interface CreatedBoard {
  readonly id: string;
  readonly title: string;
  readonly editSecret: string;
  readonly viewSecret: string;
  readonly facilitatorKey: string;
}

export type CreateResult =
  | { readonly ok: true; readonly board: CreatedBoard }
  | { readonly ok: false; readonly reason: "invalid-title" | "too-many" | "network" };

export type OpenResult =
  | { readonly ok: true; readonly title: string; readonly role: Role }
  | { readonly ok: false; readonly reason: "not-found" | "network" };

async function post(path: string, body: unknown): Promise<Response | null> {
  try {
    return await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return null;
  }
}

export async function createBoard(title: string): Promise<CreateResult> {
  const response = await post("/api/boards", { title });
  if (response?.status === 201) {
    return { ok: true, board: (await response.json()) as CreatedBoard };
  }
  if (response?.status === 400) {
    return { ok: false, reason: "invalid-title" };
  }
  return { ok: false, reason: response?.status === 429 ? "too-many" : "network" };
}

export async function openBoard(id: string, secret: string): Promise<OpenResult> {
  const response = await post(`/api/boards/${encodeURIComponent(id)}/open`, { secret });
  if (response?.status === 200) {
    const opened = (await response.json()) as { title: string; role: Role };
    return { ok: true, title: opened.title, role: opened.role };
  }
  return { ok: false, reason: response?.status === 404 ? "not-found" : "network" };
}
