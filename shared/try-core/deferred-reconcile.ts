/**
 * Pure zero-dependency R1-R4 startup crash reconciliation, graduated alias
 * verification, intent matching, and manual-mutation suppression helpers.
 */

import type { TryErrorCode } from "./guards.ts";
import { normalizePosix } from "./posix-path.ts";
import { isMissingPathError } from "./deferred-tree.ts";
import type { ExtendedSessionClosure } from "./session-graph.ts";
import type {
  DeferredGraduateSummary,
  FilesystemPort,
  HostSnapshot,
  ImmutableIntentClosureSnapshot,
  IntentTreeSets,
  KnownAgentPathMap,
  KnownWorkspacePathMap,
  LstatInfo,
  MutableIntent,
  PendingRecoveryOpen,
  PersistedDeferredIntent,
  PersistedGraduatedAlias,
  StartupReconcileOutcome,
} from "./types.ts";
import {
  collectMatchingPathsForEvent,
  isActiveDeferredStatus,
  matchesStrictIdentity,
  normalizeDeferredPath,
  normalizeNodeIdentity,
  pathsOverlap,
} from "./deferred-graduate.ts";
import type { ManualMutationEvent, NodeIdentity } from "./deferred-graduate.ts";

export { EventLineageTracker, type PersistedLineageState } from "./deferred-lineage.ts";

function buildRecoveredOutcome(params: {
  readonly intent: PersistedDeferredIntent;
  readonly tgtInfo: LstatInfo;
  readonly alias: PersistedGraduatedAlias | null;
  readonly nowMs: number;
  readonly needsRepairSymlink?: boolean;
}): StartupReconcileOutcome {
  return {
    kind: "recovered",
    alias: params.alias,
    recoveryOpen: {
      targetPath: params.intent.targetPath,
      graduatedFromPath: params.intent.sourcePath,
      expectedIno: params.tgtInfo.ino ?? params.intent.expectedIno,
      expectedDeviceId: params.tgtInfo.deviceId ?? params.intent.expectedDeviceId,
      recordedAtMs: params.nowMs,
    },
    ...(params.needsRepairSymlink === true ? { needsRepairSymlink: true } : {}),
  };
}

async function reconcileMissingSourceTargetMatch(
  fs: FilesystemPort,
  intent: PersistedDeferredIntent,
  tgtInfo: LstatInfo,
  nowMs: number,
): Promise<StartupReconcileOutcome> {
  let alias: PersistedGraduatedAlias | null = null;
  try {
    await fs.symlink(intent.targetPath, intent.sourcePath);
    alias = { sourcePath: intent.sourcePath, targetPath: intent.targetPath, graduatedAtMs: nowMs };
  } catch (error) {
    void error;
  }
  return buildRecoveredOutcome({ intent, tgtInfo, alias, nowMs });
}

function reconcileInPlaceSource(intent: PersistedDeferredIntent, nowMs: number): StartupReconcileOutcome {
  if (intent.rollbackToArmedInProgress === true) {
    return {
      kind: "keep",
      intent: {
        ...intent,
        status: "armed",
        quietSinceMs: null,
        pauseCode: null,
        pauseReason: null,
        blockingReasons: [],
        rollbackToArmedInProgress: false,
        recoverableMoveUncertain: false,
        updatedAtMs: nowMs,
      },
    };
  }
  const interrupted = intent.status === "claiming" || intent.status === "archiving" || intent.status === "moving";
  return {
    kind: "keep",
    intent: {
      ...intent,
      status: intent.status === "paused" || interrupted ? "paused" : "armed",
      quietSinceMs: null,
      pauseCode: interrupted ? "ERR_RESTART_INTERRUPTED" : intent.pauseCode,
      pauseReason: interrupted ? "deferred graduate interrupted by restart" : intent.pauseReason,
      rollbackToArmedInProgress: false,
      recoverableMoveUncertain: false,
      updatedAtMs: nowMs,
    },
  };
}

function reconcileIncompatibleState(params: {
  readonly intent: PersistedDeferredIntent;
  readonly srcInfo: LstatInfo | null;
  readonly tgtInfo: LstatInfo | null;
  readonly expected: NodeIdentity;
  readonly targetMatches: boolean;
  readonly nowMs: number;
}): StartupReconcileOutcome {
  let code: TryErrorCode = "ERR_RESTART_INTERRUPTED";
  let reason = "startup reconciliation detected incompatible filesystem state";
  const srcReplaced =
    params.srcInfo !== null &&
    params.srcInfo.isDirectory &&
    !params.srcInfo.isSymlink &&
    !matchesStrictIdentity(params.expected, normalizeNodeIdentity(params.srcInfo));
  if (srcReplaced) {
    code = "ERR_SOURCE_REPLACED";
    reason = "source directory identity changed across restart";
  } else if (params.tgtInfo !== null && !params.targetMatches) {
    code = "ERR_TARGET_EXISTS";
    reason = "target path occupied by a different entry across restart";
  } else if (params.srcInfo === null && params.tgtInfo === null) {
    code = "ERR_NOT_FOUND";
    reason = "source directory missing across restart";
  }
  return {
    kind: "keep",
    intent: {
      ...params.intent,
      status: "paused",
      quietSinceMs: null,
      pauseCode: code,
      pauseReason: reason,
      blockingReasons: [reason],
      rollbackToArmedInProgress: false,
      recoverableMoveUncertain: false,
      updatedAtMs: params.nowMs,
    },
  };
}

export function isMatchingDirectory(info: LstatInfo | null, expected: NodeIdentity): info is LstatInfo {
  return (
    info !== null &&
    info.isDirectory &&
    !info.isSymlink &&
    matchesStrictIdentity(expected, normalizeNodeIdentity(info))
  );
}

export function collectManualMutationPaths(event: ManualMutationEvent): string[] {
  const out = new Set<string>();
  for (const raw of [event.sourcePath, event.entryPath, event.targetPath, ...(event.aliasPaths ?? [])]) {
    const n = normalizeDeferredPath(raw);
    if (n !== null) out.add(n);
  }
  return [...out];
}

export function hasSuppressingManualMutation(
  mutations: readonly ManualMutationEvent[] | undefined,
  sourcePath: string,
  targetPath?: string | null,
): boolean {
  if (!mutations || mutations.length === 0) return false;
  const targets = [normalizeDeferredPath(sourcePath), normalizeDeferredPath(targetPath)].filter(
    (p): p is string => p !== null,
  );
  if (targets.length === 0) return false;
  for (const ev of mutations) {
    if (ev.kind === "stow") continue;
    const evPaths = collectManualMutationPaths(ev);
    if (evPaths.some((ep) => targets.some((t) => pathsOverlap(ep, t)))) {
      return true;
    }
  }
  return false;
}

function canKeepInPlaceAcrossRestart(params: {
  readonly intent: PersistedDeferredIntent;
  readonly srcInfo: LstatInfo | null;
  readonly tgtInfo: LstatInfo | null;
  readonly expected: NodeIdentity;
  readonly suppress: boolean;
}): boolean {
  if (!isMatchingDirectory(params.srcInfo, params.expected)) return false;
  if (params.tgtInfo === null) return true;
  return !params.suppress && params.intent.status === "paused" && params.intent.pauseCode === "ERR_MANUAL_CLEANUP_INCOMPLETE";
}

/** Pure R1-R4 startup crash reconciliation for a single persisted deferred intent. */
export async function reconcilePersistedIntent(
  fs: FilesystemPort,
  intent: PersistedDeferredIntent,
  nowMs: number,
  options?: { readonly suppressAliasAndRecovery?: boolean; readonly deferSymlinkCreation?: boolean },
): Promise<StartupReconcileOutcome> {
  const srcInfo = await fs.lstatEntry(intent.sourcePath);
  const tgtInfo = await fs.lstatEntry(intent.targetPath);
  const expected = { deviceId: intent.expectedDeviceId, ino: intent.expectedIno };
  const targetMatches = isMatchingDirectory(tgtInfo, expected);
  const suppress = options?.suppressAliasAndRecovery === true;
  const scheduledMoveEligible =
    intent.status === "moving" ||
    intent.status === "opening" ||
    intent.recoverableMoveUncertain === true ||
    intent.rollbackToArmedInProgress === true;

  if (srcInfo?.isSymlink && targetMatches) {
    let resolvedSrc: string | null = null;
    try {
      resolvedSrc = await fs.realpath(intent.sourcePath);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      resolvedSrc = null;
    }
    if (resolvedSrc !== null && normalizePosix(resolvedSrc) === intent.targetPath) {
      if (!scheduledMoveEligible || suppress) return { kind: "retired" };
      const alias = { sourcePath: intent.sourcePath, targetPath: intent.targetPath, graduatedAtMs: nowMs };
      return buildRecoveredOutcome({ intent, tgtInfo, alias, nowMs });
    }
  }
  if (srcInfo === null && targetMatches) {
    if (!scheduledMoveEligible || suppress) return { kind: "retired" };
    if (options?.deferSymlinkCreation === true) {
      return buildRecoveredOutcome({ intent, tgtInfo, alias: null, nowMs, needsRepairSymlink: true });
    }
    return reconcileMissingSourceTargetMatch(fs, intent, tgtInfo, nowMs);
  }
  if (canKeepInPlaceAcrossRestart({ intent, srcInfo, tgtInfo, expected, suppress })) {
    return reconcileInPlaceSource(intent, nowMs);
  }
  if (suppress) return { kind: "retired" };
  return reconcileIncompatibleState({ intent, srcInfo, tgtInfo, expected, targetMatches, nowMs });
}

export function resolveGraduatedAliasForCwd(
  aliases: Iterable<PersistedGraduatedAlias>,
  cwd: string | null,
): { readonly sourcePath: string; readonly targetPath: string; readonly canonicalCwd: string } | null {
  if (cwd === null) return null;
  for (const alias of aliases) {
    if (cwd === alias.sourcePath) {
      return { sourcePath: alias.sourcePath, targetPath: alias.targetPath, canonicalCwd: alias.targetPath };
    }
    if (cwd.startsWith(`${alias.sourcePath}/`)) {
      return {
        sourcePath: alias.sourcePath,
        targetPath: alias.targetPath,
        canonicalCwd: `${alias.targetPath}${cwd.slice(alias.sourcePath.length)}`,
      };
    }
  }
  return null;
}

export function applyGraduatedAliasToOpenHook(params: {
  readonly alias: { readonly sourcePath: string; readonly canonicalCwd: string } | null;
  readonly purpose?: string;
  readonly strippedEnv: Record<string, string> | undefined;
  readonly hadToken: boolean;
  readonly appendSystemPrompt?: readonly string[];
  readonly supportsV20: boolean;
}): { readonly env?: Record<string, string>; readonly appendSystemPrompt?: readonly string[] } | undefined {
  const { alias } = params;
  let nextEnv = params.strippedEnv;
  let nextPrompt: readonly string[] | undefined;
  let changed = params.hadToken;
  if (alias !== null) {
    nextEnv = {
      ...(nextEnv ?? {}),
      PASEO_TRY_CANONICAL_CWD: alias.canonicalCwd,
      PASEO_TRY_GRADUATED_FROM: alias.sourcePath,
    };
    changed = true;
    if (params.supportsV20 && params.purpose !== "history") {
      const note = `Workspace graduated from ${alias.sourcePath} to ${alias.canonicalCwd}. Prefer ${alias.canonicalCwd} as canonical cwd.`;
      nextPrompt = [...(params.appendSystemPrompt ?? []), note];
    }
  }
  if (!changed) return undefined;
  return {
    ...(nextEnv !== undefined ? { env: nextEnv } : {}),
    ...(nextPrompt !== undefined ? { appendSystemPrompt: nextPrompt } : {}),
  };
}

export async function verifyGraduatedAliasOnDisk(params: {
  readonly aliases: Map<string, PersistedGraduatedAlias>;
  readonly fs: FilesystemPort;
  readonly cwd: string | null;
  readonly onPruned: () => void;
}): Promise<{ readonly sourcePath: string; readonly canonicalCwd: string } | null> {
  const normCwd = normalizeDeferredPath(params.cwd);
  if (normCwd === null) return null;
  const matched = resolveGraduatedAliasForCwd(params.aliases.values(), normCwd);
  if (matched === null) return null;
  const initialEntry = params.aliases.get(matched.sourcePath);
  if (initialEntry === undefined) return null;

  const isUnchanged = (): boolean => params.aliases.get(matched.sourcePath) === initialEntry;
  const pruneIfUnchanged = (): null => {
    if (isUnchanged()) {
      params.aliases.delete(matched.sourcePath);
      params.onPruned();
    }
    return null;
  };

  const stat = await params.fs.lstatEntry(matched.sourcePath).catch(() => null);
  if (!isUnchanged()) return null;
  if (stat?.isSymlink !== true) return pruneIfUnchanged();

  const resolvedLink = await params.fs.realpath(matched.sourcePath).catch(() => null);
  if (!isUnchanged()) return null;
  const resolvedTarget = await params.fs.realpath(matched.targetPath).catch(() => null);
  if (!isUnchanged()) return null;
  if (
    resolvedLink === null ||
    resolvedTarget === null ||
    normalizePosix(resolvedLink) !== normalizePosix(resolvedTarget)
  ) {
    return pruneIfUnchanged();
  }

  const statAfter = await params.fs.lstatEntry(matched.sourcePath).catch(() => null);
  if (!isUnchanged()) return null;
  if (statAfter?.isSymlink !== true) return pruneIfUnchanged();

  return { sourcePath: matched.sourcePath, canonicalCwd: matched.canonicalCwd };
}

function recordAgentContrib(
  intent: IntentTreeSets,
  agentId: string,
  paths: Iterable<string>,
  workspaceIds: Iterable<string>,
): void {
  let contrib = intent.agentHookContribs.get(agentId);
  if (contrib === undefined) {
    contrib = { paths: new Set<string>(), workspaceIds: new Set<string>() };
    intent.agentHookContribs.set(agentId, contrib);
  }
  for (const p of paths) contrib.paths.add(p);
  for (const wsId of workspaceIds) contrib.workspaceIds.add(wsId);
}

function isOwnedByNonForeignAgent(
  intent: IntentTreeSets,
  foreignChildIds: ReadonlySet<string>,
  kind: "path" | "ws",
  value: string,
): boolean {
  for (const [otherId, contrib] of intent.agentHookContribs.entries()) {
    if (foreignChildIds.has(otherId) || !intent.knownTreeAgentIds.has(otherId)) continue;
    if (kind === "path" ? contrib.paths.has(value) : contrib.workspaceIds.has(value)) return true;
  }
  return false;
}

function pruneForeignFromSingleIntent(
  intent: IntentTreeSets,
  foreignChildIds: ReadonlySet<string>,
  knownAgentPaths?: KnownAgentPathMap,
): boolean {
  let changed = false;
  const candidatePaths = new Set<string>();
  const candidateWsIds = new Set<string>();
  for (const foreignId of foreignChildIds) {
    if (intent.knownTreeAgentIds.delete(foreignId)) changed = true;
    const contrib = intent.agentHookContribs.get(foreignId);
    if (contrib !== undefined) {
      intent.agentHookContribs.delete(foreignId);
      for (const p of contrib.paths) candidatePaths.add(p);
      for (const wsId of contrib.workspaceIds) candidateWsIds.add(wsId);
    }
    const known = knownAgentPaths?.get(foreignId);
    if (known !== undefined) {
      candidatePaths.add(known.cwd);
      if (known.workspaceId) candidateWsIds.add(known.workspaceId);
    }
  }
  for (const p of candidatePaths) {
    if (intent.anchoredTreePaths.has(p) || pathsOverlap(intent.sourcePath, p)) continue;
    if (!isOwnedByNonForeignAgent(intent, foreignChildIds, "path", p) && intent.knownTreePaths.delete(p)) {
      changed = true;
    }
  }
  for (const wsId of candidateWsIds) {
    if (intent.anchoredTreeWorkspaceIds.has(wsId)) continue;
    if (!isOwnedByNonForeignAgent(intent, foreignChildIds, "ws", wsId) && intent.knownTreeWorkspaceIds.delete(wsId)) {
      changed = true;
    }
  }
  return changed;
}

export function pruneForeignFromIntents(
  intents: Iterable<IntentTreeSets>,
  foreignChildIds: ReadonlySet<string>,
  knownAgentPaths?: KnownAgentPathMap,
): boolean {
  let changed = false;
  for (const intent of intents) {
    if (pruneForeignFromSingleIntent(intent, foreignChildIds, knownAgentPaths)) changed = true;
  }
  return changed;
}

function anchorBaseClosureIntoIntent(intent: IntentTreeSets, closure: ExtendedSessionClosure): void {
  for (const project of closure.base.projects) {
    intent.anchoredProjectIds.add(project.projectId);
    intent.knownProjectIds.add(project.projectId);
    const p = normalizeDeferredPath(project.rootPath);
    if (p !== null) {
      intent.anchoredBasePaths.add(p);
      intent.anchoredTreePaths.add(p);
    }
  }
  for (const ws of closure.base.workspaces) {
    intent.anchoredBaseWorkspaceIds.add(ws.workspaceId);
    intent.anchoredTreeWorkspaceIds.add(ws.workspaceId);
    const p = normalizeDeferredPath(ws.cwd);
    if (p !== null) {
      intent.anchoredBasePaths.add(p);
      intent.anchoredTreePaths.add(p);
    }
  }
  for (const ag of closure.base.agents) {
    intent.anchoredBaseAgentIds.add(ag.agentId);
    intent.anchoredTreeAgentIds.add(ag.agentId);
    const p = normalizeDeferredPath(ag.cwd);
    if (p !== null) intent.anchoredTreePaths.add(p);
  }
  let added = true;
  while (added) {
    added = false;
    for (const ws of closure.descendantWorkspaces) {
      if (ws.parentWorkspaceId == null || !intent.anchoredTreeWorkspaceIds.has(ws.parentWorkspaceId)) continue;
      if (!intent.anchoredTreeWorkspaceIds.has(ws.workspaceId)) {
        intent.anchoredTreeWorkspaceIds.add(ws.workspaceId);
        added = true;
      }
      const p = normalizeDeferredPath(ws.cwd);
      if (p !== null) intent.anchoredTreePaths.add(p);
    }
  }
}

export function mergeClosureIntoIntent(
  intent: IntentTreeSets,
  closure: ExtendedSessionClosure,
  foreignChildIds: ReadonlySet<string>,
  knownAgentPaths?: KnownAgentPathMap,
): boolean {
  let changed = false;
  for (const id of closure.treeAgentIds) {
    if (!foreignChildIds.has(id) && !intent.knownTreeAgentIds.has(id)) {
      intent.knownTreeAgentIds.add(id);
      changed = true;
    }
  }
  if (pruneForeignFromSingleIntent(intent, foreignChildIds, knownAgentPaths)) changed = true;
  anchorBaseClosureIntoIntent(intent, closure);
  for (const wsId of closure.treeWorkspaceIds) {
    if (!intent.knownTreeWorkspaceIds.has(wsId)) {
      intent.knownTreeWorkspaceIds.add(wsId);
      changed = true;
    }
  }
  for (const p of closure.treePaths) {
    if (!intent.knownTreePaths.has(p)) {
      intent.knownTreePaths.add(p);
      changed = true;
    }
  }
  const wsById = new Map(closure.allWorkspaces.map((w) => [w.workspaceId, w]));
  for (const ag of closure.descendantAgents) {
    if (foreignChildIds.has(ag.agentId)) continue;
    const paths: string[] = [];
    const agPath = normalizeDeferredPath(ag.cwd);
    if (agPath !== null) paths.push(agPath);
    const wsPath = ag.workspaceId ? normalizeDeferredPath(wsById.get(ag.workspaceId)?.cwd) : null;
    if (wsPath !== null) paths.push(wsPath);
    recordAgentContrib(intent, ag.agentId, paths, ag.workspaceId ? [ag.workspaceId] : []);
  }
  return changed;
}

function isRootedAtAnchoredTree(
  intent: IntentTreeSets,
  anchorRootPaths?: readonly (string | null | undefined)[],
  anchorWorkspaceId?: string | null,
): boolean {
  if (anchorWorkspaceId && intent.anchoredTreeWorkspaceIds.has(anchorWorkspaceId)) return true;
  for (const raw of anchorRootPaths ?? []) {
    const p = normalizeDeferredPath(raw);
    if (p === null) continue;
    for (const anchored of intent.anchoredTreePaths) {
      if (pathsOverlap(anchored, p)) return true;
    }
  }
  return false;
}

export function expandIntentTreeMembership(params: {
  readonly matched: readonly IntentTreeSets[];
  readonly foreignChildIds: ReadonlySet<string>;
  readonly addPaths?: readonly (string | null | undefined)[];
  readonly addWorkspaceIds?: readonly (string | null | undefined)[];
  readonly addAgentIds?: readonly (string | null | undefined)[];
  readonly contributorAgentId?: string | null;
  readonly anchorRootPaths?: readonly (string | null | undefined)[];
  readonly anchorWorkspaceId?: string | null;
}): boolean {
  if (params.contributorAgentId && params.foreignChildIds.has(params.contributorAgentId)) return false;
  const contribId = params.contributorAgentId ?? null;
  const normPaths = (params.addPaths ?? [])
    .map((raw) => normalizeDeferredPath(raw))
    .filter((p): p is string => p !== null);
  const wsIds = (params.addWorkspaceIds ?? []).filter((id): id is string => Boolean(id));
  let changed = false;
  for (const intent of params.matched) {
    const anchor =
      contribId === null && isRootedAtAnchoredTree(intent, params.anchorRootPaths, params.anchorWorkspaceId);
    for (const p of normPaths) {
      if (anchor) intent.anchoredTreePaths.add(p);
      if (!intent.knownTreePaths.has(p)) {
        intent.knownTreePaths.add(p);
        changed = true;
      }
    }
    for (const wsId of wsIds) {
      if (anchor) intent.anchoredTreeWorkspaceIds.add(wsId);
      if (!intent.knownTreeWorkspaceIds.has(wsId)) {
        intent.knownTreeWorkspaceIds.add(wsId);
        changed = true;
      }
    }
    if (contribId !== null && (normPaths.length > 0 || wsIds.length > 0)) {
      recordAgentContrib(intent, contribId, normPaths, wsIds);
    }
    for (const agId of params.addAgentIds ?? []) {
      if (agId && !params.foreignChildIds.has(agId) && !intent.knownTreeAgentIds.has(agId)) {
        intent.knownTreeAgentIds.add(agId);
        changed = true;
      }
    }
  }
  return changed;
}

export function intentToSummary(intent: MutableIntent, settleMs: number): DeferredGraduateSummary {
  return {
    id: intent.id,
    sourcePath: intent.sourcePath,
    targetName: intent.targetName,
    targetPath: intent.targetPath,
    status: intent.status,
    blockingReasons: [...intent.blockingReasons],
    pauseReason: intent.pauseReason,
    pauseCode: intent.pauseCode,
    createdAtMs: intent.createdAtMs,
    updatedAtMs: intent.updatedAtMs,
    quietSinceMs: intent.quietSinceMs,
    settleMs,
  };
}

export function serializeIntents(intents: Iterable<MutableIntent>): readonly PersistedDeferredIntent[] {
  const out: PersistedDeferredIntent[] = [];
  for (const i of intents) {
    if (i.uncommittedCancel === true) continue;
    if (i.uncommittedSchedule === true) {
      if (i.uncommittedPreviousIntent !== undefined) out.push(i.uncommittedPreviousIntent);
      continue;
    }
    out.push({
      id: i.id,
      sourcePath: i.sourcePath,
      targetName: i.targetName,
      targetPath: i.targetPath,
      expectedIno: i.expectedIno,
      expectedDeviceId: i.expectedDeviceId,
      status: i.status,
      createdAtMs: i.createdAtMs,
      updatedAtMs: i.updatedAtMs,
      quietSinceMs: i.quietSinceMs,
      pauseReason: i.pauseReason,
      pauseCode: i.pauseCode,
      blockingReasons: [...i.blockingReasons],
      ...(i.rollbackToArmedInProgress === true ? { rollbackToArmedInProgress: true } : {}),
      ...(i.recoverableMoveUncertain === true ? { recoverableMoveUncertain: true } : {}),
      ...(i.persistedSourceAliases.length > 0 ? { persistedSourceAliases: [...i.persistedSourceAliases] } : {}),
      knownTreeAgentIds: [...i.knownTreeAgentIds],
      knownTreeWorkspaceIds: [...i.knownTreeWorkspaceIds],
      knownTreePaths: [...i.knownTreePaths],
      knownBaseAgentIds: [...i.knownBaseAgentIds],
      knownBaseWorkspaceIds: [...i.knownBaseWorkspaceIds],
      knownBasePaths: [...i.knownBasePaths],
      knownProjectIds: [...i.knownProjectIds],
      anchoredBaseAgentIds: [...i.anchoredBaseAgentIds],
      anchoredBaseWorkspaceIds: [...i.anchoredBaseWorkspaceIds],
      anchoredBasePaths: [...i.anchoredBasePaths],
      anchoredProjectIds: [...i.anchoredProjectIds],
      anchoredTreeAgentIds: [...i.anchoredTreeAgentIds],
      anchoredTreeWorkspaceIds: [...i.anchoredTreeWorkspaceIds],
      anchoredTreePaths: [...i.anchoredTreePaths],
      closureRecords: [...i.closureRecords],
      speculativeClosureRecords: [...i.speculativeClosureRecords],
      anchoredClosureRecords: [...i.anchoredClosureRecords],
      hookRecords: [...i.hookRecords],
      anchoredHookRecords: [...i.anchoredHookRecords],
    });
  }
  return out;
}

export function refreshKnownHostMaps(params: {
  readonly snapshot: HostSnapshot;
  readonly knownProjectPaths: Map<string, string>;
  readonly knownWorkspacePaths: Map<string, { readonly cwd: string; readonly projectId: string }>;
  readonly knownAgentPaths: Map<string, { readonly cwd: string; readonly workspaceId: string | null; readonly isLive: boolean }>;
}): void {
  for (const p of params.snapshot.projects) {
    const n = normalizeDeferredPath(p.rootPath);
    if (n !== null) params.knownProjectPaths.set(p.projectId, n);
  }
  for (const w of params.snapshot.workspaces) {
    const n = normalizeDeferredPath(w.cwd);
    if (n !== null) params.knownWorkspacePaths.set(w.workspaceId, { cwd: n, projectId: w.projectId });
  }
  for (const a of params.snapshot.agents) {
    const n = normalizeDeferredPath(a.cwd);
    if (n !== null) params.knownAgentPaths.set(a.agentId, { cwd: n, workspaceId: a.workspaceId, isLive: true });
  }
}

function shouldPruneAliasForEvent(
  aliasKey: string,
  aliasTarget: string,
  event: ManualMutationEvent,
  candidates: readonly string[],
): boolean {
  if (event.verifiedAliases !== undefined) {
    const matchedVerified = event.verifiedAliases.some(
      (v) => pathsOverlap(aliasKey, v.aliasPath) && pathsOverlap(aliasTarget, v.targetPath),
    );
    if (matchedVerified) return true;
    if (event.oldTargetOccupied === true) return false;
    const oldDest = normalizeDeferredPath(event.sourcePath);
    if (event.kind === "unlinked" || event.kind === "unlink_alias") return false;
    return oldDest !== null && (pathsOverlap(aliasTarget, oldDest) || pathsOverlap(aliasKey, oldDest));
  }
  return candidates.some((src) => pathsOverlap(aliasKey, src)) || candidates.some((src) => pathsOverlap(aliasTarget, src));
}

function shouldPruneRecoveryForEvent(
  recTargetKey: string,
  recFrom: string | null,
  event: ManualMutationEvent,
  candidates: readonly string[],
): boolean {
  if (event.verifiedAliases !== undefined) {
    const matchedVerified =
      recFrom !== null &&
      event.verifiedAliases.some(
        (v) => pathsOverlap(recFrom, v.aliasPath) && pathsOverlap(recTargetKey, v.targetPath),
      );
    if (matchedVerified) return true;
    if (event.oldTargetOccupied === true) return false;
    const oldDest = normalizeDeferredPath(event.sourcePath);
    if (event.kind === "unlinked" || event.kind === "unlink_alias") return false;
    return oldDest !== null && (pathsOverlap(recTargetKey, oldDest) || (recFrom !== null && pathsOverlap(recFrom, oldDest)));
  }
  return (
    candidates.some((src) => pathsOverlap(recTargetKey, src)) ||
    (recFrom !== null && candidates.some((src) => pathsOverlap(recFrom, src)))
  );
}

export function applyManualMutationToMaps(params: {
  readonly event: ManualMutationEvent;
  readonly intents: Map<string, MutableIntent>;
  readonly graduatedAliases: Map<string, PersistedGraduatedAlias>;
  readonly pendingRecoveryOpens?: Map<string, PendingRecoveryOpen>;
  readonly maxMutationSeq?: number;
  readonly onStowIntent: (intent: MutableIntent) => void;
  readonly onIncompleteCleanupIntent?: (intent: MutableIntent) => void;
}): boolean {
  const candidates = collectManualMutationPaths(params.event);
  if (candidates.length === 0) return false;
  let changed = false;
  for (const [key, intent] of [...params.intents.entries()]) {
    const hitsSource = candidates.some((src) => pathsOverlap(key, src));
    const hitsTarget = candidates.some((src) => pathsOverlap(intent.targetPath, src));
    if (!hitsSource && !hitsTarget) continue;
    if (params.event.incompleteCleanup === true) {
      params.onIncompleteCleanupIntent?.(intent);
    } else if (params.event.kind === "stow") {
      if (hitsSource) params.onStowIntent(intent);
    } else {
      params.intents.delete(key);
      changed = true;
    }
  }
  if (params.event.incompleteCleanup === true) return changed;
  if (params.event.kind !== "graduate" && params.event.kind !== "stow") {
    for (const [key, alias] of [...params.graduatedAliases.entries()]) {
      if (params.maxMutationSeq !== undefined && (alias.mutationSeq ?? 0) > params.maxMutationSeq) continue;
      if (shouldPruneAliasForEvent(key, alias.targetPath, params.event, candidates)) {
        params.graduatedAliases.delete(key);
        changed = true;
      }
    }
    for (const [key, rec] of [...(params.pendingRecoveryOpens?.entries() ?? [])]) {
      if (params.maxMutationSeq !== undefined && (rec.mutationSeq ?? 0) > params.maxMutationSeq) continue;
      const from = normalizeDeferredPath(rec.graduatedFromPath);
      if (shouldPruneRecoveryForEvent(key, from, params.event, candidates)) {
        params.pendingRecoveryOpens?.delete(key);
        changed = true;
      }
    }
  }
  return changed;
}

function intentMatchesCandidatePaths(intent: MutableIntent, paths: readonly string[]): boolean {
  for (const p of paths) {
    if (pathsOverlap(intent.sourcePath, p)) return true;
    for (const tp of intent.knownTreePaths) {
      if (pathsOverlap(tp, p)) return true;
    }
  }
  return false;
}

function snapshotMatchesTargets(params: {
  readonly snap: ImmutableIntentClosureSnapshot;
  readonly allAgentIds: ReadonlySet<string>;
  readonly wsIds: ReadonlySet<string>;
  readonly allPaths: readonly string[];
  readonly projectId: string | null | undefined;
}): boolean {
  const { snap, allAgentIds, wsIds, allPaths, projectId } = params;
  if ([...allAgentIds].some((id) => snap.treeAgentIds.has(id))) return true;
  if ([...wsIds].some((id) => snap.treeWorkspaceIds.has(id))) return true;
  if (projectId && snap.projectIds.has(projectId)) return true;
  for (const p of allPaths) {
    if (pathsOverlap(snap.sourcePath, p)) return true;
    for (const tp of snap.treePaths) {
      if (pathsOverlap(tp, p)) return true;
    }
  }
  return false;
}

export function findMatchingIntents(params: {
  readonly intents: ReadonlyMap<string, MutableIntent>;
  readonly knownProjectPaths: ReadonlyMap<string, string>;
  readonly knownWorkspacePaths: KnownWorkspacePathMap | ReadonlyMap<string, { readonly cwd: string; readonly projectId: string }>;
  readonly knownAgentPaths: KnownAgentPathMap | ReadonlyMap<string, { readonly cwd: string; readonly workspaceId: string | null }>;
  readonly extraClosureSnapshots?: ReadonlyMap<string, ImmutableIntentClosureSnapshot>;
  readonly paths?: readonly (string | null | undefined)[];
  readonly projectId?: string | null;
  readonly workspaceId?: string | null;
  readonly agentId?: string | null;
  readonly parentAgentId?: string | null;
  readonly agentIds?: readonly (string | null | undefined)[];
  readonly activeOnly?: boolean;
}): MutableIntent[] {
  const allAgentIds = new Set<string>();
  if (params.agentId) allAgentIds.add(params.agentId);
  if (params.parentAgentId) allAgentIds.add(params.parentAgentId);
  for (const id of params.agentIds ?? []) {
    if (id) allAgentIds.add(id);
  }
  const allPaths = collectMatchingPathsForEvent({
    paths: params.paths,
    projectId: params.projectId,
    workspaceId: params.workspaceId,
    agentIds: [...allAgentIds],
    knownProjectPaths: params.knownProjectPaths,
    knownWorkspacePaths: params.knownWorkspacePaths,
    knownAgentPaths: params.knownAgentPaths,
  });
  const wsIds = new Set<string>();
  if (params.workspaceId) wsIds.add(params.workspaceId);
  for (const id of allAgentIds) {
    const wsId = params.knownAgentPaths.get(id)?.workspaceId;
    if (wsId) wsIds.add(wsId);
  }
  const matched: MutableIntent[] = [];
  for (const intent of params.intents.values()) {
    const prevSnap = params.extraClosureSnapshots?.get(intent.sourcePath);
    if (params.activeOnly !== false && !isActiveDeferredStatus(intent.status) && prevSnap === undefined) continue;
    const byAgent = [...allAgentIds].some((id) => intent.knownTreeAgentIds.has(id));
    const byWorkspace = [...wsIds].some((id) => intent.knownTreeWorkspaceIds.has(id));
    const byProject = params.projectId ? intent.knownProjectIds.has(params.projectId) : false;
    const byLive = byAgent || byWorkspace || byProject || intentMatchesCandidatePaths(intent, allPaths);
    const byPrev =
      prevSnap !== undefined &&
      snapshotMatchesTargets({ snap: prevSnap, allAgentIds, wsIds, allPaths, projectId: params.projectId });
    if (byLive || byPrev) matched.push(intent);
  }
  return matched;
}

export function hasActiveIntentForKnownProject(params: {
  readonly intents: ReadonlyMap<string, MutableIntent>;
  readonly knownProjectPaths: ReadonlyMap<string, string>;
  readonly projectId: string;
  readonly rootPath: string;
}): boolean {
  const normRoot = normalizeDeferredPath(params.rootPath);
  for (const intent of params.intents.values()) {
    if (!isActiveDeferredStatus(intent.status)) continue;
    if (intent.knownProjectIds.has(params.projectId)) return true;
    if (normRoot !== null && pathsOverlap(intent.sourcePath, normRoot)) return true;
    const mapped = params.knownProjectPaths.get(params.projectId);
    if (mapped !== undefined && pathsOverlap(intent.sourcePath, mapped)) return true;
  }
  return false;
}

export function applyWaitDecisionToIntent(params: {
  readonly intent: MutableIntent;
  readonly reasons: readonly string[];
  readonly nowMs: number;
  readonly nextRevision: () => number;
}): boolean {
  const changed =
    params.intent.status !== "armed" ||
    params.intent.quietSinceMs !== null ||
    params.intent.blockingReasons.join("|") !== params.reasons.join("|");
  params.intent.status = "armed";
  params.intent.quietSinceMs = null;
  params.intent.blockingReasons = params.reasons;
  params.intent.updatedAtMs = params.nowMs;
  if (changed) params.intent.revision = params.nextRevision();
  return changed;
}

export function pauseIntentState(params: {
  readonly intent: MutableIntent;
  readonly code: TryErrorCode;
  readonly reason: string;
  readonly nowMs: number;
  readonly nextRevision: () => number;
  readonly details?: readonly string[];
  readonly allowFromMoving?: boolean;
}): boolean {
  if (params.intent.status === "opening") return false;
  if (params.intent.status === "moving" && params.allowFromMoving !== true) return false;
  if (
    params.intent.status === "paused" &&
    params.intent.pauseCode === "ERR_MANUAL_CLEANUP_INCOMPLETE" &&
    params.code !== "ERR_MANUAL_CLEANUP_INCOMPLETE"
  ) {
    return false;
  }
  params.intent.status = "paused";
  params.intent.revision = params.nextRevision();
  params.intent.quietSinceMs = null;
  params.intent.pauseCode = params.code;
  params.intent.pauseReason = params.reason;
  const details = params.details ?? [];
  params.intent.blockingReasons = details.length > 0 ? details : [params.reason];
  params.intent.updatedAtMs = params.nowMs;
  return true;
}
