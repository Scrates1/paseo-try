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
import { basenamePosix, dirnamePosix, joinPosix, normalizePosix } from "./posix-path.ts";
import type { FilesystemPort, GitPort } from "./types.ts";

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

interface OwnedStagingBox {
  readonly stagingBox: string;
  readonly sentinelDir: string;
  readonly stagingRepoDir: string;
  readonly ownedBoxIdentity: NodeIdentity;
  readonly ownedSentinelIdentity: NodeIdentity;
  readonly releaseStagingResv: LockRelease;
}

async function isOwnedStagingBoxVerified(fs: FilesystemPort, box: OwnedStagingBox): Promise<boolean> {
  const boxCur = await fs.lstatEntry(box.stagingBox).catch(() => null);
  if (boxCur === null || boxCur.isSymlink || !boxCur.isDirectory) return false;
  if (!matchesStrictIdentity(box.ownedBoxIdentity, normalizeNodeIdentity(boxCur))) return false;
  const sentCur = await fs.lstatEntry(box.sentinelDir).catch(() => null);
  if (sentCur === null || sentCur.isSymlink || !sentCur.isDirectory) return false;
  return matchesStrictIdentity(box.ownedSentinelIdentity, normalizeNodeIdentity(sentCur));
}

async function initStagingBoxChildren(fs: FilesystemPort, stagingBox: string): Promise<{
  readonly sentinelDir: string;
  readonly stagingRepoDir: string;
  readonly ownedSentinelIdentity: NodeIdentity;
} | null> {
  const sentinelDir = joinPosix(stagingBox, `.owner-${nextPrepareHex()}${nextPrepareHex()}`);
  const stagingRepoDir = joinPosix(stagingBox, "repo");
  await createEmptyStagingDirectory(fs, sentinelDir);
  await createEmptyStagingDirectory(fs, stagingRepoDir);
  const sentInfo = await fs.lstatEntry(sentinelDir);
  const repoInfo = await fs.lstatEntry(stagingRepoDir);
  if (!sentInfo || sentInfo.isSymlink || !sentInfo.isDirectory) return null;
  if (!repoInfo || repoInfo.isSymlink || !repoInfo.isDirectory) return null;
  return { sentinelDir, stagingRepoDir, ownedSentinelIdentity: normalizeNodeIdentity(sentInfo) };
}

async function createOwnedStagingDirectory(params: {
  readonly ctx: PrepareContext;
  readonly parentDir: string;
  readonly stagingToken: string;
}): Promise<OwnedStagingBox> {
  const { ctx, parentDir, stagingToken } = params;
  for (let i = 0; i < 16; i += 1) {
    const cand = joinPosix(parentDir, `.paseo-try-clone-${nextPrepareHex()}`);
    if (ctx.locks.reservations.hasConflictingReservation(cand, stagingToken)) continue;
    if (await ctx.fs.lexists(cand)) continue;
    const allocated = await ctx.locks.runExclusive([`path:${cand}`], async () => {
      if (ctx.locks.reservations.hasConflictingReservation(cand, stagingToken)) return null;
      if (await ctx.fs.lexists(cand)) return null;
      const releaseStagingResv = ctx.locks.reservations.tryReserve([cand], stagingToken);
      if (releaseStagingResv === null) return null;
      let boxIdentity: NodeIdentity | null = null;
      try {
        await createEmptyStagingDirectory(ctx.fs, cand);
        const info = await ctx.fs.lstatEntry(cand);
        if (info === null || info.isSymlink || !info.isDirectory) {
          releaseStagingResv();
          return null;
        }
        boxIdentity = normalizeNodeIdentity(info);
        const children = await initStagingBoxChildren(ctx.fs, cand);
        if (children === null) {
          await ctx.fs.removeRecursive(cand).catch(() => {});
          releaseStagingResv();
          return null;
        }
        return {
          stagingBox: cand,
          sentinelDir: children.sentinelDir,
          stagingRepoDir: children.stagingRepoDir,
          ownedBoxIdentity: boxIdentity,
          ownedSentinelIdentity: children.ownedSentinelIdentity,
          releaseStagingResv,
        };
      } catch (err) {
        if (boxIdentity !== null) {
          const cur = await ctx.fs.lstatEntry(cand).catch(() => null);
          if (cur && !cur.isSymlink && cur.isDirectory && matchesStrictIdentity(boxIdentity, normalizeNodeIdentity(cur))) {
            await ctx.fs.removeRecursive(cand).catch(() => {});
          }
        }
        releaseStagingResv();
        throw err;
      }
    });
    if (allocated !== null) return allocated;
  }
  throw new TryCoreError("ERR_NAME_EXHAUSTED", "Could not allocate exclusive clone staging directory");
}

async function cleanupOwnedStagingDirectory(params: {
  readonly ctx: PrepareContext;
  readonly box: OwnedStagingBox;
  readonly stagingToken: string;
}): Promise<void> {
  const { ctx, box, stagingToken } = params;
  await ctx.locks
    .runExclusive([`path:${box.stagingBox}`], async () => {
      if (ctx.locks.reservations.hasConflictingReservation(box.stagingBox, stagingToken)) return;
      if (await isOwnedStagingBoxVerified(ctx.fs, box)) {
        await ctx.fs.removeRecursive(box.stagingBox).catch(() => {});
      }
    })
    .catch(() => {});
}

async function createEmptyStagingDirectory(fs: FilesystemPort, stagingDir: string): Promise<void> {
  if (fs.mkdirExclusive) {
    if (!(await fs.mkdirExclusive(stagingDir))) {
      throw new TryCoreError("ERR_TARGET_EXISTS", `clone staging directory already exists: ${stagingDir}`);
    }
    return;
  }
  await fs.mkdir(stagingDir);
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
  options?: { readonly signal?: AbortSignal; readonly holdReservation?: boolean },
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
  await ctx.fs.mkdir(ctx.triesRoot);
  const realTriesRoot = normalizePosix(await ctx.fs.realpath(ctx.triesRoot));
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
        if (ctx.fs.mkdirExclusive) {
          if (!(await ctx.fs.mkdirExclusive(target))) return null;
        } else {
          await ctx.fs.mkdir(target);
        }
        const createdInfo = await ctx.fs.lstatEntry(target);
        const identity = createdInfo ? normalizeNodeIdentity(createdInfo) : { deviceId: null, ino: null };
        if (options?.holdReservation !== true) return { identity };
        const token = `prepare:${canonicalTarget}:${nextPrepareHex()}`;
        const release = ctx.locks.reservations.tryReserve([target, canonicalTarget], token);
        if (release === null) {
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
}): Promise<void> {
  const { ctx, target, pathLocks, reservedIdentity, ownToken } = params;
  await ctx.locks
    .runExclusive(pathLocks, async () => {
      if (ctx.locks.reservations.hasConflictingReservation(target, ownToken)) return;
      if (await isOwnedEmptyDirectory(ctx.fs, target, reservedIdentity)) {
        await removeEmptyPlaceholderOnly(ctx.fs, target).catch(() => {});
      }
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
      const { name, target, pathLocks, reservedIdentity, reservationToken, releaseReservation } =
        await createUniqueDirectoryExclusive(ctx, desired, "clone target", {
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
          holdReservation: true,
        });
      const stagingToken = reservationToken ?? `prepare-stage:${target}:${nextPrepareHex()}`;
      let ownedBox: OwnedStagingBox | null = null;
      let releaseStagingResv: LockRelease | undefined;
      try {
        const allocated = await createOwnedStagingDirectory({ ctx, parentDir: dirnamePosix(target), stagingToken });
        ownedBox = allocated;
        releaseStagingResv = allocated.releaseStagingResv;
        await ctx.git.cloneRepository({
          remoteUrl: parsed.remoteUrl,
          targetDir: allocated.stagingRepoDir,
          ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
        const finalizeLocks = [...new Set([...pathLocks, `path:${allocated.stagingBox}`])].sort();
        await ctx.locks.runExclusive(finalizeLocks, async () => {
          if (
            ctx.locks.reservations.hasConflictingReservation(target, reservationToken) ||
            ctx.locks.reservations.hasConflictingReservation(allocated.stagingBox, stagingToken)
          ) {
            throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", `clone target became reserved: ${target}`);
          }
          if (!(await isOwnedEmptyDirectory(ctx.fs, target, reservedIdentity))) {
            throw new TryCoreError("ERR_SOURCE_REPLACED", `clone destination modified during clone: ${target}`);
          }
          const repoCur = await ctx.fs.lstatEntry(allocated.stagingRepoDir).catch(() => null);
          if (
            ownedBox === null ||
            !(await isOwnedStagingBoxVerified(ctx.fs, ownedBox)) ||
            repoCur === null ||
            repoCur.isSymlink ||
            !repoCur.isDirectory
          ) {
            throw new TryCoreError("ERR_SOURCE_REPLACED", `clone staging directory modified during clone: ${allocated.stagingBox}`);
          }
          await removeEmptyPlaceholderOnly(ctx.fs, target);
          await ctx.fs.rename(allocated.stagingRepoDir, target);
          if (await isOwnedStagingBoxVerified(ctx.fs, ownedBox)) {
            await ctx.fs.removeRecursive(ownedBox.stagingBox).catch(() => {});
          }
          ownedBox = null;
          await ctx.fs.touch(target, ctx.now());
        });
      } catch (error) {
        if (ownedBox !== null) {
          await cleanupOwnedStagingDirectory({ ctx, box: ownedBox, stagingToken });
        }
        await cleanupFailedReservedDirectory({
          ctx,
          target,
          pathLocks,
          reservedIdentity,
          ...(reservationToken !== undefined ? { ownToken: reservationToken } : {}),
        });
        throw error;
      } finally {
        releaseStagingResv?.();
        releaseReservation?.();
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
