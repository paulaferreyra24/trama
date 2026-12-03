import { LIMITS } from "./limits.ts";

// Control characters (C0, DEL, C1) and the bidirectional overrides that can make a label
// display differently from what it contains. Matching control characters is the point here.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

/**
 * Length in Unicode code points: an emoji like 🚀 is one character, not two UTF-16 units.
 * Code points, unlike grapheme clusters, count the same in every JavaScript engine, so the
 * server and every browser agree on whether a text fits a limit.
 */
export function lengthOf(text: string): number {
  return Array.from(text).length;
}

function normalizeLabel(raw: string, length: { min: number; max: number }): string | null {
  const label = raw.normalize("NFC").trim().replace(/\s+/gu, " ");
  if (UNSAFE.test(label)) {
    return null;
  }
  const size = lengthOf(label);
  return size >= length.min && size <= length.max ? label : null;
}

/** A board title (US-01 AC1): trimmed, inner whitespace collapsed, 1–80 characters. */
export function normalizeTitle(raw: string): string | null {
  return normalizeLabel(raw, LIMITS.titleLength);
}

/** A participant's display name (US-02 AC1): trimmed, inner whitespace collapsed, 1–30 characters. */
export function normalizeName(raw: string): string | null {
  return normalizeLabel(raw, LIMITS.nameLength);
}
