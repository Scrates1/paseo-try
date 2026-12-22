/**
 * Safety guards: typed errors, multi-key async locks, path sandboxing,
 * leaf-symlink mutation guard and active-session protection.
 */

import {
  basenamePosix,
  dirnamePosix,
  joinPosix,
  hasControlChars,
  hasParentSegment,
  isAbsolutePosix,
  isFilesystemRoot,
  isObservedSameOrSubpath,
  isSameOrSubpath,
  isStrictSubpath,
  isValidEntryName,
  isWindowsDriveAbsolute,
  normalizePosix,
  observedPathsOverlap,
} from "./posix-path.ts";
import type {
  AutoStowBlockReason,
  CatalogRootConfig,
  FilesystemPort,
  HostProjectRecord,
  HostSnapshot,
  LiveAgentSummary,
  LiveWorkspaceSummary,
  LstatInfo,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type TryErrorCode =
  | "ERR_INVALID_INPUT"
  | "ERR_INVALID_NAME"
  | "ERR_PATH_OUTSIDE_SANDBOX"
  | "ERR_NOT_FOUND"
  | "ERR_NOT_A_DIRECTORY"
  | "ERR_BROKEN_SYMLINK"
  | "ERR_SYMLINK_MUTATION_FORBIDDEN"
  | "ERR_NOT_A_SYMLINK"
  | "ERR_TARGET_EXISTS"
  | "ERR_ACTIVE_SESSION"
  | "ERR_MANAGED_WORKTREE"
  | "ERR_OBSERVATION_INCOMPLETE"
  | "ERR_CROSS_DEVICE_UNSUPPORTED"
  | "ERR_UNSUPPORTED_GIT_LAYOUT"
  | "ERR_NOT_A_GIT_REPO"
  | "ERR_DIRTY_WORKTREE"
  | "ERR_MOVE_FAILED"
  | "ERR_NAME_EXHAUSTED"
  | "ERR_LOCK_ABORTED"
  | "ERR_LOCK_TIMEOUT"
  | "ERR_SHARED_PROJECT"
  | "ERR_CONCURRENT_HOST_CHANGE"
  | "ERR_SOURCE_REPLACED"
  | "ERR_RESTART_INTERRUPTED"
  | "ERR_ATTENTION_REQUIRED"
  | "ERR_STOWED"
  | "ERR_MANUAL_CLEANUP_INCOMPLETE"
  | "ERR_REMOTE_PROTOCOL_INVALID"
  | "ERR_REMOTE_TARGET_MISMATCH"
  | "ERR_REMOTE_NONCE_CONFLICT"
  | "ERR_REMOTE_CREATE_IN_FLIGHT"
  | "ERR_REMOTE_ACK_INVALID"
  | "ERR_REMOTE_TRY_UNSUPPORTED"
  | "ERR_REMOTE_HOST_OFFLINE"
  | "ERR_REMOTE_WORKTREE_UNSUPPORTED"
  | "ERR_REMOTE_TIMEOUT"
  | "ERR_REMOTE_AGENT_FORBIDDEN";

/** Explicit allowlist of deferred-graduate statuses eligible for replace or cancel. */
export const CANCELLABLE_DEFERRED_STATUSES: ReadonlySet<string> = new Set([
  "armed",
  "settling",
  "paused",
]);

/** Single fence key shared by explicit stow (manual + sweeper), graduate, and top-level host `waits: true` hooks. */
export const STOW_FENCE_KEY = "stow:fence";

/** Terminal leaf fence key guarding only local fs lstat/move/symlink + synchronous in-memory callbacks. */
export const FS_MOVE_FENCE_KEY = "try:fs-move-fence";

export class TryCoreError extends Error {
  readonly code: TryErrorCode;
  readonly details: readonly string[];

  constructor(code: TryErrorCode, message: string, details: readonly string[] = []) {
    super(message);
    this.name = "TryCoreError";
    this.code = code;
    this.details = details;
  }
}

export function isTryCoreError(value: unknown, code?: TryErrorCode): value is TryCoreError {
  return value instanceof TryCoreError && (code === undefined || value.code === code);
}

export function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  return String(value);
}

// ---------------------------------------------------------------------------
// Async lock registry (multi-key, sorted acquisition, abort/timeout aware)
// ---------------------------------------------------------------------------

interface LockWaiter {
  grant(): void;
}

interface LockKeyState {
  held: boolean;
  readonly queue: LockWaiter[];
}

export interface LockAcquireOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type LockRelease = () => void;

export class MovePathReservationRegistry {
  readonly #ownersByPath = new Map<string, string>();

  tryReserve(paths: readonly string[], token: string): LockRelease | null {
    const keys = [...new Set(paths.map((p) => normalizePosix(p)))].sort();
    for (const k of keys) {
      const cur = this.#ownersByPath.get(k);
      if (cur !== undefined && cur !== token) return null;
    }
    for (const k of keys) this.#ownersByPath.set(k, token);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const k of keys) {
        if (this.#ownersByPath.get(k) === token) this.#ownersByPath.delete(k);
      }
    };
  }

  hasConflictingReservation(canonicalPath: string, ownToken?: string): boolean {
    const norm = normalizePosix(canonicalPath);
    for (const [reservedPath, owner] of this.#ownersByPath.entries()) {
      if (owner === ownToken) continue;
      if (reservedPath === norm || observedPathsOverlap(reservedPath, norm)) {
        return true;
      }
    }
    return false;
  }

  isReservedByOther(path: string, ownToken?: string): boolean {
    return this.hasConflictingReservation(path, ownToken);
  }

  assertNotReservedByOther(path: string, code: TryErrorCode, label: string, ownToken?: string): void {
    if (this.hasConflictingReservation(path, ownToken)) {
      throw new TryCoreError(code, `${label} is reserved by an active deferred move: ${path}`);
    }
  }
}

export class AsyncLockRegistry {
  readonly #keys = new Map<string, LockKeyState>();
  readonly reservations = new MovePathReservationRegistry();

  /** `true` while any lock key is currently held or has queued waiters. */
  hasActiveLocks(): boolean {
    return this.#keys.size > 0;
  }

  /** `true` while some holder owns `key`. */
  isLocked(key: string): boolean {
    return this.#keys.get(key)?.held === true;
  }

  /** Number of waiters queued on `key`. */
  pendingCount(key: string): number {
    return this.#keys.get(key)?.queue.length ?? 0;
  }

  /**
   * Acquires every key (deduplicated, sorted lexicographically to avoid
   * lock-order deadlocks). On abort / timeout every already-acquired key is
   * released and a `TryCoreError` is thrown.
   */
  async acquire(keys: readonly string[], options: LockAcquireOptions = {}): Promise<LockRelease> {
    const ordered = [...new Set(keys)].sort();
    const external = options.signal;
    if (external?.aborted) {
      throw new TryCoreError("ERR_LOCK_ABORTED", "Lock acquisition aborted before start");
    }
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = (): void => controller.abort();
    external?.addEventListener("abort", onExternalAbort, { once: true });
    const timer =
      options.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, Math.max(0, options.timeoutMs))
        : null;
    const acquired: string[] = [];
    try {
      for (const key of ordered) {
        await this.#acquireOne(key, controller.signal);
        acquired.push(key);
      }
    } catch {
      for (const key of acquired.reverse()) this.#releaseOne(key);
      if (timedOut) {
        throw new TryCoreError(
          "ERR_LOCK_TIMEOUT",
          `Timed out after ${options.timeoutMs}ms waiting for lock(s): ${ordered.join(", ")}`,
        );
      }
      throw new TryCoreError("ERR_LOCK_ABORTED", `Lock acquisition aborted: ${ordered.join(", ")}`);
    } finally {
      if (timer !== null) clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const key of [...ordered].reverse()) this.#releaseOne(key);
    };
  }

  async runExclusive<T>(
    keys: readonly string[],
    task: () => Promise<T> | T,
    options: LockAcquireOptions = {},
  ): Promise<T> {
    const release = await this.acquire(keys, options);
    try {
      return await task();
    } finally {
      release();
    }
  }

  #acquireOne(key: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error("aborted"));
    let state = this.#keys.get(key);
    if (state === undefined) {
      state = { held: false, queue: [] };
      this.#keys.set(key, state);
    }
    const keyState = state;
    if (!keyState.held && keyState.queue.length === 0) {
      keyState.held = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: LockWaiter = {
        grant: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = (): void => {
        const index = keyState.queue.indexOf(waiter);
        if (index !== -1) keyState.queue.splice(index, 1);
        reject(new Error("aborted"));
      };
      keyState.queue.push(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  #releaseOne(key: string): void {
    const state = this.#keys.get(key);
    if (state === undefined) return;
    const next = state.queue.shift();
    if (next !== undefined) {
      next.grant();
      return;
    }
    state.held = false;
    this.#keys.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Path sandbox
// ---------------------------------------------------------------------------

/** Normalizes and validates configured roots (absolute, not `/` or drive root, no control chars or `..`). */
export function normalizeRoot(rootPath: string, label: string): string {
  if (
    typeof rootPath !== "string" ||
    !isAbsolutePosix(rootPath) ||
    hasControlChars(rootPath) ||
    hasParentSegment(rootPath) ||
    isFilesystemRoot(normalizePosix(rootPath))
  ) {
    throw new TryCoreError("ERR_INVALID_INPUT", `${label} must be an absolute non-root path`);
  }
  return normalizePosix(rootPath);
}

/** Resolve even a future destination through its nearest existing parent. */
export async function projectedRealpath(fs: Pick<FilesystemPort, "realpath">, path: string): Promise<string> {
  let parent = normalizePosix(path);
  const suffix: string[] = [];
  while (!isFilesystemRoot(parent)) {
    try {
      return joinPosix(await fs.realpath(parent), ...suffix.reverse());
    } catch {
      suffix.push(basenamePosix(parent));
      parent = dirnamePosix(parent);
    }
  }
  return normalizePosix(path);
}

/** Keep the leaf's physical location even when its referent is missing. */
export async function pathVariants(
  fs: Pick<FilesystemPort, "realpath">,
  path: string,
): Promise<[raw: string, location: string, realPath: string] | [raw: string, location: string]> {
  const parent = await projectedRealpath(fs, dirnamePosix(path));
  const location = joinPosix(parent, basenamePosix(path));
  try {
    return [path, location, normalizePosix(await fs.realpath(path))];
  } catch {
    return [path, location];
  }
}

export interface TypedRoot {
  readonly path: string;
  readonly tier: "try" | "code" | "trash";
}

export interface RootTopology {
  /** Only complete configured roots and their equivalent paths can own descendants. */
  readonly roots: readonly TypedRoot[];
  /** Includes the locations of symlinks traversed on the way to a root. */
  readonly ancestorProtectedPaths: readonly string[];
}

export function configuredRoots(config: Partial<CatalogRootConfig> & { triesRoot: string }): TypedRoot[] {
  const roots: TypedRoot[] = [{ tier: "try", path: normalizeRoot(config.triesRoot, "triesRoot") }];
  if (config.codeRoot !== undefined) roots.push({ tier: "code", path: normalizeRoot(config.codeRoot, "codeRoot") });
  for (const path of config.extraCodeRoots ?? []) roots.push({ tier: "code", path: normalizeRoot(path, "extraCodeRoots[]") });
  if (config.trashRoot !== undefined) roots.push({ tier: "trash", path: normalizeRoot(config.trashRoot, "trashRoot") });
  return roots;
}

export async function resolveRootTopology(
  fs: Pick<FilesystemPort, "realpath">,
  configured: readonly TypedRoot[],
): Promise<RootTopology> {
  const prefixes = new Map<string, string[]>();
  const ancestors = new Set<string>();
  const roots: TypedRoot[] = [];
  for (const root of configured) {
    let prefix = isWindowsDriveAbsolute(root.path) ? `${root.path.slice(0, 2)}/` : "/";
    const segments = (isWindowsDriveAbsolute(root.path) ? root.path.slice(3) : root.path.slice(1)).split("/").filter(Boolean);
    for (const segment of segments) {
      prefix = joinPosix(prefix, segment);
      if (prefixes.has(prefix)) continue;
      const variants = await pathVariants(fs, prefix);
      prefixes.set(prefix, variants);
      for (const path of variants) ancestors.add(path);
    }
    for (const path of new Set(prefixes.get(root.path))) roots.push({ path, tier: root.tier });
  }
  return { roots, ancestorProtectedPaths: [...ancestors] };
}

const ROOT_PRIORITY = { try: 0, code: 1, trash: 2 } as const;

/** All matching roots are strict prefixes of one path, so length orders them by depth. */
export function owningTier(path: string, roots: readonly TypedRoot[]): TypedRoot["tier"] | null {
  let best: TypedRoot | null = null;
  for (const root of roots) {
    if (!isStrictSubpath(root.path, path)) continue;
    if (
      best === null ||
      root.path.length > best.path.length ||
      (root.path.length === best.path.length && ROOT_PRIORITY[root.tier] > ROOT_PRIORITY[best.tier])
    ) {
      best = root;
    }
  }
  return best?.tier ?? null;
}

export async function resolveProtectedRoots(fs: Pick<FilesystemPort, "realpath">, roots: readonly string[]): Promise<string[]> {
  const configured = roots.map((root) => ({ path: normalizeRoot(root, "protected root"), tier: "try" as const }));
  return [...(await resolveRootTopology(fs, configured)).ancestorProtectedPaths];
}

export function containsProtectedRoot(path: string, protectedRoots: readonly string[]): boolean {
  return protectedRoots.some((root) => isSameOrSubpath(path, root));
}

/** Returns the root strictly containing `targetPath`, or `null`. */
export function findContainingRoot(targetPath: string, roots: readonly string[]): string | null {
  for (const root of roots) {
    if (isStrictSubpath(root, targetPath)) return root;
  }
  return null;
}

/**
 * Asserts that `targetPath` is strictly inside one of `roots` (never a root
 * itself, `/`, a path with `..` segments or control characters).
 * Returns the normalized path.
 */
export function assertInsideRoots(targetPath: string, roots: readonly string[], label = "path"): string {
  if (typeof targetPath !== "string" || findContainingRoot(targetPath, roots) === null) {
    throw new TryCoreError(
      "ERR_PATH_OUTSIDE_SANDBOX",
      `${label} is not strictly inside an allowed root: ${String(targetPath)}`,
    );
  }
  return normalizePosix(targetPath);
}

export function assertValidEntryName(name: string): string {
  if (typeof name !== "string" || !isValidEntryName(name) || name.startsWith(".")) {
    throw new TryCoreError("ERR_INVALID_NAME", `Invalid directory name: ${JSON.stringify(name)}`);
  }
  return name;
}

// ---------------------------------------------------------------------------
// Leaf-symlink mutation guard
// ---------------------------------------------------------------------------

/**
 * Re-checks `lstat` right before a mutation and hard-rejects symlinks
 * (graduate / rename / trash / hard_delete must never follow an alias).
 */
export async function assertLeafNotSymlink(
  fs: FilesystemPort,
  targetPath: string,
  operation: string,
): Promise<LstatInfo> {
  const info = await fs.lstatEntry(targetPath);
  if (info === null) {
    throw new TryCoreError("ERR_NOT_FOUND", `${operation}: path does not exist: ${targetPath}`);
  }
  if (info.isSymlink) {
    throw new TryCoreError(
      "ERR_SYMLINK_MUTATION_FORBIDDEN",
      `${operation} refuses to mutate symlink alias ${targetPath}; open its target or use unlink_alias`,
    );
  }
  return info;
}

/** Ensures the leaf itself is a symlink (used by `unlink_alias`). */
export async function assertLeafIsSymlink(fs: FilesystemPort, targetPath: string): Promise<LstatInfo> {
  const info = await fs.lstatEntry(targetPath);
  if (info === null) {
    throw new TryCoreError("ERR_NOT_FOUND", `unlink_alias: path does not exist: ${targetPath}`);
  }
  if (!info.isSymlink) {
    throw new TryCoreError("ERR_NOT_A_SYMLINK", `unlink_alias only removes symlinks: ${targetPath}`);
  }
  return info;
}

// ---------------------------------------------------------------------------
// Active session protection
// ---------------------------------------------------------------------------

export interface MatchedSessions {
  readonly workspaces: readonly LiveWorkspaceSummary[];
  readonly agents: readonly LiveAgentSummary[];
  readonly projects: readonly HostProjectRecord[];
}

/** `true` when `candidate` equals one of `aliases` or lives below one. */
export function pathMatchesAliases(candidate: string, aliases: readonly string[]): boolean {
  return aliases.some((alias) => isObservedSameOrSubpath(alias, candidate) && !isFilesystemRoot(normalizePosix(alias)));
}

export function isAgentBusy(agent: LiveAgentSummary): boolean {
  return agent.status === "running" || agent.status === "initializing";
}

export interface ActivityBlocker {
  readonly reason: AutoStowBlockReason;
  readonly detail: string;
}

export interface ActivityBlockerOptions {
  readonly includePins?: boolean;
  readonly allowFinishedAttention?: boolean;
  readonly includeBackgroundWork?: boolean;
}

function workspaceFinishedAttentionOnly(
  ws: LiveWorkspaceSummary,
  agents: readonly LiveAgentSummary[],
): boolean {
  if (ws.status !== "attention") return false;
  const members = agents.filter((a) => a.workspaceId === ws.workspaceId);
  return members.every(
    (a) =>
      a.status !== "error" &&
      a.pendingPermissionCount === 0 &&
      (!a.requiresAttention || a.attentionReason === "finished"),
  );
}

function collectWorkspaceBlockers(
  workspaces: readonly LiveWorkspaceSummary[],
  agents: readonly LiveAgentSummary[],
  options: { readonly includePins: boolean; readonly allowFinishedAttention: boolean },
): ActivityBlocker[] {
  const blockers: ActivityBlocker[] = [];
  for (const ws of workspaces) {
    if (options.includePins && ws.pinnedAt !== null) {
      blockers.push({ reason: "pinned", detail: `workspace ${ws.workspaceId} is pinned` });
    }
    if (ws.archivingAt !== null) {
      blockers.push({ reason: "archiving", detail: `workspace ${ws.workspaceId} is archiving` });
    }
    if (ws.status !== "done" && !(options.allowFinishedAttention && workspaceFinishedAttentionOnly(ws, agents))) {
      blockers.push({ reason: "workspace_busy", detail: `workspace ${ws.workspaceId} status=${ws.status}` });
    }
    if (ws.hasRunningScripts) {
      blockers.push({ reason: "running_scripts", detail: `workspace ${ws.workspaceId} has running scripts` });
    }
    if (ws.activeTerminalCount > 0) {
      blockers.push({
        reason: "active_terminals",
        detail: `workspace ${ws.workspaceId} has ${ws.activeTerminalCount} terminal(s)`,
      });
    }
  }
  return blockers;
}

function collectAgentBlockers(
  agents: readonly LiveAgentSummary[],
  options: { readonly allowFinishedAttention: boolean; readonly includeBackgroundWork: boolean },
): ActivityBlocker[] {
  const blockers: ActivityBlocker[] = [];
  for (const agent of agents) {
    if (isAgentBusy(agent)) {
      blockers.push({ reason: "agent_running", detail: `agent ${agent.agentId} status=${agent.status}` });
    }
    if (options.includeBackgroundWork && (agent.backgroundWorkCount ?? 0) > 0) {
      blockers.push({
        reason: "agent_running",
        detail: `agent ${agent.agentId} has ${agent.backgroundWorkCount} background work item(s)`,
      });
    }
    const ignoreFinished =
      options.allowFinishedAttention &&
      agent.attentionReason === "finished" &&
      agent.status !== "error" &&
      agent.pendingPermissionCount === 0;
    if (agent.requiresAttention && !ignoreFinished) {
      blockers.push({
        reason: "agent_requires_attention",
        detail: `agent ${agent.agentId} requires attention (status=${agent.status})`,
      });
    }
    if (agent.pendingPermissionCount > 0) {
      blockers.push({
        reason: "agent_pending_permission",
        detail: `agent ${agent.agentId} has ${agent.pendingPermissionCount} pending permission(s)`,
      });
    }
  }
  return blockers;
}

/**
 * Lists every activity blocker independently: busy workspace buckets, pins,
 * archiving, scripts, terminals, busy agents, attention (even for idle agents)
 * and pending permissions. Background workspaces/agents count the same.
 */
export function describeActivityBlockers(
  workspaces: readonly LiveWorkspaceSummary[],
  agents: readonly LiveAgentSummary[],
  options: ActivityBlockerOptions = {},
): ActivityBlocker[] {
  const includePins = options.includePins ?? true;
  const allowFinishedAttention = options.allowFinishedAttention ?? false;
  const includeBackgroundWork = options.includeBackgroundWork ?? false;
  return [
    ...collectWorkspaceBlockers(workspaces, agents, { includePins, allowFinishedAttention }),
    ...collectAgentBlockers(agents, { allowFinishedAttention, includeBackgroundWork }),
  ];
}

/** Throws when the host observation is incomplete (mutations fail closed). */
export function assertObservationComplete(snapshot: HostSnapshot, operation: string): void {
  if (!snapshot.observationComplete) {
    throw new TryCoreError(
      "ERR_OBSERVATION_INCOMPLETE",
      `${operation} refused: host observation incomplete`,
      snapshot.errors,
    );
  }
}

/** Rejects Paseo-managed worktrees and any active session bound to the matched paths. */
export function assertNoActiveSessions(
  sessions: MatchedSessions,
  operation: string,
  options: { readonly includePins?: boolean } = {},
): void {
  const managed = sessions.workspaces.filter((w) => w.isPaseoManagedWorktree);
  if (managed.length > 0) {
    throw new TryCoreError(
      "ERR_MANAGED_WORKTREE",
      `${operation} refused: path belongs to a Paseo-managed worktree`,
      managed.map((w) => w.workspaceId),
    );
  }
  const blockers = describeActivityBlockers(sessions.workspaces, sessions.agents, {
    includePins: options.includePins ?? false,
  });
  if (blockers.length > 0) {
    throw new TryCoreError(
      "ERR_ACTIVE_SESSION",
      `${operation} refused: active session(s) detected`,
      blockers.map((b) => b.detail),
    );
  }
}
