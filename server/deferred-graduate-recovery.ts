import {
  TryCoreError,
  applyManualMutationToMaps,
  assertFinalMovePreconditionsSync,
  captureDestinationParentWitness,
  enumerateRootAliasesForSource,
  hasSuppressingManualMutation,
  isMatchingDirectory,
  isMissingPathError,
  isTryCoreError,
  joinPosix,
  moveDirectoryPort,
  normalizeDeferredPath,
  normalizePosix,
  reconcilePersistedIntent,
  verifyAliasSymlinkPointsToTarget,
} from "../shared/try-core/index.ts";
import type {
  ArchivedLineageSnapshot,
  CachedRealpathEntry,
  EventLineageTracker,
  FilesystemPort,
  GitLayoutInspection,
  GitPort,
  KnownAgentLocation,
  KnownWorkspaceEntry,
  ManualMutationEvent,
  MutableIntent,
  PendingRecoveryOpen,
  PersistedDeferredIntent,
  PersistedGraduatedAlias,
  WorkspaceHostPort,
} from "../shared/try-core/index.ts";
import {
  applicableDurableEventsForIntent,
  isDurableSuppressionCommittedOnDisk,
  matchesCleanupSuppressionForIntent,
  type ManualSuppressionJournalRecord,
  type PersistedStateFile,
} from "./deferred-graduate-store.ts";
import {
  verifyNoPersistedActiveTreeWorkspaces,
  verifyNoPersistedActiveTreeWorkspacesSync,
  type PersistedVerifyContext,
} from "./deferred-graduate-verify.ts";

const NON_GIT_LAYOUT: GitLayoutInspection = {
  kind: "non_git",
  isRepo: false,
  isWorktree: false,
  isDirty: null,
  mainRepoRoot: null,
  worktreeCount: 0,
};

export interface StartupRecoveryState {
  readonly fs: FilesystemPort;
  readonly git?: GitPort;
  readonly host?: WorkspaceHostPort;
  readonly requireHostForR2Verification: boolean;
  readonly roots: readonly string[];
  readonly hasFilesystem: boolean;
  readonly now: () => number;
  readonly nextMutationSeq: () => number;
  readonly nextRevision: () => number;
  readonly nextWorkspaceWriteSeq: () => number;
  readonly nextWorkspaceAttemptSeq: () => number;
  readonly nextWorktreeWriteSeq: () => number;
  readonly nextWorktreeAttemptSeq: () => number;
  readonly intents: Map<string, MutableIntent>;
  readonly pendingRecoveryOpens: Map<string, PendingRecoveryOpen>;
  readonly graduatedAliases: Map<string, PersistedGraduatedAlias>;
  readonly lineage: EventLineageTracker;
  readonly knownWorkspacePaths: Map<string, KnownWorkspaceEntry>;
  readonly knownAgentPaths: Map<string, KnownAgentLocation>;
  readonly worktreeSourceByPath: Map<string, string>;
  readonly worktreeRealpathByKey: Map<string, { readonly canonicalPath: string; readonly writeSeq: number }>;
  readonly worktreeWriteSeqByKey: Map<string, number>;
  readonly worktreePendingAttemptByKey: Map<string, number>;
  readonly basePathRealpathByRawPath: Map<string, CachedRealpathEntry>;
  readonly targetRealpathByRawPath: Map<string, CachedRealpathEntry>;
  readonly archivedCarrierRealpathByRawCwd: Map<string, CachedRealpathEntry>;
  readonly sourceCheckoutRealpathByRawPath: Map<string, CachedRealpathEntry>;
  readonly sourceAliasesBySource: Map<string, readonly string[]>;
  readonly retiredLiveAgentIds: Set<string>;
  readonly reopenedLiveAgentIds: Set<string>;
  readonly inBootAgentLocationIds: Set<string>;
  readonly inBootAgentLivenessTransition: Map<string, "live" | "archived">;
  readonly inBootWorkspaceIds: Set<string>;
  readonly inBootArchivedWorkspaceIds: Set<string>;
  readonly inBootWorktreePaths: Set<string>;
  readonly agentLivenessSeqByAgent: ReadonlyMap<string, number>;
  readonly lastArchivedLineage: ArchivedLineageSnapshot | undefined;
  readonly preReconcileManualMutations: readonly ManualMutationEvent[];
  readonly durableManualSuppressions: ManualSuppressionJournalRecord[];
  readonly startWorkspaceRealpathLookup: (wsId: string, options?: { readonly suppressRecompute?: boolean }) => Promise<void>;
  readonly persistStoredRollbackFlag: (stored: PersistedStateFile, intentId: string) => Promise<void>;
  readonly setPendingPostRollbackRealpathRefresh: () => void;
}

function restoreWorktreeAndWorkspaceMaps(stored: PersistedStateFile, st: StartupRecoveryState): void {
  let minInBootSeq = Infinity;
  for (const k of st.inBootWorktreePaths) {
    const seq = st.worktreeWriteSeqByKey.get(k);
    if (seq !== undefined && seq < minInBootSeq) minInBootSeq = seq;
  }
  const restoredWtEntries = stored.persistedWorktreeSources ?? [];
  const baseRestoredSeq = Number.isFinite(minInBootSeq) ? minInBootSeq - restoredWtEntries.length - 1 : 0;
  let offset = 0;
  for (const entry of restoredWtEntries) {
    offset += 1;
    const normPath = normalizeDeferredPath(entry.path);
    const normSrc = normalizeDeferredPath(entry.sourceCheckout);
    if (normPath === null || normSrc === null || st.inBootWorktreePaths.has(normPath)) continue;
    const seq = Number.isFinite(minInBootSeq) ? baseRestoredSeq + offset : st.nextWorktreeWriteSeq();
    st.worktreeSourceByPath.set(normPath, normSrc);
    st.worktreeWriteSeqByKey.set(normPath, seq);
    st.worktreeRealpathByKey.delete(normPath);
  }
  for (const [wsId, info] of Object.entries(stored.persistedKnownWorkspaces ?? {})) {
    if (st.inBootWorkspaceIds.has(wsId) || st.inBootArchivedWorkspaceIds.has(wsId)) continue;
    st.knownWorkspacePaths.set(wsId, {
      cwd: info.cwd,
      realCwd: st.hasFilesystem ? null : info.cwd,
      realpathState: st.hasFilesystem ? "pending" : "resolved",
      realpathPending: st.hasFilesystem,
      writeSeq: st.nextWorkspaceWriteSeq(),
      pendingAttemptSeq: 0,
      projectId: info.projectId,
    });
  }
}

export function restorePersistedMapsStep2(stored: PersistedStateFile, st: StartupRecoveryState): void {
  st.lineage.restoreStoredLineage({
    ...(stored.verifiedLineageEdges !== undefined ? { verifiedLineageEdges: stored.verifiedLineageEdges } : {}),
    ...(stored.hookVerifiedLineageEdges !== undefined ? { hookVerifiedLineageEdges: stored.hookVerifiedLineageEdges } : {}),
    ...(stored.verifiedForeignChildIds !== undefined ? { verifiedForeignChildIds: stored.verifiedForeignChildIds } : {}),
    ...(stored.unprovenLineageEdges !== undefined ? { unprovenLineageEdges: stored.unprovenLineageEdges } : {}),
    ...(stored.disputedLineageParents !== undefined ? { disputedLineageParents: stored.disputedLineageParents } : {}),
    ...(stored.disputedHintLineageParents !== undefined ? { disputedHintLineageParents: stored.disputedHintLineageParents } : {}),
    ...(stored.everUnprovenOrDisputedChildIds !== undefined ? { everUnprovenOrDisputedChildIds: stored.everUnprovenOrDisputedChildIds } : {}),
    ...(stored.hasVerifiedEdgeProvenance !== undefined ? { hasVerifiedEdgeProvenance: stored.hasVerifiedEdgeProvenance } : {}),
  });
  for (const id of stored.retiredLiveAgentIds ?? []) {
    if (st.inBootAgentLivenessTransition.get(id) !== "live") st.retiredLiveAgentIds.add(id);
  }
  for (const id of stored.reopenedLiveAgentIds ?? []) {
    if (st.inBootAgentLivenessTransition.get(id) !== "archived") st.reopenedLiveAgentIds.add(id);
  }
  restoreWorktreeAndWorkspaceMaps(stored, st);
  restoreAgentLocations(stored, st);
  for (const rec of stored.pendingRecoveryOpens) st.pendingRecoveryOpens.set(rec.targetPath, rec);
}

function restoreAgentLocations(stored: PersistedStateFile, st: StartupRecoveryState): void {
  const combined = new Map<string, { readonly cwd: string; readonly workspaceId: string | null; readonly isLive: boolean }>();
  for (const [id, info] of Object.entries(stored.persistedKnownLiveAgents ?? {})) {
    combined.set(id, { cwd: info.cwd, workspaceId: info.workspaceId, isLive: true });
  }
  for (const [id, info] of Object.entries(stored.persistedKnownAgentLocations ?? {})) {
    combined.set(id, info);
  }
  for (const [id, storedInfo] of combined.entries()) {
    if (st.lineage.foreignChildIds.has(id)) continue;
    const restoredIsLive =
      Boolean(storedInfo.isLive) &&
      !st.retiredLiveAgentIds.has(id) &&
      st.inBootAgentLivenessTransition.get(id) !== "archived";
    const existing = st.inBootAgentLocationIds.has(id) ? st.knownAgentPaths.get(id) : undefined;
    if (existing !== undefined) {
      const nextIsLive = st.inBootAgentLivenessTransition.get(id) === "live" ? true : restoredIsLive;
      st.knownAgentPaths.set(id, { ...existing, isLive: nextIsLive });
    } else {
      st.knownAgentPaths.set(id, { cwd: storedInfo.cwd, workspaceId: storedInfo.workspaceId, isLive: restoredIsLive });
    }
  }
}

async function resolveCachedRealpath(fs: FilesystemPort, rawPath: string): Promise<CachedRealpathEntry | undefined> {
  try {
    return { state: "resolved", canonicalPath: normalizePosix(await fs.realpath(rawPath)) };
  } catch (error) {
    if (isMissingPathError(error)) return { state: "missing" };
    return undefined;
  }
}

function collectStartupPaths(storedIntents: readonly PersistedDeferredIntent[], st: StartupRecoveryState) {
  const basePaths = new Set<string>();
  const carrierCwds = new Set<string>();
  const targetPaths = new Set<string>();
  const srcCheckouts = new Set<string>();
  const add = (set: Set<string>, raw: string | null | undefined): void => {
    const n = normalizeDeferredPath(raw);
    if (n !== null) set.add(n);
  };
  for (const ag of st.knownAgentPaths.values()) {
    add(basePaths, ag.cwd);
    add(carrierCwds, ag.cwd);
  }
  for (const src of st.worktreeSourceByPath.values()) add(srcCheckouts, src);
  for (const intent of storedIntents) {
    add(basePaths, intent.sourcePath);
    add(basePaths, intent.targetPath);
    for (const a of intent.persistedSourceAliases ?? []) add(basePaths, a);
    for (const p of intent.knownBasePaths ?? []) add(basePaths, p);
    for (const p of intent.knownTreePaths ?? []) add(basePaths, p);
    for (const list of [
      intent.closureRecords ?? [],
      intent.speculativeClosureRecords ?? [],
      intent.anchoredClosureRecords ?? [],
      intent.hookRecords ?? [],
      intent.anchoredHookRecords ?? [],
    ]) {
      for (const r of list) {
        for (const p of r.addBasePaths ?? []) add(basePaths, p);
        for (const p of r.addPaths ?? []) add(basePaths, p);
        add(basePaths, r.requiredPathWithin?.rawAnchorPath);
        add(basePaths, r.requiredPathWithin?.rawCandidatePath);
        add(carrierCwds, r.requiredAbsentWorkspace?.rawCheckoutCwd);
        add(carrierCwds, r.requiredWorktreeSource?.rawCarrierCwd);
        add(targetPaths, r.requiredWorktreeSource?.rawTargetPath);
        add(srcCheckouts, r.requiredWorktreeSource?.sourceCheckout);
      }
    }
  }
  return { basePaths, carrierCwds, targetPaths, srcCheckouts };
}

/** Step 3: Non-destructive batch startup fs.realpath revalidation (zero intermediate recomputes). */
export async function revalidateStartupRealpathCachesStep3(
  storedIntents: readonly PersistedDeferredIntent[],
  st: StartupRecoveryState,
): Promise<void> {
  if (!st.hasFilesystem) return;
  st.basePathRealpathByRawPath.clear();
  st.archivedCarrierRealpathByRawCwd.clear();
  st.targetRealpathByRawPath.clear();
  st.sourceCheckoutRealpathByRawPath.clear();
  st.worktreeRealpathByKey.clear();
  for (const wtKey of st.worktreeSourceByPath.keys()) {
    st.worktreePendingAttemptByKey.set(wtKey, st.nextWorktreeAttemptSeq());
  }
  for (const [wsId, cur] of [...st.knownWorkspacePaths.entries()]) {
    st.knownWorkspacePaths.set(wsId, {
      ...cur,
      realCwd: null,
      realpathState: "pending",
      realpathPending: true,
      pendingAttemptSeq: st.nextWorkspaceAttemptSeq(),
    });
  }

  const collected = collectStartupPaths(storedIntents, st);
  if (st.roots.length > 0) {
    for (const intent of storedIntents) {
      try {
        const aliases = await enumerateRootAliasesForSource({
          fs: st.fs,
          roots: st.roots,
          sourcePath: intent.sourcePath,
        });
        st.sourceAliasesBySource.set(intent.sourcePath, aliases);
        for (const a of aliases) collected.basePaths.add(a);
      } catch (error) {
        void error;
      }
    }
  }

  for (const p of collected.basePaths) {
    const entry = await resolveCachedRealpath(st.fs, p);
    if (entry !== undefined) st.basePathRealpathByRawPath.set(p, entry);
  }
  for (const p of collected.carrierCwds) {
    const entry = await resolveCachedRealpath(st.fs, p);
    if (entry !== undefined) st.archivedCarrierRealpathByRawCwd.set(p, entry);
  }
  for (const p of collected.targetPaths) {
    const entry = await resolveCachedRealpath(st.fs, p);
    if (entry !== undefined) st.targetRealpathByRawPath.set(p, entry);
  }
  for (const p of collected.srcCheckouts) {
    const entry = await resolveCachedRealpath(st.fs, p);
    if (entry !== undefined) st.sourceCheckoutRealpathByRawPath.set(p, entry);
  }
  for (const wsId of [...st.knownWorkspacePaths.keys()]) {
    await st.startWorkspaceRealpathLookup(wsId, { suppressRecompute: true });
  }
  for (const wtKey of [...st.worktreeSourceByPath.keys()]) {
    const wtWriteSeq = st.worktreeWriteSeqByKey.get(wtKey);
    const wtAttempt = st.nextWorktreeAttemptSeq();
    st.worktreePendingAttemptByKey.set(wtKey, wtAttempt);
    try {
      const real = normalizePosix(await st.fs.realpath(wtKey));
      if (
        st.worktreeWriteSeqByKey.get(wtKey) === wtWriteSeq &&
        st.worktreePendingAttemptByKey.get(wtKey) === wtAttempt
      ) {
        st.worktreeRealpathByKey.set(wtKey, { canonicalPath: real, writeSeq: wtWriteSeq! });
      }
    } catch (error) {
      void error;
    }
  }
}

function toSet(items: readonly string[] | undefined, fallback: readonly string[] = []): Set<string> {
  return new Set<string>(items ?? fallback);
}

function hydrateMutableIntentFromPersisted(intent: PersistedDeferredIntent, st: StartupRecoveryState): MutableIntent {
  const treePaths = new Set<string>([intent.sourcePath]);
  for (const p of intent.knownTreePaths ?? []) {
    const norm = normalizeDeferredPath(p);
    if (norm !== null) treePaths.add(norm);
  }
  const hasRecords = (intent.closureRecords?.length ?? 0) > 0 || (intent.hookRecords?.length ?? 0) > 0;
  const legacySpeculative = hasRecords
    ? null
    : { agentIds: [...(intent.knownTreeAgentIds ?? [])], workspaceIds: [...(intent.knownTreeWorkspaceIds ?? [])], paths: [...treePaths] };
  const aliases = st.sourceAliasesBySource.get(intent.sourcePath) ?? intent.persistedSourceAliases ?? [intent.sourcePath];
  const srcFallback = [intent.sourcePath];
  return {
    ...intent,
    revision: st.nextRevision(),
    rollbackToArmedInProgress: intent.rollbackToArmedInProgress === true,
    recoverableMoveUncertain: intent.recoverableMoveUncertain === true,
    knownTreeAgentIds: toSet(intent.knownTreeAgentIds),
    knownTreeWorkspaceIds: toSet(intent.knownTreeWorkspaceIds),
    knownTreePaths: treePaths,
    knownBaseAgentIds: toSet(intent.knownBaseAgentIds),
    knownBaseWorkspaceIds: toSet(intent.knownBaseWorkspaceIds),
    knownBasePaths: toSet(intent.knownBasePaths, srcFallback),
    knownProjectIds: toSet(intent.knownProjectIds),
    anchoredBaseAgentIds: toSet(intent.anchoredBaseAgentIds),
    anchoredBaseWorkspaceIds: toSet(intent.anchoredBaseWorkspaceIds),
    anchoredBasePaths: toSet(intent.anchoredBasePaths, srcFallback),
    anchoredProjectIds: toSet(intent.anchoredProjectIds),
    anchoredTreeAgentIds: toSet(intent.anchoredTreeAgentIds),
    anchoredTreePaths: toSet(intent.anchoredTreePaths, [...treePaths]),
    anchoredTreeWorkspaceIds: toSet(intent.anchoredTreeWorkspaceIds, intent.knownTreeWorkspaceIds ?? []),
    agentHookContribs: new Map(),
    closureRecords: [...(intent.closureRecords ?? [])],
    speculativeClosureRecords: [...(intent.speculativeClosureRecords ?? [])],
    anchoredClosureRecords: [...(intent.anchoredClosureRecords ?? [])],
    hookRecords: [...(intent.hookRecords ?? [])],
    anchoredHookRecords: [...(intent.anchoredHookRecords ?? [])],
    persistedSourceAliases: [...aliases],
    legacyRestoredSpeculative: legacySpeculative,
  };
}

async function isLinkedWorktreeDir(fs: FilesystemPort, dirPath: string): Promise<boolean> {
  const dotGit = await fs.lstatEntry(joinPosix(dirPath, ".git"));
  return dotGit?.isFile === true;
}

async function executeStartupRollback(params: {
  readonly stored: PersistedStateFile;
  readonly storedIntent: PersistedDeferredIntent;
  readonly st: StartupRecoveryState;
}): Promise<PersistedDeferredIntent> {
  const { stored, storedIntent, st } = params;
  const expected = { deviceId: storedIntent.expectedDeviceId, ino: storedIntent.expectedIno };
  let srcParentWitness;
  try {
    srcParentWitness = await captureDestinationParentWitness(st.fs, storedIntent.sourcePath);
    const srcCur = await st.fs.lstatEntry(storedIntent.sourcePath);
    if (
      srcCur?.isSymlink === true &&
      (await verifyAliasSymlinkPointsToTarget(st.fs, storedIntent.sourcePath, storedIntent.targetPath))
    ) {
      if (storedIntent.rollbackToArmedInProgress !== true) {
        await st.persistStoredRollbackFlag(stored, storedIntent.id);
      }
      await st.fs.unlink(storedIntent.sourcePath);
    } else if (srcCur === null && storedIntent.rollbackToArmedInProgress !== true) {
      await st.persistStoredRollbackFlag(stored, storedIntent.id);
    }
  } catch (preErr) {
    if (isTryCoreError(preErr)) {
      return {
        ...storedIntent,
        status: "paused",
        quietSinceMs: null,
        pauseCode: preErr.code,
        pauseReason: preErr.message,
        blockingReasons: [preErr.message],
        rollbackToArmedInProgress: false,
        recoverableMoveUncertain: false,
        updatedAtMs: st.now(),
      };
    }
    throw preErr;
  }

  const layout = st.git ? await st.git.inspectLayout(storedIntent.targetPath) : NON_GIT_LAYOUT;
  if (layout.kind === "linked_worktree") {
    await st.git?.repairWorktree?.({ worktreeDir: storedIntent.targetPath, mainRepoRoot: layout.mainRepoRoot });
  }
  try {
    assertFinalMovePreconditionsSync({
      fs: st.fs,
      fromPath: storedIntent.targetPath,
      toPath: storedIntent.sourcePath,
      expectedFromIdentity: expected,
      dstParentWitness: srcParentWitness,
    });
  } catch (syncErr) {
    if (isTryCoreError(syncErr)) {
      return {
        ...storedIntent,
        status: "paused",
        quietSinceMs: null,
        pauseCode: syncErr.code,
        pauseReason: syncErr.message,
        blockingReasons: [syncErr.message],
        rollbackToArmedInProgress: false,
        recoverableMoveUncertain: false,
        updatedAtMs: st.now(),
      };
    }
    throw syncErr;
  }

  try {
    await moveDirectoryPort({
      fs: st.fs,
      git: st.git ?? ({} as GitPort),
      layout,
      from: storedIntent.targetPath,
      to: storedIntent.sourcePath,
    });
  } catch (revErr) {
    const tgtRoll = await st.fs.lstatEntry(storedIntent.targetPath).catch(() => undefined);
    const srcRoll = await st.fs.lstatEntry(storedIntent.sourcePath).catch(() => undefined);
    if (!(tgtRoll === null && srcRoll !== undefined && isMatchingDirectory(srcRoll, expected))) {
      throw revErr;
    }
    if (layout.kind === "linked_worktree") {
      await st.git?.repairWorktree?.({ worktreeDir: storedIntent.sourcePath, mainRepoRoot: layout.mainRepoRoot });
    }
  }
  if (layout.kind === "linked_worktree") {
    await st.git?.repairWorktree?.({ worktreeDir: storedIntent.sourcePath, mainRepoRoot: layout.mainRepoRoot });
  }
  st.setPendingPostRollbackRealpathRefresh();
  return {
    ...storedIntent,
    status: "armed",
    quietSinceMs: null,
    pauseCode: null,
    pauseReason: null,
    blockingReasons: [],
    rollbackToArmedInProgress: false,
    recoverableMoveUncertain: false,
    updatedAtMs: st.now(),
  };
}

function buildStartupVerifyCtx(storedIntent: PersistedDeferredIntent, st: StartupRecoveryState): PersistedVerifyContext {
  return {
    fs: st.fs,
    host: st.host!,
    roots: st.roots,
    sourcePath: storedIntent.sourcePath,
    targetPath: storedIntent.targetPath,
    intent: storedIntent,
    previouslyLiveWorkspaceIds: new Set(st.knownWorkspacePaths.keys()),
    lineage: st.lineage,
    knownWorkspacePaths: st.knownWorkspacePaths,
    knownAgentPaths: st.knownAgentPaths,
    worktreeSourceByPath: st.worktreeSourceByPath,
    worktreeWriteSeqByKey: st.worktreeWriteSeqByKey,
    retiredLiveAgentIds: st.retiredLiveAgentIds,
    reopenedLiveAgentIds: st.reopenedLiveAgentIds,
    inBootAgentLivenessTransition: st.inBootAgentLivenessTransition,
    agentLivenessSeqByAgent: st.agentLivenessSeqByAgent,
    lastArchivedLineage: st.lastArchivedLineage,
  };
}

function finalizeR2SymlinkSync(
  storedIntent: PersistedDeferredIntent,
  outcome: { readonly alias: PersistedGraduatedAlias | null; readonly recoveryOpen: PendingRecoveryOpen; readonly needsRepairSymlink?: boolean },
  st: StartupRecoveryState,
): void {
  let repairedSymlink = false;
  if (outcome.needsRepairSymlink === true && typeof st.fs.symlinkSync === "function") {
    try {
      st.fs.symlinkSync(storedIntent.targetPath, storedIntent.sourcePath);
      repairedSymlink = true;
    } catch (linkErr) {
      void linkErr;
      repairedSymlink = false;
    }
  }
  if (repairedSymlink) {
    st.graduatedAliases.set(storedIntent.sourcePath, {
      sourcePath: storedIntent.sourcePath,
      targetPath: storedIntent.targetPath,
      graduatedAtMs: st.now(),
      mutationSeq: st.nextMutationSeq(),
    });
  } else if (outcome.alias !== null) {
    st.graduatedAliases.set(outcome.alias.sourcePath, {
      ...outcome.alias,
      mutationSeq: outcome.alias.mutationSeq ?? st.nextMutationSeq(),
    });
  }
  const hasSymlink = repairedSymlink || outcome.alias !== null;
  st.pendingRecoveryOpens.set(outcome.recoveryOpen.targetPath, {
    ...outcome.recoveryOpen,
    mutationSeq: outcome.recoveryOpen.mutationSeq ?? st.nextMutationSeq(),
    awaitingDurableCommitWitness: !hasSymlink && storedIntent.status !== "opening",
  });
}

async function handleR2RecoveryStep4(params: {
  readonly stored: PersistedStateFile;
  readonly storedIntent: PersistedDeferredIntent;
  readonly outcome: { readonly alias: PersistedGraduatedAlias | null; readonly recoveryOpen: PendingRecoveryOpen; readonly needsRepairSymlink?: boolean };
  readonly st: StartupRecoveryState;
}): Promise<void> {
  const { stored, storedIntent, outcome, st } = params;
  if (await isLinkedWorktreeDir(st.fs, storedIntent.targetPath)) {
    if (st.git === undefined && st.requireHostForR2Verification) {
      throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "git runtime unavailable for startup worktree recovery");
    }
    await st.git?.repairWorktree?.({ worktreeDir: storedIntent.targetPath });
  }
  let mustRollback = storedIntent.rollbackToArmedInProgress === true;
  if (!mustRollback && st.host !== undefined) {
    const verifyCtx = buildStartupVerifyCtx(storedIntent, st);
    const asyncCheck = await verifyNoPersistedActiveTreeWorkspaces(verifyCtx, { postMove: true, throwOnVeto: false });
    if (!asyncCheck.allowed) {
      mustRollback = true;
    } else {
      const syncCheck = verifyNoPersistedActiveTreeWorkspacesSync(verifyCtx, {
        postMove: true,
        throwOnVeto: false,
        fallbackArchivedRecords: asyncCheck.archivedRecords,
      });
      mustRollback = !syncCheck.allowed;
      if (!mustRollback) {
        finalizeR2SymlinkSync(storedIntent, outcome, st);
        return;
      }
    }
  } else if (!mustRollback) {
    if (st.requireHostForR2Verification) {
      throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "host runtime unavailable for startup R2 verification");
    }
    finalizeR2SymlinkSync(storedIntent, outcome, st);
    return;
  }

  if (mustRollback) {
    const restoredArmed = await executeStartupRollback({ stored, storedIntent, st });
    st.intents.set(restoredArmed.sourcePath, hydrateMutableIntentFromPersisted(restoredArmed, st));
  }
}

async function tryHandleCleanupSuppressionOnStartup(params: {
  readonly storedIntent: PersistedDeferredIntent;
  readonly srcInfo: Awaited<ReturnType<FilesystemPort["lstatEntry"]>>;
  readonly incompleteCleanupIds: ReadonlySet<string>;
  readonly st: StartupRecoveryState;
}): Promise<boolean> {
  const { storedIntent, srcInfo, incompleteCleanupIds, st } = params;
  const matchingCleanup = st.durableManualSuppressions.filter((rec) =>
    matchesCleanupSuppressionForIntent({ rec, storedIntent }),
  );
  if (matchingCleanup.length === 0) return false;
  const incompleteRec = matchingCleanup.find((rec) => incompleteCleanupIds.has(rec.id));
  if (incompleteRec === undefined) {
    // Destructive hard_delete / trash already removed the original source inode on disk: retire intent completely!
    for (const rec of matchingCleanup) rec.appliedToMaps = true;
    void srcInfo;
    return true;
  }
  const reason = "manual cleanup did not complete; verify files on disk";
  st.intents.set(
    storedIntent.sourcePath,
    hydrateMutableIntentFromPersisted(
      {
        ...storedIntent,
        status: "paused",
        quietSinceMs: null,
        pauseCode: "ERR_MANUAL_CLEANUP_INCOMPLETE",
        pauseReason: reason,
        blockingReasons: [reason],
        rollbackToArmedInProgress: false,
        recoverableMoveUncertain: false,
        updatedAtMs: st.now(),
      },
      st,
    ),
  );
  incompleteRec.appliedToMaps = true;
  return true;
}

async function reconcileOneStoredIntentStep4(
  stored: PersistedStateFile,
  storedIntent: PersistedDeferredIntent,
  incompleteCleanupIds: ReadonlySet<string>,
  st: StartupRecoveryState,
): Promise<void> {
  const srcInfo = await st.fs.lstatEntry(storedIntent.sourcePath);
  const tgtInfo = await st.fs.lstatEntry(storedIntent.targetPath);
  if (await tryHandleCleanupSuppressionOnStartup({ storedIntent, srcInfo, incompleteCleanupIds, st })) return;

  const durableEvents = applicableDurableEventsForIntent(st.durableManualSuppressions, storedIntent.id);
  const allEvents = [...st.preReconcileManualMutations, ...durableEvents];
  const suppress = hasSuppressingManualMutation(allEvents, storedIntent.sourcePath, storedIntent.targetPath);
  const needsDeferR2Symlink =
    storedIntent.rollbackToArmedInProgress === true ||
    storedIntent.status === "moving" ||
    storedIntent.recoverableMoveUncertain === true;

  if (
    needsDeferR2Symlink &&
    srcInfo?.isDirectory &&
    !srcInfo.isSymlink &&
    tgtInfo === null &&
    (await isLinkedWorktreeDir(st.fs, storedIntent.sourcePath))
  ) {
    if (st.git === undefined && st.requireHostForR2Verification) {
      throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "git runtime unavailable for startup worktree recovery");
    }
    await st.git?.repairWorktree?.({ worktreeDir: storedIntent.sourcePath });
  }

  const outcome = await reconcilePersistedIntent(st.fs, storedIntent, st.now(), {
    suppressAliasAndRecovery: suppress,
    deferSymlinkCreation: needsDeferR2Symlink,
  });
  if (outcome.kind === "retired") return;
  if (outcome.kind === "keep") {
    st.intents.set(outcome.intent.sourcePath, hydrateMutableIntentFromPersisted(outcome.intent, st));
    return;
  }
  if (!suppress && (storedIntent.rollbackToArmedInProgress === true || outcome.needsRepairSymlink === true)) {
    await handleR2RecoveryStep4({ stored, storedIntent, outcome, st });
    return;
  }
  if (await isLinkedWorktreeDir(st.fs, storedIntent.targetPath)) {
    try {
      await st.git?.repairWorktree?.({ worktreeDir: storedIntent.targetPath });
    } catch (error) {
      void error;
    }
  }
  if (outcome.alias !== null) {
    st.graduatedAliases.set(outcome.alias.sourcePath, {
      ...outcome.alias,
      mutationSeq: outcome.alias.mutationSeq ?? st.nextMutationSeq(),
    });
  }
  st.pendingRecoveryOpens.set(outcome.recoveryOpen.targetPath, {
    ...outcome.recoveryOpen,
    mutationSeq: outcome.recoveryOpen.mutationSeq ?? st.nextMutationSeq(),
  });
}

/** Step 4: Restore persisted intents inside FS_MOVE_FENCE_KEY with R1/R2 & durable suppressions. */
export async function reconcileStoredIntentsStep4(stored: PersistedStateFile, st: StartupRecoveryState): Promise<void> {
  st.graduatedAliases.clear();
  for (const alias of stored.graduatedAliases) st.graduatedAliases.set(alias.sourcePath, alias);
  const committedSuppressions: ManualSuppressionJournalRecord[] = [];
  const incompleteCleanupIds = new Set<string>();
  for (const rec of st.durableManualSuppressions) {
    if (await isDurableSuppressionCommittedOnDisk(st.fs, rec)) {
      committedSuppressions.push(rec);
      if (rec.event.kind === "hard_delete" || rec.event.kind === "trash") {
        const curInfo = await st.fs.lstatEntry(rec.event.sourcePath);
        if (!rec.preSourceIsSymlink && isMatchingDirectory(curInfo, rec.preSourceIdentity)) {
          incompleteCleanupIds.add(rec.id);
        }
      }
    }
  }
  st.durableManualSuppressions.length = 0;
  st.durableManualSuppressions.push(...committedSuppressions);

  for (const storedIntent of stored.intents) {
    await reconcileOneStoredIntentStep4(stored, storedIntent, incompleteCleanupIds, st);
  }

  for (const rec of st.durableManualSuppressions) {
    const replayEvent = incompleteCleanupIds.has(rec.id) ? { ...rec.event, incompleteCleanup: true } : rec.event;
    applyManualMutationToMaps({
      event: replayEvent,
      intents: new Map(),
      graduatedAliases: st.graduatedAliases,
      pendingRecoveryOpens: st.pendingRecoveryOpens,
      maxMutationSeq: rec.mutationSeq,
      onStowIntent: () => {},
    });
    rec.appliedToMaps = true;
  }
}
