/**
 * Pure in-memory fakes for try-core ports (no real disk, git or Paseo host).
 */

import { basenamePosix, dirnamePosix, isFilesystemRoot, joinPosix, normalizePosix } from "../shared/try-core/posix-path.ts";
import type {
  FilesystemPort,
  GitLayoutInspection,
  GitPort,
  HostProjectRecord,
  HostSnapshot,
  LiveAgentSummary,
  LiveWorkspaceSummary,
  LstatInfo,
  OpenWorkspaceResult,
  RawDirEntry,
  ShallowActivityProbe,
  TryCatalogItem,
  WorkspaceHostPort,
} from "../shared/try-core/types.ts";

type MemNode =
  | { type: "dir"; dev: number; mtimeMs: number; ctimeMs: number }
  | { type: "file"; dev: number; mtimeMs: number; ctimeMs: number }
  | { type: "symlink"; target: string; dev: number; mtimeMs: number; ctimeMs: number };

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

  constructor() {
    this.nodes.set("/", { type: "dir", dev: 1, mtimeMs: 0, ctimeMs: 0 });
  }

  #record(entry: string): void {
    this.log.push(entry);
    this.events?.push(`fs.${entry}`);
  }

  // ----- setup helpers -----
  addDir(path: string, options: { dev?: number; mtimeMs?: number } = {}): void {
    const p = normalizePosix(path);
    const parent = dirnamePosix(p);
    if (!isFilesystemRoot(p) && !this.nodes.has(parent)) this.addDir(parent, { dev: options.dev ?? 1, mtimeMs: 0 });
    this.nodes.set(p, { type: "dir", dev: options.dev ?? this.#parentDev(p), mtimeMs: options.mtimeMs ?? 0, ctimeMs: 0 });
  }

  addFile(path: string, options: { mtimeMs?: number } = {}): void {
    const p = normalizePosix(path);
    if (!this.nodes.has(dirnamePosix(p))) this.addDir(dirnamePosix(p));
    this.nodes.set(p, { type: "file", dev: this.#parentDev(p), mtimeMs: options.mtimeMs ?? 0, ctimeMs: 0 });
  }

  addSymlink(linkPath: string, target: string, options: { mtimeMs?: number } = {}): void {
    const p = normalizePosix(linkPath);
    if (!this.nodes.has(dirnamePosix(p))) this.addDir(dirnamePosix(p));
    this.nodes.set(p, { type: "symlink", target, dev: this.#parentDev(p), mtimeMs: options.mtimeMs ?? 0, ctimeMs: 0 });
  }

  #parentDev(p: string): number {
    const parent = this.nodes.get(dirnamePosix(p));
    return parent?.dev ?? 1;
  }

  /** Resolves every symlink (intermediate and final). */
  resolve(path: string, depth = 0): string {
    if (depth > 40) throw fsError("ELOOP", path);
    const p = normalizePosix(path);
    if (isFilesystemRoot(p)) return p;
    const parent = this.resolve(dirnamePosix(p), depth + 1);
    const candidate = joinPosix(parent, basenamePosix(p));
    const node = this.nodes.get(candidate);
    if (node === undefined) throw fsError("ENOENT", path);
    if (node.type === "symlink") {
      const target = node.target.startsWith("/") ? node.target : joinPosix(parent, node.target);
      return this.resolve(target, depth + 1);
    }
    return candidate;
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

  async lstatEntry(targetPath: string): Promise<LstatInfo | null> {
    try {
      const node = this.nodes.get(this.#lpath(targetPath));
      return node === undefined ? null : this.#info(node);
    } catch {
      return null;
    }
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

  async mkdir(targetPath: string): Promise<void> {
    this.#record(`mkdir ${targetPath}`);
    const p = normalizePosix(targetPath);
    if (this.nodes.has(p)) return;
    this.addDir(p, { mtimeMs: this.clock });
  }

  async touch(targetPath: string, timeMs?: number): Promise<void> {
    this.#record(`touch ${targetPath}`);
    const real = this.resolve(targetPath);
    const node = this.nodes.get(real) as MemNode;
    node.mtimeMs = timeMs ?? this.clock;
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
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

  async symlink(targetPath: string, linkPath: string): Promise<void> {
    this.#record(`symlink ${linkPath} -> ${targetPath}`);
    if (this.failSymlink) throw fsError("EPERM", linkPath);
    const link = this.#lpath(linkPath);
    if (this.nodes.has(link)) throw fsError("EEXIST", linkPath);
    this.addSymlink(link, targetPath);
  }

  async unlink(targetPath: string): Promise<void> {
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

  async realpath(targetPath: string): Promise<string> {
    return this.resolve(targetPath);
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
    this.fs.addDir(input.targetDir);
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
  observationComplete = true;
  failObserve = false;
  failOpen = false;
  /** Workspaces that silently survive archive (simulates a racing host). */
  readonly stickyWorkspaceIds = new Set<string>();
  readonly calls: string[] = [];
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
    };
  }

  async openDirectoryWorkspace(input: { cwd: string; title?: string; spawnAgent?: { providerModel: string } }): Promise<OpenWorkspaceResult> {
    this.#record(`open ${input.cwd}${input.spawnAgent ? " +agent" : ""}`);
    if (this.failOpen) throw new Error("open failed");
    const id = this.#nextId++;
    return { workspaceId: `ws-new-${id}`, projectId: `proj-new-${id}`, agentId: input.spawnAgent ? `agent-new-${id}` : null };
  }

  async archiveWorkspace(workspaceId: string): Promise<void> {
    this.#record(`archive ${workspaceId}`);
    if (this.stickyWorkspaceIds.has(workspaceId)) return;
    this.workspaces = this.workspaces.filter((w) => w.workspaceId !== workspaceId);
  }

  async unregisterProjectKeepFiles(projectId: string): Promise<void> {
    this.#record(`unregister ${projectId}`);
    this.projects = this.projects.filter((p) => p.projectId !== projectId);
  }
}
