/**
 * Pure zero-dependency move execution, physical-witness manual suppression,
 * in-fence scheduled commit/rollback, and post-fence finalization helpers.
 */

import {
  AsyncLockRegistry,
  FS_MOVE_FENCE_KEY,
  TryCoreError,
  assertLeafNotSymlink,
  errorMessage,
  isTryCoreError,
} from "./guards.ts";
import {
  assertFinalMovePreconditionsSync,
  buildManualCommitHooks,
  captureMatchingTriesAliases,
  executeManualRename,
  executeManualTrashOrDelete,
  executeUnlinkAliasInFence,
  unlinkAliasesAndNotifyUnderFence,
  type DestinationParentWitness,
} from "./deferred-move-guard.ts";
import { isMatchingDirectory } from "./deferred-reconcile.ts";
import { matchesStrictIdentity, normalizeNodeIdentity } from "./deferred-graduate.ts";
import type {
  GraduateFsMoveOutcome,
  GraduateInput,
  GraduatedAliasEvent,
  ManualMutationCommitHooks,
  ManualMutationEvent,
  NodeIdentity,
} from "./deferred-graduate.ts";
import type {
  FilesystemPort,
  GitLayoutInspection,
  GitPort,
  GraduateResult,
  LstatInfo,
  WorkspaceHostPort,
} from "./types.ts";

export {
  buildManualCommitHooks,
  captureMatchingTriesAliases,
  executeManualRename,
  executeManualTrashOrDelete,
  executeUnlinkAliasInFence,
  unlinkAliasesAndNotifyUnderFence,
};

export function swallowAsyncOutcome(out: unknown): void {
  if (out === null || (typeof out !== "object" && typeof out !== "function")) return;
  const thenFn = (out as { readonly then?: unknown }).then;
  if (typeof thenFn !== "function") return;
  try {
    (thenFn as (onFulfilled: undefined, onRejected: (err: unknown) => void) => unknown).call(
      out,
      undefined,
      (err: unknown) => {
        void err;
      },
    );
  } catch (error) {
    void error;
  }
}

export function notifyManualMutationSafe(
  callback: ((event: ManualMutationEvent) => void | PromiseLike<void>) | undefined,
  event: ManualMutationEvent,
): void {
  if (callback === undefined) return;
  try {
    swallowAsyncOutcome(callback(event));
  } catch (error) {
    void error;
  }
}

export async function moveDirectoryPort(params: {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly layout: GitLayoutInspection;
  readonly from: string;
  readonly to: string;
}): Promise<"rename" | "git_worktree_move"> {
  if (params.layout.kind === "linked_worktree" && params.layout.mainRepoRoot !== null) {
    await params.git.moveWorktree({
      mainRepoRoot: params.layout.mainRepoRoot,
      oldWorktreeDir: params.from,
      newWorktreeDir: params.to,
    });
    return "git_worktree_move";
  }
  await params.fs.rename(params.from, params.to);
  return "rename";
}

export async function reconcileManualMutationFailure(params: {
  readonly fs: FilesystemPort;
  readonly sourcePath: string;
  readonly preSourceIdentity: NodeIdentity;
  readonly preSourceIsSymlink: boolean;
  readonly suppressionId: string | undefined;
  readonly event: ManualMutationEvent;
  readonly hooks?: ManualMutationCommitHooks;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
}): Promise<void> {
  if (params.suppressionId === undefined) return;
  const curInfo = await params.fs.lstatEntry(params.sourcePath).catch(() => undefined);
  if (curInfo === undefined) return;
  const untouched =
    curInfo !== null &&
    curInfo.isSymlink === params.preSourceIsSymlink &&
    matchesStrictIdentity(params.preSourceIdentity, normalizeNodeIdentity(curInfo));
  if (untouched) {
    await params.hooks?.rollbackManualMutationCommit?.(params.suppressionId).catch(() => {});
    return;
  }
  await params.hooks?.confirmManualMutationCommit?.(params.suppressionId).catch(() => {});
  notifyManualMutationSafe(params.onManualMutationCommitted, params.event);
}

export async function runAtomicManualMutation<T>(params: {
  readonly fs: FilesystemPort;
  readonly sourcePath: string;
  readonly preSourceInfo: LstatInfo;
  readonly preSourceIdentity?: NodeIdentity;
  readonly event: ManualMutationEvent;
  readonly committedOnDisk?: boolean;
  readonly hooks?: ManualMutationCommitHooks;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
  readonly skipNotifyOnSuccess?: boolean;
  readonly skipConfirmOnSuccess?: boolean;
  readonly precheckSync?: () => void;
  readonly mutate: () => Promise<T>;
}): Promise<{ readonly result: T; readonly suppressionId: string | undefined }> {
  const preSourceIdentity = params.preSourceIdentity ?? normalizeNodeIdentity(params.preSourceInfo);
  const preSourceIsSymlink = params.preSourceInfo.isSymlink;
  const suppressionId = params.hooks?.beforeManualMutationCommit
    ? await params.hooks.beforeManualMutationCommit({
        event: params.event,
        preSourceIdentity,
        preSourceIsSymlink,
        committedOnDisk: params.committedOnDisk === true,
      })
    : undefined;
  if (params.precheckSync !== undefined) {
    try {
      params.precheckSync();
    } catch (precheckError) {
      if (suppressionId !== undefined) {
        await params.hooks?.rollbackManualMutationCommit?.(suppressionId).catch(() => {});
      }
      throw precheckError;
    }
  }
  try {
    const result = await params.mutate();
    if (suppressionId !== undefined && params.skipConfirmOnSuccess !== true) {
      await params.hooks?.confirmManualMutationCommit?.(suppressionId).catch(() => {});
    }
    if (params.skipNotifyOnSuccess !== true) {
      notifyManualMutationSafe(params.onManualMutationCommitted, params.event);
    }
    return { result, suppressionId };
  } catch (error) {
    await reconcileManualMutationFailure({
      fs: params.fs,
      sourcePath: params.sourcePath,
      preSourceIdentity,
      preSourceIsSymlink,
      suppressionId,
      event: params.event,
      ...(params.hooks !== undefined ? { hooks: params.hooks } : {}),
      ...(params.onManualMutationCommitted !== undefined
        ? { onManualMutationCommitted: params.onManualMutationCommitted }
        : {}),
    });
    throw error;
  }
}

function createSymlinkSyncOrWarn(
  fs: FilesystemPort,
  targetPath: string,
  sourcePath: string,
): { readonly symlinkPath: string | null; readonly symlinkWarning: string | null } {
  try {
    if (typeof fs.symlinkSync !== "function") {
      throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "symlinkSync unavailable");
    }
    fs.symlinkSync(targetPath, sourcePath);
    return { symlinkPath: sourcePath, symlinkWarning: null };
  } catch (error) {
    return { symlinkPath: null, symlinkWarning: `symlink ${sourcePath} -> ${targetPath} failed: ${errorMessage(error)}` };
  }
}

async function createManualSymlinkOrWarn(
  fs: FilesystemPort,
  targetPath: string,
  sourcePath: string,
): Promise<{ readonly symlinkPath: string | null; readonly symlinkWarning: string | null }> {
  try {
    await fs.symlink(targetPath, sourcePath);
    return { symlinkPath: sourcePath, symlinkWarning: null };
  } catch (error) {
    return { symlinkPath: null, symlinkWarning: `symlink ${sourcePath} -> ${targetPath} failed: ${errorMessage(error)}` };
  }
}

async function executeReverseRollbackInFence(params: {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly layout: GitLayoutInspection;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly expectedIdentity: NodeIdentity;
  readonly srcParentWitness: DestinationParentWitness;
  readonly input: GraduateInput;
}): Promise<void> {
  await params.input.onBeginMoveRollback?.();
  if (params.layout.kind === "linked_worktree") {
    await params.git.repairWorktree?.({ worktreeDir: params.targetPath, mainRepoRoot: params.layout.mainRepoRoot });
  }
  assertFinalMovePreconditionsSync({
    fs: params.fs,
    fromPath: params.targetPath,
    toPath: params.sourcePath,
    expectedFromIdentity: params.expectedIdentity,
    dstParentWitness: params.srcParentWitness,
  });
  try {
    await moveDirectoryPort({
      fs: params.fs,
      git: params.git,
      layout: params.layout,
      from: params.targetPath,
      to: params.sourcePath,
    });
  } catch (revErr) {
    const tgtRoll = await params.fs.lstatEntry(params.targetPath).catch(() => undefined);
    const srcRoll = await params.fs.lstatEntry(params.sourcePath).catch(() => undefined);
    if (!(tgtRoll === null && srcRoll !== undefined && isMatchingDirectory(srcRoll, params.expectedIdentity))) {
      throw revErr;
    }
  }
  if (params.layout.kind === "linked_worktree") {
    await params.git.repairWorktree?.({ worktreeDir: params.sourcePath, mainRepoRoot: params.layout.mainRepoRoot });
  }
}

async function runScheduledMoveInFence(params: {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly leaveSymlink: boolean;
  readonly layout: GitLayoutInspection;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly shouldRecover: boolean;
  readonly latestInfo: LstatInfo;
  readonly expectedIdentity: NodeIdentity;
  readonly srcParentWitness: DestinationParentWitness;
  readonly dstParentWitness: DestinationParentWitness;
  readonly input: GraduateInput;
  readonly onGraduatedAlias?: (alias: GraduatedAliasEvent) => void;
}): Promise<GraduateFsMoveOutcome> {
  params.input.beforeFsMoveCommit?.();
  try {
    await params.input.onPhaseChange?.("moving", params.targetPath);
    params.input.assertMoveStillFreshSync?.({ postMove: false });
    assertFinalMovePreconditionsSync({
      fs: params.fs,
      fromPath: params.sourcePath,
      toPath: params.targetPath,
      expectedFromIdentity: params.expectedIdentity,
      dstParentWitness: params.dstParentWitness,
    });
  } catch (err) {
    await params.input.onInFenceMoveAbortOrFail?.(err, { rollbackToArmedInProgress: false });
    throw err;
  }

  let movedVia: GraduateResult["movedVia"];
  try {
    movedVia = await moveDirectoryPort({
      fs: params.fs,
      git: params.git,
      layout: params.layout,
      from: params.sourcePath,
      to: params.targetPath,
    });
  } catch (moveError) {
    const witnessed = await handleScheduledMoveError({
      fs: params.fs,
      git: params.git,
      layout: params.layout,
      sourcePath: params.sourcePath,
      targetPath: params.targetPath,
      shouldRecover: params.shouldRecover,
      expectedIdentity: params.expectedIdentity,
      moveError,
      input: params.input,
    });
    if (!witnessed.physicallyMoved) return witnessed.outcome;
    movedVia = witnessed.movedVia;
  }

  const movedInfo = await params.fs.lstatEntry(params.targetPath).catch(() => null);
  const movedId = normalizeNodeIdentity(movedInfo ?? params.latestInfo);
  try {
    await params.input.verifyPostMoveStillFresh?.();
    params.input.assertMoveStillFreshSync?.({ postMove: true });
    const linkRes = createSymlinkSyncOrWarn(params.fs, params.targetPath, params.sourcePath);
    if (linkRes.symlinkPath !== null) {
      try {
        params.onGraduatedAlias?.({ sourcePath: params.sourcePath, targetPath: params.targetPath });
      } catch (error) {
        void error;
      }
    }
    params.input.onMoveCommitted?.({
      sourcePath: params.sourcePath,
      targetPath: params.targetPath,
      symlinkPath: linkRes.symlinkPath,
      expectedIno: movedId.ino,
      expectedDeviceId: movedId.deviceId,
    });
    return {
      ok: true,
      sourcePath: params.sourcePath,
      targetPath: params.targetPath,
      symlinkPath: linkRes.symlinkPath,
      symlinkWarning: linkRes.symlinkWarning,
      movedVia,
    };
  } catch (postMoveErr) {
    return handlePostMoveVetoInFence({
      fs: params.fs,
      git: params.git,
      layout: params.layout,
      sourcePath: params.sourcePath,
      targetPath: params.targetPath,
      expectedIdentity: params.expectedIdentity,
      srcParentWitness: params.srcParentWitness,
      postMoveErr,
      input: params.input,
    });
  }
}

async function handleScheduledMoveError(params: {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly layout: GitLayoutInspection;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly shouldRecover: boolean;
  readonly expectedIdentity: NodeIdentity;
  readonly moveError: unknown;
  readonly input: GraduateInput;
}): Promise<
  | { readonly physicallyMoved: true; readonly movedVia: GraduateResult["movedVia"] }
  | { readonly physicallyMoved: false; readonly outcome: GraduateFsMoveOutcome }
> {
  const srcAfter = await params.fs.lstatEntry(params.sourcePath).catch(() => undefined);
  const tgtAfter = await params.fs.lstatEntry(params.targetPath).catch(() => undefined);
  if (srcAfter === null && tgtAfter !== undefined && isMatchingDirectory(tgtAfter, params.expectedIdentity)) {
    if (params.layout.kind === "linked_worktree") {
      try {
        await params.git.repairWorktree?.({ worktreeDir: params.targetPath, mainRepoRoot: params.layout.mainRepoRoot });
      } catch (repairErr) {
        const wrapped = new TryCoreError("ERR_MOVE_FAILED", `post-move worktree repair failed: ${errorMessage(repairErr)}`);
        await params.input.onInFenceMoveAbortOrFail?.(wrapped, {
          recoverableMoveUncertain: true,
          rollbackToArmedInProgress: false,
        });
        return {
          physicallyMoved: false,
          outcome: {
            ok: false,
            sourcePath: params.sourcePath,
            shouldRecover: false,
            skipSourceWorkspaceRecovery: true,
            moveError: repairErr,
          },
        };
      }
    }
    return {
      physicallyMoved: true,
      movedVia: params.layout.kind === "linked_worktree" ? "git_worktree_move" : "rename",
    };
  }
  const moveOutcomeUncertain = srcAfter === undefined || tgtAfter === undefined;
  const wrapped = new TryCoreError("ERR_MOVE_FAILED", `graduate move failed: ${errorMessage(params.moveError)}`);
  await params.input.onInFenceMoveAbortOrFail?.(wrapped, {
    recoverableMoveUncertain: moveOutcomeUncertain,
    rollbackToArmedInProgress: false,
  });
  return {
    physicallyMoved: false,
    outcome: {
      ok: false,
      sourcePath: params.sourcePath,
      shouldRecover: params.shouldRecover,
      moveError: params.moveError,
    },
  };
}

async function handlePostMoveVetoInFence(params: {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly layout: GitLayoutInspection;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly expectedIdentity: NodeIdentity;
  readonly srcParentWitness: DestinationParentWitness;
  readonly postMoveErr: unknown;
  readonly input: GraduateInput;
}): Promise<GraduateFsMoveOutcome> {
  try {
    await executeReverseRollbackInFence({
      fs: params.fs,
      git: params.git,
      layout: params.layout,
      sourcePath: params.sourcePath,
      targetPath: params.targetPath,
      expectedIdentity: params.expectedIdentity,
      srcParentWitness: params.srcParentWitness,
      input: params.input,
    });
  } catch (rollbackErr) {
    const precheckAborted = isTryCoreError(rollbackErr) && rollbackErr.code !== "ERR_MOVE_FAILED";
    const failErr = precheckAborted
      ? rollbackErr
      : new TryCoreError("ERR_MOVE_FAILED", `post-move rollback failed: ${errorMessage(rollbackErr)}`);
    await params.input.onInFenceMoveAbortOrFail?.(failErr, { rollbackToArmedInProgress: !precheckAborted });
    return {
      ok: false,
      sourcePath: params.sourcePath,
      shouldRecover: false,
      skipSourceWorkspaceRecovery: true,
      moveError: rollbackErr,
    };
  }
  await params.input.onInFenceMoveAbortOrFail?.(params.postMoveErr, { rollbackToArmedInProgress: false });
  throw params.postMoveErr;
}

export async function executeGraduateFsMove(params: {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly fsMoveFence: AsyncLockRegistry;
  readonly scheduled: boolean;
  readonly leaveSymlink: boolean;
  readonly layout: GitLayoutInspection;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly shouldRecover: boolean;
  readonly srcParentWitness: DestinationParentWitness;
  readonly dstParentWitness: DestinationParentWitness;
  readonly expectedIdentity: NodeIdentity;
  readonly input: GraduateInput;
  readonly onGraduatedAlias?: (alias: GraduatedAliasEvent) => void;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
  readonly manualCommitHooks?: ManualMutationCommitHooks;
}): Promise<GraduateFsMoveOutcome> {
  return params.fsMoveFence.runExclusive([FS_MOVE_FENCE_KEY], async () => {
    const latestInfo = await assertLeafNotSymlink(params.fs, params.sourcePath, "graduate");
    const expectedIdentity = params.expectedIdentity;
    if (!matchesStrictIdentity(expectedIdentity, normalizeNodeIdentity(latestInfo))) {
      throw new TryCoreError("ERR_SOURCE_REPLACED", `graduate refused: source identity changed (${params.sourcePath})`);
    }
    if (await params.fs.lexists(params.targetPath)) {
      throw new TryCoreError("ERR_TARGET_EXISTS", `Graduate target already exists: ${params.targetPath}`);
    }
    if (params.scheduled) {
      return runScheduledMoveInFence({
        fs: params.fs,
        git: params.git,
        leaveSymlink: params.leaveSymlink,
        layout: params.layout,
        sourcePath: params.sourcePath,
        targetPath: params.targetPath,
        shouldRecover: params.shouldRecover,
        latestInfo,
        expectedIdentity,
        srcParentWitness: params.srcParentWitness,
        dstParentWitness: params.dstParentWitness,
        input: params.input,
        ...(params.onGraduatedAlias !== undefined ? { onGraduatedAlias: params.onGraduatedAlias } : {}),
      });
    }
    return runManualMoveInFence({
      fs: params.fs,
      git: params.git,
      leaveSymlink: params.leaveSymlink,
      layout: params.layout,
      sourcePath: params.sourcePath,
      targetPath: params.targetPath,
      shouldRecover: params.shouldRecover,
      latestInfo,
      expectedIdentity,
      dstParentWitness: params.dstParentWitness,
      ...(params.onGraduatedAlias !== undefined ? { onGraduatedAlias: params.onGraduatedAlias } : {}),
      ...(params.onManualMutationCommitted !== undefined
        ? { onManualMutationCommitted: params.onManualMutationCommitted }
        : {}),
      ...(params.manualCommitHooks !== undefined ? { manualCommitHooks: params.manualCommitHooks } : {}),
    });
  });
}

async function runManualMoveInFence(params: {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly leaveSymlink: boolean;
  readonly layout: GitLayoutInspection;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly shouldRecover: boolean;
  readonly latestInfo: LstatInfo;
  readonly expectedIdentity: NodeIdentity;
  readonly dstParentWitness: DestinationParentWitness;
  readonly onGraduatedAlias?: (alias: GraduatedAliasEvent) => void;
  readonly onManualMutationCommitted?: (event: ManualMutationEvent) => void | PromiseLike<void>;
  readonly manualCommitHooks?: ManualMutationCommitHooks;
}): Promise<GraduateFsMoveOutcome> {
  const preSourceIdentity = params.expectedIdentity;
  const manualEvent: ManualMutationEvent = {
    kind: "graduate",
    sourcePath: params.sourcePath,
    targetPath: params.targetPath,
  };
  const suppressionId = params.manualCommitHooks?.beforeManualMutationCommit
    ? await params.manualCommitHooks.beforeManualMutationCommit({
        event: manualEvent,
        preSourceIdentity,
        preSourceIsSymlink: params.latestInfo.isSymlink,
        committedOnDisk: false,
      })
    : undefined;
  try {
    assertFinalMovePreconditionsSync({
      fs: params.fs,
      fromPath: params.sourcePath,
      toPath: params.targetPath,
      expectedFromIdentity: preSourceIdentity,
      dstParentWitness: params.dstParentWitness,
    });
  } catch (preMoveSyncErr) {
    if (suppressionId !== undefined) {
      await params.manualCommitHooks?.rollbackManualMutationCommit?.(suppressionId).catch(() => {});
    }
    throw preMoveSyncErr;
  }
  let movedVia: GraduateResult["movedVia"];
  try {
    movedVia = await moveDirectoryPort({
      fs: params.fs,
      git: params.git,
      layout: params.layout,
      from: params.sourcePath,
      to: params.targetPath,
    });
  } catch (moveError) {
    await reconcileManualMutationFailure({
      fs: params.fs,
      sourcePath: params.sourcePath,
      preSourceIdentity,
      preSourceIsSymlink: params.latestInfo.isSymlink,
      suppressionId,
      event: manualEvent,
      ...(params.manualCommitHooks !== undefined ? { hooks: params.manualCommitHooks } : {}),
      ...(params.onManualMutationCommitted !== undefined
        ? { onManualMutationCommitted: params.onManualMutationCommitted }
        : {}),
    });
    return { ok: false, sourcePath: params.sourcePath, shouldRecover: params.shouldRecover, moveError };
  }
  if (suppressionId !== undefined) {
    await params.manualCommitHooks?.confirmManualMutationCommit?.(suppressionId).catch(() => {});
  }
  notifyManualMutationSafe(params.onManualMutationCommitted, manualEvent);
  const linkRes = params.leaveSymlink
    ? await createManualSymlinkOrWarn(params.fs, params.targetPath, params.sourcePath)
    : { symlinkPath: null, symlinkWarning: null };
  if (linkRes.symlinkPath !== null) {
    try {
      params.onGraduatedAlias?.({ sourcePath: params.sourcePath, targetPath: params.targetPath });
    } catch (error) {
      void error;
    }
  }
  return {
    ok: true,
    sourcePath: params.sourcePath,
    targetPath: params.targetPath,
    symlinkPath: linkRes.symlinkPath,
    symlinkWarning: linkRes.symlinkWarning,
    movedVia,
  };
}

export async function finalizeGraduateAfterFence(params: {
  readonly fs: FilesystemPort;
  readonly host: WorkspaceHostPort;
  readonly now: () => number;
  readonly scheduled: boolean;
  readonly fenced: GraduateFsMoveOutcome;
  readonly input: GraduateInput;
}): Promise<GraduateResult> {
  if (!params.fenced.ok) {
    if (params.fenced.shouldRecover && params.fenced.skipSourceWorkspaceRecovery !== true) {
      try {
        await params.host.openDirectoryWorkspace({ cwd: params.fenced.sourcePath });
      } catch (restoreError) {
        void restoreError;
      }
    }
    throw new TryCoreError("ERR_MOVE_FAILED", `graduate move failed: ${errorMessage(params.fenced.moveError)}`);
  }
  if (params.scheduled) {
    try {
      await params.input.onPhaseChange?.("opening", params.fenced.targetPath);
    } catch (error) {
      if (params.fenced.symlinkPath === null) {
        return {
          newPath: params.fenced.targetPath,
          symlinkPath: null,
          symlinkWarning: params.fenced.symlinkWarning,
          workspaceId: null,
          projectId: null,
          openWarning: `opening persistence failed: ${errorMessage(error)}`,
          movedVia: params.fenced.movedVia,
        };
      }
      void error;
    }
  }
  let workspaceId: string | null = null;
  let projectId: string | null = null;
  let openWarning: string | null = null;
  try {
    await params.fs.touch(params.fenced.targetPath, params.now());
  } catch (touchError) {
    void touchError;
  }
  try {
    const opened = await params.host.openDirectoryWorkspace({
      cwd: params.fenced.targetPath,
      ...(params.input.title !== undefined ? { title: params.input.title } : {}),
      ...(params.input.spawnAgent !== undefined ? { spawnAgent: params.input.spawnAgent } : {}),
      graduatedFromPath: params.fenced.sourcePath,
    });
    workspaceId = opened.workspaceId;
    projectId = opened.projectId;
  } catch (error) {
    openWarning = `open ${params.fenced.targetPath} failed: ${errorMessage(error)}`;
  }
  return {
    newPath: params.fenced.targetPath,
    symlinkPath: params.fenced.symlinkPath,
    symlinkWarning: params.fenced.symlinkWarning,
    workspaceId,
    projectId,
    openWarning,
    movedVia: params.fenced.movedVia,
  };
}
