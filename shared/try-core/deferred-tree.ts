/**
 * Pure zero-dependency tree fixed-point, worktree discovery, and Stage-1/Stage-2
 * symbolic HookTreeRecord emission & replay for deferred auto-graduate.
 */

import { isAbsolutePosix, isObservedSameOrSubpath, normalizeObservedPath, normalizePosix, observedPathsOverlap } from "./posix-path.ts";
import { keysWithin, pathKeys } from "./session-graph.ts";
import type { ResolvedPathMap, SessionClosure } from "./session-graph.ts";
import type {
  ArchivedAgentLineageRecord,
  CachedRealpathEntry,
  HookTreeRecord,
  IntentTreeSets,
  KnownAgentPathMap,
  KnownWorkspaceEntry,
  KnownWorkspacePathMap,
  LiveWorkspaceSummary,
} from "./types.ts";

export { buildClosureHookRecords, type BuildClosureRecordsParams } from "./deferred-tree-records.ts";

function norm(raw: string): string {
  return normalizePosix(raw);
}

function normOpt(raw: string | null | undefined): string | null {
  return normalizeObservedPath(raw);
}

function overlap(a: string, b: string): boolean {
  return observedPathsOverlap(a, b);
}

/** Strict error-code check for missing/cyclic paths (never matches err.message). */
export function isMissingPathError(err: unknown): boolean {
  if (err === null || typeof err !== "object" || !("code" in err)) return false;
  const code = (err as { readonly code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

export function collectBaseCheckoutPaths(anchors: readonly string[], treeBase: SessionClosure): string[] {
  const raw = [
    ...anchors,
    ...treeBase.workspaces.map((w) => w.cwd),
    ...treeBase.projects.map((p) => p.rootPath),
  ];
  const out = new Set<string>();
  for (const p of raw) {
    const n = normOpt(p);
    if (n !== null && isAbsolutePosix(n)) out.add(n);
  }
  return [...out];
}

export interface WorktreeSourceMatch {
  readonly worktreeKey: string;
  readonly worktreeCanonical: string;
  readonly sourceCheckout: string;
}

function expandTargetKeys(targetPaths: readonly string[], resolved?: ResolvedPathMap): string[] {
  const wsKeys: string[] = [];
  for (const tp of targetPaths) {
    const normTp = normOpt(tp);
    if (normTp === null) continue;
    if (resolved !== undefined && resolved.has(normTp)) {
      const realTp = resolved.get(normTp);
      if (typeof realTp === "string") wsKeys.push(norm(realTp));
    } else {
      wsKeys.push(normTp);
    }
  }
  return wsKeys;
}

function resolveWorktreeKeyCanonical(params: {
  readonly normWt: string;
  readonly resolved?: ResolvedPathMap;
  readonly requireVerifiedCanonical?: boolean;
}): string | null {
  if (params.resolved !== undefined && params.resolved.has(params.normWt)) {
    const resolvedWt = params.resolved.get(params.normWt);
    return typeof resolvedWt === "string" ? norm(resolvedWt) : null;
  }
  if (params.requireVerifiedCanonical === true) return null;
  return params.normWt;
}

function pathPrefixMatches(kWs: string, kWt: string): boolean {
  return isObservedSameOrSubpath(kWt, kWs);
}

/** Authoritative canonical-only worktree mapping lookup ranked by (canonical length, writeSeq). */
export function findWorktreeSourceEntryForTargets(params: {
  readonly worktreeSourceByPath?: ReadonlyMap<string, string>;
  readonly targetPaths: readonly string[];
  readonly resolved?: ResolvedPathMap;
  readonly writeSeqByKey?: ReadonlyMap<string, number>;
  readonly requireVerifiedCanonical?: boolean;
}): WorktreeSourceMatch | null {
  if (!params.worktreeSourceByPath || params.worktreeSourceByPath.size === 0) return null;
  const wsKeys = expandTargetKeys(params.targetPaths, params.resolved);
  if (wsKeys.length === 0) return null;

  let best: WorktreeSourceMatch | null = null;
  let bestLen = -1;
  let bestSeq = -1;
  let idx = 0;
  for (const [wtKey, srcCheckout] of params.worktreeSourceByPath.entries()) {
    const insertionIndex = idx++;
    const normWt = normOpt(wtKey);
    if (normWt === null) continue;
    const wtCanonical = resolveWorktreeKeyCanonical({
      normWt,
      ...(params.resolved !== undefined ? { resolved: params.resolved } : {}),
      ...(params.requireVerifiedCanonical !== undefined ? { requireVerifiedCanonical: params.requireVerifiedCanonical } : {}),
    });
    if (wtCanonical === null) continue;
    if (!wsKeys.some((kWs) => pathPrefixMatches(kWs, wtCanonical))) continue;
    const seq = params.writeSeqByKey?.get(wtKey) ?? insertionIndex;
    const better = wtCanonical.length > bestLen || (wtCanonical.length === bestLen && seq > bestSeq);
    if (better) {
      bestLen = wtCanonical.length;
      bestSeq = seq;
      best = { worktreeKey: wtKey, worktreeCanonical: wtCanonical, sourceCheckout: srcCheckout };
    }
  }
  return best;
}

export function findWorktreeSourceEntry(params: {
  readonly worktreeSourceByPath?: ReadonlyMap<string, string>;
  readonly rawWsCwd?: string | null;
  readonly resolved?: ResolvedPathMap;
  readonly writeSeqByKey?: ReadonlyMap<string, number>;
}): WorktreeSourceMatch | null {
  if (!params.rawWsCwd) return null;
  return findWorktreeSourceEntryForTargets({
    ...(params.worktreeSourceByPath !== undefined ? { worktreeSourceByPath: params.worktreeSourceByPath } : {}),
    targetPaths: [params.rawWsCwd],
    ...(params.resolved !== undefined ? { resolved: params.resolved } : {}),
    ...(params.writeSeqByKey !== undefined ? { writeSeqByKey: params.writeSeqByKey } : {}),
  });
}

/** Authoritative canonical-only worktree checkout overlap. */
export function worktreeCheckoutOverlapsPath(
  srcCheckout: string,
  memberPath: string | null | undefined,
  resolved?: ResolvedPathMap,
): boolean {
  const ns = normOpt(srcCheckout);
  const nm = normOpt(memberPath);
  if (ns === null || nm === null) return false;
  if (resolved !== undefined) {
    const cs = resolved.has(ns) ? resolved.get(ns) : ns;
    const cm = resolved.has(nm) ? resolved.get(nm) : nm;
    if (typeof cs !== "string" || typeof cm !== "string") return false;
    return overlap(cs, cm);
  }
  return overlap(ns, nm);
}

export function isArchivedCarrierWithAbsentWorkspace(
  stored: ArchivedAgentLineageRecord,
  snapshotWorkspaces: readonly LiveWorkspaceSummary[],
  resolved?: ResolvedPathMap,
): { readonly canBridgeWorkspaceId: boolean; readonly canBridgeCheckoutPath: boolean } {
  const hasLiveWsAtId = stored.workspaceId !== null && snapshotWorkspaces.some((w) => w.workspaceId === stored.workspaceId);
  const recKeys = pathKeys(stored.cwd, resolved);
  const hasLiveWsOverlappingCheckout =
    recKeys.length > 0 &&
    snapshotWorkspaces.some((w) =>
      pathKeys(w.cwd, resolved).some((wk) => recKeys.some((rk) => overlap(wk, rk))),
    );
  return {
    canBridgeWorkspaceId: stored.workspaceId !== null && !hasLiveWsAtId,
    canBridgeCheckoutPath: !hasLiveWsAtId && !hasLiveWsOverlappingCheckout,
  };
}

export function collectRetainedRawCarrierCwds(intents: Iterable<IntentTreeSets>): string[] {
  const out = new Set<string>();
  const add = (p: string | null | undefined): void => {
    const n = normOpt(p);
    if (n !== null && isAbsolutePosix(n)) out.add(n);
  };
  for (const intent of intents) {
    for (const list of [intent.closureRecords, intent.speculativeClosureRecords, intent.anchoredClosureRecords, intent.hookRecords, intent.anchoredHookRecords]) {
      for (const r of list) {
        add(r.requiredAbsentWorkspace?.rawCheckoutCwd);
        add(r.requiredWorktreeSource?.rawCarrierCwd);
      }
    }
  }
  return [...out];
}

export function collectRetainedPremisePaths(
  intents: Iterable<IntentTreeSets>,
  knownAgentPaths?: KnownAgentPathMap,
  knownWorkspacePaths?: KnownWorkspacePathMap,
): string[] {
  const out = new Set<string>();
  const add = (p: string | null | undefined): void => {
    const n = normOpt(p);
    if (n !== null && isAbsolutePosix(n)) out.add(n);
  };
  for (const intent of intents) {
    add(intent.sourcePath);
    for (const a of intent.persistedSourceAliases) add(a);
    for (const list of [intent.closureRecords, intent.speculativeClosureRecords, intent.anchoredClosureRecords, intent.hookRecords, intent.anchoredHookRecords]) {
      for (const r of list) {
        for (const p of r.addBasePaths ?? []) add(p);
        for (const p of r.addPaths ?? []) add(p);
        add(r.requiredPathWithin?.rawCandidatePath);
        add(r.requiredPathWithin?.rawAnchorPath);
        add(r.requiredAbsentWorkspace?.rawCheckoutCwd);
        add(r.requiredWorktreeSource?.rawCarrierCwd);
        add(r.requiredWorktreeSource?.rawTargetPath);
        add(r.requiredWorktreeSource?.sourceCheckout);
      }
    }
  }
  if (knownAgentPaths) {
    for (const ag of knownAgentPaths.values()) add(ag.cwd);
  }
  if (knownWorkspacePaths) {
    for (const ws of knownWorkspacePaths.values()) add(ws.cwd);
  }
  return [...out];
}

export function collectExtraClosurePaths(params: {
  readonly anchors: readonly string[];
  readonly archivedLineage?: readonly ArchivedAgentLineageRecord[];
  readonly worktreeSourceByPath?: ReadonlyMap<string, string>;
  readonly retainedPremisePaths?: readonly string[];
}): string[] {
  const out = new Set<string>();
  const add = (p: string | null | undefined): void => {
    const n = normOpt(p);
    if (n !== null && isAbsolutePosix(n)) out.add(n);
  };
  for (const a of params.anchors) add(a);
  for (const r of params.archivedLineage ?? []) add(r.cwd);
  if (params.worktreeSourceByPath) {
    for (const [k, v] of params.worktreeSourceByPath.entries()) {
      add(k);
      add(v);
    }
  }
  for (const p of params.retainedPremisePaths ?? []) add(p);
  return [...out];
}

// ---------------------------------------------------------------------------
// Fixed-Point Replay Evaluator (evaluateTreeFixedPoint)
// ---------------------------------------------------------------------------

export interface EvaluateTreeFixedPointParams {
  readonly sourcePath: string;
  readonly sourceAliases?: readonly string[];
  readonly records: readonly HookTreeRecord[];
  readonly anchoredMode: boolean;
  readonly foreignChildIds: ReadonlySet<string>;
  readonly verifiedEdges: ReadonlyMap<string, string>;
  readonly hookVerifiedEdges?: ReadonlyMap<string, string>;
  readonly disputedParentsByChild?: ReadonlyMap<string, readonly string[]>;
  readonly effectiveParentsOf: (childId: string) => readonly string[];
  readonly knownWorkspacePaths: KnownWorkspacePathMap;
  readonly knownAgentPaths: KnownAgentPathMap;
  readonly worktreeSourceByPath: ReadonlyMap<string, string>;
  readonly worktreeWriteSeqByKey: ReadonlyMap<string, number>;
  readonly verifiedWorktreeRealpathMap: ResolvedPathMap;
  readonly basePathRealpathByRawPath: ReadonlyMap<string, CachedRealpathEntry>;
  readonly targetRealpathByRawPath: ReadonlyMap<string, CachedRealpathEntry>;
  readonly archivedCarrierRealpathByRawCwd: ReadonlyMap<string, CachedRealpathEntry>;
  readonly sourceCheckoutRealpathByRawPath: ReadonlyMap<string, CachedRealpathEntry>;
  readonly retiredLiveAgentIds: ReadonlySet<string>;
  readonly reopenedLiveAgentIds: ReadonlySet<string>;
  readonly hasFilesystem: boolean;
  readonly legacyRestoredSpeculative?: {
    readonly agentIds: readonly string[];
    readonly workspaceIds: readonly string[];
    readonly paths: readonly string[];
  } | null;
}

export interface EvaluatedTreeSets {
  readonly baseAgentIds: Set<string>;
  readonly baseWorkspaceIds: Set<string>;
  readonly basePaths: Set<string>;
  readonly projectIds: Set<string>;
  readonly treeAgentIds: Set<string>;
  readonly treeWorkspaceIds: Set<string>;
  readonly treePaths: Set<string>;
}

interface ReplayState {
  readonly effectiveBaseAgents: Set<string>;
  readonly effectiveLiveAgents: Set<string>;
  readonly effectiveArchivedAgents: Set<string>;
  readonly effectiveIdOnlyAgents: Set<string>;
  readonly effectiveBaseWs: Set<string>;
  readonly effectiveWs: Set<string>;
  readonly effectiveProjects: Set<string>;
  readonly effectiveBasePaths: Set<string>;
  readonly effectiveResolvedBasePaths: Set<string>;
  readonly effectivePaths: Set<string>;
}

export function pathKeysFromCachedEntry(
  rawPath: string,
  entry: CachedRealpathEntry | undefined,
  hasFilesystem: boolean,
): readonly string[] {
  const n = norm(rawPath);
  if (!hasFilesystem) return [n];
  if (entry?.state === "resolved" && entry.canonicalPath !== n) return [n, entry.canonicalPath];
  return [n];
}

function wsPathKeys(wsInfo: KnownWorkspaceEntry, hasFilesystem: boolean): readonly string[] {
  if (hasFilesystem && wsInfo.realpathState === "resolved" && wsInfo.realCwd !== null && wsInfo.realCwd !== wsInfo.cwd) {
    return [wsInfo.cwd, wsInfo.realCwd];
  }
  return [wsInfo.cwd];
}

function checkPathWithinGuard(r: HookTreeRecord, p: EvaluateTreeFixedPointParams): boolean {
  if (r.requiredWorkspaceProject != null) {
    const wsInfo = p.knownWorkspacePaths.get(r.requiredWorkspaceProject.workspaceId);
    if (wsInfo === undefined) return false;
    if (wsInfo.projectId !== "" && wsInfo.projectId !== r.requiredWorkspaceProject.projectId) return false;
  }
  const req = r.requiredPathWithin;
  if (req == null) return true;
  let candidateKeys: readonly string[];
  if (req.candidateWorkspaceId != null) {
    const wsCand = p.knownWorkspacePaths.get(req.candidateWorkspaceId);
    if (wsCand === undefined) return false;
    candidateKeys = wsPathKeys(wsCand, p.hasFilesystem);
  } else {
    const nCand = norm(req.rawCandidatePath);
    const entry =
      p.basePathRealpathByRawPath.get(nCand) ??
      p.targetRealpathByRawPath.get(nCand) ??
      p.archivedCarrierRealpathByRawCwd.get(nCand);
    candidateKeys = pathKeysFromCachedEntry(nCand, entry, p.hasFilesystem);
  }
  const anchorKeysList = resolveRequiredAnchorKeys(req, p);
  if (anchorKeysList === null) return false;
  return keysWithin(candidateKeys, anchorKeysList);
}

function resolveRequiredAnchorKeys(
  req: NonNullable<HookTreeRecord["requiredPathWithin"]>,
  p: EvaluateTreeFixedPointParams,
): readonly string[] | null {
  if (req.anchorKind === "workspace") {
    const wsInfo = req.anchorWorkspaceId ? p.knownWorkspacePaths.get(req.anchorWorkspaceId) : undefined;
    return wsInfo ? wsPathKeys(wsInfo, p.hasFilesystem) : null;
  }
  if (req.anchorKind === "project") {
    const anchor = norm(req.rawAnchorPath ?? p.sourcePath);
    return pathKeysFromCachedEntry(anchor, p.basePathRealpathByRawPath.get(anchor), p.hasFilesystem);
  }
  const normSrc = norm(p.sourcePath);
  const srcEntry = p.basePathRealpathByRawPath.get(normSrc);
  const srcCanon = srcEntry?.state === "resolved" ? srcEntry.canonicalPath : normSrc;
  const validAnchors = [normSrc];
  for (const rawAlias of p.sourceAliases ?? []) {
    const na = normOpt(rawAlias);
    if (na === null || na === normSrc) continue;
    if (!p.hasFilesystem) {
      validAnchors.push(na);
    } else {
      const ae = p.basePathRealpathByRawPath.get(na);
      if (ae?.state === "resolved" && ae.canonicalPath === srcCanon) validAnchors.push(na);
    }
  }
  return [...new Set(validAnchors.flatMap((a) => pathKeysFromCachedEntry(a, p.basePathRealpathByRawPath.get(a), p.hasFilesystem)))];
}

function resolveWorktreeSourceGuard(
  r: HookTreeRecord,
  p: EvaluateTreeFixedPointParams,
  st: ReplayState,
): { readonly ok: boolean; readonly win: WorktreeSourceMatch | null } {
  const req = r.requiredWorktreeSource;
  if (req == null) return { ok: true, win: null };
  let targetCanon: string | null;
  if (req.targetWorkspaceId != null) {
    const wsTarget = p.knownWorkspacePaths.get(req.targetWorkspaceId);
    if (wsTarget === undefined) return { ok: false, win: null };
    targetCanon = !p.hasFilesystem ? wsTarget.cwd : wsTarget.realpathState === "resolved" ? wsTarget.realCwd : null;
  } else {
    const nRaw = norm(req.rawTargetPath);
    const tEntry = p.targetRealpathByRawPath.get(nRaw);
    targetCanon = !p.hasFilesystem ? nRaw : tEntry?.state === "resolved" ? tEntry.canonicalPath : null;
  }
  if (targetCanon === null) return { ok: false, win: null };
  const win = findWorktreeSourceEntryForTargets({
    worktreeSourceByPath: p.worktreeSourceByPath,
    targetPaths: [targetCanon],
    resolved: p.verifiedWorktreeRealpathMap,
    writeSeqByKey: p.worktreeWriteSeqByKey,
    requireVerifiedCanonical: p.hasFilesystem,
  });
  if (win === null) return { ok: false, win: null };
  const sEntry = p.sourceCheckoutRealpathByRawPath.get(norm(win.sourceCheckout));
  const srcCanon = !p.hasFilesystem ? norm(win.sourceCheckout) : sEntry?.state === "resolved" ? sEntry.canonicalPath : null;
  if (srcCanon === null) return { ok: false, win: null };
  const kindOk = checkWorktreeOverlapKind({ req, srcCanon, p, st });
  return { ok: kindOk, win };
}

function checkWorktreeOverlapKind(params: {
  readonly req: NonNullable<HookTreeRecord["requiredWorktreeSource"]>;
  readonly srcCanon: string;
  readonly p: EvaluateTreeFixedPointParams;
  readonly st: ReplayState;
}): boolean {
  const { req, srcCanon, p, st } = params;
  if (req.sourceOverlapKind === "base_paths") {
    return [...st.effectiveResolvedBasePaths].some((bp) => overlap(srcCanon, bp));
  }
  if (req.sourceOverlapKind === "workspace") {
    if (req.carrierWorkspaceId == null) return false;
    const wsInfo = p.knownWorkspacePaths.get(req.carrierWorkspaceId);
    if (wsInfo === undefined) return false;
    if (p.hasFilesystem && wsInfo.realpathState !== "resolved") return false;
    const wsPath = p.hasFilesystem ? wsInfo.realCwd! : wsInfo.cwd;
    return overlap(srcCanon, wsPath);
  }
  if (req.sourceOverlapKind === "live_agent") {
    if (req.rawCarrierCwd == null) return false;
    const nRaw = norm(req.rawCarrierCwd);
    const entry = p.archivedCarrierRealpathByRawCwd.get(nRaw);
    const agCanon = !p.hasFilesystem ? nRaw : entry?.state === "resolved" ? entry.canonicalPath : null;
    return agCanon !== null && overlap(srcCanon, agCanon);
  }
  return true;
}

function checkAbsentWorkspaceCarrier(params: {
  readonly abs: NonNullable<HookTreeRecord["requiredAbsentWorkspace"]>;
  readonly hasWtReq: boolean;
  readonly p: EvaluateTreeFixedPointParams;
  readonly win: WorktreeSourceMatch | null;
}): boolean {
  const { abs, hasWtReq, p, win } = params;
  if (abs.workspaceId != null && p.knownWorkspacePaths.has(abs.workspaceId)) return false;
  if (abs.rawCheckoutCwd == null) return true;
  const nRaw = norm(abs.rawCheckoutCwd);
  let liveCarrierCanon: string = nRaw;
  if (p.hasFilesystem) {
    const cEntry = p.archivedCarrierRealpathByRawCwd.get(nRaw);
    if (cEntry?.state !== "resolved") return false;
    liveCarrierCanon = cEntry.canonicalPath;
    for (const wsInfo of p.knownWorkspacePaths.values()) {
      if (wsInfo.realpathState === "pending") return false;
      const wsReal = wsInfo.realCwd ?? wsInfo.cwd;
      if (overlap(wsInfo.cwd, liveCarrierCanon) || overlap(wsInfo.cwd, nRaw) || overlap(wsReal, liveCarrierCanon) || overlap(wsReal, nRaw)) {
        return false;
      }
    }
  } else {
    for (const wsInfo of p.knownWorkspacePaths.values()) {
      if (overlap(wsInfo.cwd, nRaw)) return false;
    }
  }
  if (!hasWtReq) return true;
  if (win === null) return false;
  if (!p.hasFilesystem) return overlap(win.sourceCheckout, nRaw);
  const sEntry = p.sourceCheckoutRealpathByRawPath.get(norm(win.sourceCheckout));
  return sEntry?.state === "resolved" && overlap(sEntry.canonicalPath, liveCarrierCanon);
}

function checkAgentLocationsAndAbsentWs(params: {
  readonly r: HookTreeRecord;
  readonly p: EvaluateTreeFixedPointParams;
  readonly win: WorktreeSourceMatch | null;
}): boolean {
  const { r, p, win } = params;
  const locs = [...(r.requiredAgentLocation ? [r.requiredAgentLocation] : []), ...(r.requiredAgentLocations ?? [])];
  for (const req of locs) {
    const loc = p.knownAgentPaths.get(req.agentId);
    if (loc === undefined) continue;
    if (req.expectedCwds && req.expectedCwds.length > 0 && !req.expectedCwds.includes(loc.cwd)) return false;
    if (req.expectedWorkspaceId !== undefined && loc.workspaceId !== req.expectedWorkspaceId) return false;
  }
  if (r.requiredAbsentWorkspace == null) return true;
  return checkAbsentWorkspaceCarrier({
    abs: r.requiredAbsentWorkspace,
    hasWtReq: r.requiredWorktreeSource != null,
    p,
    win,
  });
}

function checkParentAndOrigins(r: HookTreeRecord, p: EvaluateTreeFixedPointParams, st: ReplayState): boolean {
  if (r.requiredParentEdge != null) {
    const { childId, parentId } = r.requiredParentEdge;
    if (p.anchoredMode) {
      const okVerified = p.verifiedEdges.get(childId) === parentId;
      const okDisputedHook = p.disputedParentsByChild?.has(childId) === true && p.hookVerifiedEdges?.get(childId) === parentId;
      if (!okVerified && !okDisputedHook) return false;
    } else if (!p.effectiveParentsOf(childId).includes(parentId)) {
      return false;
    }
  }
  if (r.originBaseAgentIds?.some((id) => st.effectiveBaseAgents.has(id))) return true;
  if (r.originAgentIds?.some((id) => st.effectiveLiveAgents.has(id))) return true;
  if (r.originArchivedAgentIds?.some((id) => st.effectiveArchivedAgents.has(id))) return true;
  if (
    r.originAnyAgentIds?.some(
      (id) => st.effectiveLiveAgents.has(id) || st.effectiveArchivedAgents.has(id) || st.effectiveIdOnlyAgents.has(id),
    )
  ) {
    return true;
  }
  if (r.originBaseWorkspaceIds?.some((id) => st.effectiveBaseWs.has(id))) return true;
  if (r.originWorkspaceIds?.some((id) => st.effectiveWs.has(id))) return true;
  if (r.originProjectIds?.some((id) => st.effectiveProjects.has(id))) return true;
  if (r.originBasePaths?.some((op) => [...st.effectiveBasePaths].some((bp) => overlap(op, bp)))) return true;
  if (r.originPaths?.some((op) => [...st.effectivePaths].some((ep) => overlap(op, ep)))) return true;
  return false;
}

function shouldSkipNonAgentOutputs(r: HookTreeRecord, p: EvaluateTreeFixedPointParams): boolean {
  const contrib = r.contributorAgentId ?? null;
  if (contrib === null) return false;
  const skipRetiredLive =
    p.retiredLiveAgentIds.has(contrib) && !(r.addArchivedAgentIds?.length) && !(r.originArchivedAgentIds?.length);
  if (skipRetiredLive) return true;
  const isLiveOrReopened = p.reopenedLiveAgentIds.has(contrib) || p.knownAgentPaths.get(contrib)?.isLive === true;
  return isLiveOrReopened && r.addArchivedAgentIds?.includes(contrib) === true && !(r.addAgentIds?.length);
}

function applyRecordOutputs(r: HookTreeRecord, p: EvaluateTreeFixedPointParams, st: ReplayState): void {
  for (const id of r.addBaseAgentIds ?? []) {
    if (p.foreignChildIds.has(id) || p.retiredLiveAgentIds.has(id)) continue;
    st.effectiveBaseAgents.add(id);
    st.effectiveLiveAgents.add(id);
  }
  for (const id of r.addAgentIds ?? []) {
    if (p.foreignChildIds.has(id) || p.retiredLiveAgentIds.has(id)) continue;
    st.effectiveLiveAgents.add(id);
  }
  for (const id of r.addArchivedAgentIds ?? []) {
    if (p.foreignChildIds.has(id)) continue;
    if (p.reopenedLiveAgentIds.has(id) || p.knownAgentPaths.get(id)?.isLive === true) {
      st.effectiveIdOnlyAgents.add(id);
    } else {
      st.effectiveArchivedAgents.add(id);
    }
  }
  for (const id of r.addIdOnlyAgentIds ?? []) {
    if (!p.foreignChildIds.has(id)) st.effectiveIdOnlyAgents.add(id);
  }
  if (shouldSkipNonAgentOutputs(r, p)) return;
  applyNonAgentOutputs(r, p, st);
}

function applyNonAgentOutputs(r: HookTreeRecord, p: EvaluateTreeFixedPointParams, st: ReplayState): void {
  for (const wsId of r.addBaseWorkspaceIds ?? []) {
    const wsInfo = p.knownWorkspacePaths.get(wsId);
    if (wsInfo === undefined) continue;
    st.effectiveBaseWs.add(wsId);
    st.effectiveWs.add(wsId);
    if (!p.hasFilesystem) {
      st.effectiveBasePaths.add(wsInfo.cwd);
      st.effectiveResolvedBasePaths.add(wsInfo.cwd);
      st.effectivePaths.add(wsInfo.cwd);
    } else if (wsInfo.realpathState === "resolved" && wsInfo.realCwd !== null) {
      st.effectiveBasePaths.add(wsInfo.realCwd);
      st.effectiveResolvedBasePaths.add(wsInfo.realCwd);
      st.effectivePaths.add(wsInfo.cwd);
      st.effectivePaths.add(wsInfo.realCwd);
    } else {
      st.effectiveBasePaths.add(wsInfo.cwd);
      st.effectivePaths.add(wsInfo.cwd);
    }
  }
  for (const wsId of r.addWorkspaceIds ?? []) {
    const wsInfo = p.knownWorkspacePaths.get(wsId);
    if (wsInfo === undefined) continue;
    st.effectiveWs.add(wsId);
    st.effectivePaths.add(wsInfo.cwd);
    if (p.hasFilesystem && wsInfo.realpathState === "resolved" && wsInfo.realCwd !== null) {
      st.effectivePaths.add(wsInfo.realCwd);
    }
  }
  for (const pid of r.addProjectIds ?? []) st.effectiveProjects.add(pid);
  applyRawPathOutputs(r, p, st);
}

function applyRawPathOutputs(r: HookTreeRecord, p: EvaluateTreeFixedPointParams, st: ReplayState): void {
  for (const rawBp of r.addBasePaths ?? []) {
    const nBp = normOpt(rawBp);
    if (nBp === null) continue;
    if (!p.hasFilesystem) {
      st.effectiveBasePaths.add(nBp);
      st.effectiveResolvedBasePaths.add(nBp);
      st.effectivePaths.add(nBp);
      continue;
    }
    const bEntry = p.basePathRealpathByRawPath.get(nBp);
    st.effectivePaths.add(nBp);
    if (bEntry?.state === "resolved") {
      st.effectiveBasePaths.add(bEntry.canonicalPath);
      st.effectiveResolvedBasePaths.add(bEntry.canonicalPath);
      st.effectivePaths.add(bEntry.canonicalPath);
    } else {
      st.effectiveBasePaths.add(nBp);
    }
  }
  for (const rawP of r.addPaths ?? []) {
    const nP = normOpt(rawP);
    if (nP === null) continue;
    st.effectivePaths.add(nP);
    if (!p.hasFilesystem) continue;
    const pEntry =
      p.basePathRealpathByRawPath.get(nP) ??
      p.targetRealpathByRawPath.get(nP) ??
      p.archivedCarrierRealpathByRawCwd.get(nP);
    if (pEntry?.state === "resolved") st.effectivePaths.add(pEntry.canonicalPath);
  }
}

function stateSize(st: ReplayState): number {
  return (
    st.effectiveBaseAgents.size +
    st.effectiveLiveAgents.size +
    st.effectiveArchivedAgents.size +
    st.effectiveIdOnlyAgents.size +
    st.effectiveBaseWs.size +
    st.effectiveWs.size +
    st.effectiveProjects.size +
    st.effectiveBasePaths.size +
    st.effectiveResolvedBasePaths.size +
    st.effectivePaths.size
  );
}

export function evaluateTreeFixedPoint(params: EvaluateTreeFixedPointParams): EvaluatedTreeSets {
  const normSrc = norm(params.sourcePath);
  const srcEntry = params.basePathRealpathByRawPath.get(normSrc);
  const st: ReplayState = {
    effectiveBaseAgents: new Set<string>(),
    effectiveLiveAgents: new Set<string>(),
    effectiveArchivedAgents: new Set<string>(),
    effectiveIdOnlyAgents: new Set<string>(),
    effectiveBaseWs: new Set<string>(),
    effectiveWs: new Set<string>(),
    effectiveProjects: new Set<string>(),
    effectiveBasePaths: new Set<string>([normSrc]),
    effectiveResolvedBasePaths: new Set<string>(),
    effectivePaths: new Set<string>([normSrc]),
  };
  if (!params.hasFilesystem) {
    st.effectiveResolvedBasePaths.add(normSrc);
  } else if (srcEntry?.state === "resolved") {
    st.effectiveBasePaths.add(srcEntry.canonicalPath);
    st.effectiveResolvedBasePaths.add(srcEntry.canonicalPath);
    st.effectivePaths.add(srcEntry.canonicalPath);
  }

  let changed = true;
  while (changed) {
    const before = stateSize(st);
    for (const r of params.records) {
      if (r.contributorAgentId && params.foreignChildIds.has(r.contributorAgentId)) continue;
      if (!checkPathWithinGuard(r, params)) continue;
      const wt = resolveWorktreeSourceGuard(r, params, st);
      if (!wt.ok) continue;
      if (!checkAgentLocationsAndAbsentWs({ r, p: params, win: wt.win })) continue;
      if (!checkParentAndOrigins(r, params, st)) continue;
      applyRecordOutputs(r, params, st);
    }
    changed = stateSize(st) !== before;
  }

  const treeAgentIds = new Set<string>([
    ...st.effectiveLiveAgents,
    ...st.effectiveArchivedAgents,
    ...st.effectiveIdOnlyAgents,
  ]);
  if (!params.anchoredMode && params.foreignChildIds.size === 0 && params.legacyRestoredSpeculative) {
    for (const id of params.legacyRestoredSpeculative.agentIds) treeAgentIds.add(id);
    for (const id of params.legacyRestoredSpeculative.workspaceIds) st.effectiveWs.add(id);
    for (const p of params.legacyRestoredSpeculative.paths) st.effectivePaths.add(p);
  }
  return {
    baseAgentIds: st.effectiveBaseAgents,
    baseWorkspaceIds: st.effectiveBaseWs,
    basePaths: st.effectiveBasePaths,
    projectIds: st.effectiveProjects,
    treeAgentIds,
    treeWorkspaceIds: st.effectiveWs,
    treePaths: st.effectivePaths,
  };
}

export function isSameOrSubpathPosix(base: string, target: string): boolean {
  return isObservedSameOrSubpath(base, target);
}
