/**
 * Safety guards: typed errors, multi-key async locks, path sandboxing,
 * leaf-symlink mutation guard and active-session protection.
 */

import {
  hasControlChars,
  isAbsolutePosix,
  isSameOrSubpath,
  isStrictSubpath,
  isValidEntryName,
  normalizePosix,
} from "./posix-path.ts";
import type {
  AutoStowBlockReason,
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
  | "ERR_LOCK_TIMEOUT";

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

export class AsyncLockRegistry {
  readonly #keys = new Map<string, LockKeyState>();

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

/** Normalizes and validates configured roots (absolute, not `/`, no control chars). */
export function normalizeRoot(rootPath: string, label: string): string {
  if (
    typeof rootPath !== "string" ||
    !isAbsolutePosix(rootPath) ||
    hasControlChars(rootPath) ||
    normalizePosix(rootPath) === "/"
  ) {
    throw new TryCoreError("ERR_INVALID_INPUT", `${label} must be an absolute non-root path`);
  }
  return normalizePosix(rootPath);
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
  return aliases.some((alias) => isSameOrSubpath(alias, candidate) && normalizePosix(alias) !== "/");
}

/**
 * Collects every host workspace / agent / project bound to any alias path of a
 * directory (union across symlink aliases and canonical real paths).
 */
export function collectSessionsForPaths(snapshot: HostSnapshot, aliases: readonly string[]): MatchedSessions {
  const cleanAliases = [...new Set(aliases.filter((a) => isAbsolutePosix(a)).map((a) => normalizePosix(a)))];
  const workspaces = snapshot.workspaces.filter((w) => pathMatchesAliases(w.cwd, cleanAliases));
  const workspaceIds = new Set(workspaces.map((w) => w.workspaceId));
  const agents = snapshot.agents.filter(
    (a) => pathMatchesAliases(a.cwd, cleanAliases) || (a.workspaceId !== null && workspaceIds.has(a.workspaceId)),
  );
  const projects = snapshot.projects.filter((p) => pathMatchesAliases(p.rootPath, cleanAliases));
  return { workspaces, agents, projects };
}

export function isAgentBusy(agent: LiveAgentSummary): boolean {
  return agent.status === "running" || agent.status === "initializing";
}

export interface ActivityBlocker {
  readonly reason: AutoStowBlockReason;
  readonly detail: string;
}

/**
 * Lists every activity blocker independently: busy workspace buckets, pins,
 * archiving, scripts, terminals, busy agents, attention (even for idle agents)
 * and pending permissions. Background workspaces/agents count the same.
 */
export function describeActivityBlockers(
  workspaces: readonly LiveWorkspaceSummary[],
  agents: readonly LiveAgentSummary[],
  options: { readonly includePins?: boolean } = {},
): ActivityBlocker[] {
  const blockers: ActivityBlocker[] = [];
  const includePins = options.includePins ?? true;
  for (const ws of workspaces) {
    if (includePins && ws.pinnedAt !== null) {
      blockers.push({ reason: "pinned", detail: `workspace ${ws.workspaceId} is pinned` });
    }
    if (ws.archivingAt !== null) {
      blockers.push({ reason: "archiving", detail: `workspace ${ws.workspaceId} is archiving` });
    }
    if (ws.status !== "done") {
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
  for (const agent of agents) {
    if (isAgentBusy(agent)) {
      blockers.push({ reason: "agent_running", detail: `agent ${agent.agentId} status=${agent.status}` });
    }
    if (agent.requiresAttention) {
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
export function assertNoActiveSessions(sessions: MatchedSessions, operation: string): void {
  const managed = sessions.workspaces.filter((w) => w.isPaseoManagedWorktree);
  if (managed.length > 0) {
    throw new TryCoreError(
      "ERR_MANAGED_WORKTREE",
      `${operation} refused: path belongs to a Paseo-managed worktree`,
      managed.map((w) => w.workspaceId),
    );
  }
  const blockers = describeActivityBlockers(sessions.workspaces, sessions.agents, { includePins: false });
  if (blockers.length > 0) {
    throw new TryCoreError(
      "ERR_ACTIVE_SESSION",
      `${operation} refused: active session(s) detected`,
      blockers.map((b) => b.detail),
    );
  }
}
