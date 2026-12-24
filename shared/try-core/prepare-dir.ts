/**
 * Pure directory-preparation routines shared by local lifecycle operations
 * and the remote `workspace.create.before` hook.
 *
 * All paths acquire `create:<triesRoot>` and reserve candidate paths under
 * `path:<canonicalTarget>` exclusively around availability + `mkdirExclusive`,
 * releasing `path:<canonicalTarget>` BEFORE slow `git clone` I/O and never
 * invoking `host.openDirectoryWorkspace`.
 */

import {
  AsyncLockRegistry,
  type LockRelease,
  TryCoreError,
  assertInsideRoots,
  assertValidEntryName,
  errorMessage,
} from "./guards.ts";
import { parseRemote } from "./intent-parser.ts";
import { matchesStrictIdentity, normalizeNodeIdentity, type NodeIdentity } from "./deferred-graduate.ts";
import { formatDatePrefix, resolveUniqueNameAsync, slugify, stripDatePrefix } from "./naming.ts";
import { basenamePosix, joinPosix, normalizePosix } from "./posix-path.ts";
import type { DirectoryPin, FilesystemPort, GitPort } from "./types.ts";

export interface PreparedDirectoryResult {
  readonly cwd: string;
  readonly basename: string;
  readonly warning: string | null;
}

export interface PrepareContext {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly locks: AsyncLockRegistry;
  readonly triesRoot: string;
  readonly autoGitInit: boolean;
  readonly now: () => number;
  readonly assertUnprotected: (label: string, target: string) => Promise<void>;
}

const MAX_EXCLUSIVE_ATTEMPTS = 64;
let prepareTokenSeq = 0;

function nextPrepareHex(): string {
  prepareTokenSeq += 1;
  const rand = Math.floor(Math.random() * 0x1_0000_0000).toString(16).padStart(8, "0");
  return `${Date.now().toString(16)}${prepareTokenSeq.toString(16)}${rand}`;
}

async function isOwnedEmptyDirectory(
  fs: FilesystemPort,
  target: string,
  reservedIdentity: NodeIdentity,
): Promise<boolean> {
  const info = await fs.lstatEntry(target).catch(() => null);
  if (info === null || info.isSymlink || !info.isDirectory) return false;
  if (!matchesStrictIdentity(reservedIdentity, normalizeNodeIdentity(info))) return false;
  const children = await fs.listEntries(target).catch(() => null);
  return children !== null && children.length === 0;
}

type ClonePort = FilesystemPort & Required<Pick<FilesystemPort,
  "mkdirSync" | "mkdirExclusiveSync" | "rmdirEmptySync" | "renameSync" | "touchSync" |
  "realpathSync" | "lstatEntrySync" | "listEntriesSync">>;

function clonePort(fs: FilesystemPort): ClonePort {
  if (!fs.mkdirSync || !fs.mkdirExclusiveSync || !fs.rmdirEmptySync || !fs.renameSync || !fs.touchSync ||
      !fs.realpathSync || !fs.lstatEntrySync || !fs.listEntriesSync) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", "synchronous exclusive clone staging unavailable");
  }
  return fs as ClonePort;
}

interface OwnedStagingBox {
  readonly stagingBox: string;
  readonly sentinelDir: string;
  readonly stagingRepoDir: string;
  readonly paths: readonly string[];
  readonly pins: DirectoryPin[];
  readonly release: LockRelease;
}

function requirePins(box: OwnedStagingBox, count: number): void {
  try {
    if (box.pins.length >= count && box.pins.slice(0, count).every(pin => pin.matches())) return;
  } catch (error) {
    void error;
  }
  throw new TryCoreError("ERR_SOURCE_REPLACED", `clone staging directory changed: ${box.stagingBox}`);
}

function initializeStaging(fs: ClonePort, box: OwnedStagingBox): void {
  const dirs = [box.stagingBox, box.sentinelDir, box.stagingRepoDir];
  for (const [index, path] of dirs.entries()) {
    if (!fs.mkdirExclusiveSync(path, pin => box.pins.push(pin))) {
      throw new TryCoreError("ERR_TARGET_EXISTS", `clone staging directory already exists: ${path}`);
    }
    requirePins(box, index + 1);
  }
}

async function createOwnedStagingDirectory(params: {
  readonly ctx: PrepareContext;
  readonly realTriesRoot: string;
  readonly stagingToken: string;
}): Promise<OwnedStagingBox> {
  const { ctx, realTriesRoot, stagingToken } = params;
  for (let i = 0; i < 16; i += 1) {
    const name = `.paseo-try-clone-${nextPrepareHex()}`;
    const stagingBox = joinPosix(realTriesRoot, name);
    const paths = [...new Set([stagingBox, joinPosix(ctx.triesRoot, name)])];
    const allocated = await ctx.locks.runExclusive(paths.map(p => `path:${p}`), async () => {
      if (await ctx.fs.lexists(stagingBox)) return null;
      if (paths.some(p => ctx.locks.reservations.hasConflictingReservation(p, stagingToken))) return null;
      const release = ctx.locks.reservations.tryReserve(paths, stagingToken);
      if (!release) return null;
      const pins: DirectoryPin[] = [];
      const box = {
        stagingBox, paths, pins,
        sentinelDir: joinPosix(stagingBox, `.owner-${nextPrepareHex()}${nextPrepareHex()}`),
        stagingRepoDir: joinPosix(stagingBox, "repo"),
        release: () => {
          for (const pin of pins) {
            try { pin.close(); } catch (error) { void error; }
          }
          release();
        },
      };
      try {
        initializeStaging(clonePort(ctx.fs), box);
        return box;
      } catch (err) {
        // Partial initialization grants no authority over any pre-existing children.
        box.release();
        throw err;
      }
    });
    if (allocated !== null) return allocated;
  }
  throw new TryCoreError("ERR_NAME_EXHAUSTED", "Could not allocate exclusive clone staging directory");
}

function cleanupOwnedStagingDirectory(fs: ClonePort, box: OwnedStagingBox, published: boolean): void {
  if (!published) {
    requirePins(box, 3);
    try {
      fs.rmdirEmptySync(box.stagingRepoDir);
    } catch (error) {
      // Preserve populated checkouts (including unknown files) under a private sibling.
      if (!(error instanceof Error && "code" in error && error.code === "ENOTEMPTY")) return;
      const residue = joinPosix(box.stagingBox, `.incomplete-${nextPrepareHex()}`);
      if (fs.lstatEntrySync(residue)) return;
      requirePins(box, 3);
      fs.renameSync(box.stagingRepoDir, residue);
    }
  }
  requirePins(box, 2);
  fs.rmdirEmptySync(box.sentinelDir);
  requirePins(box, 1);
  fs.rmdirEmptySync(box.stagingBox);
}

async function removeEmptyPlaceholderOnly(fs: FilesystemPort, target: string): Promise<void> {
  if (fs.rmdirEmpty) {
    await fs.rmdirEmpty(target);
    return;
  }
  const children = await fs.listEntries(target);
  if (children.length === 0) await fs.removeRecursive(target);
}

/**
 * Reserves and creates a unique directory under `triesRoot` while holding
 * `path:<canonicalTarget>` on `ctx.locks` across check + `mkdirExclusive`,
 * blocking concurrent deferred-graduate forward/reverse moves on that path.
 */
export async function createUniqueDirectoryExclusive(
  ctx: PrepareContext,
  desired: string,
  label: string,
  options?: { readonly signal?: AbortSignal; readonly holdReservation?: boolean; readonly pin?: (value: DirectoryPin) => void },
): Promise<{
  readonly name: string;
  readonly target: string;
  readonly canonicalTarget: string;
  readonly realTriesRoot: string;
  readonly pathLocks: readonly string[];
  readonly reservedIdentity: NodeIdentity;
  readonly reservationToken?: string;
  readonly releaseReservation?: LockRelease;
}> {
  const signal = options?.signal;
  const sync = options?.pin ? clonePort(ctx.fs) : null;
  if (sync) sync.mkdirSync(ctx.triesRoot);
  else await ctx.fs.mkdir(ctx.triesRoot);
  const realTriesRoot = normalizePosix(sync ? sync.realpathSync(ctx.triesRoot) : await ctx.fs.realpath(ctx.triesRoot));
  const tried = new Set<string>();
  for (let attempt = 0; attempt < MAX_EXCLUSIVE_ATTEMPTS; attempt += 1) {
    const name = await resolveUniqueNameAsync(desired, async (candidate) => {
      if (tried.has(candidate)) return true;
      const rawCand = joinPosix(ctx.triesRoot, candidate);
      const canonCand = joinPosix(realTriesRoot, candidate);
      if (
        ctx.locks.reservations.hasConflictingReservation(rawCand) ||
        ctx.locks.reservations.hasConflictingReservation(canonCand)
      ) {
        return true;
      }
      return ctx.fs.lexists(rawCand);
    });
    assertValidEntryName(name);
    const target = assertInsideRoots(joinPosix(ctx.triesRoot, name), [ctx.triesRoot], label);
    await ctx.assertUnprotected(label, target);
    const canonicalTarget = joinPosix(realTriesRoot, name);
    const pathLocks = canonicalTarget === target ? [`path:${target}`] : [`path:${target}`, `path:${canonicalTarget}`];
    const reserved = await ctx.locks.runExclusive(
      pathLocks,
      async (): Promise<{
        readonly identity: NodeIdentity;
        readonly token?: string;
        readonly release?: LockRelease;
      } | null> => {
        if (
          ctx.locks.reservations.hasConflictingReservation(target) ||
          ctx.locks.reservations.hasConflictingReservation(canonicalTarget)
        ) {
          return null;
        }
        if (await ctx.fs.lexists(target)) return null;
        if (canonicalTarget !== target && (await ctx.fs.lexists(canonicalTarget))) return null;
        if (sync && options?.pin) {
          if (sync.realpathSync(ctx.triesRoot) !== realTriesRoot) throw new TryCoreError("ERR_SOURCE_REPLACED", "clone root changed");
          if (!sync.mkdirExclusiveSync(canonicalTarget, options.pin)) return null;
        } else if (ctx.fs.mkdirExclusive) {
          if (!(await ctx.fs.mkdirExclusive(target))) return null;
        } else {
          await ctx.fs.mkdir(target);
        }
        const createdInfo = sync ? sync.lstatEntrySync(canonicalTarget) : await ctx.fs.lstatEntry(target);
        const identity = createdInfo ? normalizeNodeIdentity(createdInfo) : { deviceId: null, ino: null };
        if (options?.holdReservation !== true) return { identity };
        const token = `prepare:${canonicalTarget}:${nextPrepareHex()}`;
        const release = ctx.locks.reservations.tryReserve([target, canonicalTarget], token);
        if (release === null) {
          if (options?.pin) throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "clone reservation lost");
          await removeEmptyPlaceholderOnly(ctx.fs, target).catch(() => {});
          return null;
        }
        return { identity, token, release };
      },
      signal ? { signal } : {},
    );
    if (reserved !== null) {
      return {
        name,
        target,
        canonicalTarget,
        realTriesRoot,
        pathLocks,
        reservedIdentity: reserved.identity,
        ...(reserved.token !== undefined ? { reservationToken: reserved.token } : {}),
        ...(reserved.release !== undefined ? { releaseReservation: reserved.release } : {}),
      };
    }
    tried.add(name);
  }
  throw new TryCoreError("ERR_NAME_EXHAUSTED", `Could not atomically reserve unique name for ${desired}`);
}

async function cleanupFailedReservedDirectory(params: {
  readonly ctx: PrepareContext;
  readonly target: string;
  readonly pathLocks: readonly string[];
  readonly reservedIdentity: NodeIdentity;
  readonly ownToken?: string;
  readonly pin?: DirectoryPin;
}): Promise<void> {
  const { ctx, target, pathLocks, reservedIdentity, ownToken } = params;
  await ctx.locks
    .runExclusive(pathLocks, async () => {
      if (ctx.locks.reservations.hasConflictingReservation(target, ownToken)) return;
      const fs = clonePort(ctx.fs);
      if (ownsEmptyPlaceholder(fs, target, reservedIdentity, params.pin)) fs.rmdirEmptySync(target);
    })
    .catch(() => {});
}

/** Prepares a new dated try directory without opening a host workspace. */
export async function prepareNewTryDirectory(
  ctx: PrepareContext,
  input: { readonly query: string; readonly nowMs?: number; readonly signal?: AbortSignal },
): Promise<PreparedDirectoryResult> {
  if (typeof input.query !== "string") throw new TryCoreError("ERR_INVALID_INPUT", "query must be a string");
  const desired = `${formatDatePrefix(input.nowMs ?? ctx.now())}-${slugify(input.query)}`;
  return ctx.locks.runExclusive(
    [`create:${ctx.triesRoot}`],
    async () => {
      const { name, target } = await createUniqueDirectoryExclusive(ctx, desired, "new try", {
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      let warning: string | null = null;
      if (ctx.autoGitInit) {
        try {
          await ctx.git.initRepository(target);
        } catch (error) {
          warning = `git init failed: ${errorMessage(error)}`;
        }
      }
      return { cwd: target, basename: name, warning };
    },
    input.signal ? { signal: input.signal } : {},
  );
}

function ownsEmptyPlaceholder(fs: ClonePort, target: string, identity: NodeIdentity, pin?: DirectoryPin): boolean {
  const info = fs.lstatEntrySync(target);
  return !!info && !info.isSymlink && info.isDirectory && matchesStrictIdentity(identity, normalizeNodeIdentity(info)) &&
    fs.listEntriesSync(target).length === 0 && pin?.matches() === true;
}

async function reserveClonePlaceholder(ctx: PrepareContext, desired: string, signal?: AbortSignal) {
  let pin: DirectoryPin | undefined;
  try {
    const reserved = await createUniqueDirectoryExclusive(ctx, desired, "clone target", {
      signal, holdReservation: true, pin: value => { pin = value; },
    });
    return { ...reserved, pin };
  } catch (error) {
    pin?.close();
    throw error;
  }
}

/** Validates remote input, reserves target under path lock, and clones outside path/move fences. */
export async function prepareCloneDirectory(
  ctx: PrepareContext,
  input: {
    readonly remoteUrl: string;
    readonly slug: string;
    readonly prNumber?: number;
    readonly nowMs?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<PreparedDirectoryResult> {
  const url = input.remoteUrl;
  const parsed = typeof url === "string" && !/\s/.test(url) ? parseRemote(url) : null;
  if (parsed === null) {
    throw new TryCoreError("ERR_INVALID_INPUT", `Unsupported remote URL: ${JSON.stringify(url)}`);
  }
  if (input.prNumber !== undefined && (!Number.isInteger(input.prNumber) || input.prNumber <= 0)) {
    throw new TryCoreError("ERR_INVALID_INPUT", "prNumber must be a positive integer");
  }
  const desired = `${formatDatePrefix(input.nowMs ?? ctx.now())}-${slugify(input.slug)}`;
  return ctx.locks.runExclusive(
    [`create:${ctx.triesRoot}`],
    async () => {
      const fs = clonePort(ctx.fs);
      const { name, target, canonicalTarget, realTriesRoot, pathLocks, reservedIdentity, reservationToken, releaseReservation, pin } =
        await reserveClonePlaceholder(ctx, desired, input.signal);
      const stagingToken = reservationToken ?? `prepare-stage:${target}:${nextPrepareHex()}`;
      let ownedBox: OwnedStagingBox | null = null;
      let published = false;
      try {
        const allocated = await createOwnedStagingDirectory({ ctx, realTriesRoot, stagingToken });
        ownedBox = allocated;
        requirePins(allocated, 3);
        if (fs.listEntriesSync(allocated.stagingRepoDir).length) {
          throw new TryCoreError("ERR_SOURCE_REPLACED", "clone destination not empty");
        }
        requirePins(allocated, 3);
        await ctx.git.cloneRepository({
          remoteUrl: parsed.remoteUrl,
          targetDir: allocated.stagingRepoDir,
          ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
        const finalizeLocks = [...new Set([...pathLocks, ...allocated.paths.map(p => `path:${p}`)])].sort();
        await ctx.locks.runExclusive(finalizeLocks, async () => {
          if (
            ctx.locks.reservations.hasConflictingReservation(target, reservationToken) ||
            ctx.locks.reservations.hasConflictingReservation(allocated.stagingBox, stagingToken)
          ) {
            throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", `clone target became reserved: ${target}`);
          }
          const now = ctx.now();
          if (fs.realpathSync(ctx.triesRoot) !== realTriesRoot ||
              !ownsEmptyPlaceholder(fs, canonicalTarget, reservedIdentity, pin)) {
            throw new TryCoreError("ERR_SOURCE_REPLACED", `clone destination modified during clone: ${target}`);
          }
          requirePins(allocated, 3);
          fs.rmdirEmptySync(canonicalTarget);
          if (fs.lstatEntrySync(canonicalTarget)) throw new TryCoreError("ERR_TARGET_EXISTS", "clone target occupied");
          if (fs.realpathSync(ctx.triesRoot) !== realTriesRoot) {
            throw new TryCoreError("ERR_SOURCE_REPLACED", "clone root changed");
          }
          requirePins(allocated, 3);
          fs.renameSync(allocated.stagingRepoDir, canonicalTarget);
          published = true;
          if (!allocated.pins[2]?.matches(canonicalTarget)) {
            throw new TryCoreError("ERR_SOURCE_REPLACED", "published clone changed");
          }
          fs.touchSync(canonicalTarget, now);
        });
      } catch (error) {
        await cleanupFailedReservedDirectory({
          ctx,
          target: canonicalTarget,
          pathLocks,
          reservedIdentity, pin,
          ...(reservationToken !== undefined ? { ownToken: reservationToken } : {}),
        });
        throw error;
      } finally {
        if (ownedBox) {
          try {
            cleanupOwnedStagingDirectory(fs, ownedBox, published);
          } catch (error) {
            // Unverified or populated staging entries remain on disk.
            void error;
          }
          ownedBox.release();
        }
        releaseReservation?.();
        pin?.close();
      }
      return { cwd: target, basename: name, warning: null };
    },
    input.signal ? { signal: input.signal } : {},
  );
}

/** Reserves a worktree destination under `triesRoot` and adds the git worktree under sorted path locks. */
export async function prepareCutWorktreeDirectory(
  ctx: PrepareContext,
  input: { readonly sourceRealPath: string; readonly topic?: string | null; readonly nowMs?: number },
): Promise<{ readonly target: string; readonly branchName: string }> {
  ctx.locks.reservations.assertNotReservedByOther(input.sourceRealPath, "ERR_CONCURRENT_HOST_CHANGE", "worktree source");
  const layout = await ctx.git.inspectLayout(input.sourceRealPath);
  if (layout.kind === "non_git") throw new TryCoreError("ERR_NOT_A_GIT_REPO", `Not a git repository: ${input.sourceRealPath}`);
  if (layout.kind === "submodule_or_unsupported") {
    throw new TryCoreError("ERR_UNSUPPORTED_GIT_LAYOUT", "Cannot cut a worktree from a submodule");
  }
  const date = formatDatePrefix(input.nowMs ?? ctx.now());
  const repoSlug = slugify(stripDatePrefix(basenamePosix(input.sourceRealPath)).rest, "repo");
  const topicSlug = input.topic ? slugify(input.topic, "wt") : "wt";
  const desired = `${date}-${repoSlug}-${topicSlug}`;
  const { name, target, canonicalTarget, reservedIdentity, reservationToken, releaseReservation } =
    await ctx.locks.runExclusive([`create:${ctx.triesRoot}`], () =>
      createUniqueDirectoryExclusive(ctx, desired, "worktree target", { holdReservation: true }),
    );
  const rest = name.slice(date.length + 1);
  const topicPart = rest.startsWith(`${repoSlug}-`) ? rest.slice(repoSlug.length + 1) : rest;
  const branchName = `try/${date}-${topicPart}`;
  const pathKeys = [`path:${input.sourceRealPath}`, `path:${target}`, `path:${canonicalTarget}`];
  try {
    await ctx.locks.runExclusive(pathKeys, async () => {
      try {
        ctx.locks.reservations.assertNotReservedByOther(
          input.sourceRealPath,
          "ERR_CONCURRENT_HOST_CHANGE",
          "worktree source",
          reservationToken,
        );
        ctx.locks.reservations.assertNotReservedByOther(
          canonicalTarget,
          "ERR_CONCURRENT_HOST_CHANGE",
          "worktree target",
          reservationToken,
        );
        if (!(await isOwnedEmptyDirectory(ctx.fs, target, reservedIdentity))) {
          throw new TryCoreError("ERR_SOURCE_REPLACED", `worktree destination replaced before addWorktree: ${target}`);
        }
        await ctx.git.addWorktree({ repoDir: input.sourceRealPath, targetDir: target, branchName });
      } catch (error) {
        if (await isOwnedEmptyDirectory(ctx.fs, target, reservedIdentity)) {
          await removeEmptyPlaceholderOnly(ctx.fs, target).catch(() => {});
        }
        throw error;
      }
    });
  } finally {
    releaseReservation?.();
  }
  return { target, branchName };
}
