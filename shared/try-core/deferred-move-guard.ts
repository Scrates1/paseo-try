/**
 * Pure zero-dependency synchronous move precondition guards (`A-06`) and
 * dialect-aware symlink target verification (`A-05` / `A-R4`).
 */

import {
  AsyncLockRegistry,
  FS_MOVE_FENCE_KEY,
  TryCoreError,
  errorMessage,
} from "./guards.ts";
import { matchesStrictIdentity, normalizeNodeIdentity } from "./deferred-graduate.ts";
import type {
  ManualMutationCommitHooks,
  ManualMutationEvent,
  NodeIdentity,
  VerifiedAliasTarget,
} from "./deferred-graduate.ts";
import {
  basenamePosix,
  dirnamePosix,
  joinDialectWalkSegment,
  joinPosix,
  normalizePosix,
  parseDialectSymlinkStep,
} from "./posix-path.ts";
import {
  moveDirectoryPort,
  notifyManualMutationSafe,
  runAtomicManualMutation,
} from "./deferred-move.ts";
import type {
  FilesystemPort,
  GitLayoutInspection,
  GitPort,
  LstatInfo,
  RawDirEntry,
} from "./types.ts";

export interface DestinationParentWitness {
  readonly parentPath: string;
  readonly expectedParentIdentity: NodeIdentity;
  readonly expectedParentRealpath: string;
}

/**
 * Captures the pre-validated destination parent directory's `(deviceId, ino)`
 * and canonical `realpath` before persistence / move handoff (`A-06`).
 */
export async function captureDestinationParentWitness(
  fs: FilesystemPort,
  destinationPath: string,
): Promise<DestinationParentWitness> {
  const parentPath = dirnamePosix(normalizePosix(destinationPath));
  const parentInfo = await fs.lstatEntry(parentPath);
  if (parentInfo === null) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `destination parent does not exist: ${parentPath}`);
  }
  if (parentInfo.isSymlink) {
    throw new TryCoreError("ERR_SYMLINK_MUTATION_FORBIDDEN", `destination parent is a symlink: ${parentPath}`);
  }
  if (!parentInfo.isDirectory) {
    throw new TryCoreError("ERR_NOT_A_DIRECTORY", `destination parent is not a directory: ${parentPath}`);
  }
  const expectedParentRealpath = normalizePosix(await fs.realpath(parentPath));
  return {
    parentPath,
    expectedParentIdentity: normalizeNodeIdentity(parentInfo),
    expectedParentRealpath,
  };
}

/**
 * Synchronously captures the destination parent's `(deviceId, ino)` and canonical
 * `realpathSync` inside held path locks with zero async await gaps (`R2-01`).
 */
export function captureDestinationParentWitnessSync(
  fs: FilesystemPort,
  destinationPath: string,
): DestinationParentWitness {
  assertSyncFsAvailable(fs);
  const parentPath = dirnamePosix(normalizePosix(destinationPath));
  const parentInfo = fs.lstatEntrySync(parentPath);
  if (parentInfo === null) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `destination parent does not exist: ${parentPath}`);
  }
  if (parentInfo.isSymlink) {
    throw new TryCoreError("ERR_SYMLINK_MUTATION_FORBIDDEN", `destination parent is a symlink: ${parentPath}`);
  }
  if (!parentInfo.isDirectory) {
    throw new TryCoreError("ERR_NOT_A_DIRECTORY", `destination parent is not a directory: ${parentPath}`);
  }
  let expectedParentRealpath: string;
  try {
    expectedParentRealpath = normalizePosix(fs.realpathSync(parentPath));
  } catch {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `destination parent realpathSync failed: ${parentPath}`);
  }
  return {
    parentPath,
    expectedParentIdentity: normalizeNodeIdentity(parentInfo),
    expectedParentRealpath,
  };
}

export interface LockedMoveEntryWitness {
  readonly srcParentWitness: DestinationParentWitness;
  readonly dstParentWitness: DestinationParentWitness;
  readonly canonicalDst: string;
  readonly pinnedSourceIdentity: NodeIdentity;
}

/**
 * Synchronously captures source & destination parent witnesses, pins the exact
 * source `(deviceId, ino)`, verifies canonical paths are inside held `lockKeys`,
 * and verifies destination non-existence immediately at lock entry (`F-01` / `F-02`).
 */
export function captureLockedMoveEntryWitnessSync(params: {
  readonly fs: FilesystemPort;
  readonly locks: AsyncLockRegistry;
  readonly lockKeys: readonly string[];
  readonly expectedSourceLocation: string;
  readonly expectedTargetLocation: string;
  readonly targetBasename: string;
  readonly fallbackSourceInfo: LstatInfo;
  readonly expectedIdentity?: NodeIdentity;
  readonly reservationToken?: string;
  readonly label: string;
}): LockedMoveEntryWitness {
  const { fs, locks, lockKeys, expectedSourceLocation, expectedTargetLocation, targetBasename, label } = params;
  const resv = locks.reservations;
  resv.assertNotReservedByOther(expectedSourceLocation, "ERR_CONCURRENT_HOST_CHANGE", `${label} source`, params.reservationToken);
  resv.assertNotReservedByOther(expectedTargetLocation, "ERR_CONCURRENT_HOST_CHANGE", `${label} target`, params.reservationToken);
  const srcParentWitness = captureDestinationParentWitnessSync(fs, expectedSourceLocation);
  const dstParentWitness = captureDestinationParentWitnessSync(fs, expectedTargetLocation);
  if (joinPosix(srcParentWitness.expectedParentRealpath, basenamePosix(expectedSourceLocation)) !== expectedSourceLocation) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `${label} source parent shifted before lock: ${expectedSourceLocation}`);
  }
  const canonicalDst = joinPosix(dstParentWitness.expectedParentRealpath, targetBasename);
  if (canonicalDst !== expectedTargetLocation || !lockKeys.includes(`path:${canonicalDst}`)) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `${label} destination parent shifted before lock: ${canonicalDst}`);
  }
  let liveId = normalizeNodeIdentity(params.fallbackSourceInfo);
  if (typeof fs.lstatEntrySync === "function") {
    const initialSrc = fs.lstatEntrySync(expectedSourceLocation);
    if (initialSrc === null) throw new TryCoreError("ERR_NOT_FOUND", `${label} source vanished before lock: ${expectedSourceLocation}`);
    if (initialSrc.isSymlink) throw new TryCoreError("ERR_SYMLINK_MUTATION_FORBIDDEN", `${label} source is a symlink: ${expectedSourceLocation}`);
    if (!initialSrc.isDirectory) throw new TryCoreError("ERR_NOT_A_DIRECTORY", `${label} source is not a directory: ${expectedSourceLocation}`);
    liveId = normalizeNodeIdentity(initialSrc);
    if (fs.lstatEntrySync(canonicalDst) !== null) {
      throw new TryCoreError("ERR_TARGET_EXISTS", `${label} target already exists: ${canonicalDst}`);
    }
  }
  if (params.expectedIdentity !== undefined && !matchesStrictIdentity(params.expectedIdentity, liveId)) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `${label} refused: source identity changed (${expectedSourceLocation})`);
  }
  const pinnedSourceIdentity = params.expectedIdentity ?? liveId;
  resv.assertNotReservedByOther(canonicalDst, "ERR_CONCURRENT_HOST_CHANGE", `${label} target`, params.reservationToken);
  return { srcParentWitness, dstParentWitness, canonicalDst, pinnedSourceIdentity };
}

function assertSyncFsAvailable(
  fs: FilesystemPort,
): asserts fs is FilesystemPort & {
  lstatEntrySync: NonNullable<FilesystemPort["lstatEntrySync"]>;
  realpathSync: NonNullable<FilesystemPort["realpathSync"]>;
} {
  if (typeof fs.lstatEntrySync !== "function" || typeof fs.realpathSync !== "function") {
    throw new TryCoreError(
      "ERR_OBSERVATION_INCOMPLETE",
      "synchronous lstatEntrySync/realpathSync required for final move verification",
    );
  }
}

/**
 * Final non-yielding synchronous verification immediately before `rename` /
 * `moveWorktree` across forward move, reverse rollback, and startup R2 (`A-06`).
 */
export function assertFinalMovePreconditionsSync(params: {
  readonly fs: FilesystemPort;
  readonly fromPath: string;
  readonly toPath: string;
  readonly expectedFromIdentity: NodeIdentity;
  readonly dstParentWitness: DestinationParentWitness;
}): void {
  const { fs, fromPath, toPath, expectedFromIdentity, dstParentWitness } = params;
  assertSyncFsAvailable(fs);

  const src = fs.lstatEntrySync(fromPath);
  if (src === null) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `move source vanished before move: ${fromPath}`);
  }
  if (src.isSymlink) {
    throw new TryCoreError("ERR_SYMLINK_MUTATION_FORBIDDEN", `move source became a symlink before move: ${fromPath}`);
  }
  if (!src.isDirectory || !matchesStrictIdentity(expectedFromIdentity, normalizeNodeIdentity(src))) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `move source identity changed before move: ${fromPath}`);
  }

  if (fs.lstatEntrySync(toPath) !== null) {
    throw new TryCoreError("ERR_TARGET_EXISTS", `move destination appeared before move: ${toPath}`);
  }

  const dstParentPath = dirnamePosix(normalizePosix(toPath));
  const dstParent = fs.lstatEntrySync(dstParentPath);
  if (dstParent === null) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `destination parent missing before move: ${dstParentPath}`);
  }
  if (dstParent.isSymlink) {
    throw new TryCoreError("ERR_SYMLINK_MUTATION_FORBIDDEN", `destination parent became a symlink: ${dstParentPath}`);
  }
  if (!dstParent.isDirectory) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `destination parent is not a directory before move: ${dstParentPath}`);
  }
  if (src.deviceId === null || dstParent.deviceId === null || src.deviceId !== dstParent.deviceId) {
    throw new TryCoreError(
      "ERR_CROSS_DEVICE_UNSUPPORTED",
      `cross-device move detected before move: ${String(src.deviceId)} !== ${String(dstParent.deviceId)}`,
    );
  }
  if (!matchesStrictIdentity(dstParentWitness.expectedParentIdentity, normalizeNodeIdentity(dstParent))) {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `destination parent identity changed before move: ${dstParentPath}`);
  }

  let actualParentRealpath: string;
  try {
    actualParentRealpath = normalizePosix(fs.realpathSync(dstParentPath));
  } catch {
    throw new TryCoreError("ERR_SOURCE_REPLACED", `destination parent realpathSync failed: ${dstParentPath}`);
  }
  if (actualParentRealpath !== dstParentWitness.expectedParentRealpath) {
    throw new TryCoreError(
      "ERR_SOURCE_REPLACED",
      `destination parent realpath changed before move: ${actualParentRealpath}`,
    );
  }
}

const MAX_ALIAS_WALK_HOPS = 40;

async function resolveSymlinkTargetWalkingParentSegments(
  fs: FilesystemPort,
  aliasPath: string,
  checks?: Array<() => boolean>,
): Promise<string | null> {
  const st = await fs.lstatEntry(aliasPath).catch(() => null);
  if (st?.isSymlink !== true) return null;
  if (typeof fs.readlink !== "function") {
    return fs.realpath(aliasPath).then(normalizePosix, () => null);
  }
  const rawLink = await fs.readlink(aliasPath).catch(() => null);
  if (!rawLink) return null;
  const realParent = await fs.realpath(dirnamePosix(normalizePosix(aliasPath))).then(normalizePosix, () => null);
  if (realParent === null) return null;
  checks?.push(() => normalizePosix(fs.realpathSync!(dirnamePosix(normalizePosix(aliasPath)))) === realParent);
  checks?.push(() => fs.readlinkSync?.(aliasPath) === rawLink);
  const step0 = parseDialectSymlinkStep(realParent, rawLink);
  if (step0 === null) return null;
  let resolved = step0.nextRoot;
  const queue = [...step0.segments];
  let hops = 1;
  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === "..") {
      resolved = dirnamePosix(resolved);
      continue;
    }
    const candidate = joinDialectWalkSegment(resolved, seg);
    if (queue.length === 0) {
      return candidate;
    }
    const node = await fs.lstatEntry(candidate).catch(() => undefined);
    if (node === undefined || node === null) return null;
    if (node.isSymlink) {
      hops += 1;
      if (hops > MAX_ALIAS_WALK_HOPS) return null;
      const nextLink = await fs.readlink(candidate).catch(() => null);
      checks?.push(() => fs.readlinkSync?.(candidate) === nextLink);
      const nextStep = nextLink ? parseDialectSymlinkStep(resolved, nextLink) : null;
      if (nextStep === null) return null;
      resolved = nextStep.nextRoot;
      queue.unshift(...nextStep.segments);
      continue;
    }
    if (!node.isDirectory) return null;
    checks?.push(() => {
      const current = fs.lstatEntrySync?.(candidate);
      return current?.isDirectory === true && !current.isSymlink;
    });
    resolved = candidate;
  }
  return resolved;
}

/** Resolves a symlink's target by walking parent directory symlinks without pre-folding `..` (`LA-05` / `R2-04`). */
export async function resolveAliasSymlinkTarget(fs: FilesystemPort, aliasPath: string): Promise<string | null> {
  const leafCandidate = await resolveSymlinkTargetWalkingParentSegments(fs, aliasPath);
  if (leafCandidate === null) return null;
  const realLeaf = await fs.realpath(leafCandidate).then(normalizePosix, () => null);
  return realLeaf ?? leafCandidate;
}

/**
 * Verifies under move lock that `aliasPath` is currently a symlink whose
 * parent-walked target equals the immutable `pinnedExpectedRealpath` without
 * re-resolving `realpath(pinnedExpectedRealpath)` (`A-05` / `LA-05` / `R2-04`).
 */
export async function verifyAliasSymlinkPointsToTarget(
  fs: FilesystemPort,
  aliasPath: string,
  pinnedExpectedRealpath: string,
): Promise<boolean> {
  const pinned = normalizePosix(pinnedExpectedRealpath);
  const walked = await resolveSymlinkTargetWalkingParentSegments(fs, aliasPath);
  return walked !== null && walked === pinned;
}

export async function captureMatchingTriesAliases(
  fs: FilesystemPort,
  triesRoot: string,
  realTarget: string,
): Promise<string[]> {
  if (!(await fs.lexists(triesRoot))) return [];
  let entries: readonly RawDirEntry[];
  try {
    entries = await fs.listEntries(triesRoot);
  } catch (error) {
    void error;
    return [];
  }
  const targetNorm = normalizePosix(realTarget);
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isSymlink && entry.realPath !== null && normalizePosix(entry.realPath) === targetNorm) {
      out.push(normalizePosix(entry.entryPath));
    }
  }
  return out;
}

function isOldTargetNowOccupiedSync(fs: FilesystemPort, target: string | null): boolean {
  try {
    return target === null || fs.lstatEntrySync?.(target) !== null;
  } catch {
    // Optional cleanup cannot veto an already committed move.
    return true;
  }
}

export async function unlinkAliasesAndNotifyUnderFence(params: {
  readonly fs: FilesystemPort;
  readonly fsMoveFence: AsyncLockRegistry;
  readonly aliasPaths: readonly string[];
  readonly expectedOldTargetPath?: string;
  readonly event: ManualMutationEvent;
  readonly suppressionId?: string;
  readonly hooks?: ManualMutationCommitHooks;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
}): Promise<void> {
  await params.fsMoveFence.runExclusive([FS_MOVE_FENCE_KEY], async () => {
    const verifiedPaths: string[] = [];
    const verifiedAliases: VerifiedAliasTarget[] = [];
    const pinnedOldTarget = params.expectedOldTargetPath ? normalizePosix(params.expectedOldTargetPath) : null;
    const fs = params.fs;
    let oldTargetOccupied = isOldTargetNowOccupiedSync(fs, pinnedOldTarget);
    if (pinnedOldTarget && !oldTargetOccupied && fs.unlinkSync && fs.readlink && fs.realpathSync && fs.readlinkSync) {
      for (const aliasPath of params.aliasPaths) {
        try {
          const checks: Array<() => boolean> = [];
          const resolved = await resolveSymlinkTargetWalkingParentSegments(fs, aliasPath, checks);
          if (isOldTargetNowOccupiedSync(fs, pinnedOldTarget)) {
            oldTargetOccupied = true;
            break;
          }
          // Revalidate every component of the async walk, including relative
          // parents and raw symlink contents, without yielding before unlink.
          if (resolved !== pinnedOldTarget || !checks.every(check => check())) continue;
          if (isOldTargetNowOccupiedSync(fs, pinnedOldTarget)) {
            oldTargetOccupied = true;
            break;
          }
          fs.unlinkSync(aliasPath);
          verifiedPaths.push(aliasPath);
          verifiedAliases.push({ aliasPath, targetPath: pinnedOldTarget });
        } catch (error) {
          void error;
        }
      }
    }
    const nextEvent: ManualMutationEvent =
      pinnedOldTarget === null
        ? params.event
        : {
            ...params.event,
            aliasPaths: verifiedPaths,
            verifiedAliases,
            ...(oldTargetOccupied ? { oldTargetOccupied: true } : {}),
          };
    if (params.suppressionId !== undefined) {
      await params.hooks?.confirmManualMutationCommit?.(params.suppressionId, nextEvent).catch(() => {});
    }
    notifyManualMutationSafe(params.onManualMutationCommitted, nextEvent);
  });
}

export function buildManualCommitHooks(
  deps: ManualMutationCommitHooks,
): ManualMutationCommitHooks | undefined {
  if (!deps.beforeManualMutationCommit && !deps.confirmManualMutationCommit && !deps.rollbackManualMutationCommit) {
    return undefined;
  }
  return {
    ...(deps.beforeManualMutationCommit !== undefined ? { beforeManualMutationCommit: deps.beforeManualMutationCommit } : {}),
    ...(deps.confirmManualMutationCommit !== undefined ? { confirmManualMutationCommit: deps.confirmManualMutationCommit } : {}),
    ...(deps.rollbackManualMutationCommit !== undefined ? { rollbackManualMutationCommit: deps.rollbackManualMutationCommit } : {}),
  };
}

export async function executeUnlinkAliasInFence(params: {
  readonly fs: FilesystemPort;
  readonly fsMoveFence: AsyncLockRegistry;
  readonly locateAgain: () => Promise<{ readonly location: string; readonly entryPath: string; readonly info: LstatInfo }>;
  readonly hooks?: ManualMutationCommitHooks;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
}): Promise<void> {
  await params.fsMoveFence.runExclusive([FS_MOVE_FENCE_KEY], async () => {
    const again = await params.locateAgain();
    const resolvedTarget = await resolveAliasSymlinkTarget(params.fs, again.location);
    const unlinkEvent: ManualMutationEvent = {
      kind: "unlinked",
      sourcePath: again.location,
      entryPath: again.entryPath,
      ...(resolvedTarget !== null
        ? {
            targetPath: resolvedTarget,
            verifiedAliases: [{ aliasPath: again.location, targetPath: resolvedTarget }],
          }
        : {}),
    };
    await runAtomicManualMutation({
      fs: params.fs,
      sourcePath: again.location,
      preSourceInfo: again.info,
      event: unlinkEvent,
      ...(params.hooks !== undefined ? { hooks: params.hooks } : {}),
      ...(params.onManualMutationCommitted !== undefined
        ? { onManualMutationCommitted: params.onManualMutationCommitted }
        : {}),
      mutate: () => params.fs.unlink(again.location),
    });
  });
}

export async function executeManualRename(params: {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly fsMoveFence: AsyncLockRegistry;
  readonly triesRoot: string;
  readonly layout: GitLayoutInspection;
  readonly targetPath: string;
  readonly newPath: string;
  readonly preSourceInfo: LstatInfo;
  readonly pinnedSourceIdentity?: NodeIdentity;
  readonly dstParentWitness: DestinationParentWitness;
  readonly detachHost: () => Promise<void>;
  readonly hooks?: ManualMutationCommitHooks;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
}): Promise<void> {
  const pinnedOldTargetRealpath = normalizePosix(await params.fs.realpath(params.targetPath));
  const triesAliases = await captureMatchingTriesAliases(params.fs, params.triesRoot, pinnedOldTargetRealpath);
  await params.detachHost();
  const preSourceIdentity = params.pinnedSourceIdentity ?? normalizeNodeIdentity(params.preSourceInfo);
  const renameEvent: ManualMutationEvent = {
    kind: "rename",
    sourcePath: pinnedOldTargetRealpath,
    targetPath: params.newPath,
    verifiedAliases: [],
  };
  let suppressionId: string | undefined;
  try {
    const outcome = await runAtomicManualMutation({
      fs: params.fs,
      sourcePath: params.targetPath,
      preSourceInfo: params.preSourceInfo,
      preSourceIdentity,
      event: renameEvent,
      ...(params.hooks !== undefined ? { hooks: params.hooks } : {}),
      ...(params.onManualMutationCommitted !== undefined
        ? { onManualMutationCommitted: params.onManualMutationCommitted }
        : {}),
      skipNotifyOnSuccess: true,
      skipConfirmOnSuccess: true,
      precheckSync: () => {
        assertFinalMovePreconditionsSync({
          fs: params.fs,
          fromPath: params.targetPath,
          toPath: params.newPath,
          expectedFromIdentity: preSourceIdentity,
          dstParentWitness: params.dstParentWitness,
        });
      },
      mutate: () =>
        moveDirectoryPort({
          fs: params.fs,
          git: params.git,
          layout: params.layout,
          from: params.targetPath,
          to: params.newPath,
        }),
    });
    suppressionId = outcome.suppressionId;
  } catch (error) {
    if (error instanceof TryCoreError && error.code !== "ERR_MOVE_FAILED") throw error;
    throw new TryCoreError("ERR_MOVE_FAILED", `rename failed: ${errorMessage(error)}`);
  }
  await unlinkAliasesAndNotifyUnderFence({
    fs: params.fs,
    fsMoveFence: params.fsMoveFence,
    aliasPaths: triesAliases,
    expectedOldTargetPath: pinnedOldTargetRealpath,
    event: renameEvent,
    ...(suppressionId !== undefined ? { suppressionId } : {}),
    ...(params.hooks !== undefined ? { hooks: params.hooks } : {}),
    ...(params.onManualMutationCommitted !== undefined
      ? { onManualMutationCommitted: params.onManualMutationCommitted }
      : {}),
  });
}

export async function executeManualTrashOrDelete(params: {
  readonly fs: FilesystemPort;
  readonly fsMoveFence: AsyncLockRegistry;
  readonly triesRoot: string;
  readonly trashRoot: string;
  readonly location: string;
  readonly mode: "trash" | "hard_delete";
  readonly preSourceInfo: LstatInfo;
  readonly detachHost: () => Promise<void>;
  readonly hooks?: ManualMutationCommitHooks;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
}): Promise<{ outcome: "trashed" | "deleted"; trashedTo?: string }> {
  const pinnedOldTargetRealpath = normalizePosix(await params.fs.realpath(params.location));
  const triesAliases = await captureMatchingTriesAliases(params.fs, params.triesRoot, pinnedOldTargetRealpath);
  await params.detachHost();
  const baseEvent: ManualMutationEvent = {
    kind: params.mode,
    sourcePath: pinnedOldTargetRealpath,
    verifiedAliases: [],
  };
  const suppressionId = params.hooks?.beforeManualMutationCommit
    ? await params.hooks.beforeManualMutationCommit({
        event: baseEvent,
        preSourceIdentity: normalizeNodeIdentity(params.preSourceInfo),
        preSourceIsSymlink: params.preSourceInfo.isSymlink,
        committedOnDisk: true,
      })
    : undefined;
  let trashedTo: string | undefined;
  try {
    if (params.mode === "trash") {
      trashedTo = (await params.fs.moveToTrash(params.location, params.trashRoot)).trashedTo;
    } else {
      await params.fs.removeRecursive(params.location);
    }
  } catch (error) {
    const afterInfo = await params.fs.lstatEntry(params.location).catch(() => undefined);
    if (afterInfo === null) {
      await unlinkAliasesAndNotifyUnderFence({
        fs: params.fs,
        fsMoveFence: params.fsMoveFence,
        aliasPaths: triesAliases,
        expectedOldTargetPath: pinnedOldTargetRealpath,
        event: baseEvent,
        ...(suppressionId !== undefined ? { suppressionId } : {}),
        ...(params.hooks !== undefined ? { hooks: params.hooks } : {}),
        ...(params.onManualMutationCommitted !== undefined
          ? { onManualMutationCommitted: params.onManualMutationCommitted }
          : {}),
      });
    } else {
      notifyManualMutationSafe(params.onManualMutationCommitted, { ...baseEvent, incompleteCleanup: true });
    }
    throw error;
  }
  await unlinkAliasesAndNotifyUnderFence({
    fs: params.fs,
    fsMoveFence: params.fsMoveFence,
    aliasPaths: triesAliases,
    expectedOldTargetPath: pinnedOldTargetRealpath,
    event: trashedTo !== undefined ? { ...baseEvent, targetPath: trashedTo } : baseEvent,
    ...(suppressionId !== undefined ? { suppressionId } : {}),
    ...(params.hooks !== undefined ? { hooks: params.hooks } : {}),
    ...(params.onManualMutationCommitted !== undefined
      ? { onManualMutationCommitted: params.onManualMutationCommitted }
      : {}),
  });
  return params.mode === "trash" ? { outcome: "trashed", ...(trashedTo !== undefined ? { trashedTo } : {}) } : { outcome: "deleted" };
}
