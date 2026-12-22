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
 * Normalizes an observed host/filesystem absolute path (POSIX `/` or Windows `C:/`),
 * rejecting non-strings, NUL bytes, and non-absolute paths while allowing legal
 * POSIX filename characters (whitespace, backslashes, tabs).
 */
export function normalizeObservedPath(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.includes("\u0000") || !isAbsolutePosix(raw)) return null;
  return normalizePosix(raw);
}

/**
 * Observed-path containment check (for observed host/filesystem paths; never sandbox validation).
 * Rejects only NUL bytes and non-absolute paths so legal POSIX characters like `\t` still match
 * strictly on `/` segment boundaries within the same root dialect/drive.
 */
export function isObservedSameOrSubpath(parent: string, child: string): boolean {
  if (parent.includes("\u0000") || child.includes("\u0000")) return false;
  if (!isAbsolutePosix(parent) || !isAbsolutePosix(child)) return false;
  const p = normalizePosix(parent);
  const c = normalizePosix(child);
  if (p === c) return true;
  if (p === "/") return c.startsWith("/");
  if (WINDOWS_DRIVE_ROOT_RE.test(p)) return c.startsWith(p);
  return c.startsWith(`${p}/`);
}

/**
 * Observed-path bidirectional overlap check on `/` segment boundaries.
 * Rejects NUL bytes and non-absolute paths; roots (`/` or `C:/`) overlap only themselves (`na === nb`).
 */
export function observedPathsOverlap(a: string, b: string): boolean {
  if (a.includes("\u0000") || b.includes("\u0000")) return false;
  if (!isAbsolutePosix(a) || !isAbsolutePosix(b)) return false;
  const na = normalizePosix(a);
  const nb = normalizePosix(b);
  if (na === nb) return true;
  if (isFilesystemRoot(na) || isFilesystemRoot(nb)) return false;
  return nb.startsWith(`${na}/`) || na.startsWith(`${nb}/`);
}

export interface DialectWalkStep {
  readonly nextRoot: string;
  readonly segments: readonly string[];
}

function splitNonDotSegments(raw: string): string[] {
  return raw.split("/").filter((s) => s.length > 0 && s !== ".");
}

function parseWindowsSymlinkStep(normDir: string, linkTarget: string): DialectWalkStep | null {
  if (isWindowsDriveAbsolute(linkTarget)) {
    const drive = linkTarget[0]!.toUpperCase();
    return { nextRoot: `${drive}:/`, segments: splitNonDotSegments(linkTarget.slice(2).replace(/\\/g, "/")) };
  }
  if (linkTarget.startsWith("//") || linkTarget.startsWith("\\\\")) return null;
  if (linkTarget.startsWith("/") || linkTarget.startsWith("\\")) {
    const currentDrive = normDir[0]!.toUpperCase();
    return { nextRoot: `${currentDrive}:/`, segments: splitNonDotSegments(linkTarget.replace(/\\/g, "/")) };
  }
  return { nextRoot: normDir, segments: splitNonDotSegments(linkTarget.replace(/\\/g, "/")) };
}

/**
 * Parses a symlink target or absolute path into a walk root and raw segments
 * strictly according to `containingDir`'s filesystem dialect (`/` vs `C:/`).
 */
export function parseDialectSymlinkStep(containingDir: string, linkTarget: string): DialectWalkStep | null {
  if (linkTarget.length === 0 || linkTarget.includes("\u0000") || !isAbsolutePosix(containingDir)) return null;
  const normDir = normalizePosix(containingDir);
  if (isWindowsDriveAbsolute(normDir)) return parseWindowsSymlinkStep(normDir, linkTarget);
  if (linkTarget.startsWith("/")) return { nextRoot: "/", segments: splitNonDotSegments(linkTarget) };
  return { nextRoot: normDir, segments: splitNonDotSegments(linkTarget) };
}

/**
 * Parses an absolute POSIX or Windows-drive path into an initial walk root and segment queue,
 * preserving raw backslashes on POSIX `/` paths.
 */
export function parseDialectInitialWalk(rawPath: string): DialectWalkStep | null {
  if (rawPath.length === 0 || rawPath.includes("\u0000") || !isAbsolutePosix(rawPath)) return null;
  if (isWindowsDriveAbsolute(rawPath)) return parseWindowsSymlinkStep("C:/", rawPath);
  return { nextRoot: "/", segments: splitNonDotSegments(rawPath) };
}

/** Joins a single segment onto an already-normalized walk directory (`/` or `C:/` or `/a/b`). */
export function joinDialectWalkSegment(walkDir: string, segment: string): string {
  return isFilesystemRoot(walkDir) ? `${walkDir}${segment}` : `${walkDir}/${segment}`;
}

/**
 * Syntactically resolves `linkTarget` relative to `containingDir` using `containingDir`'s
 * filesystem dialect (`/` vs `C:/`), preserving raw POSIX backslashes on `/` paths.
 */
export function resolveDialectSymlinkTarget(containingDir: string, linkTarget: string): string | null {
  const step = parseDialectSymlinkStep(containingDir, linkTarget);
  if (step === null) return null;
  let cur = step.nextRoot;
  for (const seg of step.segments) {
    cur = seg === ".." ? dirnamePosix(cur) : joinDialectWalkSegment(cur, seg);
  }
  return cur;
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
