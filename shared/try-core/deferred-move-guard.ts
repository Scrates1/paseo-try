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

async function resolveExpectedTargetCanonical(fs: FilesystemPort, expectedTargetPath: string): Promise<string | null> {
  const normExpected = normalizePosix(expectedTargetPath);
  const direct = await fs.realpath(normExpected).then(normalizePosix, () => null);
  if (direct !== null) return direct;
  const parentReal = await fs.realpath(dirnamePosix(normExpected)).then(normalizePosix, () => null);
  return parentReal !== null ? joinPosix(parentReal, basenamePosix(normExpected)) : null;
}

async function resolveSymlinkTargetWalkingFs(fs: FilesystemPort, aliasPath: string): Promise<string | null> {
  const st = await fs.lstatEntry(aliasPath).catch(() => null);
  if (st?.isSymlink !== true) return null;
  if (typeof fs.readlink !== "function") {
    return fs.realpath(aliasPath).then(normalizePosix, () => null);
  }
  const rawLink = await fs.readlink(aliasPath).catch(() => null);
  if (!rawLink) return null;
  const realParent = await fs.realpath(dirnamePosix(normalizePosix(aliasPath))).then(normalizePosix, () => null);
  if (realParent === null) return null;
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
    const node = await fs.lstatEntry(candidate).catch(() => undefined);
    if (node === undefined) return null;
    if (node === null) return queue.length === 0 ? candidate : null;
    if (node.isSymlink) {
      hops += 1;
      if (hops > MAX_ALIAS_WALK_HOPS) return null;
      const nextLink = await fs.readlink(candidate).catch(() => null);
      const nextStep = nextLink ? parseDialectSymlinkStep(resolved, nextLink) : null;
      if (nextStep === null) return null;
      resolved = nextStep.nextRoot;
      queue.unshift(...nextStep.segments);
      continue;
    }
    if (queue.length > 0 && !node.isDirectory) return null;
    resolved = candidate;
  }
  return resolved;
}

/** Resolves a symlink's target by walking filesystem segments without pre-folding `..` (`LA-05`). */
export async function resolveAliasSymlinkTarget(fs: FilesystemPort, aliasPath: string): Promise<string | null> {
  return resolveSymlinkTargetWalkingFs(fs, aliasPath);
}

/**
 * Verifies under move lock that `aliasPath` is currently a symlink whose
 * filesystem-walked target matches `expectedTargetPath` (`A-05` / `A-R4` / `LA-05`).
 */
export async function verifyAliasSymlinkPointsToTarget(
  fs: FilesystemPort,
  aliasPath: string,
  expectedTargetPath: string,
): Promise<boolean> {
  const [resolvedTarget, expectedCanon] = await Promise.all([
    resolveSymlinkTargetWalkingFs(fs, aliasPath),
    resolveExpectedTargetCanonical(fs, expectedTargetPath),
  ]);
  return resolvedTarget !== null && expectedCanon !== null && resolvedTarget === expectedCanon;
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

export async function unlinkAliasesAndNotifyUnderFence(params: {
  readonly fs: FilesystemPort;
  readonly fsMoveFence: AsyncLockRegistry;
  readonly aliasPaths: readonly string[];
  readonly expectedOldTargetPath?: string;
  readonly event: ManualMutationEvent;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
}): Promise<void> {
  await params.fsMoveFence.runExclusive([FS_MOVE_FENCE_KEY], async () => {
    const verifiedPaths: string[] = [];
    const verifiedAliases: VerifiedAliasTarget[] = [];
    const expectedNorm = params.expectedOldTargetPath ? normalizePosix(params.expectedOldTargetPath) : null;
    for (const aliasPath of params.aliasPaths) {
      if (
        expectedNorm !== null &&
        !(await verifyAliasSymlinkPointsToTarget(params.fs, aliasPath, expectedNorm))
      ) {
        continue;
      }
      try {
        await params.fs.unlink(aliasPath);
        verifiedPaths.push(aliasPath);
        if (expectedNorm !== null) verifiedAliases.push({ aliasPath, targetPath: expectedNorm });
      } catch (error) {
        void error;
      }
    }
    const nextEvent: ManualMutationEvent =
      expectedNorm === null
        ? params.event
        : {
            ...params.event,
            aliasPaths: verifiedPaths,
            verifiedAliases,
          };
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
  readonly detachHost: () => Promise<void>;
  readonly hooks?: ManualMutationCommitHooks;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
}): Promise<void> {
  const triesAliases = await captureMatchingTriesAliases(params.fs, params.triesRoot, params.targetPath);
  await params.detachHost();
  const normOldTarget = normalizePosix(params.targetPath);
  const renameEvent: ManualMutationEvent = {
    kind: "rename",
    sourcePath: params.targetPath,
    targetPath: params.newPath,
    ...(triesAliases.length > 0
      ? {
          aliasPaths: triesAliases,
          verifiedAliases: triesAliases.map((aliasPath) => ({ aliasPath, targetPath: normOldTarget })),
        }
      : {}),
  };
  try {
    await runAtomicManualMutation({
      fs: params.fs,
      sourcePath: params.targetPath,
      preSourceInfo: params.preSourceInfo,
      event: renameEvent,
      ...(params.hooks !== undefined ? { hooks: params.hooks } : {}),
      ...(params.onManualMutationCommitted !== undefined
        ? { onManualMutationCommitted: params.onManualMutationCommitted }
        : {}),
      skipNotifyOnSuccess: true,
      mutate: () =>
        moveDirectoryPort({
          fs: params.fs,
          git: params.git,
          layout: params.layout,
          from: params.targetPath,
          to: params.newPath,
        }),
    });
  } catch (error) {
    throw new TryCoreError("ERR_MOVE_FAILED", `rename failed: ${errorMessage(error)}`);
  }
  await unlinkAliasesAndNotifyUnderFence({
    fs: params.fs,
    fsMoveFence: params.fsMoveFence,
    aliasPaths: triesAliases,
    expectedOldTargetPath: params.targetPath,
    event: renameEvent,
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
  const triesAliases = await captureMatchingTriesAliases(params.fs, params.triesRoot, params.location);
  await params.detachHost();
  const normLoc = normalizePosix(params.location);
  const baseEvent: ManualMutationEvent = {
    kind: params.mode,
    sourcePath: params.location,
    ...(triesAliases.length > 0
      ? {
          aliasPaths: triesAliases,
          verifiedAliases: triesAliases.map((aliasPath) => ({ aliasPath, targetPath: normLoc })),
        }
      : {}),
  };
  if (params.hooks?.beforeManualMutationCommit) {
    await params.hooks.beforeManualMutationCommit({
      event: baseEvent,
      preSourceIdentity: normalizeNodeIdentity(params.preSourceInfo),
      preSourceIsSymlink: params.preSourceInfo.isSymlink,
      committedOnDisk: true,
    });
  }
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
        expectedOldTargetPath: params.location,
        event: baseEvent,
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
    expectedOldTargetPath: params.location,
    event: trashedTo !== undefined ? { ...baseEvent, targetPath: trashedTo } : baseEvent,
    ...(params.onManualMutationCommitted !== undefined
      ? { onManualMutationCommitted: params.onManualMutationCommitted }
      : {}),
  });
  return params.mode === "trash" ? { outcome: "trashed", ...(trashedTo !== undefined ? { trashedTo } : {}) } : { outcome: "deleted" };
}
