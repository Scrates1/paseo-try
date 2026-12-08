/**
 * Lifecycle service: open / create / clone / checkout PR / cut worktree /
 * graduate / rename / cleanup with strict preflight before any host mutation.
 */

import { observeHostSafely, resolveCatalogRoots } from "./catalog-service.ts";
import {
  AsyncLockRegistry,
  TryCoreError,
  assertInsideRoots,
  assertLeafIsSymlink,
  assertLeafNotSymlink,
  assertNoActiveSessions,
  assertObservationComplete,
  assertValidEntryName,
  collectSessionsForPaths,
  errorMessage,
  isTryCoreError,
  normalizeRoot,
} from "./guards.ts";
import type { MatchedSessions } from "./guards.ts";
import { parseRemote } from "./intent-parser.ts";
import { formatDatePrefix, resolveUniqueNameAsync, slugify, stripDatePrefix } from "./naming.ts";
import { basenamePosix, dirnamePosix, hasControlChars, joinPosix, normalizePosix } from "./posix-path.ts";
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

export class LifecycleService {
  readonly #fs: FilesystemPort;
  readonly #git: GitPort;
  readonly #host: WorkspaceHostPort;
  readonly #locks: AsyncLockRegistry;
  readonly #now: () => number;
  readonly #triesRoot: string;
  readonly #codeRoot: string;
  readonly #roots: readonly string[];
  readonly #trashRoot: string;
  readonly #autoGitInit: boolean;
  readonly #leaveSymlink: boolean;

  constructor(deps: LifecycleDeps, config: LifecycleConfig) {
    this.#fs = deps.fs;
    this.#git = deps.git;
    this.#host = deps.host;
    this.#locks = deps.locks ?? new AsyncLockRegistry();
    this.#now = deps.now ?? (() => Date.now());
    const roots = resolveCatalogRoots(config);
    this.#roots = roots.map((r) => r.path);
    this.#triesRoot = normalizeRoot(config.triesRoot, "triesRoot");
    this.#codeRoot = normalizeRoot(config.codeRoot, "codeRoot");
    this.#trashRoot = normalizeRoot(config.trashRoot, "trashRoot");
    this.#autoGitInit = config.autoGitInit ?? true;
    this.#leaveSymlink = config.leaveSymlinkOnGraduate ?? true;
  }

  get locks(): AsyncLockRegistry {
    return this.#locks;
  }

  // -------------------------------------------------------------------------
  // Sandbox helpers
  // -------------------------------------------------------------------------

  /** Configured roots plus their canonical realpaths (symlinked roots). */
  async #allowedRoots(base: readonly string[] = this.#roots): Promise<string[]> {
    const out = new Set<string>(base);
    for (const root of base) {
      try {
        out.add(normalizePosix(await this.#fs.realpath(root)));
      } catch {
        // Missing roots simply contribute no canonical alias.
      }
    }
    return [...out].filter((r) => r !== "/");
  }

  /** Validates containment, resolves the canonical path and requires a directory. */
  async #resolveCanonicalDir(targetPath: string, label: string): Promise<CanonicalDir> {
    const roots = await this.#allowedRoots();
    const entryPath = assertInsideRoots(targetPath, roots, label);
    const lst = await this.#fs.lstatEntry(entryPath);
    if (lst === null) throw new TryCoreError("ERR_NOT_FOUND", `${label} does not exist: ${entryPath}`);
    let realPath: string;
    try {
      realPath = normalizePosix(await this.#fs.realpath(entryPath));
    } catch (error) {
      throw new TryCoreError("ERR_BROKEN_SYMLINK", `${label} cannot be resolved: ${errorMessage(error)}`);
    }
    assertInsideRoots(realPath, roots, `${label} (resolved)`);
    const info = await this.#fs.lstatEntry(realPath);
    if (info === null) throw new TryCoreError("ERR_BROKEN_SYMLINK", `${label} target vanished: ${realPath}`);
    if (!info.isDirectory) throw new TryCoreError("ERR_NOT_A_DIRECTORY", `${label} is not a directory: ${realPath}`);
    return { entryPath, realPath, info };
  }

  /**
   * Every known path of a directory: the entry path, its canonical realPath and
   * all root-level symlink aliases (e.g. graduated tries links) resolving to it.
   * A root that exists but cannot be listed fails closed.
   */
  async #aliasPathsFor(entryPath: string, realPath: string): Promise<string[]> {
    const out = new Set<string>([normalizePosix(entryPath), normalizePosix(realPath)]);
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

  /** Archives matched workspaces and unregisters projects rooted inside the paths (files kept). */
  async #detachHost(sessions: MatchedSessions): Promise<void> {
    for (const ws of sessions.workspaces) await this.#host.archiveWorkspace(ws.workspaceId);
    for (const project of sessions.projects) await this.#host.unregisterProjectKeepFiles(project.projectId);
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
    if (
      typeof url !== "string" ||
      url.length === 0 ||
      url.startsWith("-") ||
      /\s/.test(url) ||
      hasControlChars(url) ||
      parseRemote(url) === null
    ) {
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
      await this.#git.cloneRepository({
        remoteUrl: url,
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
   * Moves a tries directory into codeRoot. Every preflight (symlink leaf,
   * lexists target, host observation, active sessions, managed worktree, git
   * topology, same-device) completes BEFORE any host workspace is archived.
   */
  async graduate(input: { readonly sourcePath: string; readonly targetName: string } & OpenOptions): Promise<GraduateResult> {
    const sourcePath = assertInsideRoots(input.sourcePath, [this.#triesRoot], "graduate source");
    const targetName = assertValidEntryName(input.targetName);
    const targetPath = assertInsideRoots(joinPosix(this.#codeRoot, targetName), [this.#codeRoot], "graduate target");

    return this.#locks.runExclusive([`path:${sourcePath}`, `path:${targetPath}`], async () => {
      // 1. Leaf symlink guard.
      const sourceInfo = await assertLeafNotSymlink(this.#fs, sourcePath, "graduate");
      if (!sourceInfo.isDirectory) throw new TryCoreError("ERR_NOT_A_DIRECTORY", `Not a directory: ${sourcePath}`);
      // 2. Target occupancy via lstat (dangling symlinks count as occupied).
      if (await this.#fs.lexists(targetPath)) {
        throw new TryCoreError("ERR_TARGET_EXISTS", `Graduate target already exists: ${targetPath}`);
      }
      // 3. Host observation + active session / managed worktree guard.
      const snapshot = await this.#observeComplete("graduate");
      const sourceReal = (await this.#realpathOr(sourcePath)) ?? sourcePath;
      const sessions = collectSessionsForPaths(snapshot, await this.#aliasPathsFor(sourcePath, sourceReal));
      assertNoActiveSessions(sessions, "graduate");
      // 4. Git topology.
      const layout = await this.#git.inspectLayout(sourcePath);
      this.#assertMovableLayout(layout, "graduate");
      // 5. Same-device preflight.
      if (!(await this.#fs.lexists(this.#codeRoot))) await this.#fs.mkdir(this.#codeRoot);
      const codeReal = (await this.#realpathOr(this.#codeRoot)) ?? this.#codeRoot;
      const codeInfo = await this.#fs.lstatEntry(codeReal);
      if (
        codeInfo === null ||
        sourceInfo.deviceId === null ||
        codeInfo.deviceId === null ||
        sourceInfo.deviceId !== codeInfo.deviceId
      ) {
        throw new TryCoreError(
          "ERR_CROSS_DEVICE_UNSUPPORTED",
          `graduate refused: source device ${String(sourceInfo.deviceId)} differs from codeRoot device ${String(codeInfo?.deviceId ?? null)}`,
        );
      }
      // 6. Re-check immediately before mutation.
      await assertLeafNotSymlink(this.#fs, sourcePath, "graduate");
      if (await this.#fs.lexists(targetPath)) {
        throw new TryCoreError("ERR_TARGET_EXISTS", `Graduate target already exists: ${targetPath}`);
      }

      // --- Mutations start here ---
      await this.#detachHost(sessions);
      let movedVia: GraduateResult["movedVia"];
      try {
        movedVia = await this.#moveDirectory(layout, sourcePath, targetPath);
      } catch (error) {
        if (sessions.workspaces.length > 0) {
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
    const roots = await this.#allowedRoots();
    const targetPath = assertInsideRoots(input.targetPath, roots, "rename source");
    const newBasename = assertValidEntryName(input.newBasename);
    const newPath = assertInsideRoots(joinPosix(dirnamePosix(targetPath), newBasename), roots, "rename target");
    if (newPath === targetPath) throw new TryCoreError("ERR_TARGET_EXISTS", "New name equals current name");

    return this.#locks.runExclusive([`path:${targetPath}`, `path:${newPath}`], async () => {
      const info = await assertLeafNotSymlink(this.#fs, targetPath, "rename");
      if (!info.isDirectory) throw new TryCoreError("ERR_NOT_A_DIRECTORY", `Not a directory: ${targetPath}`);
      if (await this.#fs.lexists(newPath)) {
        throw new TryCoreError("ERR_TARGET_EXISTS", `Rename target already exists: ${newPath}`);
      }
      const snapshot = await this.#observeComplete("rename");
      const real = (await this.#realpathOr(targetPath)) ?? targetPath;
      const sessions = collectSessionsForPaths(snapshot, await this.#aliasPathsFor(targetPath, real));
      assertNoActiveSessions(sessions, "rename");
      const layout = await this.#git.inspectLayout(targetPath);
      this.#assertMovableLayout(layout, "rename");
      await assertLeafNotSymlink(this.#fs, targetPath, "rename");
      if (await this.#fs.lexists(newPath)) {
        throw new TryCoreError("ERR_TARGET_EXISTS", `Rename target already exists: ${newPath}`);
      }

      await this.#detachHost(sessions);
      try {
        await this.#moveDirectory(layout, targetPath, newPath);
      } catch (error) {
        if (sessions.workspaces.length > 0) {
          try {
            await this.#host.openDirectoryWorkspace({ cwd: targetPath });
          } catch {
            // Best-effort restore only.
          }
        }
        throw new TryCoreError("ERR_MOVE_FAILED", `rename failed: ${errorMessage(error)}`);
      }
      let workspaceId: string | null = null;
      if (sessions.workspaces.length > 0) {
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
    const roots = await this.#allowedRoots();
    for (const rawPath of [...new Set(input.targetPaths)]) {
      try {
        const targetPath = assertInsideRoots(rawPath, roots, "cleanup path");
        const outcome = await this.#locks.runExclusive([`path:${targetPath}`], () =>
          this.#cleanupOne(targetPath, input.mode, input.forceDirty === true),
        );
        processed.push({ path: targetPath, ...outcome });
      } catch (error) {
        blocked.push({
          path: rawPath,
          code: isTryCoreError(error) ? error.code : "ERR_UNKNOWN",
          reason: isTryCoreError(error) && error.details.length > 0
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
    if (mode === "unlink_alias") {
      await assertLeafIsSymlink(this.#fs, targetPath);
      const snapshot = await this.#observeComplete("unlink_alias");
      // Only sessions bound to the alias path itself: the code target stays untouched.
      const sessions = collectSessionsForPaths(snapshot, [targetPath]);
      assertNoActiveSessions(sessions, "unlink_alias");
      await this.#detachHost(sessions);
      await assertLeafIsSymlink(this.#fs, targetPath);
      await this.#fs.unlink(targetPath);
      return { outcome: "unlinked" };
    }

    if (mode === "stow") {
      const lst = await this.#fs.lstatEntry(targetPath);
      if (lst === null) throw new TryCoreError("ERR_NOT_FOUND", `stow: path does not exist: ${targetPath}`);
      const real = await this.#realpathOr(targetPath);
      const snapshot = await this.#observeComplete("stow");
      const sessions = collectSessionsForPaths(
        snapshot,
        real === null ? [targetPath] : await this.#aliasPathsFor(targetPath, real),
      );
      assertNoActiveSessions(sessions, "stow");
      await this.#detachHost(sessions);
      return { outcome: "stowed" };
    }

    // trash / hard_delete
    const info = await assertLeafNotSymlink(this.#fs, targetPath, mode);
    if (!info.isDirectory) throw new TryCoreError("ERR_NOT_A_DIRECTORY", `Not a directory: ${targetPath}`);
    const snapshot = await this.#observeComplete(mode);
    const real = (await this.#realpathOr(targetPath)) ?? targetPath;
    const sessions = collectSessionsForPaths(snapshot, await this.#aliasPathsFor(targetPath, real));
    assertNoActiveSessions(sessions, mode);
    const layout = await this.#git.inspectLayout(targetPath);
    if (layout.kind === "repo_with_linked_worktrees") {
      throw new TryCoreError("ERR_UNSUPPORTED_GIT_LAYOUT", `${mode} refused: repository owns linked worktrees`);
    }
    if (layout.isRepo && layout.isDirty !== false && !forceDirty) {
      throw new TryCoreError(
        "ERR_DIRTY_WORKTREE",
        `${mode} refused: ${layout.isDirty === null ? "unknown" : "uncommitted"} git changes (pass forceDirty to override)`,
      );
    }
    await assertLeafNotSymlink(this.#fs, targetPath, mode);
    await this.#detachHost(sessions);
    if (mode === "trash") {
      const { trashedTo } = await this.#fs.moveToTrash(targetPath, this.#trashRoot);
      return { outcome: "trashed", trashedTo };
    }
    await this.#fs.removeRecursive(targetPath);
    return { outcome: "deleted" };
  }
}
