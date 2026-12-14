/**
 * Pure-string POSIX & Windows-drive path helpers for the clean-room try-core engine.
 *
 * This module intentionally avoids any host runtime path module so it can be
 * bundled into every Paseo surface (server, web, desktop, mobile).
 */

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:(?:\/|\\)/;
const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:\/$/;

/** True when the string contains a NUL byte or any C0/DEL control character. */
export function hasControlChars(value: string): boolean {
  return CONTROL_CHAR_RE.test(value);
}

/** True for absolute Windows drive paths (`C:\...` or `C:/...`), false for drive-relative (`C:foo`). */
export function isWindowsDriveAbsolute(value: string): boolean {
  return WINDOWS_DRIVE_ABS_RE.test(value);
}

/** True for filesystem roots (`/` or `C:/`). */
export function isFilesystemRoot(value: string): boolean {
  return value === "/" || WINDOWS_DRIVE_ROOT_RE.test(value);
}

export function isAbsolutePosix(value: string): boolean {
  return value.startsWith("/") || isWindowsDriveAbsolute(value);
}

/** True when any raw `/` or `\` separated segment is exactly `..`. */
export function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]/).some((segment) => segment === "..");
}

/**
 * Normalizes a POSIX or Windows-drive path: collapses duplicate slashes,
 * converts Windows backslashes to `/`, uppercases the Windows drive letter,
 * resolves `.` and `..` segments and strips trailing slashes (except roots `/` and `C:/`).
 * `..` segments never climb above the root of an absolute path.
 */
export function normalizePosix(value: string): string {
  if (value === "") return ".";
  if (isWindowsDriveAbsolute(value)) {
    const drive = value[0]!.toUpperCase();
    const out: string[] = [];
    for (const segment of value.slice(2).replace(/\\/g, "/").split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (out.length > 0) out.pop();
        continue;
      }
      out.push(segment);
    }
    return `${drive}:/${out.join("/")}`;
  }
  const absolute = value.startsWith("/");
  const out: string[] = [];
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") {
        out.pop();
      } else if (!absolute) {
        out.push("..");
      }
      continue;
    }
    out.push(segment);
  }
  const joined = out.join("/");
  if (absolute) return `/${joined}`;
  return joined === "" ? "." : joined;
}

/** Joins path segments with `/` and normalizes the result. */
export function joinPosix(...parts: readonly string[]): string {
  const filtered = parts.filter((part) => part !== "");
  if (filtered.length === 0) return ".";
  const first = filtered[0]!;
  if (isWindowsDriveAbsolute(first)) {
    return normalizePosix(filtered.map((p) => p.replace(/\\/g, "/")).join("/"));
  }
  return normalizePosix(filtered.join("/"));
}

/** Last path segment (`""` for filesystem roots `/` or `C:/`). */
export function basenamePosix(value: string): string {
  const normalized = normalizePosix(value);
  if (isFilesystemRoot(normalized)) return "";
  const index = normalized.lastIndexOf("/");
  return index === -1 ? normalized : normalized.slice(index + 1);
}

/** Parent directory (`/` or `C:/` for top-level absolute entries, `.` for bare names). */
export function dirnamePosix(value: string): string {
  const normalized = normalizePosix(value);
  if (isFilesystemRoot(normalized)) return normalized;
  const index = normalized.lastIndexOf("/");
  if (index === -1) return ".";
  if (index === 0) return "/";
  if (isWindowsDriveAbsolute(normalized) && index === 2) return `${normalized.slice(0, 2)}/`;
  return normalized.slice(0, index);
}

/**
 * Strict sandbox containment check.
 *
 * Returns `true` only when `child` is located strictly *inside* `parent`:
 * - both paths must be absolute (POSIX or same Windows drive) and free of NUL/control characters;
 * - the raw child/parent must not contain any `..` segment (no normalization tricks);
 * - the parent must not be a filesystem root (`/` or `C:/`);
 * - the child must not be the parent itself (root directories are immutable).
 */
export function isStrictSubpath(parent: string, child: string): boolean {
  if (parent === "" || child === "") return false;
  if (hasControlChars(parent) || hasControlChars(child)) return false;
  if (!isAbsolutePosix(parent) || !isAbsolutePosix(child)) return false;
  if (hasParentSegment(child) || hasParentSegment(parent)) return false;
  const normalizedParent = normalizePosix(parent);
  const normalizedChild = normalizePosix(child);
  if (isFilesystemRoot(normalizedParent)) return false;
  if (isFilesystemRoot(normalizedChild) || normalizedChild === normalizedParent) return false;
  return normalizedChild.startsWith(`${normalizedParent}/`);
}

/** `true` when `child` equals `parent` or is strictly inside it. */
export function isSameOrSubpath(parent: string, child: string): boolean {
  if (hasControlChars(parent) || hasControlChars(child)) return false;
  if (!isAbsolutePosix(parent) || !isAbsolutePosix(child)) return false;
  const p = normalizePosix(parent);
  const c = normalizePosix(child);
  if (p === c) return true;
  if (p === "/") return c.startsWith("/");
  if (WINDOWS_DRIVE_ROOT_RE.test(p)) return c.startsWith(p);
  return c.startsWith(`${p}/`);
}

/**
 * Validates a single directory entry name (never a path):
 * non-empty, at most 255 bytes-ish characters, no `/` or `\`, not `.`/`..`,
 * and no NUL/control characters.
 */
export function isValidEntryName(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false;
  if (name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\")) return false;
  if (hasControlChars(name)) return false;
  return true;
}
