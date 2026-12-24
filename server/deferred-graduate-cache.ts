import {
  FS_MOVE_FENCE_KEY,
  applyManualMutationToMaps,
  isMatchingDirectory,
  isMissingPathError,
  normalizePosix,
  serializeIntents,
  verifyGraduatedAliasOnDisk,
} from "../shared/try-core/index.ts";
import type {
  CachedRealpathEntry,
  FilesystemPort,
  KnownAgentLocation,
  KnownWorkspaceEntry,
} from "../shared/try-core/index.ts";
import type { SchedulerStateCore } from "./deferred-graduate-state.ts";
import {
  isDurableSuppressionCommittedOnDisk,
  journalRecordOverlapsPair,
  readSuppressionJournal,
  writeSuppressionJournalAtomic,
  type ManualSuppressionJournalRecord,
  type PersistedStateFile,
} from "./deferred-graduate-store.ts";

export async function ensureSuppressionJournalLoaded(st: SchedulerStateCore): Promise<void> {
  if (st.suppressionJournalLoaded) return;
  const diskRecords = await readSuppressionJournal(st.suppressionPath);
  let maxDiskSeq = 0;
  for (const r of diskRecords) {
    if (r.mutationSeq > maxDiskSeq) maxDiskSeq = r.mutationSeq;
  }
  if (maxDiskSeq > st.mutationSeq) st.mutationSeq = maxDiskSeq;
  const existingIds = new Set(st.durableManualSuppressions.map((r) => r.id));
  const merged: ManualSuppressionJournalRecord[] = [];
  for (const r of diskRecords) {
    if (!existingIds.has(r.id)) merged.push(r);
  }
  if (merged.length > 0) st.durableManualSuppressions.unshift(...merged);
  st.suppressionJournalLoaded = true;
}

function computeReadonlyMaxStoredSeq(st: SchedulerStateCore, stored: PersistedStateFile): number {
  const activeIds = new Set(st.durableManualSuppressions.map((r) => r.id));
  const frozenLifted = Object.entries(stored.liftedSuppressionSeqById ?? {})
    .filter(([id, seq]) => activeIds.has(id) && typeof seq === "number" && Number.isInteger(seq) && seq > 0)
    .map(([, seq]) => seq);
  return Math.max(
    st.mutationSeq,
    stored.mutationSeq ?? 0,
    ...stored.graduatedAliases.map((a) => a.mutationSeq ?? 0),
    ...stored.pendingRecoveryOpens.map((r) => r.mutationSeq ?? 0),
    ...st.liftedSuppressionSeqById.values(),
    ...frozenLifted,
    ...st.durableManualSuppressions.filter((r) => r.pendingStateSeqLift !== true).map((r) => r.mutationSeq),
  );
}

function resolveReadonlyEffectiveSuppressionSeq(
  rec: ManualSuppressionJournalRecord,
  stored: PersistedStateFile,
  st: SchedulerStateCore,
  nextTempLift: () => number,
): number {
  const frozenSeq = stored.liftedSuppressionSeqById?.[rec.id] ?? st.liftedSuppressionSeqById.get(rec.id);
  if (typeof frozenSeq === "number" && Number.isInteger(frozenSeq) && frozenSeq > 0) return frozenSeq;
  if (rec.pendingStateSeqLift === true) return nextTempLift();
  return rec.mutationSeq;
}

export async function preloadAliasesLockFree(
  st: SchedulerStateCore,
  suppressionLockKey: string,
  fallbackFs?: FilesystemPort,
): Promise<PersistedStateFile> {
  const stored = await st.readState(st.statePath);
  await st.suppressionLocks.runExclusive([suppressionLockKey], async () => {
    await ensureSuppressionJournalLoaded(st);
  });
  if (!st.mapsRestored && !st.aliasesLoaded) {
    const staged = new Map(st.graduatedAliases);
    for (const alias of stored.graduatedAliases) {
      if (!staged.has(alias.sourcePath)) {
        staged.set(alias.sourcePath, alias);
      }
    }
    const fs = st.fs ?? fallbackFs ?? (await st.getRuntime().catch(() => null))?.fs ?? null;
    let tempLiftSeq = computeReadonlyMaxStoredSeq(st, stored);
    for (const rec of st.durableManualSuppressions) {
      const effectiveSeq = resolveReadonlyEffectiveSuppressionSeq(rec, stored, st, () => ++tempLiftSeq);
      const committed = fs !== null ? await isDurableSuppressionCommittedOnDisk(fs, rec) : rec.committedOnDisk;
      if (!committed) continue;
      if (rec.event.kind === "hard_delete" || rec.event.kind === "trash") {
        const curInfo = fs !== null ? await fs.lstatEntry(rec.event.sourcePath) : null;
        if (!rec.preSourceIsSymlink && isMatchingDirectory(curInfo, rec.preSourceIdentity)) continue;
      }
      applyManualMutationToMaps({
        event: rec.event,
        intents: new Map(),
        graduatedAliases: staged,
        maxMutationSeq: effectiveSeq,
        onStowIntent: () => {},
      });
    }
    for (const ev of st.preReconcileManualMutations) {
      applyManualMutationToMaps({
        event: ev,
        intents: new Map(),
        graduatedAliases: staged,
        onStowIntent: () => {},
      });
    }
    st.publishAliases(staged);
    st.aliasesLoaded = true;
  }
  return stored;
}

export async function resolveGraduatedTargetForCore(
  st: SchedulerStateCore,
  cwd: string | null,
): Promise<string | null> {
  if (!st.mapsRestored && !st.aliasesLoaded) {
    await st.ensureInitialDiskLoaded().catch(() => {});
  }
  const run = async (): Promise<string | null> => {
    if ((!st.mapsRestored && !st.aliasesLoaded) || st.graduatedAliases.size === 0) return null;
    const fs = st.fs ?? (await st.getRuntime())?.fs ?? null;
    if (fs === null) return null;
    const verified = await verifyGraduatedAliasOnDisk({
      aliases: st.graduatedAliases,
      fs,
      cwd,
      onPruned: () => {
        if (st.mapsRestored) st.queuePersist();
      },
    });
    return verified?.canonicalCwd ?? null;
  };
  if (st.fsMoveFence !== undefined) return st.fsMoveFence.runExclusive([FS_MOVE_FENCE_KEY], run);
  return run();
}

export function reconcileLoadedMutationSeqAndScope(
  st: SchedulerStateCore,
  stored: PersistedStateFile,
): boolean {
  const activeJournalIds = new Set(st.durableManualSuppressions.map((r) => r.id));
  for (const [id, seq] of Object.entries(stored.liftedSuppressionSeqById ?? {})) {
    if (activeJournalIds.has(id) && !st.liftedSuppressionSeqById.has(id)) {
      st.liftedSuppressionSeqById.set(id, seq);
    }
  }
  for (const id of [...st.liftedSuppressionSeqById.keys()]) {
    if (!activeJournalIds.has(id)) st.liftedSuppressionSeqById.delete(id);
  }
  let maxSeq = Math.max(
    st.mutationSeq,
    stored.mutationSeq ?? 0,
    ...stored.graduatedAliases.map((a) => a.mutationSeq ?? 0),
    ...stored.pendingRecoveryOpens.map((r) => r.mutationSeq ?? 0),
    ...st.liftedSuppressionSeqById.values(),
    ...st.durableManualSuppressions.filter((r) => r.pendingStateSeqLift !== true).map((r) => r.mutationSeq),
  );
  let liftedAny = false;
  for (const rec of st.durableManualSuppressions) {
    if (rec.pendingStateSeqLift === true) {
      const priorLifted = st.liftedSuppressionSeqById.get(rec.id);
      if (priorLifted !== undefined) {
        rec.mutationSeq = priorLifted;
        rec.pendingStateSeqLift = false;
      } else {
        maxSeq += 1;
        rec.mutationSeq = maxSeq;
        rec.pendingStateSeqLift = false;
        st.liftedSuppressionSeqById.set(rec.id, maxSeq);
        liftedAny = true;
      }
    }
  }
  st.mutationSeq = maxSeq;
  const storedIds = stored.intents.map((i) => i.id);
  for (const rec of st.durableManualSuppressions) {
    if (rec.scopedIntentIds === null) rec.scopedIntentIds = storedIds;
    if (rec.affectedIntentIds === null) {
      rec.affectedIntentIds = stored.intents
        .filter((i) => journalRecordOverlapsPair(rec, i.sourcePath, i.targetPath))
        .map((i) => i.id);
    }
  }
  return liftedAny;
}

export async function flushSuppressionJournalBestEffort(st: SchedulerStateCore): Promise<void> {
  try {
    await writeSuppressionJournalAtomic(st.suppressionPath, st.durableManualSuppressions);
  } catch (error) {
    void error;
  }
}

export function buildPersistedStateSnapshotFromCore(st: SchedulerStateCore): PersistedStateFile {
  const sortedWtEntries = [...st.worktreeSourceByPath.entries()]
    .sort((a, b) => (st.worktreeWriteSeqByKey.get(a[0]) ?? 0) - (st.worktreeWriteSeqByKey.get(b[0]) ?? 0))
    .map(([path, sourceCheckout]) => ({ path, sourceCheckout }));
  const persistedKnownWorkspaces: Record<string, { readonly cwd: string; readonly projectId: string }> = {};
  for (const [wsId, info] of st.knownWorkspacePaths.entries()) {
    persistedKnownWorkspaces[wsId] = { cwd: info.cwd, projectId: info.projectId };
  }
  const persistedKnownLiveAgents: Record<string, { readonly cwd: string; readonly workspaceId: string | null }> = {};
  const persistedKnownAgentLocations: Record<string, KnownAgentLocation> = {};
  for (const [agId, info] of st.knownAgentPaths.entries()) {
    if (st.lineage.foreignChildIds.has(agId)) continue;
    persistedKnownAgentLocations[agId] = { cwd: info.cwd, workspaceId: info.workspaceId, isLive: info.isLive };
    if (info.isLive) persistedKnownLiveAgents[agId] = { cwd: info.cwd, workspaceId: info.workspaceId };
  }
  const cleanRecovery = [...st.pendingRecoveryOpens.values()].map((r) => ({
    targetPath: r.targetPath,
    graduatedFromPath: r.graduatedFromPath,
    expectedIno: r.expectedIno,
    expectedDeviceId: r.expectedDeviceId,
    recordedAtMs: r.recordedAtMs,
    ...(r.mutationSeq !== undefined ? { mutationSeq: r.mutationSeq } : {}),
  }));
  return {
    version: 1,
    mutationSeq: st.mutationSeq,
    liftedSuppressionSeqById: Object.fromEntries(st.liftedSuppressionSeqById),
    intents: serializeIntents(st.intents.values()),
    pendingRecoveryOpens: cleanRecovery,
    graduatedAliases: [...st.graduatedAliases.values()],
    ...st.lineage.serializeLineage(),
    retiredLiveAgentIds: [...st.retiredLiveAgentIds],
    reopenedLiveAgentIds: [...st.reopenedLiveAgentIds],
    persistedWorktreeSources: sortedWtEntries,
    persistedKnownWorkspaces,
    persistedKnownLiveAgents,
    persistedKnownAgentLocations,
  };
}

export function reconcileCanonicalWorktreeKeys(st: SchedulerStateCore, canonicalRealpath: string): void {
  const matching: string[] = [];
  for (const k of st.worktreeSourceByPath.keys()) {
    const canon = st.fs !== undefined ? st.verifiedCanonicalWorktreePath(k) : k;
    if (canon === canonicalRealpath) matching.push(k);
  }
  if (matching.length <= 1) return;
  let winner = matching[0]!;
  let winnerSeq = st.worktreeWriteSeqByKey.get(winner) ?? -Infinity;
  for (let i = 1; i < matching.length; i += 1) {
    const seq = st.worktreeWriteSeqByKey.get(matching[i]!) ?? -Infinity;
    if (seq > winnerSeq) {
      winner = matching[i]!;
      winnerSeq = seq;
    }
  }
  for (const k of matching) {
    if (k === winner) continue;
    st.worktreeSourceByPath.delete(k);
    st.worktreeRealpathByKey.delete(k);
    st.worktreePendingAttemptByKey.delete(k);
  }
}

export async function lookupWorkspaceRealpathForCore(
  st: SchedulerStateCore,
  wsId: string,
  options?: { readonly suppressRecompute?: boolean },
): Promise<void> {
  const cur = st.knownWorkspacePaths.get(wsId);
  if (cur === undefined || st.fs === undefined) return;
  const attemptSeq = ++st.workspaceRealpathAttemptSeq;
  st.knownWorkspacePaths.set(wsId, { ...cur, pendingAttemptSeq: attemptSeq });
  let nextFields: Pick<KnownWorkspaceEntry, "realCwd" | "realpathState" | "realpathPending">;
  let cachedEntry: CachedRealpathEntry;
  try {
    const r = normalizePosix(await st.fs.realpath(cur.cwd));
    nextFields = { realCwd: r, realpathState: "resolved", realpathPending: false };
    cachedEntry = { state: "resolved", canonicalPath: r };
  } catch (err) {
    if (!isMissingPathError(err)) return;
    nextFields = { realCwd: null, realpathState: "missing", realpathPending: false };
    cachedEntry = { state: "missing" };
  }
  const latest = st.knownWorkspacePaths.get(wsId);
  if (latest === undefined || latest.writeSeq !== cur.writeSeq || latest.pendingAttemptSeq !== attemptSeq) return;
  st.knownWorkspacePaths.set(wsId, { ...latest, ...nextFields });
  st.targetRealpathByRawPath.set(cur.cwd, cachedEntry);
  st.basePathRealpathByRawPath.set(cur.cwd, cachedEntry);
  if (options?.suppressRecompute !== true) {
    st.lineageSeq += 1;
    st.recomputeAllIntentsFromCaches();
    st.queuePersist();
  }
}

export async function lookupWorktreeKeyRealpathBestEffort(
  st: SchedulerStateCore,
  params: { readonly normPath: string; readonly normSrc: string; readonly writeSeq: number; readonly attemptSeq: number },
): Promise<void> {
  if (st.fs === undefined) return;
  const { normPath, normSrc, writeSeq, attemptSeq } = params;
  let changed = false;
  try {
    const realWt = normalizePosix(await st.fs.realpath(normPath));
    if (
      st.worktreeWriteSeqByKey.get(normPath) === writeSeq &&
      st.worktreePendingAttemptByKey.get(normPath) === attemptSeq
    ) {
      st.worktreeRealpathByKey.set(normPath, { canonicalPath: realWt, writeSeq });
      st.targetRealpathByRawPath.set(normPath, { state: "resolved", canonicalPath: realWt });
      reconcileCanonicalWorktreeKeys(st, realWt);
      changed = true;
    }
  } catch (error) {
    if (isMissingPathError(error) && st.worktreeWriteSeqByKey.get(normPath) === writeSeq) {
      st.targetRealpathByRawPath.set(normPath, { state: "missing" });
    }
  }
  try {
    const realSrc = normalizePosix(await st.fs.realpath(normSrc));
    st.sourceCheckoutRealpathByRawPath.set(normSrc, { state: "resolved", canonicalPath: realSrc });
    changed = true;
  } catch (error) {
    if (isMissingPathError(error)) {
      st.sourceCheckoutRealpathByRawPath.set(normSrc, { state: "missing" });
      changed = true;
    }
  }
  if (changed) {
    st.lineageSeq += 1;
    st.recomputeAllIntentsFromCaches();
    st.queuePersist();
  }
}
