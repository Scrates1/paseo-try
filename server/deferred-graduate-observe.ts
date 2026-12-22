import {
  buildClosureHookRecords,
  collectExtendedSessionClosure,
  collectRetainedRawCarrierCwds,
  copyResolvedMapMetadata,
  evaluateDeferredGraduateReadiness,
  evaluateTreeFixedPoint,
  externalWorkspaces,
  anchorKeys,
  isResolvedPathEntryMissing,
  isResolvedPathMapComplete,
  normalizeDeferredPath,
  normalizePosix,
} from "../shared/try-core/index.ts";
import type {
  ArchivedLineageSnapshot,
  CachedRealpathEntry,
  DeferredGraduateDecision,
  EventLineageTracker,
  ExtendedSessionClosure,
  HostSnapshot,
  KnownAgentLocation,
  KnownWorkspaceEntry,
  MutableIntent,
  ResolvedPathMap,
} from "../shared/try-core/index.ts";
import { pruneSupersededHookRecordsOnCompletePoll } from "./deferred-graduate-hooks.ts";
import type { SchedulerRuntimeContext } from "./deferred-graduate-store.ts";

export interface ObservationToken {
  readonly obsSeq: number;
  readonly appliedObsSeqAtStart: number;
  readonly lineageSeqAtStart: number;
  readonly activitySeqAtObsStart: number;
}

export interface AcceptedObservationResult {
  readonly acceptedObsSeq: number;
  readonly acceptedLineageSeq: number;
  readonly activitySeqAtObsStart: number;
  readonly snapshot: HostSnapshot;
  readonly archivedLineage: ArchivedLineageSnapshot | undefined;
  readonly sanitizedResolved: ResolvedPathMap;
  readonly closuresBySource: ReadonlyMap<string, ExtendedSessionClosure>;
}

export interface SchedulerCachesView {
  readonly hasFilesystem: boolean;
  readonly pluginBootAtMs: number;
  readonly lineage: EventLineageTracker;
  readonly intents: Map<string, MutableIntent>;
  readonly knownProjectPaths: Map<string, string>;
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
  readonly nextWorkspaceWriteSeq: () => number;
  readonly nextWorkspaceAttemptSeq: () => number;
  readonly nextWorktreeAttemptSeq: () => number;
  readonly bumpAgentLivenessSeq: (agentId: string) => void;
  readonly startWorkspaceRealpathLookup: (wsId: string) => Promise<void>;
  readonly verifiedCanonicalWorktreePath: (wtKey: string) => string | null;
  readonly reconcileCanonicalWorktreeClass: (canonicalRealpath: string) => void;
}

/** Pure read-only sanitized resolved map (mutates zero scheduler caches). */
export function buildSanitizedResolvedMap(params: {
  readonly rawResolved: ResolvedPathMap;
  readonly wtWriteSeqAtStart: ReadonlyMap<string, number>;
  readonly caches: Pick<
    SchedulerCachesView,
    "worktreeSourceByPath" | "worktreeWriteSeqByKey" | "verifiedCanonicalWorktreePath"
  >;
}): Map<string, string | null> {
  const sanitized = new Map<string, string | null>(params.rawResolved);
  copyResolvedMapMetadata(params.rawResolved, sanitized);
  const allWtKeys = new Set<string>([
    ...params.wtWriteSeqAtStart.keys(),
    ...params.caches.worktreeSourceByPath.keys(),
  ]);
  for (const wtKey of allWtKeys) {
    const unchanged =
      params.caches.worktreeSourceByPath.has(wtKey) &&
      params.caches.worktreeWriteSeqByKey.get(wtKey) === params.wtWriteSeqAtStart.get(wtKey);
    if (!unchanged) {
      sanitized.set(wtKey, params.caches.verifiedCanonicalWorktreePath(wtKey));
    }
  }
  return sanitized;
}

export function buildVerifiedWorktreeRealpathMap(caches: SchedulerCachesView): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const wtKey of caches.worktreeSourceByPath.keys()) {
    const canon = caches.verifiedCanonicalWorktreePath(wtKey);
    if (canon !== null) map.set(wtKey, canon);
  }
  return map;
}

export function updateRealpathCacheEntry(
  cache: Map<string, CachedRealpathEntry>,
  rawKey: string,
  sanitizedResolved: ResolvedPathMap,
): void {
  if (!sanitizedResolved.has(rawKey)) return;
  const val = sanitizedResolved.get(rawKey);
  if (typeof val === "string") {
    cache.set(rawKey, { state: "resolved", canonicalPath: normalizePosix(val) });
  } else if (val === null && isResolvedPathEntryMissing(sanitizedResolved, rawKey)) {
    cache.set(rawKey, { state: "missing" });
  } else {
    cache.delete(rawKey);
  }
}

export function installWorktreeRealpathsFromPoll(params: {
  readonly sanitizedResolved: ResolvedPathMap;
  readonly wtWriteSeqAtStart: ReadonlyMap<string, number>;
  readonly caches: SchedulerCachesView;
}): void {
  const { sanitizedResolved, wtWriteSeqAtStart, caches } = params;
  const canonicals = new Set<string>();
  for (const wtKey of [...caches.worktreeSourceByPath.keys()]) {
    if (caches.worktreeWriteSeqByKey.get(wtKey) !== wtWriteSeqAtStart.get(wtKey)) continue;
    if (!sanitizedResolved.has(wtKey)) continue;
    caches.worktreePendingAttemptByKey.set(wtKey, caches.nextWorktreeAttemptSeq());
    const val = sanitizedResolved.get(wtKey);
    if (typeof val === "string") {
      const canon = normalizePosix(val);
      caches.worktreeRealpathByKey.set(wtKey, { canonicalPath: canon, writeSeq: caches.worktreeWriteSeqByKey.get(wtKey)! });
      canonicals.add(canon);
    } else {
      caches.worktreeRealpathByKey.delete(wtKey);
    }
  }
  for (const canon of canonicals) caches.reconcileCanonicalWorktreeClass(canon);
}

export function updateAllRealpathCachesFromSanitized(params: {
  readonly snapshot: HostSnapshot;
  readonly archivedLineage: ArchivedLineageSnapshot | undefined;
  readonly sanitizedResolved: ResolvedPathMap;
  readonly caches: SchedulerCachesView;
}): void {
  const { snapshot, archivedLineage, sanitizedResolved, caches } = params;
  const normAdd = (set: Set<string>, raw: string | null | undefined): void => {
    const n = normalizeDeferredPath(raw);
    if (n !== null) set.add(n);
  };
  const carrierCwds = new Set<string>([
    ...collectRetainedRawCarrierCwds(caches.intents.values()),
    ...caches.archivedCarrierRealpathByRawCwd.keys(),
  ]);
  for (const a of snapshot.agents) normAdd(carrierCwds, a.cwd);
  for (const r of archivedLineage?.records ?? []) normAdd(carrierCwds, r.cwd);
  for (const rawCwd of carrierCwds) updateRealpathCacheEntry(caches.archivedCarrierRealpathByRawCwd, rawCwd, sanitizedResolved);

  const targetPaths = new Set<string>([...caches.targetRealpathByRawPath.keys()]);
  const srcCheckouts = new Set<string>([...caches.sourceCheckoutRealpathByRawPath.keys(), ...caches.worktreeSourceByPath.values()]);
  const basePaths = new Set<string>([...caches.basePathRealpathByRawPath.keys()]);
  for (const p of snapshot.projects) normAdd(basePaths, p.rootPath);
  for (const a of snapshot.agents) normAdd(basePaths, a.cwd);
  for (const r of archivedLineage?.records ?? []) normAdd(basePaths, r.cwd);
  for (const a of caches.knownAgentPaths.values()) normAdd(basePaths, a.cwd);
  for (const intent of caches.intents.values()) {
    normAdd(basePaths, intent.sourcePath);
    for (const a of intent.persistedSourceAliases) normAdd(basePaths, a);
    for (const list of [intent.closureRecords, intent.speculativeClosureRecords, intent.anchoredClosureRecords, intent.hookRecords, intent.anchoredHookRecords]) {
      for (const r of list) {
        normAdd(targetPaths, r.requiredWorktreeSource?.rawTargetPath);
        normAdd(srcCheckouts, r.requiredWorktreeSource?.sourceCheckout);
        for (const bp of r.addBasePaths ?? []) normAdd(basePaths, bp);
        for (const p of r.addPaths ?? []) normAdd(basePaths, p);
        normAdd(basePaths, r.requiredPathWithin?.rawAnchorPath);
        normAdd(basePaths, r.requiredPathWithin?.rawCandidatePath);
      }
    }
  }
  for (const tp of targetPaths) updateRealpathCacheEntry(caches.targetRealpathByRawPath, tp, sanitizedResolved);
  for (const sc of srcCheckouts) updateRealpathCacheEntry(caches.sourceCheckoutRealpathByRawPath, sc, sanitizedResolved);
  for (const bp of basePaths) updateRealpathCacheEntry(caches.basePathRealpathByRawPath, bp, sanitizedResolved);
}

function workspaceRealpathFieldsFromMap(
  normW: string,
  sanitizedResolved: ResolvedPathMap,
  hasFilesystem: boolean,
): Pick<KnownWorkspaceEntry, "realCwd" | "realpathState" | "realpathPending"> {
  if (!hasFilesystem) return { realCwd: normW, realpathState: "resolved", realpathPending: false };
  const val = sanitizedResolved.get(normW);
  if (typeof val === "string") return { realCwd: normalizePosix(val), realpathState: "resolved", realpathPending: false };
  if (val === null && isResolvedPathEntryMissing(sanitizedResolved, normW)) {
    return { realCwd: null, realpathState: "missing", realpathPending: false };
  }
  return { realCwd: null, realpathState: "pending", realpathPending: true };
}

function pruneOrRefreshKnownMapsOnPoll(params: {
  readonly snapshot: HostSnapshot;
  readonly sanitizedResolved: ResolvedPathMap;
  readonly wsWriteSeqAtStart: ReadonlyMap<string, number>;
  readonly caches: SchedulerCachesView;
}): void {
  const { snapshot, sanitizedResolved, wsWriteSeqAtStart, caches } = params;
  const snapWsIds = new Set(snapshot.workspaces.map((w) => w.workspaceId));
  const liveSnapAgentIds = new Set(snapshot.agents.map((a) => a.agentId));
  if (snapshot.observationComplete) {
    for (const [wId, cur] of [...caches.knownWorkspacePaths.entries()]) {
      if (!snapWsIds.has(wId) && cur.writeSeq === wsWriteSeqAtStart.get(wId)) {
        caches.knownWorkspacePaths.delete(wId);
      }
    }
    for (const [agId, curAg] of [...caches.knownAgentPaths.entries()]) {
      if (liveSnapAgentIds.has(agId)) continue;
      const inBootReopen =
        caches.reopenedLiveAgentIds.has(agId) && caches.inBootAgentLivenessTransition.get(agId) === "live";
      if (inBootReopen) continue;
      caches.reopenedLiveAgentIds.delete(agId);
      if (curAg.isLive) caches.retiredLiveAgentIds.add(agId);
      caches.knownAgentPaths.set(agId, { ...curAg, isLive: false });
    }
    return;
  }
  for (const [wId, cur] of [...caches.knownWorkspacePaths.entries()]) {
    if (!snapWsIds.has(wId) && cur.writeSeq === wsWriteSeqAtStart.get(wId) && sanitizedResolved.has(cur.cwd)) {
      caches.knownWorkspacePaths.set(wId, {
        ...cur,
        ...workspaceRealpathFieldsFromMap(cur.cwd, sanitizedResolved, caches.hasFilesystem),
        pendingAttemptSeq: caches.nextWorkspaceAttemptSeq(),
      });
    }
  }
}

export function refreshKnownHostMapsWithRealpath(params: {
  readonly snapshot: HostSnapshot;
  readonly archivedLineage: ArchivedLineageSnapshot | undefined;
  readonly sanitizedResolved: ResolvedPathMap;
  readonly wsWriteSeqAtStart: ReadonlyMap<string, number>;
  readonly caches: SchedulerCachesView;
}): void {
  const { snapshot, archivedLineage, sanitizedResolved, wsWriteSeqAtStart, caches } = params;
  for (const p of snapshot.projects) {
    const n = normalizeDeferredPath(p.rootPath);
    if (n !== null) caches.knownProjectPaths.set(p.projectId, n);
  }
  pruneOrRefreshKnownMapsOnPoll({ snapshot, sanitizedResolved, wsWriteSeqAtStart, caches });

  for (const w of snapshot.workspaces) {
    const normW = normalizeDeferredPath(w.cwd);
    if (normW === null) continue;
    const cur = caches.knownWorkspacePaths.get(w.workspaceId);
    if (cur !== undefined && cur.writeSeq !== wsWriteSeqAtStart.get(w.workspaceId)) continue;
    caches.knownWorkspacePaths.set(w.workspaceId, {
      cwd: normW,
      ...workspaceRealpathFieldsFromMap(normW, sanitizedResolved, caches.hasFilesystem),
      writeSeq: caches.nextWorkspaceWriteSeq(),
      pendingAttemptSeq: caches.nextWorkspaceAttemptSeq(),
      projectId: w.projectId,
    });
  }
  for (const [wsId, cur] of caches.knownWorkspacePaths.entries()) {
    if (cur.realpathState === "pending") void caches.startWorkspaceRealpathLookup(wsId);
  }
  for (const rec of archivedLineage?.records ?? []) {
    if (rec.hasForeignParent === true || caches.lineage.foreignChildIds.has(rec.agentId)) continue;
    const normC = normalizeDeferredPath(rec.cwd);
    if (normC === null) continue;
    const existing = caches.knownAgentPaths.get(rec.agentId);
    if (existing === undefined || (existing.isLive === false && !caches.inBootAgentLocationIds.has(rec.agentId))) {
      caches.knownAgentPaths.set(rec.agentId, { cwd: normC, workspaceId: rec.workspaceId ?? null, isLive: false });
    }
  }
  for (const a of snapshot.agents) {
    const normC = normalizeDeferredPath(a.cwd);
    if (normC !== null) {
      caches.knownAgentPaths.set(a.agentId, { cwd: normC, workspaceId: a.workspaceId, isLive: true });
    }
    caches.bumpAgentLivenessSeq(a.agentId);
    caches.reopenedLiveAgentIds.delete(a.agentId);
    caches.inBootAgentLivenessTransition.delete(a.agentId);
    caches.retiredLiveAgentIds.delete(a.agentId);
  }
}

export function buildKnownLiveAgentIds(caches: SchedulerCachesView): Set<string> {
  const out = new Set<string>();
  for (const [id, info] of caches.knownAgentPaths.entries()) {
    if (info.isLive && !caches.retiredLiveAgentIds.has(id) && !caches.lineage.foreignChildIds.has(id)) {
      out.add(id);
    }
  }
  return out;
}

function replaceSet(target: Set<string>, next: Iterable<string>): void {
  target.clear();
  for (const v of next) target.add(v);
}

export function recomputeIntentFromCaches(intent: MutableIntent, caches: SchedulerCachesView): void {
  const verifiedWtMap = buildVerifiedWorktreeRealpathMap(caches);
  const aliases = caches.sourceAliasesBySource.get(intent.sourcePath) ?? intent.persistedSourceAliases;
  const effectiveRecords = [...intent.closureRecords, ...intent.speculativeClosureRecords, ...intent.hookRecords];
  const anchoredRecords = [...intent.anchoredClosureRecords, ...intent.anchoredHookRecords];
  const shared = {
    sourcePath: intent.sourcePath,
    sourceAliases: aliases,
    foreignChildIds: caches.lineage.foreignChildIds,
    verifiedEdges: caches.lineage.verifiedEdges,
    hookVerifiedEdges: caches.lineage.hookVerifiedEdges,
    disputedParentsByChild: caches.lineage.disputedParentsByChild,
    effectiveParentsOf: (id: string) => caches.lineage.effectiveParentsOf(id),
    knownWorkspacePaths: caches.knownWorkspacePaths,
    knownAgentPaths: caches.knownAgentPaths,
    worktreeSourceByPath: caches.worktreeSourceByPath,
    worktreeWriteSeqByKey: caches.worktreeWriteSeqByKey,
    verifiedWorktreeRealpathMap: verifiedWtMap,
    basePathRealpathByRawPath: caches.basePathRealpathByRawPath,
    targetRealpathByRawPath: caches.targetRealpathByRawPath,
    archivedCarrierRealpathByRawCwd: caches.archivedCarrierRealpathByRawCwd,
    sourceCheckoutRealpathByRawPath: caches.sourceCheckoutRealpathByRawPath,
    retiredLiveAgentIds: caches.retiredLiveAgentIds,
    reopenedLiveAgentIds: caches.reopenedLiveAgentIds,
    hasFilesystem: caches.hasFilesystem,
  };
  const eff = evaluateTreeFixedPoint({
    ...shared,
    records: effectiveRecords,
    anchoredMode: false,
    legacyRestoredSpeculative: intent.legacyRestoredSpeculative ?? null,
  });
  const anc = evaluateTreeFixedPoint({
    ...shared,
    records: anchoredRecords,
    anchoredMode: true,
    legacyRestoredSpeculative: null,
  });

  replaceSet(intent.knownBaseAgentIds, eff.baseAgentIds);
  replaceSet(intent.knownBaseWorkspaceIds, eff.baseWorkspaceIds);
  replaceSet(intent.knownBasePaths, eff.basePaths);
  replaceSet(intent.knownProjectIds, eff.projectIds);
  replaceSet(intent.knownTreeAgentIds, eff.treeAgentIds);
  replaceSet(intent.knownTreeWorkspaceIds, eff.treeWorkspaceIds);
  replaceSet(intent.knownTreePaths, eff.treePaths);

  replaceSet(intent.anchoredBaseAgentIds, anc.baseAgentIds);
  replaceSet(intent.anchoredBaseWorkspaceIds, anc.baseWorkspaceIds);
  replaceSet(intent.anchoredBasePaths, anc.basePaths);
  replaceSet(intent.anchoredProjectIds, anc.projectIds);
  replaceSet(intent.anchoredTreeAgentIds, anc.treeAgentIds);
  replaceSet(intent.anchoredTreeWorkspaceIds, anc.treeWorkspaceIds);
  replaceSet(intent.anchoredTreePaths, anc.treePaths);
}

export function buildExtendedClosureForIntent(params: {
  readonly sourcePath: string;
  readonly anchors: readonly string[];
  readonly snapshot: HostSnapshot;
  readonly archivedLineage: ArchivedLineageSnapshot | undefined;
  readonly sanitizedResolved: ResolvedPathMap;
  readonly caches: SchedulerCachesView;
}): ExtendedSessionClosure {
  const { anchors, snapshot, archivedLineage, sanitizedResolved, caches } = params;
  return collectExtendedSessionClosure({
    snapshot,
    anchors,
    resolved: sanitizedResolved,
    ...(archivedLineage !== undefined ? { archivedLineage: archivedLineage.records } : {}),
    pluginBootAtMs: caches.pluginBootAtMs,
    eventParentEdges: caches.lineage.verifiedEdges,
    hookVerifiedEdges: caches.lineage.hookVerifiedEdges,
    unverifiedEventEdges: caches.lineage.unverifiedEdges,
    incompletePollEdges: caches.lineage.incompletePollEdges,
    legacyUnprovenEdges: caches.lineage.legacyUnprovenEdges,
    disputedParentsByChild: caches.lineage.disputedParentsByChild,
    foreignChildIds: caches.lineage.foreignChildIds,
    worktreeSourceByPath: caches.worktreeSourceByPath,
    worktreeWriteSeqByKey: caches.worktreeWriteSeqByKey,
    reopenedLiveAgentIds: caches.reopenedLiveAgentIds,
    knownLiveAgentIds: buildKnownLiveAgentIds(caches),
  });
}

export function applyObservationToIntents(params: {
  readonly snapshot: HostSnapshot;
  readonly archivedLineage: ArchivedLineageSnapshot | undefined;
  readonly sanitizedResolved: ResolvedPathMap;
  readonly caches: SchedulerCachesView;
  readonly extraIntents?: readonly MutableIntent[];
}): Map<string, ExtendedSessionClosure> {
  const { snapshot, archivedLineage, sanitizedResolved, caches } = params;
  const bothComplete = snapshot.observationComplete && (archivedLineage === undefined || archivedLineage.complete);
  const allIntents = [...caches.intents.values(), ...(params.extraIntents ?? [])];
  const closures = new Map<string, ExtendedSessionClosure>();
  const knownLive = buildKnownLiveAgentIds(caches);

  for (const intent of allIntents) {
    const aliases = caches.sourceAliasesBySource.get(intent.sourcePath) ?? intent.persistedSourceAliases ?? [intent.sourcePath];
    intent.persistedSourceAliases = [...aliases];
    const closure = buildExtendedClosureForIntent({
      sourcePath: intent.sourcePath,
      anchors: aliases,
      snapshot,
      archivedLineage,
      sanitizedResolved,
      caches,
    });
    closures.set(intent.sourcePath, closure);

    const records = buildClosureHookRecords({
      sourcePath: intent.sourcePath,
      snapshot,
      ...(archivedLineage !== undefined ? { archivedLineage: archivedLineage.records } : {}),
      foreignChildIds: caches.lineage.foreignChildIds,
      reopenedLiveAgentIds: caches.reopenedLiveAgentIds,
      knownLiveAgentIds: knownLive,
      worktreeSourceByPath: caches.worktreeSourceByPath,
      verifiedEdges: caches.lineage.verifiedEdges,
      hookVerifiedEdges: caches.lineage.hookVerifiedEdges,
      unverifiedEdges: caches.lineage.unverifiedEdges,
      incompletePollEdges: caches.lineage.incompletePollEdges,
      legacyUnprovenEdges: caches.lineage.legacyUnprovenEdges,
      disputedParentsByChild: caches.lineage.disputedParentsByChild,
      effectiveParentsOf: (id) => caches.lineage.effectiveParentsOf(id),
    });
    if (bothComplete) {
      intent.closureRecords = records;
      intent.speculativeClosureRecords = [];
      intent.anchoredClosureRecords = records;
      intent.legacyRestoredSpeculative = null;
    } else {
      intent.speculativeClosureRecords = records;
    }
  }
  if (snapshot.observationComplete) {
    pruneSupersededHookRecordsOnCompletePoll({
      intents: allIntents,
      snapshot,
      retiredLiveAgentIds: caches.retiredLiveAgentIds,
    });
  }
  for (const intent of allIntents) recomputeIntentFromCaches(intent, caches);
  return closures;
}

export async function evaluateSingleIntentTick(params: {
  readonly rt: SchedulerRuntimeContext;
  readonly intent: MutableIntent;
  readonly obs: AcceptedObservationResult;
  readonly isLive: () => MutableIntent | null;
  readonly isObsStillFresh: () => boolean;
  readonly admissionStateFor: (intent: MutableIntent) => { readonly blocking: boolean; readonly ambiguous: boolean };
  readonly aliasesForIntent: (intent: MutableIntent) => readonly string[];
}): Promise<{ readonly current: MutableIntent; readonly decision: DeferredGraduateDecision } | null> {
  const sourcePath = params.intent.sourcePath;
  const ext = params.obs.closuresBySource.get(sourcePath);
  if (ext === undefined || !params.isObsStillFresh() || params.isLive() === null) return null;

  let queuesComplete = true;
  let queuedMessageCount = 0;
  if (params.rt.host.observeAgentQueues !== undefined) {
    const queueIds = [...new Set([...ext.allAgents, ...ext.potentialDisputedAgents].map((a) => a.agentId))];
    const queues = await params.rt.host.observeAgentQueues(queueIds);
    queuesComplete = queues.complete;
    for (const n of queues.counts.values()) queuedMessageCount += n;
  }
  if (!params.isObsStillFresh() || params.isLive() === null) return null;

  const srcInfo = await params.rt.fs.lstatEntry(sourcePath);
  if (!params.isObsStillFresh() || params.isLive() === null) return null;

  const targetExists = await params.rt.fs.lexists(params.intent.targetPath);
  const current = params.isLive();
  if (current === null || !params.isObsStillFresh()) return null;

  const aliases = params.aliasesForIntent(current);
  const targetKeys = anchorKeys(aliases, params.obs.sanitizedResolved);
  const decision = evaluateDeferredGraduateReadiness({
    closure: ext,
    observationComplete:
      params.obs.snapshot.observationComplete && isResolvedPathMapComplete(params.obs.sanitizedResolved),
    archivedLineageComplete: params.obs.archivedLineage?.complete ?? true,
    queuesComplete,
    queuedMessageCount,
    hasBlockingAdmissions: params.admissionStateFor(current).blocking,
    hasAmbiguousAdmissions: params.admissionStateFor(current).ambiguous,
    sourceInfo: srcInfo,
    expectedIdentity: { deviceId: current.expectedDeviceId, ino: current.expectedIno },
    targetExists,
    hasSharedExternalWorkspace: externalWorkspaces(ext.base, targetKeys, params.obs.sanitizedResolved).length > 0,
  });
  return { current, decision };
}
