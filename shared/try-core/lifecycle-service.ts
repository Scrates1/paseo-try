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
  pathVariants,
  owningTier,
  resolveRootTopology,
} from "./guards.ts";
import type { TypedRoot, TryErrorCode } from "./guards.ts";
import { parseRemote } from "./intent-parser.ts";
import { formatDatePrefix, resolveUniqueNameAsync, slugify, stripDatePrefix } from "./naming.ts";
import {
  basenamePosix,
  dirnamePosix,
  isAbsolutePosix,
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
  GitLayoutInspection,
  GitPort,
  GraduateResult,
  HostSnapshot,
  LstatInfo,
  OmniIntent,
  OpenResult,
  OpenWorkspaceResult,
  RawDirEntry,
  RenameResult,
  SpawnAgentRequest,
  StowExecutionResult,
  WorkspaceHostPort,
} from "./types.ts";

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
  /** Write lock registry (must stay separate from the stow fence registry). */
  readonly locks?: AsyncLockRegistry;
  /** Stow fence registry shared with `AutoStowService` (manual stow / unlink_alias hold `STOW_FENCE_KEY`). */
  readonly stowFenceLocks?: AsyncLockRegistry;
  readonly now?: () => number;
}

export interface OpenOptions {
  readonly spawnAgent?: SpawnAgentRequest;
  readonly title?: string;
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
    if (this.#stowFence === this.#locks) {
      throw new TryCoreError("ERR_INVALID_INPUT", "stowFenceLocks must be a registry separate from locks");
    }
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
    real.delete("/");
    all.delete("/");
    return { all: [...all], real: [...real] };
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

  #assertMovableLayout(layout: GitLayoutInspection, operation: string): void {
    if (layout.kind === "repo_with_linked_worktrees") {
      throw new TryCoreError(
        "ERR_UNSUPPORTED_GIT_LAYOUT",
        `${operation} refused: repository owns ${layout.worktreeCount - 1} linked worktree(s)`,
      );
    }
    if (layout.kind === "submodule_or_unsupported") {
      throw new TryCoreError("ERR_UNSUPPORTED_GIT_LAYOUT", `${operation} refused: submodule or unsupported git layout`);
    }
    if (layout.kind === "linked_worktree" && layout.mainRepoRoot === null) {
      throw new TryCoreError("ERR_UNSUPPORTED_GIT_LAYOUT", `${operation} refused: linked worktree without main repo`);
    }
  }

  async #moveDirectory(layout: GitLayoutInspection, from: string, to: string): Promise<"rename" | "git_worktree_move"> {
    if (layout.kind === "linked_worktree" && layout.mainRepoRoot !== null) {
      await this.#git.moveWorktree({ mainRepoRoot: layout.mainRepoRoot, oldWorktreeDir: from, newWorktreeDir: to });
      return "git_worktree_move";
    }
    await this.#fs.rename(from, to);
    return "rename";
  }

  // -------------------------------------------------------------------------
  // Open / create / clone / worktree
  // -------------------------------------------------------------------------

  /** Opens an existing directory through its canonical realPath and refreshes mtime. */
  async openExisting(input: { readonly path: string } & OpenOptions): Promise<OpenResult> {
    const dir = await this.#resolveCanonicalDir(input.path, "open path");
    return this.#locks.runExclusive([`path:${dir.realPath}`], async () => {
      await this.#fs.touch(dir.realPath, this.#now());
      const opened = await this.#openCanonical(dir.realPath, input);
      return { ...opened, cwd: dir.realPath, createdNew: false, warning: null };
    });
  }

  /** Creates `triesRoot/YYYY-MM-DD-<slug>` (lexists-based collision avoidance) and opens it. */
  async createNewTry(input: { readonly query: string; readonly nowMs?: number } & OpenOptions): Promise<OpenResult> {
    if (typeof input.query !== "string") throw new TryCoreError("ERR_INVALID_INPUT", "query must be a string");
    const desired = `${formatDatePrefix(input.nowMs ?? this.#now())}-${slugify(input.query)}`;
    return this.#locks.runExclusive([`create:${this.#triesRoot}`], async () => {
      await this.#fs.mkdir(this.#triesRoot);
      const name = await resolveUniqueNameAsync(desired, (n) => this.#fs.lexists(joinPosix(this.#triesRoot, n)));
      assertValidEntryName(name);
      const target = assertInsideRoots(joinPosix(this.#triesRoot, name), [this.#triesRoot], "new try");
      await this.#assertUnprotected("new try", target);
      await this.#fs.mkdir(target);
      let warning: string | null = null;
      if (this.#autoGitInit) {
        try {
          await this.#git.initRepository(target);
        } catch (error) {
          warning = `git init failed: ${errorMessage(error)}`;
        }
      }
      const opened = await this.#openCanonical(target, input);
      return { ...opened, cwd: target, createdNew: true, warning };
    });
  }

  /** Clones a remote into a fresh dated tries directory (optionally checking out a PR). */
  async cloneRepo(
    input: { readonly remoteUrl: string; readonly slug: string; readonly prNumber?: number; readonly nowMs?: number } &
      OpenOptions,
  ): Promise<OpenResult> {
    const url = input.remoteUrl;
    const parsed = typeof url === "string" && !/\s/.test(url) ? parseRemote(url) : null;
    if (parsed === null) {
      throw new TryCoreError("ERR_INVALID_INPUT", `Unsupported remote URL: ${JSON.stringify(url)}`);
    }
    if (input.prNumber !== undefined && (!Number.isInteger(input.prNumber) || input.prNumber <= 0)) {
      throw new TryCoreError("ERR_INVALID_INPUT", "prNumber must be a positive integer");
    }
    const desired = `${formatDatePrefix(input.nowMs ?? this.#now())}-${slugify(input.slug)}`;
    return this.#locks.runExclusive([`create:${this.#triesRoot}`], async () => {
      await this.#fs.mkdir(this.#triesRoot);
      const name = await resolveUniqueNameAsync(desired, (n) => this.#fs.lexists(joinPosix(this.#triesRoot, n)));
      const target = assertInsideRoots(joinPosix(this.#triesRoot, name), [this.#triesRoot], "clone target");
      await this.#assertUnprotected("clone target", target);
      await this.#git.cloneRepository({
        remoteUrl: parsed.remoteUrl,
        targetDir: target,
        ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
      });
      await this.#fs.touch(target, this.#now());
      const opened = await this.#openCanonical(target, input);
      return { ...opened, cwd: target, createdNew: true, warning: null };
    });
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
    const layout = await this.#git.inspectLayout(source.realPath);
    if (layout.kind === "non_git") throw new TryCoreError("ERR_NOT_A_GIT_REPO", `Not a git repository: ${source.realPath}`);
    if (layout.kind === "submodule_or_unsupported") {
      throw new TryCoreError("ERR_UNSUPPORTED_GIT_LAYOUT", "Cannot cut a worktree from a submodule");
    }
    const date = formatDatePrefix(input.nowMs ?? this.#now());
    const repoSlug = slugify(stripDatePrefix(basenamePosix(source.realPath)).rest, "repo");
    const topicSlug = input.topic ? slugify(input.topic, "wt") : "wt";
    const desired = `${date}-${repoSlug}-${topicSlug}`;
    return this.#locks.runExclusive([`create:${this.#triesRoot}`, `path:${source.realPath}`], async () => {
      await this.#fs.mkdir(this.#triesRoot);
      const name = await resolveUniqueNameAsync(desired, (n) => this.#fs.lexists(joinPosix(this.#triesRoot, n)));
      const target = assertInsideRoots(joinPosix(this.#triesRoot, name), [this.#triesRoot], "worktree target");
      await this.#assertUnprotected("worktree target", target);
      const rest = name.slice(date.length + 1);
      const topicPart = rest.startsWith(`${repoSlug}-`) ? rest.slice(repoSlug.length + 1) : rest;
      const branchName = `try/${date}-${topicPart}`;
      await this.#git.addWorktree({ repoDir: source.realPath, targetDir: target, branchName });
      const opened = await this.#openCanonical(target, input);
      return { ...opened, cwd: target, createdNew: true, warning: null };
    });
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
  async graduate(input: { readonly sourcePath: string; readonly targetName: string } & OpenOptions): Promise<GraduateResult> {
    const located = await this.#locateDirectChild(input.sourcePath, "graduate source", [this.#triesRoot], "dir");
    const targetName = assertValidEntryName(input.targetName);
    assertInsideRoots(joinPosix(this.#codeRoot, targetName), [this.#codeRoot], "graduate target");
    const codeReal0 = (await this.#realpathOr(this.#codeRoot)) ?? this.#codeRoot;
    const targetGuess = joinPosix(codeReal0, targetName);

    return this.#locks.runExclusive([`path:${located.location}`, `path:${targetGuess}`], async () => {
      // 1. Re-locate under lock (direct child + leaf symlink guard).
      const src = await this.#locateDirectChild(input.sourcePath, "graduate source", [this.#triesRoot], "dir");
      const sourcePath = src.location;
      // 2. Target occupancy via lstat (dangling symlinks count as occupied).
      await this.#assertUnprotected("graduate target", joinPosix(this.#codeRoot, targetName));
      if (await this.#fs.lexists(targetGuess)) {
        throw new TryCoreError("ERR_TARGET_EXISTS", `Graduate target already exists: ${targetGuess}`);
      }
      // 3. Host observation + whole-projectId closure guards.
      const prepared = await this.#prepareMutation("graduate", [src.entryPath, sourcePath], sourcePath, false);
      // 4. Git topology.
      const layout = await this.#git.inspectLayout(sourcePath);
      this.#assertMovableLayout(layout, "graduate");
      // 5. Same-device preflight against the canonical codeRoot.
      if (!(await this.#fs.lexists(this.#codeRoot))) await this.#fs.mkdir(this.#codeRoot);
      const codeReal = (await this.#realpathOr(this.#codeRoot)) ?? this.#codeRoot;
      const targetPath = assertInsideRoots(joinPosix(codeReal, targetName), [codeReal], "graduate target");
      await this.#assertUnprotected("graduate target", targetPath);
      const codeInfo = await this.#fs.lstatEntry(codeReal);
      if (
        codeInfo === null ||
        src.info.deviceId === null ||
        codeInfo.deviceId === null ||
        src.info.deviceId !== codeInfo.deviceId
      ) {
        throw new TryCoreError(
          "ERR_CROSS_DEVICE_UNSUPPORTED",
          `graduate refused: source device ${String(src.info.deviceId)} differs from codeRoot device ${String(codeInfo?.deviceId ?? null)}`,
        );
      }
      // 6. Re-check immediately before mutation.
      await assertLeafNotSymlink(this.#fs, sourcePath, "graduate");
      if (await this.#fs.lexists(targetPath)) {
        throw new TryCoreError("ERR_TARGET_EXISTS", `Graduate target already exists: ${targetPath}`);
      }

      // --- Mutations start here ---
      await this.#detachHost("graduate", prepared);
      let movedVia: GraduateResult["movedVia"];
      try {
        movedVia = await this.#moveDirectory(layout, sourcePath, targetPath);
      } catch (error) {
        if (prepared.closure.workspaces.length > 0) {
          try {
            await this.#host.openDirectoryWorkspace({ cwd: sourcePath });
          } catch {
            // Best-effort restore only.
          }
        }
        throw new TryCoreError("ERR_MOVE_FAILED", `graduate move failed: ${errorMessage(error)}`);
      }

      let symlinkPath: string | null = null;
      let symlinkWarning: string | null = null;
      if (this.#leaveSymlink) {
        try {
          await this.#fs.symlink(targetPath, sourcePath);
          symlinkPath = sourcePath;
        } catch (error) {
          symlinkWarning = `symlink ${sourcePath} -> ${targetPath} failed: ${errorMessage(error)}`;
        }
      }

      let workspaceId: string | null = null;
      let projectId: string | null = null;
      let openWarning: string | null = null;
      try {
        await this.#fs.touch(targetPath, this.#now());
        const opened = await this.#openCanonical(targetPath, input);
        workspaceId = opened.workspaceId;
        projectId = opened.projectId;
      } catch (error) {
        openWarning = `open ${targetPath} failed: ${errorMessage(error)}`;
      }
      return { newPath: targetPath, symlinkPath, symlinkWarning, workspaceId, projectId, openWarning, movedVia };
    });
  }

  // -------------------------------------------------------------------------
  // Rename
  // -------------------------------------------------------------------------

  async renameEntry(input: { readonly targetPath: string; readonly newBasename: string }): Promise<RenameResult> {
    const located = await this.#locateDirectChild(input.targetPath, "rename source", this.#roots, "dir");
    const newBasename = assertValidEntryName(input.newBasename);
    const newPath = joinPosix(located.realParent, newBasename);
    if (newPath === located.location) throw new TryCoreError("ERR_TARGET_EXISTS", "New name equals current name");

    return this.#locks.runExclusive([`path:${located.location}`, `path:${newPath}`], async () => {
      const src = await this.#locateDirectChild(input.targetPath, "rename source", this.#roots, "dir");
      const targetPath = src.location;
      await this.#assertUnprotected("rename target", newPath);
      if (await this.#fs.lexists(newPath)) {
        throw new TryCoreError("ERR_TARGET_EXISTS", `Rename target already exists: ${newPath}`);
      }
      const prepared = await this.#prepareMutation("rename", [src.entryPath, targetPath], targetPath, false);
      const layout = await this.#git.inspectLayout(targetPath);
      this.#assertMovableLayout(layout, "rename");
      await assertLeafNotSymlink(this.#fs, targetPath, "rename");
      if (await this.#fs.lexists(newPath)) {
        throw new TryCoreError("ERR_TARGET_EXISTS", `Rename target already exists: ${newPath}`);
      }

      await this.#detachHost("rename", prepared);
      try {
        await this.#moveDirectory(layout, targetPath, newPath);
      } catch (error) {
        if (prepared.closure.workspaces.length > 0) {
          try {
            await this.#host.openDirectoryWorkspace({ cwd: targetPath });
          } catch {
            // Best-effort restore only.
          }
        }
        throw new TryCoreError("ERR_MOVE_FAILED", `rename failed: ${errorMessage(error)}`);
      }
      let workspaceId: string | null = null;
      if (prepared.closure.workspaces.length > 0) {
        try {
          workspaceId = (await this.#openCanonical(newPath, {})).workspaceId;
        } catch {
          workspaceId = null;
        }
      }
      return { newPath, workspaceId };
    });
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
        const outcome = await this.#locks.runExclusive([lockKey], () => {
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
    await assertLeafNotSymlink(this.#fs, location, mode);
    await this.#detachHost(mode, prepared);
    if (mode === "trash") {
      const { trashedTo } = await this.#fs.moveToTrash(location, this.#trashRoot);
      return { outcome: "trashed", trashedTo };
    }
    await this.#fs.removeRecursive(location);
    return { outcome: "deleted" };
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

    // Re-check immediately before mutation and unlink the link itself only.
    const again = await this.#locateDirectChild(targetPath, "unlink_alias", [this.#triesRoot], "symlink");
    await this.#fs.unlink(again.location);

    // Empty legacy shell projects only (never a projectId that still owns workspaces).
    const shells = closure.projects.filter((p) => rawWithin(p.rootPath));
    if (shells.length > 0 && closure.workspaces.length === 0 && agentsQuiet(closure.agents)) {
      const snapshot2 = await observeHostSafely(this.#host);
      if (snapshot2.observationComplete) {
        const resolved2 = await resolveSnapshotPaths(this.#fs, snapshot2, anchors);
        const closure2 = collectSessionClosure(snapshot2, anchors, resolved2, { rawAnchors: true });
        if (closure2.workspaces.length === 0 && agentsQuiet(closure2.agents)) {
          for (const project of closure2.projects.filter((p) => rawWithin(p.rootPath))) {
            await this.#host.unregisterProjectKeepFiles(project.projectId);
          }
        }
      }
    }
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
    const result = await runTwoPhaseStow(this.#host, evaluate, closure.projectIds, { requireAll: true });
    if (result.skipped.length > 0) throw stowFailure(result);
    return { outcome: "stowed" };
  }
}

function stowFailure(result: StowExecutionResult): TryCoreError {
  const reasons = new Set(result.skipped.flatMap((s) => s.reasons));
  const lateStage = result.skipped.some((s) => s.stage !== "precheck" || s.reasons.length === 0);
  const activity = [
    "pinned",
    "archiving",
    "workspace_busy",
    "running_scripts",
    "active_terminals",
    "agent_running",
    "agent_requires_attention",
    "agent_pending_permission",
  ] as const;
  let code: TryErrorCode;
  if (lateStage) code = "ERR_CONCURRENT_HOST_CHANGE";
  else if (reasons.has("managed_worktree")) code = "ERR_MANAGED_WORKTREE";
  else if (activity.some((r) => reasons.has(r))) code = "ERR_ACTIVE_SESSION";
  else if (reasons.has("outside_tries_root")) code = "ERR_PATH_OUTSIDE_SANDBOX";
  else if (reasons.has("observation_incomplete") || reasons.has("disk_probe_incomplete")) {
    code = "ERR_OBSERVATION_INCOMPLETE";
  } else code = "ERR_ACTIVE_SESSION";
  return new TryCoreError(
    code,
    `stow refused for ${result.skipped.length} project(s)`,
    result.skipped.flatMap((s) => [
      `${s.projectId} [${s.stage}] ${s.reasons.join(",") || "-"}`,
      ...s.details.map((d) => `  ${d}`),
    ]),
  );
}
