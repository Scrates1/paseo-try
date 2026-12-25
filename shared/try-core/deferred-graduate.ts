/**
 * Pure zero-dependency helpers for deferred auto-graduate:
 * strict inode/device identity matching, git layout & stow error helpers,
 * bidirectional path overlap, and deterministic readiness evaluation.
 */

import {
  TryCoreError,
  assertInsideRoots,
  assertLeafNotSymlink,
  describeActivityBlockers,
  errorMessage,
  isTryCoreError,
} from "./guards.ts";
import type { TryErrorCode } from "./guards.ts";
import { joinPosix, normalizeObservedPath, normalizePosix, observedPathsOverlap } from "./posix-path.ts";
import {
  agentsQuiet,
  anchorKeys,
  collectExtendedSessionClosure,
  collectSessionClosure,
  externalWorkspaces,
  isResolvedPathMapComplete,
  keysWithin,
  pathKeys,
  resolveSnapshotPaths,
} from "./session-graph.ts";
import type { ExtendedSessionClosure, ResolvedPathMap, SessionClosure } from "./session-graph.ts";
import { collectExtraClosurePaths } from "./deferred-tree.ts";
import { observeHostSafely } from "./catalog-service.ts";
import type {
  ArchivedLineageSnapshot,
  FilesystemPort,
  GitLayoutInspection,
  GraduateResult,
  HostSnapshot,
  ImmutableIntentClosureSnapshot,
  LiveAgentSummary,
  LiveWorkspaceSummary,
  LstatInfo,
  MutableIntent,
  SpawnAgentRequest,
  StowExecutionResult,
  WorkspaceHostPort,
} from "./types.ts";

export {
  assertFinalMovePreconditionsSync,
  captureDestinationParentWitness,
  captureDestinationParentWitnessSync,
  resolveAliasSymlinkTarget,
  verifyAliasSymlinkPointsToTarget,
  type DestinationParentWitness,
} from "./deferred-move-guard.ts";

export {
  buildManualCommitHooks,
  captureMatchingTriesAliases,
  executeGraduateFsMove,
  executeManualRename,
  executeManualTrashOrDelete,
  executeUnlinkAliasInFence,
  finalizeGraduateAfterFence,
  moveDirectoryPort,
  notifyManualMutationSafe,
  reconcileManualMutationFailure,
  runAtomicManualMutation,
  swallowAsyncOutcome,
  unlinkAliasesAndNotifyUnderFence,
} from "./deferred-move.ts";

export {
  EventLineageTracker,
  applyGraduatedAliasToOpenHook,
  applyManualMutationToMaps,
  applyWaitDecisionToIntent,
  collectManualMutationPaths,
  expandIntentTreeMembership,
  findMatchingIntents,
  hasActiveIntentForKnownProject,
  hasSuppressingManualMutation,
  intentToSummary,
  isMatchingDirectory,
  mergeClosureIntoIntent,
  pauseIntentState,
  pruneForeignFromIntents,
  reconcilePersistedIntent,
  refreshKnownHostMaps,
  resolveGraduatedAliasForCwd,
  serializeIntents,
  verifyGraduatedAliasOnDisk,
} from "./deferred-reconcile.ts";

export interface NodeIdentity {
  readonly deviceId: number | null;
  readonly ino: number | null;
}

function validId(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function normalizeNodeIdentity(
  info: Pick<LstatInfo, "deviceId" | "ino"> | NodeIdentity | null | undefined,
): NodeIdentity {
  if (info === null || info === undefined) return { deviceId: null, ino: null };
  return { deviceId: validId(info.deviceId), ino: validId(info.ino) };
}

/** Non-wildcard strict identity match: both `deviceId` and `ino` must be non-null and equal. */
export function matchesStrictIdentity(expected: NodeIdentity, actual: NodeIdentity): boolean {
  const e = normalizeNodeIdentity(expected);
  const a = normalizeNodeIdentity(actual);
  if (e.deviceId === null || e.ino === null || a.deviceId === null || a.ino === null) return false;
  return e.deviceId === a.deviceId && e.ino === a.ino;
}

/** Bidirectional path overlap: equality, `a` ancestor of `b`, or `b` ancestor of `a`. */
export function pathsOverlap(a: string, b: string): boolean {
  return observedPathsOverlap(a, b);
}

export function assertMovableLayout(layout: GitLayoutInspection, operation: string): void {
  if (layout.kind === "repo_with_linked_worktrees") {
    throw new TryCoreError(
      "ERR_UNSUPPORTED_GIT_LAYOUT",
      `${operation} refused: repository owns ${layout.worktreeCount - 1} linked worktree(s)`,
    );
  }
  if (layout.kind === "submodule_or_unsupported") {
    throw new TryCoreError("ERR_UNSUPPORTED_GIT_LAYOUT", `${operation} refused: submodule or unsupported git layout`);
  }
  if (layout.kind === "linked_worktree" && layout.mainRepoRoot === null) {
    throw new TryCoreError("ERR_UNSUPPORTED_GIT_LAYOUT", `${operation} refused: linked worktree without main repo`);
  }
}

const STOW_ACTIVITY_REASONS = [
  "pinned",
  "archiving",
  "workspace_busy",
  "running_scripts",
  "active_terminals",
  "agent_running",
  "agent_requires_attention",
  "agent_pending_permission",
] as const;

function resolveStowFailureCode(lateStage: boolean, reasons: ReadonlySet<string>): TryErrorCode {
  if (lateStage) return "ERR_CONCURRENT_HOST_CHANGE";
  if (reasons.has("managed_worktree")) return "ERR_MANAGED_WORKTREE";
  if (STOW_ACTIVITY_REASONS.some((r) => reasons.has(r))) return "ERR_ACTIVE_SESSION";
  if (reasons.has("outside_tries_root")) return "ERR_PATH_OUTSIDE_SANDBOX";
  if (reasons.has("observation_incomplete") || reasons.has("disk_probe_incomplete")) {
    return "ERR_OBSERVATION_INCOMPLETE";
  }
  return "ERR_ACTIVE_SESSION";
}

export function stowFailure(result: StowExecutionResult): TryCoreError {
  const reasons = new Set(result.skipped.flatMap((s) => s.reasons));
  const lateStage = result.skipped.some((s) => s.stage !== "precheck" || s.reasons.length === 0);
  const code = resolveStowFailureCode(lateStage, reasons);
  return new TryCoreError(
    code,
    `stow refused for ${result.skipped.length} project(s)`,
    result.skipped.flatMap((s) => [
      `${s.projectId} [${s.stage}] ${s.reasons.join(",") || "-"}`,
      ...s.details.map((d) => `  ${d}`),
    ]),
  );
}

export interface DeferredGraduateReadinessInput {
  readonly closure: ExtendedSessionClosure;
  readonly observationComplete: boolean;
  readonly archivedLineageComplete: boolean;
  readonly queuesComplete: boolean;
  readonly queuedMessageCount: number;
  readonly hasBlockingAdmissions: boolean;
  readonly hasAmbiguousAdmissions: boolean;
  readonly sourceInfo: LstatInfo | null;
  readonly expectedIdentity: NodeIdentity;
  readonly targetExists: boolean;
  readonly gitLayout?: GitLayoutInspection | null;
  readonly hasCrossDevice?: boolean;
  readonly hasSharedExternalWorkspace?: boolean;
}

export type DeferredGraduateDecision =
  | { readonly kind: "ready" }
  | { readonly kind: "wait"; readonly reasons: readonly string[]; readonly resetSettle: boolean }
  | { readonly kind: "pause"; readonly code: TryErrorCode; readonly reasons: readonly string[] };

function checkSourceAndTarget(input: DeferredGraduateReadinessInput): DeferredGraduateDecision | null {
  if (input.hasAmbiguousAdmissions) {
    return { kind: "pause", code: "ERR_CONCURRENT_HOST_CHANGE", reasons: ["ambiguous host admission"] };
  }
  if (input.sourceInfo === null) {
    return { kind: "pause", code: "ERR_NOT_FOUND", reasons: ["source directory missing"] };
  }
  if (input.sourceInfo.isSymlink) {
    return { kind: "pause", code: "ERR_SYMLINK_MUTATION_FORBIDDEN", reasons: ["source is a symlink"] };
  }
  if (!input.sourceInfo.isDirectory) {
    return { kind: "pause", code: "ERR_NOT_A_DIRECTORY", reasons: ["source is not a directory"] };
  }
  if (!matchesStrictIdentity(input.expectedIdentity, normalizeNodeIdentity(input.sourceInfo))) {
    return { kind: "pause", code: "ERR_SOURCE_REPLACED", reasons: ["source directory identity changed"] };
  }
  if (input.targetExists) {
    return { kind: "pause", code: "ERR_TARGET_EXISTS", reasons: ["graduate target already exists"] };
  }
  return null;
}

export function collectAttentionPauseReasons(
  workspaces: readonly LiveWorkspaceSummary[],
  agents: readonly LiveAgentSummary[],
): string[] {
  const reasons: string[] = [];
  for (const ws of workspaces) {
    if (ws.status === "failed" || ws.status === "needs_input") {
      reasons.push(`workspace ${ws.workspaceId} status=${ws.status}`);
    }
  }
  for (const agent of agents) {
    if (agent.status === "error") {
      reasons.push(`agent ${agent.agentId} status=error`);
    } else if (agent.pendingPermissionCount > 0) {
      reasons.push(`agent ${agent.agentId} has pending permissions`);
    } else if (agent.requiresAttention && agent.attentionReason !== "finished") {
      reasons.push(`agent ${agent.agentId} requires attention (${agent.attentionReason ?? "unknown"})`);
    }
  }
  return reasons;
}

function collectWaitReasons(input: DeferredGraduateReadinessInput): string[] {
  const wait: string[] = [];
  if (!input.observationComplete) wait.push("observation_incomplete");
  if (!input.archivedLineageComplete) wait.push("archived lineage incomplete");
  if (!input.queuesComplete) wait.push("agent queue observation incomplete");
  if (input.hasBlockingAdmissions) wait.push("host admission in flight");
  if (input.queuedMessageCount > 0) wait.push(`${input.queuedMessageCount} queued message(s)`);
  for (const agent of input.closure.unresolvedDetachedAgents) {
    wait.push(`unresolved detached agent ${agent.agentId}`);
  }
  for (const childId of input.closure.unverifiedEdgeAgentIds) {
    wait.push(`unverified event lineage edge for agent ${childId}`);
  }
  for (const childId of input.closure.disputedChildIds) {
    wait.push(`disputed lineage edge for agent ${childId}`);
  }
  for (const ws of [...input.closure.descendantWorkspaces, ...input.closure.potentialDisputedWorkspaces]) {
    wait.push(`descendant workspace ${ws.workspaceId} open`);
  }
  for (const agent of [...input.closure.descendantAgents, ...input.closure.potentialDisputedAgents]) {
    if (agent.status !== "closed") wait.push(`descendant agent ${agent.agentId} status=${agent.status}`);
  }
  for (const agent of input.closure.base.agents) {
    if (agent.workspaceId === null && agent.status !== "closed") {
      wait.push(`loose agent ${agent.agentId} status=${agent.status}`);
    }
  }
  const blockers = describeActivityBlockers(
    [...input.closure.allWorkspaces, ...input.closure.potentialDisputedWorkspaces],
    [...input.closure.allAgents, ...input.closure.potentialDisputedAgents],
    { includePins: false, allowFinishedAttention: true, includeBackgroundWork: true },
  );
  for (const blocker of blockers) wait.push(blocker.detail);
  return wait;
}

/** Deterministic readiness evaluator for one deferred auto-graduate intent. */
export function evaluateDeferredGraduateReadiness(
  input: DeferredGraduateReadinessInput,
): DeferredGraduateDecision {
  const fsPause = checkSourceAndTarget(input);
  if (fsPause !== null) return fsPause;

  const attention = collectAttentionPauseReasons(input.closure.allWorkspaces, input.closure.allAgents);
  if (attention.length > 0) {
    return { kind: "pause", code: "ERR_ATTENTION_REQUIRED", reasons: attention };
  }
  if (input.closure.base.workspaces.some((w) => w.isPaseoManagedWorktree)) {
    return { kind: "pause", code: "ERR_MANAGED_WORKTREE", reasons: ["Paseo-managed worktree"] };
  }
  if (input.hasSharedExternalWorkspace === true) {
    return { kind: "pause", code: "ERR_SHARED_PROJECT", reasons: ["shared project has external workspaces"] };
  }

  const waitReasons = collectWaitReasons(input);
  if (waitReasons.length > 0) {
    return { kind: "wait", reasons: waitReasons, resetSettle: true };
  }
  if (input.hasCrossDevice === true) {
    return { kind: "pause", code: "ERR_CROSS_DEVICE_UNSUPPORTED", reasons: ["cross-device move unsupported"] };
  }
  if (input.gitLayout != null) {
    if (
      input.gitLayout.kind === "repo_with_linked_worktrees" ||
      input.gitLayout.kind === "submodule_or_unsupported" ||
      (input.gitLayout.kind === "linked_worktree" && input.gitLayout.mainRepoRoot === null)
    ) {
      return { kind: "pause", code: "ERR_UNSUPPORTED_GIT_LAYOUT", reasons: [`git layout ${input.gitLayout.kind}`] };
    }
  }
  return { kind: "ready" };
}

export function assertSameDevice(
  sourceInfo: LstatInfo,
  targetParentInfo: LstatInfo | null,
  operation: string,
): void {
  if (
    targetParentInfo === null ||
    sourceInfo.deviceId === null ||
    targetParentInfo.deviceId === null ||
    sourceInfo.deviceId !== targetParentInfo.deviceId
  ) {
    throw new TryCoreError(
      "ERR_CROSS_DEVICE_UNSUPPORTED",
      `${operation} refused: source device ${String(sourceInfo.deviceId)} differs from codeRoot device ${String(targetParentInfo?.deviceId ?? null)}`,
    );
  }
}

export function assertScheduledGraduatePrecheck(input: DeferredGraduateReadinessInput): void {
  if (!input.observationComplete || !input.archivedLineageComplete || !input.queuesComplete) {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "graduate refused: observation incomplete");
  }
  const decision = evaluateDeferredGraduateReadiness(input);
  if (decision.kind === "pause") {
    throw new TryCoreError(decision.code, "graduate refused", decision.reasons);
  }
  if (decision.kind === "wait") {
    throw new TryCoreError("ERR_ACTIVE_SESSION", "graduate refused: active session(s) detected", decision.reasons);
  }
}

export function assertScheduledPhaseBQuiet(params: {
  readonly ext: ExtendedSessionClosure;
  readonly archivedLineageComplete: boolean;
  readonly queuesComplete: boolean;
  readonly queuedMessageCount: number;
}): void {
  if (!params.archivedLineageComplete || !params.queuesComplete) {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "graduate aborted: confirm observation incomplete");
  }
  const attention = collectAttentionPauseReasons(params.ext.allWorkspaces, params.ext.allAgents);
  if (attention.length > 0) {
    throw new TryCoreError("ERR_ATTENTION_REQUIRED", "graduate paused: attention required during confirm", attention);
  }
  const details: string[] = [];
  for (const ws of [...params.ext.allWorkspaces, ...params.ext.potentialDisputedWorkspaces]) {
    details.push(`workspace ${ws.workspaceId} (${ws.cwd})`);
  }
  for (const agent of params.ext.unresolvedDetachedAgents) details.push(`unresolved detached agent ${agent.agentId}`);
  for (const childId of params.ext.unverifiedEdgeAgentIds) {
    details.push(`unverified event lineage edge for agent ${childId}`);
  }
  for (const childId of params.ext.disputedChildIds) {
    details.push(`disputed lineage edge for agent ${childId}`);
  }
  for (const agent of [...params.ext.allAgents, ...params.ext.potentialDisputedAgents]) {
    if (agent.status !== "closed") details.push(`agent ${agent.agentId} status=${agent.status}`);
    if ((agent.backgroundWorkCount ?? 0) > 0) details.push(`agent ${agent.agentId} has background work`);
  }
  if (params.queuedMessageCount > 0) details.push(`${params.queuedMessageCount} queued message(s)`);
  if (details.length > 0) {
    throw new TryCoreError(
      "ERR_CONCURRENT_HOST_CHANGE",
      "graduate aborted: workspaces or non-closed agents remained after archive; project not unregistered",
      details,
    );
  }
}

export interface VerifiedAliasTarget {
  readonly aliasPath: string;
  readonly targetPath: string;
}

export interface ManualMutationEvent {
  readonly kind: "graduate" | "rename" | "stow" | "unlinked" | "unlink_alias" | "trash" | "hard_delete";
  readonly sourcePath: string;
  readonly entryPath?: string;
  readonly targetPath?: string;
  readonly aliasPaths?: readonly string[];
  readonly verifiedAliases?: readonly VerifiedAliasTarget[];
  readonly incompleteCleanup?: boolean;
  readonly oldTargetOccupied?: boolean;
}

export interface ManualMutationCommitHooks {
  readonly beforeManualMutationCommit?: (params: {
    readonly event: ManualMutationEvent;
    readonly preSourceIdentity: NodeIdentity;
    readonly preSourceIsSymlink: boolean;
    readonly committedOnDisk?: boolean;
  }) => Promise<string>;
  readonly confirmManualMutationCommit?: (id: string, updatedEvent?: ManualMutationEvent) => Promise<void>;
  readonly rollbackManualMutationCommit?: (id: string) => Promise<void>;
}

export interface GraduatedAliasEvent {
  readonly sourcePath: string;
  readonly targetPath: string;
}

export interface OpenOptions {
  readonly spawnAgent?: SpawnAgentRequest;
  readonly title?: string;
  readonly graduatedFromPath?: string;
}

export interface ScheduledPhaseObservation {
  readonly snapshot: HostSnapshot;
  readonly archivedLineage?: ArchivedLineageSnapshot;
  readonly resolved: ResolvedPathMap;
  readonly closure: ExtendedSessionClosure;
}

export interface GraduateInput extends OpenOptions {
  readonly sourcePath: string;
  readonly targetName: string;
  readonly scheduledExecution?: boolean;
  readonly reservationToken?: string;
  readonly expectedIdentity?: NodeIdentity;
  readonly pluginBootAtMs?: number;
  readonly eventParentEdges?: ReadonlyMap<string, string>;
  readonly hookVerifiedEdges?: ReadonlyMap<string, string>;
  readonly unverifiedEventEdges?: ReadonlyMap<string, string>;
  readonly incompletePollEdges?: ReadonlyMap<string, string>;
  readonly legacyUnprovenEdges?: ReadonlyMap<string, string>;
  readonly disputedParentsByChild?: ReadonlyMap<string, readonly string[]>;
  readonly foreignChildIds?: ReadonlySet<string>;
  readonly worktreeSourceByPath?: ReadonlyMap<string, string>;
  readonly worktreeWriteSeqByKey?: ReadonlyMap<string, number>;
  readonly reopenedLiveAgentIds?: ReadonlySet<string>;
  readonly knownLiveAgentIds?: ReadonlySet<string>;
  readonly extraClosurePaths?: () => readonly string[];
  readonly observePhaseSnapshot?: (params: {
    readonly phase: "phaseA" | "phaseB";
    readonly anchors: readonly string[];
    readonly observeHost: () => Promise<HostSnapshot>;
  }) => Promise<ScheduledPhaseObservation>;
  readonly onHostObserved?: (obs: {
    readonly snapshot: HostSnapshot;
    readonly archivedLineage?: ArchivedLineageSnapshot;
  }) => void;
  readonly onClosureObserved?: (closure: ExtendedSessionClosure) => void;
  readonly onPhaseChange?: (
    phase: "archiving" | "moving" | "opening",
    resolvedTargetPath?: string,
  ) => void | Promise<void>;
  readonly beforePhaseAPrecheck?: () => void;
  readonly beforePhaseAEnterArchiving?: () => void;
  readonly beforePhaseACommit?: () => void;
  readonly runPhaseATeardown?: (run: (hooks: {
    readonly beforeArchiveWorkspace: (ws: LiveWorkspaceSummary) => void;
    readonly afterArchiveWorkspace: (ws: LiveWorkspaceSummary) => void;
  }) => Promise<void>) => Promise<void>;
  readonly beforePhaseBUnregister?: () => void;
  readonly beforeFsMoveCommit?: () => void;
  readonly assertMoveStillFreshSync?: (options: { readonly postMove: boolean }) => void;
  readonly verifyPostMoveStillFresh?: () => Promise<void>;
  readonly onBeginMoveRollback?: () => Promise<void>;
  readonly onInFenceMoveAbortOrFail?: (
    error: unknown,
    options?: { readonly recoverableMoveUncertain?: boolean; readonly rollbackToArmedInProgress?: boolean },
  ) => Promise<void>;
  readonly onMoveCommitted?: (info: {
    readonly sourcePath: string;
    readonly targetPath: string;
    readonly symlinkPath: string | null;
    readonly expectedIno: number | null;
    readonly expectedDeviceId: number | null;
  }) => void;
}

export interface PreparedGraduateMutation {
  readonly aliases: readonly string[];
  readonly resolved: ResolvedPathMap;
  readonly closure: SessionClosure;
  readonly targetKeys: readonly string[];
}

export type GraduateFsMoveOutcome =
  | {
      readonly ok: true;
      readonly sourcePath: string;
      readonly targetPath: string;
      readonly symlinkPath: string | null;
      readonly symlinkWarning: string | null;
      readonly movedVia: GraduateResult["movedVia"];
    }
  | {
      readonly ok: false;
      readonly sourcePath: string;
      readonly shouldRecover: boolean;
      readonly skipSourceWorkspaceRecovery?: boolean;
      readonly moveError: unknown;
    };

async function observePhaseClosureDefault(params: {
  readonly fs: FilesystemPort;
  readonly host: WorkspaceHostPort;
  readonly snapshot: HostSnapshot;
  readonly aliases: readonly string[];
  readonly input: GraduateInput;
}): Promise<ScheduledPhaseObservation> {
  const archivedLineage = params.host.observeArchivedLineage ? await params.host.observeArchivedLineage() : undefined;
  const extraPaths = collectExtraClosurePaths({
    anchors: params.aliases,
    ...(archivedLineage !== undefined ? { archivedLineage: archivedLineage.records } : {}),
    ...(params.input.worktreeSourceByPath !== undefined ? { worktreeSourceByPath: params.input.worktreeSourceByPath } : {}),
    ...(params.input.extraClosurePaths ? { retainedPremisePaths: params.input.extraClosurePaths() } : {}),
  });
  const resolved = await resolveSnapshotPaths(params.fs, params.snapshot, extraPaths);
  params.input.onHostObserved?.({
    snapshot: params.snapshot,
    ...(archivedLineage !== undefined ? { archivedLineage } : {}),
  });
  const closure = collectExtendedSessionClosure({
    snapshot: params.snapshot,
    anchors: params.aliases,
    resolved,
    ...(archivedLineage !== undefined ? { archivedLineage: archivedLineage.records } : {}),
    pluginBootAtMs: params.input.pluginBootAtMs ?? 0,
    ...(params.input.eventParentEdges !== undefined ? { eventParentEdges: params.input.eventParentEdges } : {}),
    ...(params.input.hookVerifiedEdges !== undefined ? { hookVerifiedEdges: params.input.hookVerifiedEdges } : {}),
    ...(params.input.unverifiedEventEdges !== undefined ? { unverifiedEventEdges: params.input.unverifiedEventEdges } : {}),
    ...(params.input.incompletePollEdges !== undefined ? { incompletePollEdges: params.input.incompletePollEdges } : {}),
    ...(params.input.legacyUnprovenEdges !== undefined ? { legacyUnprovenEdges: params.input.legacyUnprovenEdges } : {}),
    ...(params.input.disputedParentsByChild !== undefined ? { disputedParentsByChild: params.input.disputedParentsByChild } : {}),
    ...(params.input.foreignChildIds !== undefined ? { foreignChildIds: params.input.foreignChildIds } : {}),
    ...(params.input.worktreeSourceByPath !== undefined ? { worktreeSourceByPath: params.input.worktreeSourceByPath } : {}),
    ...(params.input.worktreeWriteSeqByKey !== undefined ? { worktreeWriteSeqByKey: params.input.worktreeWriteSeqByKey } : {}),
    ...(params.input.reopenedLiveAgentIds !== undefined ? { reopenedLiveAgentIds: params.input.reopenedLiveAgentIds } : {}),
    ...(params.input.knownLiveAgentIds !== undefined ? { knownLiveAgentIds: params.input.knownLiveAgentIds } : {}),
  });
  params.input.onClosureObserved?.(closure);
  return { snapshot: params.snapshot, ...(archivedLineage !== undefined ? { archivedLineage } : {}), resolved, closure };
}

export async function prepareScheduledGraduate(params: {
  readonly fs: FilesystemPort;
  readonly host: WorkspaceHostPort;
  readonly observeHost: () => Promise<HostSnapshot>;
  readonly aliases: readonly string[];
  readonly sourceInfo: LstatInfo;
  readonly input: GraduateInput;
}): Promise<PreparedGraduateMutation> {
  const obs = params.input.observePhaseSnapshot
    ? await params.input.observePhaseSnapshot({
        phase: "phaseA",
        anchors: params.aliases,
        observeHost: params.observeHost,
      })
    : await observePhaseClosureDefault({
        fs: params.fs,
        host: params.host,
        snapshot: await params.observeHost(),
        aliases: params.aliases,
        input: params.input,
      });
  if (!isResolvedPathMapComplete(obs.resolved)) {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "snapshot realpath resolution incomplete");
  }
  const targetKeys = anchorKeys(params.aliases, obs.resolved);
  const allQueueIds = [...new Set([...obs.closure.allAgents, ...obs.closure.potentialDisputedAgents].map((a) => a.agentId))];
  const queues = params.host.observeAgentQueues ? await params.host.observeAgentQueues(allQueueIds) : undefined;
  let queuedMessageCount = 0;
  if (queues !== undefined) {
    for (const n of queues.counts.values()) queuedMessageCount += n;
  }
  params.input.beforePhaseAPrecheck?.();
  assertScheduledGraduatePrecheck({
    closure: obs.closure,
    observationComplete: obs.snapshot.observationComplete,
    archivedLineageComplete: obs.archivedLineage?.complete ?? true,
    queuesComplete: queues?.complete ?? true,
    queuedMessageCount,
    hasBlockingAdmissions: false,
    hasAmbiguousAdmissions: false,
    sourceInfo: params.sourceInfo,
    expectedIdentity: params.input.expectedIdentity ?? normalizeNodeIdentity(params.sourceInfo),
    targetExists: false,
    hasSharedExternalWorkspace: externalWorkspaces(obs.closure.base, targetKeys, obs.resolved).length > 0,
  });
  return { aliases: params.aliases, resolved: obs.resolved, closure: obs.closure.base, targetKeys };
}

export async function detachScheduledGraduate(params: {
  readonly verify?: () => void;
  readonly fs: FilesystemPort;
  readonly host: WorkspaceHostPort;
  readonly observeConfirm: () => Promise<HostSnapshot>;
  readonly prepared: PreparedGraduateMutation;
  readonly input: GraduateInput;
}): Promise<void> {
  params.input.beforePhaseAEnterArchiving?.();
  await params.input.onPhaseChange?.("archiving");
  params.input.beforePhaseACommit?.();
  const archiveWorkspaces = async (hooks?: {
    readonly beforeArchiveWorkspace: (ws: LiveWorkspaceSummary) => void;
    readonly afterArchiveWorkspace: (ws: LiveWorkspaceSummary) => void;
  }): Promise<void> => {
    for (const ws of params.prepared.closure.workspaces) {
      hooks?.beforeArchiveWorkspace(ws);
      params.verify?.();
      await params.host.archiveWorkspace(ws.workspaceId);
      hooks?.afterArchiveWorkspace(ws);
    }
  };
  if (params.input.runPhaseATeardown) {
    await params.input.runPhaseATeardown(archiveWorkspaces);
  } else {
    await archiveWorkspaces();
  }
  const toUnregister = params.prepared.closure.projects.filter((p) =>
    keysWithin(pathKeys(p.rootPath, params.prepared.resolved), params.prepared.targetKeys),
  );
  const obs2 = params.input.observePhaseSnapshot
    ? await params.input.observePhaseSnapshot({
        phase: "phaseB",
        anchors: params.prepared.aliases,
        observeHost: params.observeConfirm,
      })
    : await observePhaseClosureDefault({
        fs: params.fs,
        host: params.host,
        snapshot: await params.observeConfirm(),
        aliases: params.prepared.aliases,
        input: params.input,
      });
  if (!isResolvedPathMapComplete(obs2.resolved)) {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "confirm realpath resolution incomplete");
  }
  const allQueueIds2 = [...new Set([...obs2.closure.allAgents, ...obs2.closure.potentialDisputedAgents].map((a) => a.agentId))];
  const queues2 = params.host.observeAgentQueues ? await params.host.observeAgentQueues(allQueueIds2) : undefined;
  let queuedMessageCount2 = 0;
  if (queues2 !== undefined) {
    for (const n of queues2.counts.values()) queuedMessageCount2 += n;
  }
  assertScheduledPhaseBQuiet({
    ext: obs2.closure,
    archivedLineageComplete: obs2.archivedLineage?.complete ?? true,
    queuesComplete: queues2?.complete ?? true,
    queuedMessageCount: queuedMessageCount2,
  });
  for (const project of toUnregister) {
    params.input.beforePhaseBUnregister?.();
    params.verify?.();
    await params.host.unregisterProjectKeepFiles(project.projectId);
  }
  params.input.beforePhaseBUnregister?.();
}

export async function prepareGraduateTargetPath(params: {
  readonly fs: FilesystemPort;
  readonly codeRoot: string;
  readonly targetName: string;
  readonly sourcePath: string;
  readonly sourceInfo: LstatInfo;
  readonly assertUnprotected: (label: string, path: string) => Promise<void>;
}): Promise<string> {
  if (!(await params.fs.lexists(params.codeRoot))) await params.fs.mkdir(params.codeRoot);
  const codeReal = normalizePosix(await params.fs.realpath(params.codeRoot));
  const targetPath = assertInsideRoots(joinPosix(codeReal, params.targetName), [codeReal], "graduate target");
  await params.assertUnprotected("graduate target", targetPath);
  assertSameDevice(params.sourceInfo, await params.fs.lstatEntry(codeReal), "graduate");
  await assertLeafNotSymlink(params.fs, params.sourcePath, "graduate");
  if (await params.fs.lexists(targetPath)) {
    throw new TryCoreError("ERR_TARGET_EXISTS", `Graduate target already exists: ${targetPath}`);
  }
  return targetPath;
}

export async function unregisterEmptyAliasShells(params: {
  readonly fs: FilesystemPort;
  readonly host: WorkspaceHostPort;
  readonly closure: SessionClosure;
  readonly anchors: readonly string[];
  readonly rawWithin: (path: string) => boolean;
}): Promise<void> {
  const shells = params.closure.projects.filter((p) => params.rawWithin(p.rootPath));
  if (shells.length === 0 || params.closure.workspaces.length > 0 || !agentsQuiet(params.closure.agents)) return;
  const snapshot2 = await observeHostSafely(params.host);
  if (!snapshot2.observationComplete) return;
  const resolved2 = await resolveSnapshotPaths(params.fs, snapshot2, params.anchors);
  const closure2 = collectSessionClosure(snapshot2, params.anchors, resolved2, { rawAnchors: true });
  if (closure2.workspaces.length > 0 || !agentsQuiet(closure2.agents)) return;
  for (const project of closure2.projects.filter((p) => params.rawWithin(p.rootPath))) {
    try {
      await params.host.unregisterProjectKeepFiles(project.projectId);
    } catch (error) {
      void error;
    }
  }
}

/** Captures an independent immutable snapshot of an intent's membership sets and aliases (`A-R2`). */
export function snapshotIntentClosure(intent: MutableIntent): ImmutableIntentClosureSnapshot {
  return {
    sourcePath: intent.sourcePath,
    treeAgentIds: new Set<string>([
      ...intent.knownTreeAgentIds,
      ...intent.knownBaseAgentIds,
      ...intent.anchoredTreeAgentIds,
      ...intent.anchoredBaseAgentIds,
    ]),
    treeWorkspaceIds: new Set<string>([
      ...intent.knownTreeWorkspaceIds,
      ...intent.knownBaseWorkspaceIds,
      ...intent.anchoredTreeWorkspaceIds,
      ...intent.anchoredBaseWorkspaceIds,
    ]),
    treePaths: new Set<string>([
      intent.sourcePath,
      ...intent.knownTreePaths,
      ...intent.knownBasePaths,
      ...intent.anchoredTreePaths,
      ...intent.anchoredBasePaths,
      ...intent.persistedSourceAliases,
    ]),
    projectIds: new Set<string>([...intent.knownProjectIds, ...intent.anchoredProjectIds]),
    sourceAliases: [...intent.persistedSourceAliases],
  };
}

export function normalizeDeferredPath(raw: string | null | undefined): string | null {
  return normalizeObservedPath(raw);
}

export function isActiveDeferredStatus(status: string): boolean {
  return status !== "paused" && status !== "graduated" && status !== "canceled";
}

export function collectMatchingPathsForEvent(params: {
  readonly paths?: readonly (string | null | undefined)[];
  readonly projectId?: string | null;
  readonly workspaceId?: string | null;
  readonly agentId?: string | null;
  readonly agentIds?: readonly (string | null | undefined)[];
  readonly knownProjectPaths: ReadonlyMap<string, string>;
  readonly knownWorkspacePaths: ReadonlyMap<string, { readonly cwd: string; readonly projectId: string }>;
  readonly knownAgentPaths: ReadonlyMap<string, { readonly cwd: string; readonly workspaceId: string | null }>;
}): readonly string[] {
  const paths = new Set<string>();
  for (const p of params.paths ?? []) {
    const n = normalizeDeferredPath(p);
    if (n !== null) paths.add(n);
  }
  if (params.projectId) {
    const p = params.knownProjectPaths.get(params.projectId);
    if (p) paths.add(p);
  }
  if (params.workspaceId) {
    const ws = params.knownWorkspacePaths.get(params.workspaceId);
    if (ws) {
      paths.add(ws.cwd);
      const proj = params.knownProjectPaths.get(ws.projectId);
      if (proj) paths.add(proj);
    }
  }
  const agentIds = new Set<string>();
  if (params.agentId) agentIds.add(params.agentId);
  for (const id of params.agentIds ?? []) {
    if (id) agentIds.add(id);
  }
  for (const id of agentIds) {
    const ag = params.knownAgentPaths.get(id);
    if (!ag) continue;
    paths.add(ag.cwd);
    const ws = ag.workspaceId ? params.knownWorkspacePaths.get(ag.workspaceId) : undefined;
    if (ws) paths.add(ws.cwd);
  }
  return [...paths];
}

export function transitionIntentToSettling(params: {
  readonly intent: MutableIntent;
  readonly nowMs: number;
  readonly nextRevision: () => number;
}): void {
  params.intent.status = "settling";
  params.intent.revision = params.nextRevision();
  params.intent.quietSinceMs = params.nowMs;
  params.intent.blockingReasons = [];
  params.intent.updatedAtMs = params.nowMs;
}

export function isTransientGraduateError(error: unknown): boolean {
  return (
    isTryCoreError(error, "ERR_ACTIVE_SESSION") ||
    isTryCoreError(error, "ERR_CONCURRENT_HOST_CHANGE") ||
    isTryCoreError(error, "ERR_OBSERVATION_INCOMPLETE")
  );
}

export function applyGraduateFailureState(params: {
  readonly current: MutableIntent | undefined;
  readonly intentId: string;
  readonly activeRevision: number;
  readonly error: unknown;
  readonly nowMs: number;
  readonly nextRevision: () => number;
  readonly pauseIntent: (
    intent: MutableIntent,
    code: TryErrorCode,
    reason: string,
    options?: { readonly details?: readonly string[]; readonly allowFromMoving?: boolean },
  ) => void;
  readonly emitAborted: (sourcePath: string, reason: string) => void;
}): boolean {
  const { current } = params;
  if (
    !current ||
    current.id !== params.intentId ||
    current.revision !== params.activeRevision ||
    current.status === "paused" ||
    current.status === "opening"
  ) {
    return false;
  }
  const code: TryErrorCode = isTryCoreError(params.error) ? params.error.code : "ERR_MOVE_FAILED";
  const msg = errorMessage(params.error);
  if (current.status === "moving") {
    const reason = code === "ERR_MOVE_FAILED" ? "ERR_MOVE_FAILED" : msg;
    params.pauseIntent(current, code, reason, { allowFromMoving: true, details: [msg] });
    return true;
  }
  if (isTransientGraduateError(params.error)) {
    current.status = "armed";
    current.revision = params.nextRevision();
    current.quietSinceMs = null;
    current.blockingReasons = [msg];
    current.updatedAtMs = params.nowMs;
    params.emitAborted(current.sourcePath, msg);
    return true;
  }
  params.pauseIntent(current, code, msg);
  return true;
}

export function applyCheckClaimAdmissions(params: {
  readonly intent: MutableIntent;
  readonly stage: "before" | "during";
  readonly adm: { readonly blocking: boolean; readonly ambiguous: boolean };
  readonly nowMs: number;
  readonly nextRevision: () => number;
  readonly pauseIntent: (intent: MutableIntent, code: TryErrorCode, reason: string) => void;
  readonly emitAborted: (sourcePath: string, reason: string) => void;
  readonly queuePersist: () => void;
}): boolean {
  if (params.adm.ambiguous) {
    params.pauseIntent(params.intent, "ERR_CONCURRENT_HOST_CHANGE", `ambiguous admission ${params.stage} claim`);
    return false;
  }
  if (params.adm.blocking) {
    params.intent.status = "armed";
    params.intent.revision = params.nextRevision();
    params.intent.quietSinceMs = null;
    params.intent.updatedAtMs = params.nowMs;
    if (params.stage === "during") {
      params.emitAborted(params.intent.sourcePath, "admission active during claim");
    }
    params.queuePersist();
    return false;
  }
  return true;
}
