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

/** US-13: a board with a sample retro on it, under the same hourly limit as any board. */
export async function createDemoBoard(): Promise<CreateResult> {
  const response = await post("/api/boards/demo", {});
  if (response?.status === 201) {
    return { ok: true, board: (await response.json()) as CreatedBoard };
  }
  return { ok: false, reason: response?.status === 429 ? "too-many" : "network" };
}

/** What a facilitator request came to; a wrong key looks like a missing board (ADR-0009). */
export type FacilitatorResult = "ok" | "not-found" | "network";

function facilitatorResult(response: Response | null): FacilitatorResult {
  return response?.ok === true ? "ok" : response?.status === 404 ? "not-found" : "network";
}

/** US-11 AC1: locks or unlocks a board with its facilitator key. */
export async function lockBoard(
  id: string,
  key: string,
  locked: boolean,
): Promise<FacilitatorResult> {
  return facilitatorResult(
    await post(`/api/boards/${encodeURIComponent(id)}/lock`, { key, locked }),
  );
}

/** US-11 AC2: deletes a board, its notes and its links, for everyone. */
export async function deleteBoard(id: string, key: string): Promise<FacilitatorResult> {
  return facilitatorResult(await post(`/api/boards/${encodeURIComponent(id)}/delete`, { key }));
}

export async function openBoard(id: string, secret: string): Promise<OpenResult> {
  const response = await post(`/api/boards/${encodeURIComponent(id)}/open`, { secret });
  if (response?.status === 200) {
    const opened = (await response.json()) as { title: string; role: Role };
    return { ok: true, title: opened.title, role: opened.role };
  }
  return { ok: false, reason: response?.status === 404 ? "not-found" : "network" };
}
