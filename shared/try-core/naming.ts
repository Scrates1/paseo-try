/**
 * Directory naming helpers compatible with terminal `try`:
 * `YYYY-MM-DD-<slug>` with same-day collision increments.
 */

import { TryCoreError } from "./guards.ts";
import { isValidEntryName } from "./posix-path.ts";

export const DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})-(.+)$/;

const MAX_NAME_ATTEMPTS = 10_000;

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Local-calendar `YYYY-MM-DD` for the given instant. */
export function formatDatePrefix(now: Date | number): string {
  const date = typeof now === "number" ? new Date(now) : now;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Splits an optional `YYYY-MM-DD-` prefix from a basename. */
export function stripDatePrefix(name: string): { readonly datePrefix: string | null; readonly rest: string } {
  const match = DATE_PREFIX_RE.exec(name);
  if (match === null) return { datePrefix: null, rest: name };
  return { datePrefix: match[1] ?? null, rest: match[2] ?? name };
}

/**
 * Cleans free text into a filesystem-safe slug: whitespace and separators
 * become `-`, unsupported characters are dropped, repeated `-` collapse,
 * leading/trailing `-`, `.` and `_` are trimmed. Case is preserved (terminal
 * `try` compatibility). Empty results fall back to `fallback`.
 */
export function slugify(input: string, fallback = "untitled"): string {
  const cleaned = input
    .normalize("NFKC")
    .trim()
    .replace(/[\s/\\:]+/g, "-")
    .replace(/[^\p{L}\p{N}._-]+/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  const bounded = cleaned.slice(0, 120).replace(/[-._]+$/g, "");
  return bounded.length > 0 ? bounded : fallback;
}

/** `<YYYY-MM-DD>-<slug>` */
export function buildDatedName(now: Date | number, slug: string): string {
  return `${formatDatePrefix(now)}-${slugify(slug)}`;
}

/**
 * Next candidate after `name` collided:
 * - trailing digits increment (`demo1` -> `demo2`, `kv-cache-2` -> `kv-cache-3`);
 * - otherwise `-2` is appended (`kv-cache` -> `kv-cache-2`).
 * The `YYYY-MM-DD-` prefix is never treated as the numeric tail.
 */
export function nextCollisionName(name: string): string {
  const { datePrefix, rest } = stripDatePrefix(name);
  const match = /^(.*?)(\d+)$/.exec(rest);
  let nextRest: string;
  if (match !== null && (match[1] ?? "").length > 0) {
    const head = match[1] ?? "";
    const digits = match[2] ?? "0";
    const incremented = String(Number.parseInt(digits, 10) + 1);
    nextRest = `${head}${incremented.padStart(digits.length, "0")}`;
  } else {
    nextRest = `${rest}-2`;
  }
  return datePrefix === null ? nextRest : `${datePrefix}-${nextRest}`;
}

/** Synchronous unique-name resolution against a predicate. */
export function resolveUniqueName(desired: string, isTaken: (name: string) => boolean): string {
  let candidate = desired;
  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt += 1) {
    if (!isValidEntryName(candidate)) {
      throw new TryCoreError("ERR_INVALID_NAME", `Invalid directory name: ${JSON.stringify(candidate)}`);
    }
    if (!isTaken(candidate)) return candidate;
    candidate = nextCollisionName(candidate);
  }
  throw new TryCoreError("ERR_NAME_EXHAUSTED", `No free name found for ${desired}`);
}

/** Asynchronous unique-name resolution (e.g. backed by `FilesystemPort.lexists`). */
export async function resolveUniqueNameAsync(
  desired: string,
  isTaken: (name: string) => Promise<boolean>,
): Promise<string> {
  let candidate = desired;
  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt += 1) {
    if (!isValidEntryName(candidate)) {
      throw new TryCoreError("ERR_INVALID_NAME", `Invalid directory name: ${JSON.stringify(candidate)}`);
    }
    if (!(await isTaken(candidate))) return candidate;
    candidate = nextCollisionName(candidate);
  }
  throw new TryCoreError("ERR_NAME_EXHAUSTED", `No free name found for ${desired}`);
}
