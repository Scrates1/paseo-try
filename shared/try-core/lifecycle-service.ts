/**
 * Lifecycle service: open / create / clone / checkout PR / cut worktree /
 * graduate / rename / cleanup with strict preflight before any host mutation.
 *
 * Sandbox model: every mutating operation (graduate / rename / cleanup) only
 * accepts DIRECT children of an allowed root, verified against the canonical
 * realpath of the roots (`dirname(realpath(target)) === realRoot`), so
 * intermediate symlinks (e.g. `tries/jump -> /etc`) and project
 * sub-directories can never be moved, trashed, deleted or unlinked.
 */

import { evaluateAutoStow, runTwoPhaseStow } from "./auto-stow.ts";
import type { StowEvaluator } from "./auto-stow.ts";
import { observeHostSafely } from "./catalog-service.ts";
import {
  assertMovableLayout,
  buildManualCommitHooks,
  detachScheduledGraduate,
  executeGraduateFsMove,
  executeManualRename,
  executeManualTrashOrDelete,
  executeUnlinkAliasInFence,
  finalizeGraduateAfterFence,
  matchesStrictIdentity,
  normalizeNodeIdentity,
  notifyManualMutationSafe,
  prepareGraduateTargetPath,
  prepareScheduledGraduate,
  stowFailure,
  unregisterEmptyAliasShells,
} from "./deferred-graduate.ts";
import { captureLockedMoveEntryWitnessSync } from "./deferred-move-guard.ts";
import type {
  GraduateInput,
  GraduatedAliasEvent,
  ManualMutationCommitHooks,
  ManualMutationEvent,
  OpenOptions,
} from "./deferred-graduate.ts";
import {
  AsyncLockRegistry,
  STOW_FENCE_KEY,
  TryCoreError,
  assertInsideRoots,
  assertLeafNotSymlink,
  assertNoActiveSessions,
  assertObservationComplete,
  assertValidEntryName,
  configuredRoots,
  containsProtectedRoot,
  describeActivityBlockers,
  errorMessage,
  isTryCoreError,
  normalizeRoot,
  owningTier,
  pathVariants,
  resolveRootTopology,
} from "./guards.ts";
import type { TypedRoot } from "./guards.ts";
import {
  prepareCloneDirectory,
  prepareCutWorktreeDirectory,
  prepareNewTryDirectory,
} from "./prepare-dir.ts";
import type { PrepareContext, PreparedDirectoryResult } from "./prepare-dir.ts";
import {
  basenamePosix,
  dirnamePosix,
  isAbsolutePosix,
  isFilesystemRoot,
  joinPosix,
  normalizePosix,
} from "./posix-path.ts";
import {
  agentsQuiet,
  anchorKeys,
  collectSessionClosure,
  externalWorkspaces,
  keysWithin,
  pathKeys,
  resolveSnapshotPaths,
} from "./session-graph.ts";
import type { ResolvedPathMap, SessionClosure } from "./session-graph.ts";
import type {
  CatalogRootConfig,
  CleanupMode,
  CleanupResult,
  FilesystemPort,
  GitPort,
  GraduateResult,
  HostSnapshot,
  LstatInfo,
  OmniIntent,
  OpenResult,
  OpenWorkspaceResult,
  RawDirEntry,
  RenameResult,
  StowExecutionResult,
  WorkspaceHostPort,
} from "./types.ts";

export type { GraduateInput, GraduatedAliasEvent, ManualMutationEvent, OpenOptions };

export interface LifecycleConfig extends CatalogRootConfig {
  readonly trashRoot: string;
  /** Default `true`. */
  readonly autoGitInit?: boolean;
  /** Default `true`. */
  readonly leaveSymlinkOnGraduate?: boolean;
}

export interface LifecycleDeps {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly host: WorkspaceHostPort;
  /** Write lock registry (must stay separate from the stow & fs-move fence registries). */
  readonly locks?: AsyncLockRegistry;
  /** Stow fence registry shared with `AutoStowService` (stow / unlink_alias / graduate hold `STOW_FENCE_KEY`). */
  readonly stowFenceLocks?: AsyncLockRegistry;
  /** Terminal leaf fence registry guarding local fs move/symlink + synchronous in-memory callbacks only. */
  readonly fsMoveFenceLocks?: AsyncLockRegistry;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
  readonly beforeManualMutationCommit?: ManualMutationCommitHooks["beforeManualMutationCommit"];
  readonly confirmManualMutationCommit?: ManualMutationCommitHooks["confirmManualMutationCommit"];
  readonly rollbackManualMutationCommit?: ManualMutationCommitHooks["rollbackManualMutationCommit"];
  /** Fired synchronously under `FS_MOVE_FENCE_KEY` iff graduate created a compatibility symlink. */
  readonly onGraduatedAlias?: (alias: GraduatedAliasEvent) => void;
  /** Fired synchronously under continuous `STOW_FENCE_KEY` after a project is unregistered by manual stow. */
  readonly onProjectStowedUnderFence?: (projectId: string) => void;
  readonly now?: () => number;
}

const CLEANUP_MODES: readonly CleanupMode[] = ["stow", "unlink_alias", "trash", "hard_delete"];

interface CanonicalDir {
  readonly entryPath: string;
  readonly realPath: string;
  readonly info: LstatInfo;
}

interface RootSets {
  /** Configured roots plus their canonical realpaths (string containment). */
  readonly all: readonly string[];
  /** Canonical realpaths of the roots (direct-child parent check). */
  readonly real: readonly string[];
}

/** A direct child of an allowed root, addressed through its canonical parent. */
interface DirectChild {
  readonly entryPath: string;
  /** `realpath(dirname(entryPath))`, guaranteed to be a canonical allowed root. */
  readonly realParent: string;
  /** `realParent/basename(entryPath)`: the leaf itself, never traversing a symlink parent. */
  readonly location: string;
  readonly info: LstatInfo;
  /** Canonical target of the leaf (`location` for directories, `null` for dangling links). */
  readonly realPath: string | null;
}

interface PreparedMutation {
  readonly aliases: readonly string[];
  readonly resolved: ResolvedPathMap;
  readonly closure: SessionClosure;
  readonly targetKeys: readonly string[];
}

type LeafKind = "dir" | "symlink" | "any";

export class LifecycleService {
  readonly #fs: FilesystemPort;
  readonly #git: GitPort;
  readonly #host: WorkspaceHostPort;
  readonly #locks: AsyncLockRegistry;
  readonly #stowFence: AsyncLockRegistry;
  readonly #fsMoveFence: AsyncLockRegistry;
  readonly #onManualMutationCommitted: ((event: ManualMutationEvent) => void | PromiseLike<void>) | undefined;
  readonly #manualCommitHooks: ManualMutationCommitHooks | undefined;
  readonly #onGraduatedAlias: ((alias: GraduatedAliasEvent) => void) | undefined;
  readonly #onProjectStowedUnderFence: ((projectId: string) => void) | undefined;
  readonly #now: () => number;
  readonly #triesRoot: string;
  readonly #codeRoot: string;
  readonly #roots: readonly string[];
  readonly #configuredRoots: readonly TypedRoot[];
  readonly #trashRoot: string;
  readonly #autoGitInit: boolean;
  readonly #leaveSymlink: boolean;

  constructor(deps: LifecycleDeps, config: LifecycleConfig) {
    this.#fs = deps.fs;
    this.#git = deps.git;
    this.#host = deps.host;
    this.#locks = deps.locks ?? new AsyncLockRegistry();
    this.#stowFence = deps.stowFenceLocks ?? new AsyncLockRegistry();
    this.#fsMoveFence = deps.fsMoveFenceLocks ?? new AsyncLockRegistry();
    if (this.#stowFence === this.#locks || this.#fsMoveFence === this.#locks || this.#fsMoveFence === this.#stowFence) {
      throw new TryCoreError("ERR_INVALID_INPUT", "lock registries (locks, stowFenceLocks, fsMoveFenceLocks) must be distinct");
    }
    this.#onManualMutationCommitted = deps.onManualMutationCommitted;
    this.#manualCommitHooks = buildManualCommitHooks(deps);
    this.#onGraduatedAlias = deps.onGraduatedAlias;
    this.#onProjectStowedUnderFence = deps.onProjectStowedUnderFence;
    this.#now = deps.now ?? (() => Date.now());
    this.#configuredRoots = configuredRoots(config);
    this.#roots = [...new Set(this.#configuredRoots.filter((r) => r.tier !== "trash").map((r) => r.path))];
    this.#triesRoot = normalizeRoot(config.triesRoot, "triesRoot");
    this.#codeRoot = normalizeRoot(config.codeRoot, "codeRoot");
    this.#trashRoot = normalizeRoot(config.trashRoot, "trashRoot");
    this.#autoGitInit = config.autoGitInit ?? true;
    this.#leaveSymlink = config.leaveSymlinkOnGraduate ?? true;
  }

  get locks(): AsyncLockRegistry {
    return this.#locks;
  }

  get stowFenceLocks(): AsyncLockRegistry {
    return this.#stowFence;
  }

  get fsMoveFenceLocks(): AsyncLockRegistry {
    return this.#fsMoveFence;
  }

  // -------------------------------------------------------------------------
  // Sandbox helpers
  // -------------------------------------------------------------------------

  /** Configured roots plus canonical realpaths (missing roots keep their configured path). */
  async #rootSets(base: readonly string[] = this.#roots): Promise<RootSets> {
    const real = new Set<string>();
    const all = new Set<string>();
    for (const root of base) {
      const variants = await pathVariants(this.#fs, root);
      for (const path of variants) all.add(path);
      // The last variant is the realpath, or the projected location for a missing root.
      real.add(variants[variants.length - 1]);
    }
    return {
      all: [...all].filter((p) => !isFilesystemRoot(p)),
      real: [...real].filter((p) => !isFilesystemRoot(p)),
    };
  }

  async #assertUnprotected(label: string, path: string, variants?: readonly string[]): Promise<void> {
    const topology = await resolveRootTopology(this.#fs, this.#configuredRoots);
    for (const variant of variants ?? await pathVariants(this.#fs, path)) {
      if (containsProtectedRoot(variant, topology.ancestorProtectedPaths) || owningTier(variant, topology.roots) === "trash") {
        throw new TryCoreError("ERR_PATH_OUTSIDE_SANDBOX", `${label} is protected or belongs to trash: ${variant}`);
      }
    }
  }

  /**
   * Resolves a DIRECT child of one of `base` roots:
   * string containment, then `realpath(dirname(target))` must equal a canonical
   * root (blocks intermediate symlink escapes and nested sub-directories), then
   * the leaf kind is enforced on `realParent/basename` without following it.
   */
  async #locateDirectChild(targetPath: string, label: string, base: readonly string[], leaf: LeafKind): Promise<DirectChild> {
    const sets = await this.#rootSets(base);
    const entryPath = assertInsideRoots(targetPath, sets.all, label);
    let realParent: string;
    try {
      realParent = normalizePosix(await this.#fs.realpath(dirnamePosix(entryPath)));
    } catch (error) {
      throw new TryCoreError("ERR_PATH_OUTSIDE_SANDBOX", `${label}: parent cannot be resolved: ${errorMessage(error)}`);
    }
    if (!sets.real.includes(realParent)) {
      throw new TryCoreError(
        "ERR_PATH_OUTSIDE_SANDBOX",
        `${label} must be a direct child of an allowed root (parent resolves to ${realParent}): ${entryPath}`,
      );
    }
    const location = joinPosix(realParent, basenamePosix(entryPath));
    const realPath = await this.#realpathOr(location);
    await this.#assertUnprotected(label, entryPath, [entryPath, location, realPath ?? location]);
    let info: LstatInfo;
    if (leaf === "dir") {
      info = await assertLeafNotSymlink(this.#fs, location, label);
      if (!info.isDirectory) throw new TryCoreError("ERR_NOT_A_DIRECTORY", `${label} is not a directory: ${location}`);
      if (realPath !== location) {
        throw new TryCoreError("ERR_PATH_OUTSIDE_SANDBOX", `${label} resolves unexpectedly (${String(realPath)})`);
      }
    } else {
      const lst = await this.#fs.lstatEntry(location);
      if (lst === null) throw new TryCoreError("ERR_NOT_FOUND", `${label}: path does not exist: ${location}`);
      info = lst;
      if (leaf === "symlink" && !info.isSymlink) {
        throw new TryCoreError("ERR_NOT_A_SYMLINK", `${label} only removes symlinks: ${location}`);
      }
      if (leaf === "any" && realPath !== null && realPath !== location) {
        const allReal = (await this.#rootSets()).real;
        if (!allReal.includes(dirnamePosix(realPath))) {
          throw new TryCoreError(
            "ERR_PATH_OUTSIDE_SANDBOX",
            `${label}: alias target ${realPath} is not a direct child of an allowed root`,
          );
        }
      }
    }
    return { entryPath, realParent, location, info, realPath };
  }

  /** Best-effort canonical lock key for a target path (`realParent/basename`). */
  async #lockKeyFor(targetPath: string): Promise<string> {
    const normalized = normalizePosix(targetPath);
    try {
      return `path:${joinPosix(normalizePosix(await this.#fs.realpath(dirnamePosix(normalized))), basenamePosix(normalized))}`;
    } catch {
      return `path:${normalized}`;
    }
  }

  /** Validates containment, resolves the canonical path and requires a directory (open / worktree source). */
  async #resolveCanonicalDir(targetPath: string, label: string): Promise<CanonicalDir> {
    const roots = (await this.#rootSets()).all;
    const entryPath = assertInsideRoots(targetPath, roots, label);
    const variants = await pathVariants(this.#fs, entryPath);
    await this.#assertUnprotected(label, entryPath, variants);
    const lst = await this.#fs.lstatEntry(entryPath);
    if (lst === null) throw new TryCoreError("ERR_NOT_FOUND", `${label} does not exist: ${entryPath}`);
    const [, , realPath] = variants;
    if (realPath === undefined) throw new TryCoreError("ERR_BROKEN_SYMLINK", `${label} cannot be resolved: ${entryPath}`);
    assertInsideRoots(realPath, roots, `${label} (resolved)`);
    const info = await this.#fs.lstatEntry(realPath);
    if (info === null) throw new TryCoreError("ERR_BROKEN_SYMLINK", `${label} target vanished: ${realPath}`);
    if (!info.isDirectory) throw new TryCoreError("ERR_NOT_A_DIRECTORY", `${label} is not a directory: ${realPath}`);
    return { entryPath, realPath, info };
  }

  /**
   * Every known path of a directory: the given paths, its canonical realPath
   * and all root-level symlink aliases (e.g. graduated tries links) resolving
   * to it. A root that exists but cannot be listed fails closed.
   */
  async #aliasPathsFor(paths: readonly string[], realPath: string): Promise<string[]> {
    const out = new Set<string>([...paths.map((p) => normalizePosix(p)), normalizePosix(realPath)]);
    for (const root of this.#roots) {
      let entries: readonly RawDirEntry[];
      try {
        entries = await this.#fs.listEntries(root);
      } catch (error) {
        if (await this.#fs.lexists(root)) {
          throw new TryCoreError(
            "ERR_OBSERVATION_INCOMPLETE",
            `cannot enumerate aliases under ${root}: ${errorMessage(error)}`,
          );
        }
        continue;
      }
      for (const entry of entries) {
        if (entry.realPath !== null && normalizePosix(entry.realPath) === normalizePosix(realPath)) {
          out.add(normalizePosix(entry.entryPath));
        }
      }
    }
    return [...out];
  }

  async #realpathOr(targetPath: string): Promise<string | null> {
    try {
      return normalizePosix(await this.#fs.realpath(targetPath));
    } catch {
      return null;
    }
  }

  async #openCanonical(cwd: string, options: OpenOptions): Promise<OpenWorkspaceResult> {
    const result = await this.#host.openDirectoryWorkspace({
      cwd,
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(options.spawnAgent !== undefined ? { spawnAgent: options.spawnAgent } : {}),
      ...(options.graduatedFromPath !== undefined ? { graduatedFromPath: options.graduatedFromPath } : {}),
    });
    return { workspaceId: result.workspaceId, projectId: result.projectId, agentId: result.agentId };
  }

  async #observeComplete(operation: string): Promise<HostSnapshot> {
    const snapshot = await observeHostSafely(this.#host);
    assertObservationComplete(snapshot, operation);
    return snapshot;
  }

  /**
   * Observes the host and computes the whole-projectId session closure of the
   * target. Rejects managed worktrees, any sibling workspace of a related
   * projectId living outside the target (shared project), and active sessions.
   */
  async #prepareMutation(
    operation: string,
    paths: readonly string[],
    realPath: string,
    includePins: boolean,
  ): Promise<PreparedMutation> {
    const snapshot = await this.#observeComplete(operation);
    const aliases = await this.#aliasPathsFor(paths, realPath);
    const resolved = await resolveSnapshotPaths(this.#fs, snapshot, aliases);
    const closure = collectSessionClosure(snapshot, aliases, resolved);
    const targetKeys = anchorKeys(aliases, resolved);
    const managed = closure.workspaces.filter((w) => w.isPaseoManagedWorktree);
    if (managed.length > 0) {
      throw new TryCoreError(
        "ERR_MANAGED_WORKTREE",
        `${operation} refused: related project owns Paseo-managed worktree(s)`,
        managed.map((w) => `${w.workspaceId} (${w.cwd})`),
      );
    }
    const external = externalWorkspaces(closure, targetKeys, resolved);
    if (external.length > 0) {
      throw new TryCoreError(
        "ERR_SHARED_PROJECT",
        `${operation} refused: related project(s) have workspaces outside the target directory`,
        external.map((w) => `${w.workspaceId} (${w.cwd}) project=${w.projectId}`),
      );
    }
    assertNoActiveSessions(closure, operation, { includePins });
    return { aliases, resolved, closure, targetKeys };
  }

  /**
   * Phase A archives the closure workspaces; phase B re-observes and requires
   * zero remaining workspaces + quiet agents before unregistering projects
   * rooted inside the target (projects rooted elsewhere are never unregistered).
   */
  async #detachHost(operation: string, prepared: PreparedMutation): Promise<void> {
    const { closure, resolved, targetKeys, aliases } = prepared;
    for (const ws of closure.workspaces) await this.#host.archiveWorkspace(ws.workspaceId);
    const toUnregister = closure.projects.filter((p) => keysWithin(pathKeys(p.rootPath, resolved), targetKeys));
    if (closure.workspaces.length === 0 && toUnregister.length === 0) return;
    const snapshot = await this.#observeComplete(`${operation} (confirm)`);
    const resolved2 = await resolveSnapshotPaths(this.#fs, snapshot, aliases);
    const closure2 = collectSessionClosure(snapshot, aliases, resolved2);
    if (closure2.workspaces.length > 0 || !agentsQuiet(closure2.agents)) {
      throw new TryCoreError(
        "ERR_CONCURRENT_HOST_CHANGE",
        `${operation} aborted: workspaces or active agents appeared after archive; project not unregistered`,
        [
          ...closure2.workspaces.map((w) => `workspace ${w.workspaceId} (${w.cwd})`),
          ...describeActivityBlockers([], closure2.agents).map((b) => b.detail),
        ],
      );
    }
    for (const project of toUnregister) await this.#host.unregisterProjectKeepFiles(project.projectId);
  }

  // -------------------------------------------------------------------------
  // Open / create / clone / worktree
  // -------------------------------------------------------------------------

  /** Opens an existing directory through its canonical realPath and refreshes mtime before releasing path lock. */
  async openExisting(input: { readonly path: string } & OpenOptions): Promise<OpenResult> {
    const dir = await this.#resolveCanonicalDir(input.path, "open path");
    await this.#locks.runExclusive([`path:${dir.realPath}`], async () => {
      this.#locks.reservations.assertNotReservedByOther(dir.realPath, "ERR_CONCURRENT_HOST_CHANGE", "open target");
      await this.#fs.touch(dir.realPath, this.#now());
    });
    const opened = await this.#openCanonical(dir.realPath, input);
    return { ...opened, cwd: dir.realPath, createdNew: false, warning: null };
  }

  #prepareContext(): PrepareContext {
    return {
      fs: this.#fs,
      git: this.#git,
      locks: this.#locks,
      triesRoot: this.#triesRoot,
      autoGitInit: this.#autoGitInit,
      now: this.#now,
      assertUnprotected: (label, target) => this.#assertUnprotected(label, target),
    };
  }

  /** Prepares `triesRoot/YYYY-MM-DD-<slug>` under the shared `create:<root>` lock without opening a workspace. */
  async prepareNewTryDir(input: {
    readonly query: string;
    readonly nowMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<PreparedDirectoryResult> {
    return prepareNewTryDirectory(this.#prepareContext(), input);
  }

  /** Clones into a fresh dated tries directory under the shared `create:<root>` lock without opening a workspace. */
  async prepareCloneDir(input: {
    readonly remoteUrl: string;
    readonly slug: string;
    readonly prNumber?: number;
    readonly nowMs?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<PreparedDirectoryResult> {
    return prepareCloneDirectory(this.#prepareContext(), input);
  }

  /** Creates `triesRoot/YYYY-MM-DD-<slug>` (lexists/exclusive collision avoidance) and opens it. */
  async createNewTry(input: { readonly query: string; readonly nowMs?: number } & OpenOptions): Promise<OpenResult> {
    const prepared = await this.prepareNewTryDir(input);
    const opened = await this.#openCanonical(prepared.cwd, input);
    return { ...opened, cwd: prepared.cwd, createdNew: true, warning: prepared.warning };
  }

  /** Clones a remote into a fresh dated tries directory (optionally checking out a PR). */
  async cloneRepo(
    input: { readonly remoteUrl: string; readonly slug: string; readonly prNumber?: number; readonly nowMs?: number } &
      OpenOptions,
  ): Promise<OpenResult> {
    const prepared = await this.prepareCloneDir(input);
    const opened = await this.#openCanonical(prepared.cwd, input);
    return { ...opened, cwd: prepared.cwd, createdNew: true, warning: prepared.warning };
  }

  /** Clone + `pull/<n>/head` checkout for a parsed `checkout_pr` intent. */
  async checkoutPr(
    intent: Extract<OmniIntent, { kind: "checkout_pr" }>,
    options: OpenOptions & { readonly nowMs?: number } = {},
  ): Promise<OpenResult> {
    return this.cloneRepo({ ...options, remoteUrl: intent.remoteUrl, slug: intent.slug, prNumber: intent.prNumber });
  }

  /** Cuts a new git worktree from an existing repository into tries. */
  async cutWorktree(
    input: { readonly sourceRepoPath: string; readonly topic?: string | null; readonly nowMs?: number } & OpenOptions,
  ): Promise<OpenResult> {
    const source = await this.#resolveCanonicalDir(input.sourceRepoPath, "worktree source");
    const { target } = await prepareCutWorktreeDirectory(this.#prepareContext(), {
      sourceRealPath: source.realPath,
      ...(input.topic !== undefined ? { topic: input.topic } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
    const opened = await this.#openCanonical(target, input);
    return { ...opened, cwd: target, createdNew: true, warning: null };
  }

  // -------------------------------------------------------------------------
  // Graduate
  // -------------------------------------------------------------------------

  /**
   * Moves a direct tries child into codeRoot. Every preflight (direct-child
   * sandbox, symlink leaf, lexists target, host observation, whole-projectId
   * closure, managed worktree, git topology, same-device) completes BEFORE any
   * host workspace is archived.
   */
  async graduate(input: GraduateInput): Promise<GraduateResult> {
    const scheduled = input.scheduledExecution === true;
    const located = await this.#locateDirectChild(input.sourcePath, "graduate source", [this.#triesRoot], "dir");
    const targetName = assertValidEntryName(input.targetName);
    const rawTarget = assertInsideRoots(joinPosix(this.#codeRoot, targetName), [this.#codeRoot], "graduate target");
    await this.#assertUnprotected("graduate target", rawTarget);
    if (!(await this.#fs.lexists(this.#codeRoot))) await this.#fs.mkdir(this.#codeRoot);
    const targetGuess = joinPosix(normalizePosix(await this.#fs.realpath(this.#codeRoot)), targetName);
    const lockKeys = [
      ...new Set([`path:${normalizePosix(input.sourcePath)}`, `path:${located.location}`, `path:${targetGuess}`, `path:${rawTarget}`]),
    ];

    const fenced = await this.#locks.runExclusive(lockKeys, async () =>
      this.#stowFence.runExclusive([STOW_FENCE_KEY], async () => {
        const entryWitness = captureLockedMoveEntryWitnessSync({
          fs: this.#fs, locks: this.#locks, lockKeys, expectedSourceLocation: located.location,
          expectedTargetLocation: targetGuess, targetBasename: targetName, fallbackSourceInfo: located.info,
          ...(input.expectedIdentity !== undefined ? { expectedIdentity: input.expectedIdentity } : {}),
          ...(input.reservationToken !== undefined ? { reservationToken: input.reservationToken } : {}),
          label: "graduate",
        });
        const src = await this.#locateDirectChild(input.sourcePath, "graduate source", [this.#triesRoot], "dir");
        const sourcePath = src.location;
        if (sourcePath !== located.location || !matchesStrictIdentity(entryWitness.pinnedSourceIdentity, normalizeNodeIdentity(src.info))) {
          throw new TryCoreError("ERR_SOURCE_REPLACED", `graduate source changed before preflight: ${sourcePath}`);
        }
        if (await this.#fs.lexists(entryWitness.canonicalDst)) {
          throw new TryCoreError("ERR_TARGET_EXISTS", `Graduate target already exists: ${entryWitness.canonicalDst}`);
        }
        if (scheduled && this.#git.pruneWorktrees !== undefined) await this.#git.pruneWorktrees(sourcePath);
        const aliases = await this.#aliasPathsFor([src.entryPath, sourcePath], sourcePath);
        const prepared = scheduled
          ? await prepareScheduledGraduate({ fs: this.#fs, host: this.#host, observeHost: () => this.#observeComplete("graduate"), aliases, sourceInfo: src.info, input })
          : await this.#prepareMutation("graduate", [src.entryPath, sourcePath], sourcePath, false);
        const layout = await this.#git.inspectLayout(sourcePath);
        assertMovableLayout(layout, "graduate");
        const targetPath = await prepareGraduateTargetPath({
          fs: this.#fs, codeRoot: this.#codeRoot, targetName, sourcePath, sourceInfo: src.info,
          assertUnprotected: (label, path) => this.#assertUnprotected(label, path),
        });
        if (targetPath !== entryWitness.canonicalDst) {
          throw new TryCoreError("ERR_SOURCE_REPLACED", `destination parent realpath shifted before archive: ${targetPath}`);
        }
        const postPrepParent = this.#fs.lstatEntrySync?.(entryWitness.dstParentWitness.parentPath);
        if (postPrepParent && !matchesStrictIdentity(entryWitness.dstParentWitness.expectedParentIdentity, normalizeNodeIdentity(postPrepParent))) {
          throw new TryCoreError("ERR_SOURCE_REPLACED", `destination parent identity shifted before archive: ${targetPath}`);
        }
        if (scheduled) {
          await detachScheduledGraduate({ fs: this.#fs, host: this.#host, observeConfirm: () => this.#observeComplete("graduate (confirm)"), prepared, input });
        } else {
          await this.#detachHost("graduate", prepared);
        }
        return executeGraduateFsMove({
          fs: this.#fs, git: this.#git, fsMoveFence: this.#fsMoveFence, scheduled, leaveSymlink: this.#leaveSymlink,
          layout, sourcePath, targetPath: entryWitness.canonicalDst, shouldRecover: prepared.closure.workspaces.length > 0,
          srcParentWitness: entryWitness.srcParentWitness, dstParentWitness: entryWitness.dstParentWitness,
          expectedIdentity: entryWitness.pinnedSourceIdentity, input,
          ...(this.#onGraduatedAlias !== undefined ? { onGraduatedAlias: this.#onGraduatedAlias } : {}),
          ...(this.#onManualMutationCommitted !== undefined ? { onManualMutationCommitted: this.#onManualMutationCommitted } : {}),
          ...(this.#manualCommitHooks !== undefined ? { manualCommitHooks: this.#manualCommitHooks } : {}),
        });
      }),
    );

    return finalizeGraduateAfterFence({ fs: this.#fs, host: this.#host, now: this.#now, scheduled, fenced, input });
  }

  // -------------------------------------------------------------------------
  // Rename
  // -------------------------------------------------------------------------

  async renameEntry(input: { readonly targetPath: string; readonly newBasename: string }): Promise<RenameResult> {
    const located = await this.#locateDirectChild(input.targetPath, "rename source", this.#roots, "dir");
    const newBasename = assertValidEntryName(input.newBasename);
    const newPath = joinPosix(located.realParent, newBasename);
    if (newPath === located.location) throw new TryCoreError("ERR_TARGET_EXISTS", "New name equals current name");
    const lockKeys = [...new Set([`path:${normalizePosix(input.targetPath)}`, `path:${located.location}`, `path:${newPath}`])];

    let shouldRecoverSource = false;
    let shouldReopenNew = false;
    let pinnedId = normalizeNodeIdentity(located.info);
    try {
      await this.#locks.runExclusive(lockKeys, async () => {
        const entryWitness = captureLockedMoveEntryWitnessSync({
          fs: this.#fs, locks: this.#locks, lockKeys, expectedSourceLocation: located.location,
          expectedTargetLocation: newPath, targetBasename: newBasename, fallbackSourceInfo: located.info, label: "rename",
        });
        pinnedId = entryWitness.pinnedSourceIdentity;
        const src = await this.#locateDirectChild(input.targetPath, "rename source", this.#roots, "dir");
        const targetPath = src.location;
        if (targetPath !== located.location || joinPosix(src.realParent, newBasename) !== newPath) {
          throw new TryCoreError("ERR_SOURCE_REPLACED", `rename source parent shifted after lock: ${targetPath}`);
        }
        if (!matchesStrictIdentity(pinnedId, normalizeNodeIdentity(src.info))) {
          throw new TryCoreError("ERR_SOURCE_REPLACED", `rename source identity changed: ${targetPath}`);
        }
        this.#locks.reservations.assertNotReservedByOther(targetPath, "ERR_CONCURRENT_HOST_CHANGE", "rename source");
        this.#locks.reservations.assertNotReservedByOther(newPath, "ERR_CONCURRENT_HOST_CHANGE", "rename target");
        await this.#assertUnprotected("rename target", newPath);
        if (await this.#fs.lexists(newPath)) throw new TryCoreError("ERR_TARGET_EXISTS", `Rename target already exists: ${newPath}`);
        const prepared = await this.#prepareMutation("rename", [src.entryPath, targetPath], targetPath, false);
        const layout = await this.#git.inspectLayout(targetPath);
        assertMovableLayout(layout, "rename");
        await assertLeafNotSymlink(this.#fs, targetPath, "rename");
        shouldRecoverSource = prepared.closure.workspaces.length > 0;
        await executeManualRename({
          fs: this.#fs, git: this.#git, fsMoveFence: this.#fsMoveFence, triesRoot: this.#triesRoot,
          layout, targetPath, newPath, preSourceInfo: src.info, pinnedSourceIdentity: pinnedId,
          dstParentWitness: entryWitness.dstParentWitness, detachHost: () => this.#detachHost("rename", prepared),
          ...(this.#manualCommitHooks !== undefined ? { hooks: this.#manualCommitHooks } : {}),
          ...(this.#onManualMutationCommitted !== undefined ? { onManualMutationCommitted: this.#onManualMutationCommitted } : {}),
        });
        shouldRecoverSource = false;
        shouldReopenNew = prepared.closure.workspaces.length > 0;
      });
    } catch (error) {
      const curInfo = this.#fs.lstatEntrySync ? this.#fs.lstatEntrySync(located.location) : located.info;
      if (shouldRecoverSource && curInfo && !curInfo.isSymlink && matchesStrictIdentity(pinnedId, normalizeNodeIdentity(curInfo))) {
        await this.#host.openDirectoryWorkspace({ cwd: located.location }).catch(() => {});
      }
      throw error;
    }
    if (!shouldReopenNew) return { newPath, workspaceId: null };
    const workspaceId = await this.#openCanonical(newPath, {}).then((r) => r.workspaceId, () => null);
    return { newPath, workspaceId };
  }

  // -------------------------------------------------------------------------
  // Cleanup
  // -------------------------------------------------------------------------

  async cleanupEntries(input: {
    readonly targetPaths: readonly string[];
    readonly mode: CleanupMode;
    readonly forceDirty?: boolean;
  }): Promise<CleanupResult> {
    if (!CLEANUP_MODES.includes(input.mode)) {
      throw new TryCoreError("ERR_INVALID_INPUT", `Unknown cleanup mode: ${String(input.mode)}`);
    }
    const processed: CleanupResult["processed"][number][] = [];
    const blocked: CleanupResult["blocked"][number][] = [];
    const roots = (await this.#rootSets()).all;
    for (const rawPath of [...new Set(input.targetPaths)]) {
      try {
        const targetPath = assertInsideRoots(rawPath, roots, "cleanup path");
        const lockKey = await this.#lockKeyFor(targetPath);
        const initialReal = await this.#realpathOr(targetPath);
        const cleanupLocks = initialReal !== null ? [...new Set([lockKey, `path:${initialReal}`])] : [lockKey];
        const outcome = await this.#locks.runExclusive(cleanupLocks, async () => {
          this.#locks.reservations.assertNotReservedByOther(targetPath, "ERR_CONCURRENT_HOST_CHANGE", "cleanup target");
          const lockedReal = await this.#realpathOr(targetPath);
          if (lockedReal !== null) {
            this.#locks.reservations.assertNotReservedByOther(lockedReal, "ERR_CONCURRENT_HOST_CHANGE", "cleanup target");
          }
          const run = () => this.#cleanupOne(targetPath, input.mode, input.forceDirty === true);
          return input.mode === "stow" || input.mode === "unlink_alias"
            ? this.#stowFence.runExclusive([STOW_FENCE_KEY], run)
            : run();
        });
        processed.push({ path: targetPath, ...outcome });
      } catch (error) {
        blocked.push({
          path: rawPath,
          code: isTryCoreError(error) ? error.code : "ERR_UNKNOWN",
          reason:
            isTryCoreError(error) && error.details.length > 0
              ? `${error.message}: ${error.details.join("; ")}`
              : errorMessage(error),
        });
      }
    }
    return { processed, blocked };
  }

  async #cleanupOne(
    targetPath: string,
    mode: CleanupMode,
    forceDirty: boolean,
  ): Promise<{ outcome: CleanupResult["processed"][number]["outcome"]; trashedTo?: string }> {
    if (mode === "unlink_alias") return this.#unlinkAlias(targetPath);
    if (mode === "stow") return this.#manualStow(targetPath);

    // trash / hard_delete: direct child directories only.
    const src = await this.#locateDirectChild(targetPath, mode, this.#roots, "dir");
    const location = src.location;
    this.#locks.reservations.assertNotReservedByOther(location, "ERR_CONCURRENT_HOST_CHANGE", "cleanup target");
    const prepared = await this.#prepareMutation(mode, [src.entryPath, location], location, true);
    const layout = await this.#git.inspectLayout(location);
    if (layout.kind === "repo_with_linked_worktrees") {
      throw new TryCoreError("ERR_UNSUPPORTED_GIT_LAYOUT", `${mode} refused: repository owns linked worktrees`);
    }
    if (layout.isRepo && layout.isDirty !== false && !forceDirty) {
      throw new TryCoreError(
        "ERR_DIRTY_WORKTREE",
        `${mode} refused: ${layout.isDirty === null ? "unknown" : "uncommitted"} git changes (pass forceDirty to override)`,
      );
    }
    const preSourceInfo = await assertLeafNotSymlink(this.#fs, location, mode);
    return executeManualTrashOrDelete({
      fs: this.#fs,
      fsMoveFence: this.#fsMoveFence,
      triesRoot: this.#triesRoot,
      trashRoot: this.#trashRoot,
      location,
      mode,
      preSourceInfo,
      detachHost: () => this.#detachHost(mode, prepared),
      ...(this.#manualCommitHooks !== undefined ? { hooks: this.#manualCommitHooks } : {}),
      ...(this.#onManualMutationCommitted !== undefined
        ? { onManualMutationCommitted: this.#onManualMutationCommitted }
        : {}),
    });
  }

  /**
   * Removes ONLY a symlink that is a direct child of the canonical triesRoot.
   * Sessions bound (by raw cwd) to the alias itself must be quiet. A legacy
   * project rooted at the alias is unregistered only when its whole closure
   * has zero workspaces and zero active / attention agents (re-confirmed).
   */
  async #unlinkAlias(targetPath: string): Promise<{ outcome: "unlinked" }> {
    const link = await this.#locateDirectChild(targetPath, "unlink_alias", [this.#triesRoot], "symlink");
    const triesRootVariants = await pathVariants(this.#fs, this.#triesRoot);
    const name = basenamePosix(link.location);
    const anchors = [...new Set([link.entryPath, link.location, ...triesRootVariants.map((root) => joinPosix(root, name))])];
    const snapshot = await this.#observeComplete("unlink_alias");
    const resolved = await resolveSnapshotPaths(this.#fs, snapshot, anchors);
    const closure = collectSessionClosure(snapshot, anchors, resolved, { rawAnchors: true });
    const rawWithin = (path: string): boolean =>
      isAbsolutePosix(path) && keysWithin([normalizePosix(path)], anchors);
    const directWorkspaces = closure.workspaces.filter((w) => rawWithin(w.cwd));
    const directIds = new Set(directWorkspaces.map((w) => w.workspaceId));
    const directAgents = closure.agents.filter(
      (a) => rawWithin(a.cwd) || (a.workspaceId !== null && directIds.has(a.workspaceId)),
    );
    const blockers = describeActivityBlockers(directWorkspaces, directAgents, { includePins: false });
    if (blockers.length > 0) {
      throw new TryCoreError(
        "ERR_ACTIVE_SESSION",
        "unlink_alias refused: active session(s) use the alias path",
        blockers.map((b) => b.detail),
      );
    }

    // Re-check, unlink, and purge in-memory alias under continuous FS_MOVE_FENCE_KEY.
    await executeUnlinkAliasInFence({
      fs: this.#fs,
      fsMoveFence: this.#fsMoveFence,
      locateAgain: () => this.#locateDirectChild(targetPath, "unlink_alias", [this.#triesRoot], "symlink"),
      ...(this.#manualCommitHooks !== undefined ? { hooks: this.#manualCommitHooks } : {}),
      ...(this.#onManualMutationCommitted !== undefined
        ? { onManualMutationCommitted: this.#onManualMutationCommitted }
        : {}),
    });

    // Empty legacy shell projects only (never a projectId that still owns workspaces).
    await unregisterEmptyAliasShells({ fs: this.#fs, host: this.#host, closure, anchors, rawWithin });
    return { outcome: "unlinked" };
  }

  /**
   * Explicit user stow (caller holds `STOW_FENCE_KEY` + path lock): whole
   * projectId safety (tries containment, managed, pins, archiving, scripts,
   * terminals, busy / attention / permission agents) then the shared two-phase
   * archive -> re-observe -> unregister flow. Any ineligible project blocks the
   * whole request with zero mutations.
   */
  async #manualStow(targetPath: string): Promise<{ outcome: "stowed" }> {
    const target = await this.#locateDirectChild(targetPath, "stow", this.#roots, "any");
    const topology = await resolveRootTopology(this.#fs, this.#configuredRoots);
    if (
      target.realPath === null ||
      [target.entryPath, target.location, target.realPath].some((path) => owningTier(path, topology.roots) !== "try")
    ) {
      throw new TryCoreError("ERR_PATH_OUTSIDE_SANDBOX", `stow target does not belong to triesRoot: ${targetPath}`);
    }
    const anchors = await this.#aliasPathsFor([target.location, target.entryPath], target.realPath);
    const snapshot = await this.#observeComplete("stow");
    const resolved = await resolveSnapshotPaths(this.#fs, snapshot, anchors);
    const closure = collectSessionClosure(snapshot, anchors, resolved);
    const memberPaths = [...closure.projects.map((p) => p.rootPath), ...closure.workspaces.map((w) => w.cwd)];
    for (const path of anchorKeys(memberPaths, resolved)) {
      const owner = owningTier(path, topology.roots);
      if (owner === "code" || owner === "trash") {
        throw new TryCoreError("ERR_PATH_OUTSIDE_SANDBOX", `outside_tries_root: stow member ${path} belongs to ${owner}`);
      }
    }
    const agentBlockers = describeActivityBlockers([], closure.agents);
    if (closure.projectIds.length === 0) {
      if (agentBlockers.length > 0) {
        throw new TryCoreError(
          "ERR_ACTIVE_SESSION",
          "stow refused: active session(s) detected",
          agentBlockers.map((b) => b.detail),
        );
      }
      return { outcome: "stowed" };
    }

    const evaluate: StowEvaluator = async (snap, only) =>
      evaluateAutoStow({
        snapshot: snap,
        triesRoots: [this.#triesRoot],
        topology: await resolveRootTopology(this.#fs, this.#configuredRoots),
        nowMs: this.#now(),
        idleThresholdMs: 1,
        diskProbes: new Map(),
        resolvedPaths: await resolveSnapshotPaths(this.#fs, snap),
        mode: "manual",
        ...(only !== undefined ? { onlyProjectIds: only } : {}),
      });
    // Whole-closure precheck (zero mutations on any blocker, including loose agents).
    const pre = await evaluate(snapshot, closure.projectIds);
    const preSkipped: StowExecutionResult["skipped"][number][] = pre.decisions
      .filter((d) => !d.eligible)
      .map((d) => ({ projectId: d.projectId, reasons: d.reasons, details: d.details, stage: "precheck" as const }));
    if (preSkipped.length > 0) {
      throw stowFailure({ stowedProjectIds: [], archivedWorkspaceIds: [], skipped: preSkipped });
    }
    if (agentBlockers.length > 0) {
      throw new TryCoreError(
        "ERR_ACTIVE_SESSION",
        "stow refused: active session(s) detected",
        agentBlockers.map((b) => b.detail),
      );
    }
    const result = await runTwoPhaseStow(this.#host, evaluate, closure.projectIds, {
      requireAll: true,
      ...(this.#onProjectStowedUnderFence !== undefined
        ? { onProjectStowedUnderFence: this.#onProjectStowedUnderFence }
        : {}),
    });
    if (result.skipped.length > 0) throw stowFailure(result);
    notifyManualMutationSafe(this.#onManualMutationCommitted, { kind: "stow", sourcePath: target.realPath });
    return { outcome: "stowed" };
  }
}
