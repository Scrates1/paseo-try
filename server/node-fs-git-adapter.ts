import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import type { DirectoryPin, FilesystemPort, GitPort, GitLayoutInspection, RawDirEntry, ShallowActivityProbe } from "../shared/try-core/types.ts";

function codeOf(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

function missing(error: unknown) {
  const code = codeOf(error);
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

async function ifPresent<T>(read: Promise<T>): Promise<T | null> {
  try { return await read; }
  catch (error) { if (missing(error)) return null; throw error; }
}

function posix(path: string) {
  const converted = /^[A-Za-z]:[\\/]/.test(path) ? path.replace(/\\/g, "/") : path.split(sep).join("/");
  return /^[a-z]:\//.test(converted) ? converted[0]!.toUpperCase() + converted.slice(1) : converted;
}

function git(args: string[], timeout = 30_000, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => execFile("git", args, {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout, signal, encoding: "utf8",
  }, (error, stdout) => error ? reject(error) : resolve(stdout)));
}

export class NodeFsGitAdapter implements FilesystemPort, GitPort {
  readonly home: string;
  constructor(home = homedir()) { this.home = home; }

  expand(path: string) {
    if (path === "~") return posix(this.home);
    return posix(path.startsWith("~/") ? join(this.home, path.slice(2)) : path);
  }

  async exists(path: string) { return (await ifPresent(fs.stat(this.expand(path)))) !== null; }
  async lexists(path: string) { return (await ifPresent(fs.lstat(this.expand(path)))) !== null; }
  async lstatEntry(path: string) {
    const stat = await ifPresent(fs.lstat(this.expand(path)));
    return stat && { isSymlink: stat.isSymbolicLink(), isDirectory: stat.isDirectory(), isFile: stat.isFile(),
      deviceId: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
  }

  lstatEntrySync(path: string) {
    try {
      const stat = fsSync.lstatSync(this.expand(path));
      return {
        isSymlink: stat.isSymbolicLink(),
        isDirectory: stat.isDirectory(),
        isFile: stat.isFile(),
        deviceId: stat.dev,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      };
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  listEntriesSync(root: string): RawDirEntry[] {
    const expanded = this.expand(root);
    const entries: RawDirEntry[] = [];
    for (const name of fsSync.readdirSync(expanded)) {
      const entryPath = posix(join(expanded, name));
      let isSymlink = false;
      try {
        const leaf = fsSync.lstatSync(entryPath);
        isSymlink = leaf.isSymbolicLink();
        const realPath = posix(fsSync.realpathSync(entryPath));
        const stat = isSymlink ? fsSync.statSync(realPath) : leaf;
        entries.push({
          name, entryPath, realPath, isDirectory: stat.isDirectory(), isSymlink, deviceId: stat.dev,
          mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, brokenSymlink: false,
          gitKind: null, shallowActivityMs: null, diskProbeComplete: false,
        });
      } catch (error) {
        void error;
        entries.push({
          name, entryPath, realPath: null, isDirectory: false, isSymlink, deviceId: null,
          mtimeMs: 0, ctimeMs: 0, brokenSymlink: true, gitKind: null, shallowActivityMs: null, diskProbeComplete: false,
        });
      }
    }
    return entries;
  }

  async probeShallowActivity(dir: string): Promise<ShallowActivityProbe> {
    const path = this.expand(dir);
    let maxMtimeMs: number | null = null;
    let probedCount = 0;
    let children = 0;
    let complete = true;
    const sample = async (file: string, optional = false) => {
      probedCount++;
      try {
        const stat = file === path ? await fs.stat(file) : await fs.lstat(file);
        maxMtimeMs = Math.max(maxMtimeMs ?? -Infinity, stat.mtimeMs);
        return stat;
      } catch (error) {
        if (!optional || !missing(error) || codeOf(error) === "ELOOP") complete = false;
        return null;
      }
    };
    if (!(await sample(path))?.isDirectory()) return { path, maxMtimeMs, complete: false, probedCount };
    const dirs = [path];
    try {
      // Never traverse a nested .git symlink to probe metadata outside the directory.
      const marker = await ifPresent(fs.lstat(join(path, ".git")));
      if (marker?.isSymbolicLink()) complete = false;
      if (marker?.isDirectory()) {
        for (const name of ["index", "HEAD", "FETCH_HEAD"]) await sample(join(path, ".git", name), true);
      }
      for (const dir of dirs) {
        if (children >= 64) break;
        for (const name of await fs.readdir(dir)) {
          if (name === ".git") continue;
          if (children >= 64) break;
          children++;
          const child = join(dir, name);
          if ((await sample(child))?.isDirectory() && dir === path) dirs.push(child);
        }
      }
    } catch { complete = false; }
    return { path, maxMtimeMs, complete, probedCount };
  }

  async listEntries(root: string): Promise<RawDirEntry[]> {
    const entries: RawDirEntry[] = [];
    for (const name of await fs.readdir(this.expand(root))) {
      const entryPath = posix(join(this.expand(root), name));
      let isSymlink = false;
      try {
        const leaf = await fs.lstat(entryPath);
        isSymlink = leaf.isSymbolicLink();
        const realPath = await this.realpath(entryPath);
        const stat = isSymlink ? await fs.stat(realPath) : leaf;
        const isDirectory = stat.isDirectory();
        const marker = isDirectory ? await ifPresent(fs.lstat(join(realPath, ".git"))) : null;
        const probe = isDirectory ? await this.probeShallowActivity(realPath) : null;
        entries.push({ name, entryPath, realPath, isDirectory, isSymlink, deviceId: stat.dev,
          mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, brokenSymlink: false,
          gitKind: marker?.isDirectory() ? "dir" : marker?.isFile() ? "file" : "none",
          shallowActivityMs: probe?.maxMtimeMs ?? null, diskProbeComplete: probe?.complete ?? false });
      } catch {
        entries.push({ name, entryPath, realPath: null, isDirectory: false, isSymlink,
          deviceId: null, mtimeMs: 0, ctimeMs: 0, brokenSymlink: true, gitKind: null,
          shallowActivityMs: null, diskProbeComplete: false });
      }
    }
    return entries;
  }

  async mkdir(path: string) { await fs.mkdir(this.expand(path), { recursive: true }); }
  async mkdirExclusive(path: string, pin?: (value: DirectoryPin) => void) {
    if (pin) return this.mkdirExclusiveSync(path, pin);
    try {
      await fs.mkdir(this.expand(path));
      return true;
    } catch (error) {
      if (codeOf(error) === "EEXIST") return false;
      throw error;
    }
  }
  mkdirSync(path: string) { fsSync.mkdirSync(this.expand(path), { recursive: true }); }
  mkdirExclusiveSync(path: string, pin: (value: DirectoryPin) => void) {
    const dir = this.expand(path);
    try {
      fsSync.mkdirSync(dir);
    } catch (error) {
      if (codeOf(error) === "EEXIST") return false;
      throw error;
    }
    // Retain an open handle across clone so an unlinked inode cannot be recycled.
    const handle = fsSync.opendirSync(dir);
    try {
      const created = fsSync.lstatSync(dir, { bigint: true });
      pin({
        matches: (atPath = path) => {
          const cur = fsSync.lstatSync(this.expand(atPath), { bigint: true });
          return cur.isDirectory() && cur.dev === created.dev && cur.ino === created.ino;
        },
        close: () => handle.closeSync(),
      });
      return true;
    } catch (err) {
      handle.closeSync();
      throw err;
    }
  }
  rmdirEmptySync(path: string) { fsSync.rmdirSync(this.expand(path)); }
  renameSync(from: string, to: string) { fsSync.renameSync(this.expand(from), this.expand(to)); }
  touchSync(path: string, ms: number) { fsSync.utimesSync(this.expand(path), ms / 1000, ms / 1000); }
  async touch(path: string, ms = Date.now()) { await fs.utimes(this.expand(path), ms / 1000, ms / 1000); }
  async rename(from: string, to: string) { await fs.rename(this.expand(from), this.expand(to)); }
  async symlink(target: string, link: string) {
    const expandedTarget = target === "~" || target.startsWith("~/") ? this.expand(target) : target;
    await fs.symlink(expandedTarget, this.expand(link));
  }
  symlinkSync(target: string, link: string) {
    const expandedTarget = target === "~" || target.startsWith("~/") ? this.expand(target) : target;
    fsSync.symlinkSync(expandedTarget, this.expand(link));
  }
  unlinkSync(path: string) { fsSync.unlinkSync(this.expand(path)); }
  async unlink(path: string) { await fs.unlink(this.expand(path)); }
  async removeRecursive(path: string) { await fs.rm(this.expand(path), { recursive: true }); }
  async rmdirEmpty(path: string) { await fs.rmdir(this.expand(path)); }
  async realpath(path: string) { return posix(await fs.realpath(this.expand(path))); }
  realpathSync(path: string) { return posix(fsSync.realpathSync(this.expand(path))); }
  async readlink(path: string) { return fs.readlink(this.expand(path)); }
  readlinkSync(path: string) { return fsSync.readlinkSync(this.expand(path)); }

  async moveToTrash(path: string, trash: string) {
    await this.mkdir(trash);
    const prefix = basename(path) + "-" + Date.now() + "-";
    for (let seq = 0; ; seq++) {
      const trashedTo = posix(join(this.expand(trash), prefix + seq));
      // Reserve the destination atomically. Lifecycle cleanup moves directories.
      try { await fs.mkdir(trashedTo); }
      catch (error) { if (codeOf(error) === "EEXIST") continue; throw error; }
      try { await this.rename(path, trashedTo); }
      catch (error) { await fs.rmdir(trashedTo); throw error; }
      return { trashedTo };
    }
  }

  async inspectLayout(input: string): Promise<GitLayoutInspection> {
    const dir = this.expand(input);
    const marker = await ifPresent(fs.lstat(join(dir, ".git")));
    if (!marker) return { kind: "non_git", isRepo: false, isWorktree: false, isDirty: null, mainRepoRoot: null, worktreeCount: 0 };
    const unsupported: GitLayoutInspection = { kind: "submodule_or_unsupported", isRepo: true,
      isWorktree: false, isDirty: null, mainRepoRoot: null, worktreeCount: 0 };
    if (!marker.isDirectory() && !marker.isFile()) return unsupported;
    const run = (...args: string[]) => git(["-C", dir, ...args]);
    const revPath = async (flag: string) => {
      const path = (await run("rev-parse", "--path-format=absolute", flag)).replace(/\n$/, "");
      return ifPresent(this.realpath(path));
    };

    let fallback = unsupported;
    try {
      if (await revPath("--show-toplevel") !== await this.realpath(dir)) return unsupported;
      if (await this.lexists(join(dir, ".gitmodules")) || (await run("rev-parse", "--show-superproject-working-tree")).trim()) return unsupported;
      const listing = await run("worktree", "list", "--porcelain", "-z");
      const roots = listing.split("\0\0").map(record => record.split("\0")[0])
        .filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
      if (!roots.length) return unsupported;
      const gitDir = await revPath("--git-dir");
      const commonDir = await revPath("--git-common-dir");
      if (!gitDir || !commonDir) return unsupported;
      const linked = gitDir !== commonDir;
      if (!linked && !marker.isDirectory()) return unsupported;
      const mainRepoRoot = linked ? await ifPresent(this.realpath(roots[0])) : null;
      if (linked && !mainRepoRoot) return unsupported;
      const kind = linked ? "linked_worktree" : roots.length > 1 ? "repo_with_linked_worktrees" : "standalone_repo";
      const layout: GitLayoutInspection = { kind, isRepo: true, isWorktree: linked, mainRepoRoot,
        worktreeCount: roots.length, isDirty: null };
      // A broken index cannot remove the protection on a known main repository.
      if (kind === "repo_with_linked_worktrees") fallback = layout;
      return { ...layout, isDirty: (await run("status", "--porcelain", "--untracked-files=normal")).length > 0 };
    } catch (error) {
      // Git ran but could not interpret its metadata. Spawn and I/O failures
      // still propagate so forceDirty cannot bypass a missing inspection tool.
      if (typeof codeOf(error) === "number") return fallback;
      throw error;
    }
  }

  async initRepository(dir: string) { await git(["-C", this.expand(dir), "init"]); }
  async cloneRepository({ remoteUrl, targetDir, prNumber, timeoutMs, signal }: Parameters<GitPort["cloneRepository"]>[0]) {
    const target = this.expand(targetDir);
    const cloneBudget = timeoutMs ?? 180_000;
    const fetchBudget = timeoutMs !== undefined ? Math.max(1_000, Math.floor(timeoutMs / 2)) : 120_000;
    await git(["clone", "--", remoteUrl, target], cloneBudget, signal);
    if (prNumber !== undefined) {
      const branch = "pr-" + prNumber;
      await git(["-C", target, "fetch", "origin", "pull/" + prNumber + "/head:" + branch], fetchBudget, signal);
      await git(["-C", target, "checkout", branch], Math.min(30_000, fetchBudget), signal);
    }
    return { branch: (await git(["-C", target, "branch", "--show-current"], 15_000, signal)).trim() || null };
  }
  async addWorktree({ repoDir, targetDir, branchName }: Parameters<GitPort["addWorktree"]>[0]) {
    await git(["-C", this.expand(repoDir), "worktree", "add", "-b", branchName, "--", this.expand(targetDir)]);
  }
  async moveWorktree({ mainRepoRoot, oldWorktreeDir, newWorktreeDir }: Parameters<GitPort["moveWorktree"]>[0]) {
    await git(["-C", this.expand(mainRepoRoot), "worktree", "move", "--", this.expand(oldWorktreeDir), this.expand(newWorktreeDir)]);
  }
  async pruneWorktrees(dir: string): Promise<void> {
    try {
      await git(["-C", this.expand(dir), "worktree", "prune"]);
    } catch (error) {
      void error;
    }
  }
  async repairWorktree(input: { readonly worktreeDir: string; readonly mainRepoRoot?: string | null }): Promise<void> {
    const wt = this.expand(input.worktreeDir);
    if (input.mainRepoRoot) {
      await git(["-C", this.expand(input.mainRepoRoot), "worktree", "repair", "--", wt]);
      return;
    }
    const marker = await ifPresent(fs.lstat(join(wt, ".git")));
    if (marker?.isFile()) {
      await git(["-C", wt, "worktree", "repair"]);
    }
  }
}
