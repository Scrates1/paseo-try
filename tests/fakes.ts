/**
 * Pure in-memory fakes for try-core ports (no real disk, git or Paseo host).
 */

import {
  basenamePosix,
  dirnamePosix,
  isFilesystemRoot,
  joinDialectWalkSegment,
  joinPosix,
  normalizePosix,
  parseDialectInitialWalk,
  parseDialectSymlinkStep,
} from "../shared/try-core/posix-path.ts";
import type {
  AgentQueueObservation,
  ArchivedAgentLineageRecord,
  ArchivedLineageSnapshot,
  FilesystemPort,
  DirectoryPin,
  GitLayoutInspection,
  GitPort,
  HostProjectRecord,
  HostSnapshot,
  LiveAgentSummary,
  LiveWorkspaceSummary,
  LstatInfo,
  OpenWorkspaceResult,
  PersistedArchivedAgentsObservation,
  PersistedWorkspaceRow,
  PersistedWorkspacesObservation,
  RawDirEntry,
  ShallowActivityProbe,
  TryCatalogItem,
  WorkspaceHostPort,
} from "../shared/try-core/types.ts";

type MemNode =
  | { type: "dir"; dev: number; ino: number; mtimeMs: number; ctimeMs: number }
  | { type: "file"; dev: number; ino: number; mtimeMs: number; ctimeMs: number }
  | { type: "symlink"; target: string; dev: number; ino: number; mtimeMs: number; ctimeMs: number };

function fsError(code: string, path: string): Error & { code: string } {
  const error = new Error(`${code}: ${path}`) as Error & { code: string };
  error.code = code;
  return error;
}

export class MemoryFs implements FilesystemPort {
  readonly nodes = new Map<string, MemNode>();
  readonly log: string[] = [];
  /** Shared ordered event log (fs + git + host) when provided. */
  events: string[] | null = null;
  clock = 1_000;
  failSymlink = false;
  failRename = false;
  readonly probeFailures = new Set<string>();
  readonly probeOverrides = new Map<string, ShallowActivityProbe>();
  readonly listFailures = new Set<string>();
  readonly lstatFailures = new Map<string, string>();
  readonly realpathFailures = new Map<string, string>();
  readonly readlinkFailures = new Map<string, string>();
  onBeforeSymlink: ((targetPath: string, linkPath: string) => void) | null = null;
  #nextIno = 1;

  constructor() {
    this.nodes.set("/", { type: "dir", dev: 1, ino: this.#nextIno++, mtimeMs: 0, ctimeMs: 0 });
  }

  #record(entry: string): void {
    this.log.push(entry);
    this.events?.push(`fs.${entry}`);
  }

  // ----- setup helpers -----
  addDir(path: string, options: { dev?: number; mtimeMs?: number; ino?: number } = {}): void {
    const p = normalizePosix(path);
    const parent = dirnamePosix(p);
    if (!isFilesystemRoot(p) && !this.nodes.has(parent)) this.addDir(parent, { dev: options.dev ?? 1, mtimeMs: 0 });
    this.nodes.set(p, {
      type: "dir",
      dev: options.dev ?? this.#parentDev(p),
      ino: options.ino ?? this.#nextIno++,
      mtimeMs: options.mtimeMs ?? 0,
      ctimeMs: 0,
    });
  }

  addFile(path: string, options: { mtimeMs?: number; ino?: number } = {}): void {
    const p = normalizePosix(path);
    if (!this.nodes.has(dirnamePosix(p))) this.addDir(dirnamePosix(p));
    this.nodes.set(p, {
      type: "file",
      dev: this.#parentDev(p),
      ino: options.ino ?? this.#nextIno++,
      mtimeMs: options.mtimeMs ?? 0,
      ctimeMs: 0,
    });
  }

  addSymlink(linkPath: string, target: string, options: { mtimeMs?: number; ino?: number } = {}): void {
    const p = normalizePosix(linkPath);
    if (!this.nodes.has(dirnamePosix(p))) this.addDir(dirnamePosix(p));
    this.nodes.set(p, {
      type: "symlink",
      target,
      dev: this.#parentDev(p),
      ino: options.ino ?? this.#nextIno++,
      mtimeMs: options.mtimeMs ?? 0,
      ctimeMs: 0,
    });
  }

  #parentDev(p: string): number {
    const parent = this.nodes.get(dirnamePosix(p));
    return parent?.dev ?? 1;
  }

  /** Resolves every symlink (intermediate and final), honoring dialect-aware symlink targets. */
  resolve(path: string, depth = 0): string {
    if (depth > 40) throw fsError("ELOOP", path);
    const initial = parseDialectInitialWalk(path);
    if (initial === null) throw fsError("ENOENT", path);
    let resolved = initial.nextRoot;
    const queue = [...initial.segments];
    let hops = depth;
    while (queue.length > 0) {
      const seg = queue.shift()!;
      if (seg === "..") {
        resolved = dirnamePosix(resolved);
        continue;
      }
      const candidate = joinDialectWalkSegment(resolved, seg);
      const node = this.nodes.get(candidate);
      if (node === undefined) throw fsError("ENOENT", path);
      if (node.type === "symlink") {
        hops += 1;
        if (hops > 40) throw fsError("ELOOP", path);
        const step = parseDialectSymlinkStep(resolved, node.target);
        if (step === null) throw fsError("ENOENT", path);
        resolved = step.nextRoot;
        queue.unshift(...step.segments);
        continue;
      }
      if (queue.length > 0 && node.type !== "dir") throw fsError("ENOTDIR", path);
      resolved = candidate;
    }
    if (!this.nodes.has(resolved)) throw fsError("ENOENT", path);
    return resolved;
  }

  /** Resolves only the parent chain; the leaf is not followed. */
  #lpath(path: string): string {
    const p = normalizePosix(path);
    if (isFilesystemRoot(p)) return p;
    return joinPosix(this.resolve(dirnamePosix(p)), basenamePosix(p));
  }

  #info(node: MemNode, followedDev?: number): LstatInfo {
    return {
      isSymlink: node.type === "symlink",
      isDirectory: node.type === "dir",
      isFile: node.type === "file",
      deviceId: followedDev ?? node.dev,
      ino: node.ino,
      mtimeMs: node.mtimeMs,
      ctimeMs: node.ctimeMs,
    };
  }

  #children(dir: string): string[] {
    const prefix = isFilesystemRoot(dir) ? dir : `${dir}/`;
    return [...this.nodes.keys()].filter((k) => k !== dir && k.startsWith(prefix) && !k.slice(prefix.length).includes("/"));
  }

  // ----- FilesystemPort -----
  async exists(targetPath: string): Promise<boolean> {
    try {
      this.resolve(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  async lexists(targetPath: string): Promise<boolean> {
    try {
      return this.nodes.has(this.#lpath(targetPath));
    } catch {
      return false;
    }
  }

  lstatEntrySync(targetPath: string): LstatInfo | null {
    const p = normalizePosix(targetPath);
    const errCode = this.lstatFailures.get(p);
    if (errCode !== undefined) throw fsError(errCode, targetPath);
    try {
      const node = this.nodes.get(this.#lpath(targetPath));
      return node === undefined ? null : this.#info(node);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return null;
      throw err;
    }
  }

  async lstatEntry(targetPath: string): Promise<LstatInfo | null> {
    return this.lstatEntrySync(targetPath);
  }

  listEntriesSync(rootPath: string): readonly RawDirEntry[] {
    if (this.listFailures.has(normalizePosix(rootPath))) throw fsError("EACCES", rootPath);
    const root = this.resolve(rootPath);
    const out: RawDirEntry[] = [];
    for (const child of this.#children(root)) {
      const node = this.nodes.get(child) as MemNode;
      const entryPath = joinPosix(normalizePosix(rootPath), basenamePosix(child));
      try {
        const real = this.resolve(child);
        const target = this.nodes.get(real) as MemNode;
        const gitNode = this.nodes.get(joinPosix(real, ".git"));
        out.push({
          name: basenamePosix(child),
          entryPath,
          realPath: real,
          isDirectory: target.type === "dir",
          isSymlink: node.type === "symlink",
          brokenSymlink: false,
          deviceId: target.dev,
          mtimeMs: target.mtimeMs,
          ctimeMs: target.ctimeMs,
          gitKind: gitNode === undefined ? "none" : gitNode.type === "dir" ? "dir" : "file",
          shallowActivityMs: target.mtimeMs,
          diskProbeComplete: true,
        });
      } catch {
        out.push({
          name: basenamePosix(child),
          entryPath,
          realPath: null,
          isDirectory: false,
          isSymlink: node.type === "symlink",
          brokenSymlink: true,
          deviceId: null,
          mtimeMs: node.mtimeMs,
          ctimeMs: node.ctimeMs,
          gitKind: null,
          shallowActivityMs: null,
          diskProbeComplete: false,
        });
      }
    }
    return out;
  }

  async listEntries(rootPath: string): Promise<readonly RawDirEntry[]> {
    if (this.listFailures.has(normalizePosix(rootPath))) throw fsError("EACCES", rootPath);
    const root = this.resolve(rootPath);
    const out: RawDirEntry[] = [];
    for (const child of this.#children(root)) {
      const node = this.nodes.get(child) as MemNode;
      const entryPath = joinPosix(normalizePosix(rootPath), basenamePosix(child));
      try {
        const real = this.resolve(child);
        const target = this.nodes.get(real) as MemNode;
        const probe = target.type === "dir" ? await this.probeShallowActivity(real) : null;
        const gitNode = this.nodes.get(joinPosix(real, ".git"));
        out.push({
          name: basenamePosix(child),
          entryPath,
          realPath: real,
          isDirectory: target.type === "dir",
          isSymlink: node.type === "symlink",
          brokenSymlink: false,
          deviceId: target.dev,
          mtimeMs: target.mtimeMs,
          ctimeMs: target.ctimeMs,
          gitKind: gitNode === undefined ? "none" : gitNode.type === "dir" ? "dir" : "file",
          shallowActivityMs: probe?.maxMtimeMs ?? null,
          diskProbeComplete: probe?.complete ?? true,
        });
      } catch {
        out.push({
          name: basenamePosix(child),
          entryPath,
          realPath: null,
          isDirectory: false,
          isSymlink: node.type === "symlink",
          brokenSymlink: true,
          deviceId: null,
          mtimeMs: node.mtimeMs,
          ctimeMs: node.ctimeMs,
          gitKind: null,
          shallowActivityMs: null,
          diskProbeComplete: false,
        });
      }
    }
    return out;
  }

  async probeShallowActivity(dirPath: string): Promise<ShallowActivityProbe> {
    const p = normalizePosix(dirPath);
    const override = this.probeOverrides.get(p);
    if (override !== undefined) return override;
    if (this.probeFailures.has(p)) return { path: p, maxMtimeMs: null, complete: false, probedCount: 0 };
    const real = this.resolve(p);
    const root = this.nodes.get(real) as MemNode;
    let max = root.mtimeMs;
    let probed = 1;
    for (const name of ["index", "HEAD", "FETCH_HEAD"]) {
      const node = this.nodes.get(joinPosix(real, ".git", name));
      if (node !== undefined) {
        probed += 1;
        max = Math.max(max, node.mtimeMs);
      }
    }
    for (const child of this.#children(real).slice(0, 64)) {
      probed += 1;
      max = Math.max(max, (this.nodes.get(child) as MemNode).mtimeMs);
    }
    return { path: p, maxMtimeMs: max, complete: true, probedCount: probed };
  }

  async mkdirExclusive(targetPath: string, pin?: (value: DirectoryPin) => void): Promise<boolean> {
    const path = this.#lpath(targetPath);
    if (this.nodes.has(path)) return false;
    const created = this.mkdir(path);
    const node = this.nodes.get(path);
    pin?.({ matches: () => node !== undefined && this.nodes.get(path) === node, close: () => undefined });
    await created;
    return true;
  }

  mkdirExclusiveSync(targetPath: string, pin: (value: DirectoryPin) => void): boolean {
    const path = this.#lpath(targetPath);
    if (this.nodes.has(path)) return false;
    this.mkdirSync(path);
    const node = this.nodes.get(path);
    pin({ matches: (at = path) => node !== undefined && this.nodes.get(this.#lpath(at)) === node, close: () => undefined });
    return true;
  }

  async mkdir(targetPath: string): Promise<void> {
    this.mkdirSync(targetPath);
  }

  mkdirSync(targetPath: string): void {
    this.#record(`mkdir ${targetPath}`);
    const p = normalizePosix(targetPath);
    if (this.nodes.has(p)) return;
    this.addDir(p, { mtimeMs: this.clock });
  }

  async touch(targetPath: string, timeMs?: number): Promise<void> {
    this.touchSync(targetPath, timeMs);
  }

  touchSync(targetPath: string, timeMs?: number): void {
    this.#record(`touch ${targetPath}`);
    const real = this.resolve(targetPath);
    const node = this.nodes.get(real) as MemNode;
    node.mtimeMs = timeMs ?? this.clock;
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    this.renameSync(oldPath, newPath);
  }

  renameSync(oldPath: string, newPath: string): void {
    this.#record(`rename ${oldPath} -> ${newPath}`);
    if (this.failRename) throw fsError("EIO", oldPath);
    const from = this.#lpath(oldPath);
    const to = this.#lpath(newPath);
    if (!this.nodes.has(from)) throw fsError("ENOENT", oldPath);
    if (this.nodes.has(to)) throw fsError("EEXIST", newPath);
    this.#moveSubtree(from, to);
  }

  /** Test helper: unlogged subtree move (used by the fake git worktree move). */
  moveRaw(from: string, to: string): void {
    this.#moveSubtree(this.#lpath(from), this.#lpath(to));
  }

  #moveSubtree(from: string, to: string): void {
    const moved: [string, MemNode][] = [];
    for (const [key, node] of this.nodes) {
      if (key === from || key.startsWith(`${from}/`)) moved.push([key, node]);
    }
    for (const [key] of moved) this.nodes.delete(key);
    for (const [key, node] of moved) this.nodes.set(to + key.slice(from.length), node);
  }

  symlinkSync(targetPath: string, linkPath: string): void {
    this.#record(`symlink ${linkPath} -> ${targetPath}`);
    this.onBeforeSymlink?.(targetPath, linkPath);
    if (this.failSymlink) throw fsError("EPERM", linkPath);
    const link = this.#lpath(linkPath);
    if (this.nodes.has(link)) throw fsError("EEXIST", linkPath);
    this.addSymlink(link, targetPath);
  }

  async symlink(targetPath: string, linkPath: string): Promise<void> {
    this.symlinkSync(targetPath, linkPath);
  }

  readlinkSync(targetPath: string): string {
    const p = normalizePosix(targetPath);
    const errCode = this.readlinkFailures.get(p);
    if (errCode !== undefined) throw fsError(errCode, targetPath);
    const node = this.nodes.get(this.#lpath(targetPath));
    if (node === undefined) throw fsError("ENOENT", targetPath);
    if (node.type !== "symlink") throw fsError("EINVAL", targetPath);
    return node.target;
  }

  async readlink(targetPath: string): Promise<string> {
    return this.readlinkSync(targetPath);
  }

  async unlink(targetPath: string): Promise<void> {
    this.unlinkSync(targetPath);
  }

  unlinkSync(targetPath: string): void {
    this.#record(`unlink ${targetPath}`);
    const p = this.#lpath(targetPath);
    const node = this.nodes.get(p);
    if (node === undefined) throw fsError("ENOENT", targetPath);
    if (node.type === "dir") throw fsError("EISDIR", targetPath);
    this.nodes.delete(p);
  }

  async moveToTrash(targetPath: string, trashRoot: string): Promise<{ readonly trashedTo: string }> {
    this.#record(`trash ${targetPath}`);
    const from = this.#lpath(targetPath);
    if (!this.nodes.has(trashRoot)) this.addDir(trashRoot);
    const to = joinPosix(trashRoot, `${basenamePosix(from)}-${this.clock}`);
    this.#moveSubtree(from, to);
    return { trashedTo: to };
  }

  async removeRecursive(targetPath: string): Promise<void> {
    this.#record(`rm ${targetPath}`);
    const p = this.#lpath(targetPath);
    for (const key of [...this.nodes.keys()]) {
      if (key === p || key.startsWith(`${p}/`)) this.nodes.delete(key);
    }
  }

  async rmdirEmpty(targetPath: string): Promise<void> {
    this.rmdirEmptySync(targetPath);
  }

  rmdirEmptySync(targetPath: string): void {
    this.#record(`rmdir ${targetPath}`);
    const p = this.#lpath(targetPath);
    const node = this.nodes.get(p);
    if (node === undefined) throw fsError("ENOENT", targetPath);
    if (node.type !== "dir") throw fsError("ENOTDIR", targetPath);
    if (this.#children(p).length > 0) throw fsError("ENOTEMPTY", targetPath);
    this.nodes.delete(p);
  }

  realpathSync(targetPath: string): string {
    const p = normalizePosix(targetPath);
    const errCode = this.realpathFailures.get(p);
    if (errCode !== undefined) throw fsError(errCode, targetPath);
    return this.resolve(targetPath);
  }

  async realpath(targetPath: string): Promise<string> {
    return this.realpathSync(targetPath);
  }
}

export const NON_GIT: GitLayoutInspection = {
  kind: "non_git",
  isRepo: false,
  isWorktree: false,
  isDirty: null,
  mainRepoRoot: null,
  worktreeCount: 0,
};

export function layout(overrides: Partial<GitLayoutInspection>): GitLayoutInspection {
  return {
    kind: "standalone_repo",
    isRepo: true,
    isWorktree: false,
    isDirty: false,
    mainRepoRoot: null,
    worktreeCount: 1,
    ...overrides,
  };
}

export class FakeGit implements GitPort {
  readonly layouts = new Map<string, GitLayoutInspection>();
  readonly calls: string[] = [];
  events: string[] | null = null;
  failInit = false;
  readonly fs: MemoryFs;

  constructor(fs: MemoryFs) {
    this.fs = fs;
  }

  #record(entry: string): void {
    this.calls.push(entry);
    this.events?.push(`git.${entry}`);
  }

  async inspectLayout(dirPath: string): Promise<GitLayoutInspection> {
    this.#record(`inspect ${dirPath}`);
    return this.layouts.get(normalizePosix(dirPath)) ?? NON_GIT;
  }

  async initRepository(dirPath: string): Promise<void> {
    this.#record(`init ${dirPath}`);
    if (this.failInit) throw new Error("git missing");
    this.fs.addDir(joinPosix(dirPath, ".git"));
  }

  async cloneRepository(input: { remoteUrl: string; targetDir: string; prNumber?: number }): Promise<{ branch: string | null }> {
    this.#record(`clone ${input.remoteUrl} ${input.targetDir}${input.prNumber !== undefined ? ` pr=${input.prNumber}` : ""}`);
    await this.fs.mkdir(input.targetDir);
    this.fs.addDir(joinPosix(input.targetDir, ".git"));
    return { branch: input.prNumber !== undefined ? `pr-${input.prNumber}` : "main" };
  }

  async addWorktree(input: { repoDir: string; targetDir: string; branchName: string }): Promise<void> {
    this.#record(`worktree-add ${input.repoDir} ${input.targetDir} ${input.branchName}`);
    this.fs.addDir(input.targetDir);
    this.fs.addFile(joinPosix(input.targetDir, ".git"));
  }

  async moveWorktree(input: { mainRepoRoot: string; oldWorktreeDir: string; newWorktreeDir: string }): Promise<void> {
    this.#record(`worktree-move ${input.mainRepoRoot} ${input.oldWorktreeDir} ${input.newWorktreeDir}`);
    this.fs.moveRaw(input.oldWorktreeDir, input.newWorktreeDir);
  }

  async pruneWorktrees(repoDir: string): Promise<void> {
    this.#record(`worktree-prune ${repoDir}`);
  }

  async repairWorktree(input: { readonly worktreeDir: string; readonly mainRepoRoot?: string | null }): Promise<void> {
    this.#record(`worktree-repair ${input.mainRepoRoot ?? "-"} ${input.worktreeDir}`);
  }
}

export function makeWorkspace(overrides: Partial<LiveWorkspaceSummary> & { workspaceId: string; cwd: string }): LiveWorkspaceSummary {
  return {
    projectId: `proj-${overrides.workspaceId}`,
    title: null,
    branch: null,
    kind: "directory",
    status: "done",
    state: "idle",
    pinnedAt: null,
    archivingAt: null,
    hasRunningScripts: false,
    activeTerminalCount: 0,
    isBackground: false,
    isPaseoManagedWorktree: false,
    activityAtMs: null,
    activeAgentCount: 0,
    runningAgentCount: 0,
    diffStat: null,
    ...overrides,
  };
}

export function makeAgent(overrides: Partial<LiveAgentSummary> & { agentId: string; cwd: string }): LiveAgentSummary {
  return {
    workspaceId: null,
    status: "idle",
    requiresAttention: false,
    attentionReason: null,
    pendingPermissionCount: 0,
    isBackground: false,
    activityAtMs: null,
    ...overrides,
  };
}

export function makeItem(overrides: Partial<TryCatalogItem> & { basename: string }): TryCatalogItem {
  const match = /^(\d{4}-\d{2}-\d{2})-(.+)$/.exec(overrides.basename);
  const tier = overrides.tier ?? "try";
  const realPath = overrides.realPath ?? `/r/${tier}/${overrides.basename}`;
  return {
    id: `${tier}:${realPath}`,
    tier,
    displayName: match?.[2] ?? overrides.basename,
    datePrefix: match?.[1] ?? null,
    realPath,
    entryPath: realPath,
    aliasPaths: [realPath],
    isSymlink: false,
    graduatedFromTryName: null,
    isGitRepo: false,
    isGitWorktree: false,
    deviceId: 1,
    mtimeMs: 0,
    ctimeMs: 0,
    diskActivityMs: 0,
    diskProbeComplete: true,
    effectiveActivityMs: 0,
    projectIds: [],
    workspaces: [],
    agents: [],
    aggregateState: "unregistered",
    ...overrides,
  };
}

export function makeProject(projectId: string, rootPath: string): HostProjectRecord {
  return { projectId, rootPath, displayName: null, kind: "directory" };
}

export class FakeHost implements WorkspaceHostPort {
  projects: HostProjectRecord[] = [];
  workspaces: LiveWorkspaceSummary[] = [];
  agents: LiveAgentSummary[] = [];
  archivedLineageRecords: ArchivedAgentLineageRecord[] = [];
  archivedLineageComplete = true;
  archivedLineageErrors: string[] = [];
  persistedWorkspaces: PersistedWorkspaceRow[] | null = null;
  persistedWorkspacesComplete: boolean | null = null;
  persistedWorkspacesStatSignature: string | null = "fake-ws-sig";
  persistedArchivedAgentsStatSignature: string | null = "fake-agents-sig";
  onObservePersistedWorkspacesSync: (() => void) | null = null;
  onObservePersistedArchivedAgentsSync: (() => void) | null = null;
  agentQueueCounts = new Map<string, number>();
  agentQueueComplete = true;
  agentQueueErrors: string[] = [];
  selfServerId: string | null | undefined = undefined;
  observationComplete = true;
  failObserve = false;
  failOpen = false;
  /** Optional hook invoked right before openDirectoryWorkspace returns. */
  onOpenHook: ((input: { cwd: string; title?: string; graduatedFromPath?: string }) => Promise<void> | void) | null = null;
  /** Optional hook invoked during archiveWorkspace (e.g. to simulate Phase B race). */
  onArchiveHook: ((workspaceId: string) => Promise<void> | void) | null = null;
  /** Workspaces that silently survive archive (simulates a racing host). */
  readonly stickyWorkspaceIds = new Set<string>();
  readonly calls: string[] = [];
  readonly graduatedFromMetadata = new Map<string, string>();
  events: string[] | null = null;
  #nextId = 1;

  #record(entry: string): void {
    this.calls.push(entry);
    this.events?.push(`host.${entry}`);
  }

  async observe(): Promise<HostSnapshot> {
    this.#record("observe");
    if (this.failObserve) throw new Error("daemon unreachable");
    return {
      observationComplete: this.observationComplete,
      observedAtMs: 0,
      projects: [...this.projects],
      workspaces: [...this.workspaces],
      agents: [...this.agents],
      errors: this.observationComplete ? [] : ["page 2 failed"],
      ...(this.selfServerId !== undefined ? { selfServerId: this.selfServerId } : {}),
    };
  }

  async observeSelfServerId(): Promise<string | null> {
    return this.selfServerId ?? null;
  }

  #cloneArchivedRecords(): ArchivedAgentLineageRecord[] {
    return this.archivedLineageRecords.map((rec) => ({
      ...rec,
      diskParentAgentId: rec.diskParentAgentId !== undefined ? rec.diskParentAgentId : rec.parentAgentId,
      isArchivedOnDisk: rec.isArchivedOnDisk === true,
      ...(rec.conflictingParentAgentIds !== undefined
        ? { conflictingParentAgentIds: [...rec.conflictingParentAgentIds] }
        : {}),
    }));
  }

  #buildPersistedWorkspaces(): PersistedWorkspacesObservation {
    const complete = this.persistedWorkspacesComplete ?? this.observationComplete;
    if (!complete) return { complete: false, workspaces: [], statSignature: null };
    const source = this.persistedWorkspaces ?? this.workspaces;
    const workspaces: PersistedWorkspaceRow[] = source.map((w) => ({
      workspaceId: w.workspaceId,
      projectId: w.projectId,
      cwd: w.cwd,
      parentWorkspaceId: w.parentWorkspaceId ?? null,
      isActive: "isActive" in w && typeof w.isActive === "boolean" ? w.isActive : true,
    }));
    return { complete: true, workspaces, statSignature: this.persistedWorkspacesStatSignature };
  }

  async observePersistedWorkspaces(): Promise<PersistedWorkspacesObservation> {
    this.#record("observePersistedWorkspaces");
    return this.#buildPersistedWorkspaces();
  }

  observePersistedWorkspacesSync(): PersistedWorkspacesObservation {
    this.#record("observePersistedWorkspacesSync");
    this.onObservePersistedWorkspacesSync?.();
    return this.#buildPersistedWorkspaces();
  }

  async observePersistedArchivedAgents(): Promise<PersistedArchivedAgentsObservation> {
    this.#record("observePersistedArchivedAgents");
    return {
      complete: this.archivedLineageComplete,
      records: this.#cloneArchivedRecords(),
      errors: [...this.archivedLineageErrors],
      statSignature: this.archivedLineageComplete ? this.persistedArchivedAgentsStatSignature : null,
      ...(this.selfServerId !== undefined ? { selfServerId: this.selfServerId } : {}),
    };
  }

  observePersistedArchivedAgentsSync(): PersistedArchivedAgentsObservation {
    this.#record("observePersistedArchivedAgentsSync");
    this.onObservePersistedArchivedAgentsSync?.();
    return {
      complete: this.archivedLineageComplete,
      records: this.#cloneArchivedRecords(),
      errors: [...this.archivedLineageErrors],
      statSignature: this.archivedLineageComplete ? this.persistedArchivedAgentsStatSignature : null,
      ...(this.selfServerId !== undefined ? { selfServerId: this.selfServerId } : {}),
    };
  }

  async observeArchivedLineage(): Promise<ArchivedLineageSnapshot> {
    this.#record("observeArchivedLineage");
    return {
      complete: this.archivedLineageComplete,
      records: this.#cloneArchivedRecords(),
      errors: [...this.archivedLineageErrors],
      ...(this.selfServerId !== undefined ? { selfServerId: this.selfServerId } : {}),
    };
  }

  async observeAgentQueues(agentIds: readonly string[]): Promise<AgentQueueObservation> {
    this.#record(`observeAgentQueues ${agentIds.join(",")}`);
    const counts = new Map<string, number>();
    for (const id of agentIds) counts.set(id, this.agentQueueCounts.get(id) ?? 0);
    return {
      complete: this.agentQueueComplete,
      counts,
      errors: [...this.agentQueueErrors],
    };
  }

  async openDirectoryWorkspace(input: {
    cwd: string;
    title?: string;
    spawnAgent?: { providerModel: string };
    graduatedFromPath?: string;
  }): Promise<OpenWorkspaceResult> {
    this.#record(`open ${input.cwd}${input.spawnAgent ? " +agent" : ""}`);
    if (this.onOpenHook) await this.onOpenHook(input);
    if (this.failOpen) throw new Error("open failed");
    const id = this.#nextId++;
    const workspaceId = `ws-new-${id}`;
    if (input.graduatedFromPath) this.graduatedFromMetadata.set(workspaceId, input.graduatedFromPath);
    return { workspaceId, projectId: `proj-new-${id}`, agentId: input.spawnAgent ? `agent-new-${id}` : null };
  }

  async archiveWorkspace(workspaceId: string): Promise<void> {
    this.#record(`archive ${workspaceId}`);
    if (this.onArchiveHook) await this.onArchiveHook(workspaceId);
    if (this.stickyWorkspaceIds.has(workspaceId)) return;
    this.workspaces = this.workspaces.filter((w) => w.workspaceId !== workspaceId);
  }

  async unregisterProjectKeepFiles(projectId: string): Promise<void> {
    this.#record(`unregister ${projectId}`);
    this.projects = this.projects.filter((p) => p.projectId !== projectId);
  }
}
