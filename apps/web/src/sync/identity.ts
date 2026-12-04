// What this browser remembers (ADR-0006): the display name, a participant id, and the
// facilitator key of each board created here. Waiting changes are deliberately not kept.

const NAME = "trama.name";
const PARTICIPANT = "trama.participant";
const facilitatorKeyOf = (board: string): string => `trama.facilitator.${board}`;

/** A random id from a cryptographic source, as base64url. */
export function randomId(bytes = 12): string {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = "";
  for (const value of values) {
    binary += String.fromCharCode(value);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

/** Storage may be missing or refuse writes (private mode); remembering is then skipped. */
function read(storage: Storage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function write(storage: Storage, key: string, value: string): void {
  try {
    storage.setItem(key, value);
  } catch {
    // Not remembered; the person is asked again next time.
  }
}

export class Identity {
  readonly #storage: Storage;

  constructor(storage: Storage) {
    this.#storage = storage;
  }

  name(): string | null {
    return read(this.#storage, NAME);
  }

  rememberName(name: string): void {
    write(this.#storage, NAME, name);
  }

  /** Stable across visits, so the same person is recognised on every board. */
  get participantId(): string {
    const stored = read(this.#storage, PARTICIPANT);
    if (stored !== null && /^[A-Za-z0-9_-]{1,64}$/u.test(stored)) {
      return stored;
    }
    const id = randomId();
    write(this.#storage, PARTICIPANT, id);
    return id;
  }

  facilitatorKey(board: string): string | null {
    return read(this.#storage, facilitatorKeyOf(board));
  }

  rememberFacilitatorKey(board: string, key: string): void {
    write(this.#storage, facilitatorKeyOf(board), key);
  }

  forgetFacilitatorKey(board: string): void {
    try {
      this.#storage.removeItem(facilitatorKeyOf(board));
    } catch {
      // Nothing to forget.
    }
  }
}
