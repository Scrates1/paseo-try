import {
  AsyncLockRegistry,
  TryCoreError,
  applyGraduateFailureState,
  basenamePosix,
  errorMessage,
  isTransientGraduateError,
  isTryCoreError,
  joinPosix,
  normalizeDeferredPath,
  normalizePosix,
} from "../shared/try-core/index.ts";
import type {
  DeferredGraduateStatus,
  EventLineageTracker,
  ExtendedSessionClosure,
  GraduateInput,
  KnownAgentLocation,
  KnownWorkspaceEntry,
  MutableIntent,
  PendingRecoveryOpen,
  TryErrorCode,
} from "../shared/try-core/index.ts";
import type { ActivePhaseATeardownMatcher } from "./deferred-graduate-hooks.ts";
import type { AcceptedObservationResult } from "./deferred-graduate-observe.ts";
import type { SchedulerRuntimeContext } from "./deferred-graduate-store.ts";
import {
  buildVerifyRoots,
  verifyNoPersistedActiveTreeWorkspaces,
  verifyNoPersistedActiveTreeWorkspacesSync,
  type PersistedVerifyContext,
} from "./deferred-graduate-verify.ts";

export interface ClaimRunnerDeps {
  readonly rt: SchedulerRuntimeContext;
  readonly locks: AsyncLockRegistry;
  readonly intent: MutableIntent;
  readonly expectedRevision: number;
  readonly pluginBootAtMs: number;
  readonly lineage: EventLineageTracker;
  readonly intents: Map<string, MutableIntent>;
  readonly pendingRecoveryOpens: Map<string, PendingRecoveryOpen>;
  readonly knownWorkspacePaths: ReadonlyMap<string, KnownWorkspaceEntry>;
  readonly knownAgentPaths: Map<string, KnownAgentLocation>;
  readonly worktreeSourceByPath: ReadonlyMap<string, string>;
  readonly worktreeWriteSeqByKey: ReadonlyMap<string, number>;
  readonly retiredLiveAgentIds: Set<string>;
  readonly reopenedLiveAgentIds: Set<string>;
  readonly inBootAgentLivenessTransition: Map<string, "live" | "archived">;
  readonly agentLivenessSeqByAgent: ReadonlyMap<string, number>;
  readonly getLastArchivedLineage: () => AcceptedObservationResult["archivedLineage"];
  readonly now: () => number;
  readonly nextRevision: () => number;
  readonly currentMutationSeq: () => number;
  readonly nextMutationSeq: () => number;
  readonly getAppliedObsSeq: () => number;
  readonly getLineageSeq: () => number;
  readonly getActivitySeqForSource: (sourcePath: string) => number;
  readonly isLiveIntent: (sourcePath: string, id: string, rev: number, status: DeferredGraduateStatus) => MutableIntent | null;
  readonly checkClaimAdmissions: (intent: MutableIntent, stage: "before" | "during") => boolean;
  readonly assertExecutionStillValid: (params: {
    readonly sourcePath: string;
    readonly intentId: string;
    readonly expectedRevision: number;
    readonly expectedStatus: DeferredGraduateStatus;
    readonly lastActivitySeqBefore: number;
  }) => void;
  readonly hasClosureActivitySince: (closure: ExtendedSessionClosure | null, watermark: number) => boolean;
  readonly collectAndApplyPhaseObs: (params: {
    readonly rt: SchedulerRuntimeContext;
    readonly anchors: readonly string[];
    readonly observeHost: () => Promise<AcceptedObservationResult["snapshot"]>;
  }) => Promise<AcceptedObservationResult | null>;
  readonly clearOverlappingSuppressions: (sourcePath: string, targetPath: string, maxMutationSeq?: number) => Promise<void>;
  readonly setActivePhaseATeardown: (matcher: ActivePhaseATeardownMatcher | null) => void;
  readonly setActiveClaimState: (
    sourcePath: string,
    state: {
      readonly intentId: string;
      readonly activeRevision: number;
      readonly activityWatermark: number;
      readonly closure: ExtendedSessionClosure | null;
    },
  ) => void;
  readonly clearActiveClaimStateIfOwned: (sourcePath: string, intentId: string) => void;
  readonly persist: (options?: { readonly allowWhenClosed?: boolean }) => Promise<void>;
  readonly persistSafely: (options?: { readonly allowWhenClosed?: boolean }) => Promise<void>;
  readonly pauseIntent: (
    intent: MutableIntent,
    code: TryErrorCode,
    reason: string,
    options?: { readonly details?: readonly string[]; readonly allowFromMoving?: boolean },
  ) => void;
  readonly emit: (event: string, detail?: Record<string, unknown>) => void;
  readonly recordGraduatedOutcome: (sourcePath: string) => void;
}

interface ClaimExecutionState {
  readonly sourcePath: string;
  readonly lastActivitySeqBefore: number;
  activeRevision: number;
  phaseAObs: AcceptedObservationResult | null;
  phaseBObs: AcceptedObservationResult | null;
  phaseAClosure: ExtendedSessionClosure | null;
  phaseBClosure: ExtendedSessionClosure | null;
  expectedPhaseALineageSeq: number;
  expectedPhaseBLineageSeq: number;
  preMoveArchivedRecords: readonly NonNullable<AcceptedObservationResult["archivedLineage"]>["records"][number][];
  postMoveArchivedRecords: readonly NonNullable<AcceptedObservationResult["archivedLineage"]>["records"][number][];
  committedSymlinkPath: string | null;
  handledInFence: boolean;
  deferredEvent: { readonly kind: "paused" | "aborted_to_armed"; readonly detail: Record<string, unknown> } | null;
}

function assertClaimPhaseFresh(
  deps: ClaimRunnerDeps,
  st: ClaimExecutionState,
  phase: "A" | "B",
  expectedStatus: DeferredGraduateStatus,
): void {
  deps.assertExecutionStillValid({
    sourcePath: st.sourcePath,
    intentId: deps.intent.id,
    expectedRevision: st.activeRevision,
    expectedStatus,
    lastActivitySeqBefore: st.lastActivitySeqBefore,
  });
  const obs = phase === "A" ? st.phaseAObs : st.phaseBObs;
  if (obs === null) return;
  const expectedLin = phase === "A" ? st.expectedPhaseALineageSeq : st.expectedPhaseBLineageSeq;
  const closure = phase === "A" ? st.phaseAClosure : st.phaseBClosure;
  if (
    deps.getAppliedObsSeq() !== obs.acceptedObsSeq ||
    deps.getLineageSeq() !== expectedLin ||
    deps.hasClosureActivitySince(closure, obs.activitySeqAtObsStart)
  ) {
    throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", `Phase ${phase} host state changed concurrently`);
  }
}

function buildClaimVerifyCtx(deps: ClaimRunnerDeps, st: ClaimExecutionState): PersistedVerifyContext {
  return {
    fs: deps.rt.fs,
    host: deps.rt.host,
    roots: buildVerifyRoots(deps.rt),
    sourcePath: st.sourcePath,
    targetPath: deps.intent.targetPath,
    intent: deps.intents.get(st.sourcePath) ?? deps.intent,
    ...(st.phaseAClosure !== null ? { phaseAClosure: st.phaseAClosure } : {}),
    ...(st.phaseBClosure !== null ? { phaseBClosure: st.phaseBClosure } : {}),
    ...(st.phaseBObs !== null ? { phaseBSnapshotAgents: st.phaseBObs.snapshot.agents } : {}),
    previouslyLiveWorkspaceIds: new Set(st.phaseBObs?.snapshot.workspaces.map((w) => w.workspaceId) ?? []),
    lineage: deps.lineage,
    knownWorkspacePaths: deps.knownWorkspacePaths,
    knownAgentPaths: deps.knownAgentPaths,
    worktreeSourceByPath: deps.worktreeSourceByPath,
    worktreeWriteSeqByKey: deps.worktreeWriteSeqByKey,
    retiredLiveAgentIds: deps.retiredLiveAgentIds,
    reopenedLiveAgentIds: deps.reopenedLiveAgentIds,
    inBootAgentLivenessTransition: deps.inBootAgentLivenessTransition,
    agentLivenessSeqByAgent: deps.agentLivenessSeqByAgent,
    lastArchivedLineage: deps.getLastArchivedLineage(),
  };
}

async function handleClaimPhaseChange(
  deps: ClaimRunnerDeps,
  st: ClaimExecutionState,
  phase: "archiving" | "moving" | "opening",
  resolvedTargetPath?: string,
): Promise<void> {
  if (phase === "archiving") {
    const cur = deps.isLiveIntent(st.sourcePath, deps.intent.id, st.activeRevision, "claiming");
    if (cur === null) throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "intent superseded before archiving");
    cur.status = "archiving";
    cur.revision = deps.nextRevision();
    st.activeRevision = cur.revision;
    cur.updatedAtMs = deps.now();
    deps.setActiveClaimState(st.sourcePath, {
      intentId: deps.intent.id,
      activeRevision: st.activeRevision,
      activityWatermark: st.phaseAObs?.activitySeqAtObsStart ?? st.lastActivitySeqBefore,
      closure: st.phaseAClosure,
    });
    deps.emit("archiving", { sourcePath: st.sourcePath, targetPath: cur.targetPath });
    await deps.persist({ allowWhenClosed: true });
    assertClaimPhaseFresh(deps, st, "A", "archiving");
    return;
  }
  if (phase === "moving") {
    const cur = deps.isLiveIntent(st.sourcePath, deps.intent.id, st.activeRevision, "archiving");
    if (cur === null) throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "intent superseded before moving");
    if (resolvedTargetPath !== undefined) {
      cur.targetPath = resolvedTargetPath;
      deps.intent.targetPath = resolvedTargetPath;
    }
    cur.status = "moving";
    cur.recoverableMoveUncertain = false;
    cur.rollbackToArmedInProgress = false;
    cur.revision = deps.nextRevision();
    st.activeRevision = cur.revision;
    cur.updatedAtMs = deps.now();
    deps.setActiveClaimState(st.sourcePath, {
      intentId: deps.intent.id,
      activeRevision: st.activeRevision,
      activityWatermark: st.phaseBObs?.activitySeqAtObsStart ?? st.lastActivitySeqBefore,
      closure: st.phaseBClosure,
    });
    deps.emit("moving", { sourcePath: st.sourcePath, targetPath: cur.targetPath });
    const clearUpToSeq = deps.currentMutationSeq();
    await deps.persist({ allowWhenClosed: true });
    await deps.clearOverlappingSuppressions(st.sourcePath, cur.targetPath, clearUpToSeq);
    assertClaimPhaseFresh(deps, st, "B", "moving");
    const preCheck = await verifyNoPersistedActiveTreeWorkspaces(buildClaimVerifyCtx(deps, st), { postMove: false });
    st.preMoveArchivedRecords = preCheck.archivedRecords;
    assertClaimPhaseFresh(deps, st, "B", "moving");
    return;
  }
  if (resolvedTargetPath !== undefined) {
    deps.intent.targetPath = resolvedTargetPath;
    const cur = deps.intents.get(st.sourcePath);
    if (cur && cur.id === deps.intent.id) cur.targetPath = resolvedTargetPath;
  }
  deps.clearActiveClaimStateIfOwned(st.sourcePath, deps.intent.id);
  deps.emit("opening", { sourcePath: st.sourcePath, targetPath: deps.intent.targetPath });
  if (st.committedSymlinkPath === null) {
    await deps.persist({ allowWhenClosed: true });
  } else {
    void deps.persistSafely({ allowWhenClosed: true });
  }
}

async function handleInFenceAbortOrFail(params: {
  readonly deps: ClaimRunnerDeps;
  readonly st: ClaimExecutionState;
  readonly err: unknown;
  readonly opts?: { readonly recoverableMoveUncertain?: boolean; readonly rollbackToArmedInProgress?: boolean };
}): Promise<void> {
  const { deps, st, err, opts } = params;
  st.handledInFence = true;
  deps.clearActiveClaimStateIfOwned(st.sourcePath, deps.intent.id);
  const cur = deps.intents.get(st.sourcePath);
  if (!cur || cur.id !== deps.intent.id) return;
  const msg = errorMessage(err);
  const code: TryErrorCode = isTryCoreError(err) ? err.code : "ERR_MOVE_FAILED";
  const isAbortToArmed =
    opts?.rollbackToArmedInProgress !== true &&
    opts?.recoverableMoveUncertain !== true &&
    isTransientGraduateError(err);
  cur.revision = deps.nextRevision();
  st.activeRevision = cur.revision;
  cur.quietSinceMs = null;
  cur.blockingReasons = [msg];
  cur.updatedAtMs = deps.now();
  if (isAbortToArmed) {
    cur.status = "armed";
    cur.rollbackToArmedInProgress = false;
    cur.recoverableMoveUncertain = false;
    st.deferredEvent = { kind: "aborted_to_armed", detail: { sourcePath: st.sourcePath, reason: msg } };
  } else {
    const pauseReason = code === "ERR_MOVE_FAILED" ? "ERR_MOVE_FAILED" : msg;
    cur.status = "paused";
    cur.pauseCode = code;
    cur.pauseReason = pauseReason;
    cur.rollbackToArmedInProgress = opts?.rollbackToArmedInProgress === true;
    cur.recoverableMoveUncertain = opts?.recoverableMoveUncertain === true;
    st.deferredEvent = { kind: "paused", detail: { sourcePath: st.sourcePath, code, reason: pauseReason } };
  }
  await deps.persistSafely({ allowWhenClosed: true });
}

function buildPhaseObserveCallback(deps: ClaimRunnerDeps, st: ClaimExecutionState): NonNullable<GraduateInput["observePhaseSnapshot"]> {
  return async ({ phase, anchors, observeHost }) => {
    const accepted = await deps.collectAndApplyPhaseObs({ rt: deps.rt, anchors, observeHost });
    if (accepted === null) {
      throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", `${phase} observation superseded by concurrent update`);
    }
    const closure = accepted.closuresBySource.get(st.sourcePath);
    if (closure === undefined) {
      throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred intent vanished during observation");
    }
    if (phase === "phaseA") {
      st.phaseAObs = accepted;
      st.phaseAClosure = closure;
      st.expectedPhaseALineageSeq = accepted.acceptedLineageSeq;
    } else {
      st.phaseBObs = accepted;
      st.phaseBClosure = closure;
      st.expectedPhaseBLineageSeq = accepted.acceptedLineageSeq;
    }
    deps.setActiveClaimState(st.sourcePath, {
      intentId: deps.intent.id,
      activeRevision: st.activeRevision,
      activityWatermark: accepted.activitySeqAtObsStart,
      closure,
    });
    return {
      snapshot: accepted.snapshot,
      ...(accepted.archivedLineage !== undefined ? { archivedLineage: accepted.archivedLineage } : {}),
      resolved: accepted.sanitizedResolved,
      closure,
    };
  };
}

function buildPhaseATeardownCallback(deps: ClaimRunnerDeps, st: ClaimExecutionState): NonNullable<GraduateInput["runPhaseATeardown"]> {
  return async (run) => {
    const matcher: ActivePhaseATeardownMatcher = {
      intentId: deps.intent.id,
      initiatedWorkspaceIds: new Set<string>(),
      consumedWorkspaceArchiveIds: new Set<string>(),
      allowedAgentsById: new Map<string, { readonly workspaceId: string; readonly cwd: string }>(),
      consumedAgentArchiveIds: new Set<string>(),
      onConsumedTeardownIncrement: () => {
        st.expectedPhaseALineageSeq += 1;
      },
    };
    deps.setActivePhaseATeardown(matcher);
    try {
      await run({
        beforeArchiveWorkspace: (ws) => {
          assertClaimPhaseFresh(deps, st, "A", "archiving");
          matcher.initiatedWorkspaceIds.add(ws.workspaceId);
          for (const a of st.phaseAObs?.snapshot.agents ?? []) {
            if (a.workspaceId === ws.workspaceId && (a.status === "closed" || a.status === "idle")) {
              const normCwd = normalizeDeferredPath(a.cwd) ?? a.cwd;
              matcher.allowedAgentsById.set(a.agentId, { workspaceId: ws.workspaceId, cwd: normCwd });
            }
          }
        },
        afterArchiveWorkspace: () => assertClaimPhaseFresh(deps, st, "A", "archiving"),
      });
      assertClaimPhaseFresh(deps, st, "A", "archiving");
    } finally {
      deps.setActivePhaseATeardown(null);
    }
  };
}

function buildScheduledGraduateInput(
  deps: ClaimRunnerDeps,
  st: ClaimExecutionState,
  afterClaim: MutableIntent,
  reservationToken: string,
): GraduateInput {
  return {
    sourcePath: st.sourcePath,
    targetName: afterClaim.targetName,
    scheduledExecution: true,
    reservationToken,
    expectedIdentity: { deviceId: afterClaim.expectedDeviceId, ino: afterClaim.expectedIno },
    pluginBootAtMs: deps.pluginBootAtMs,
    observePhaseSnapshot: buildPhaseObserveCallback(deps, st),
    beforePhaseAPrecheck: () => assertClaimPhaseFresh(deps, st, "A", "claiming"),
    beforePhaseAEnterArchiving: () => assertClaimPhaseFresh(deps, st, "A", "claiming"),
    onPhaseChange: (phase, resolvedTargetPath) => handleClaimPhaseChange(deps, st, phase, resolvedTargetPath),
    beforePhaseACommit: () => assertClaimPhaseFresh(deps, st, "A", "archiving"),
    runPhaseATeardown: buildPhaseATeardownCallback(deps, st),
    beforePhaseBUnregister: () => assertClaimPhaseFresh(deps, st, "B", "archiving"),
    beforeFsMoveCommit: () => assertClaimPhaseFresh(deps, st, "B", "archiving"),
    assertMoveStillFreshSync: ({ postMove }) => {
      assertClaimPhaseFresh(deps, st, "B", "moving");
      verifyNoPersistedActiveTreeWorkspacesSync(buildClaimVerifyCtx(deps, st), {
        postMove,
        fallbackArchivedRecords: postMove ? st.postMoveArchivedRecords : st.preMoveArchivedRecords,
      });
    },
    verifyPostMoveStillFresh: async () => {
      assertClaimPhaseFresh(deps, st, "B", "moving");
      const postCheck = await verifyNoPersistedActiveTreeWorkspaces(buildClaimVerifyCtx(deps, st), { postMove: true });
      st.postMoveArchivedRecords = postCheck.archivedRecords;
      assertClaimPhaseFresh(deps, st, "B", "moving");
    },
    onBeginMoveRollback: async () => {
      const cur = deps.intents.get(st.sourcePath);
      if (cur && cur.id === deps.intent.id) {
        cur.rollbackToArmedInProgress = true;
        cur.updatedAtMs = deps.now();
      }
      await deps.persist({ allowWhenClosed: true });
    },
    onInFenceMoveAbortOrFail: (err, opts) => handleInFenceAbortOrFail({ deps, st, err, ...(opts ? { opts } : {}) }),
    onMoveCommitted: (info) => {
      st.committedSymlinkPath = info.symlinkPath;
      deps.intent.targetPath = info.targetPath;
      const cur = deps.intents.get(st.sourcePath);
      if (cur && cur.id === deps.intent.id) {
        cur.targetPath = info.targetPath;
        cur.status = "opening";
        cur.recoverableMoveUncertain = false;
        cur.rollbackToArmedInProgress = false;
        cur.revision = deps.nextRevision();
        st.activeRevision = cur.revision;
        cur.updatedAtMs = deps.now();
      }
      deps.clearActiveClaimStateIfOwned(st.sourcePath, deps.intent.id);
      deps.pendingRecoveryOpens.set(info.targetPath, {
        targetPath: info.targetPath,
        graduatedFromPath: info.sourcePath,
        expectedIno: info.expectedIno,
        expectedDeviceId: info.expectedDeviceId,
        recordedAtMs: deps.now(),
        mutationSeq: deps.nextMutationSeq(),
        awaitingDurableCommitWitness: info.symlinkPath === null,
      });
      deps.emit("move_committed", {
        sourcePath: info.sourcePath,
        targetPath: info.targetPath,
        symlinkPath: info.symlinkPath,
      });
    },
  };
}

export async function runClaimAndGraduate(deps: ClaimRunnerDeps): Promise<void> {
  const sourcePath = deps.intent.sourcePath;
  const initial = deps.isLiveIntent(sourcePath, deps.intent.id, deps.expectedRevision, "settling");
  if (initial === null || !deps.checkClaimAdmissions(initial, "before")) return;

  const rawSourceAlias = joinPosix(normalizePosix(deps.rt.triesRoot), basenamePosix(sourcePath));
  const rawTargetAlias = joinPosix(normalizePosix(deps.rt.codeRoot), initial.targetName);
  const reservePaths = [...new Set([sourcePath, initial.targetPath, rawSourceAlias, rawTargetAlias])];
  if (reservePaths.some((p) => deps.locks.isLocked(`path:${p}`) || deps.locks.pendingCount(`path:${p}`) > 0)) {
    return;
  }
  const nextClaimRevision = deps.nextRevision();
  const reservationToken = `claim:${deps.intent.id}:${nextClaimRevision}`;
  const releaseReservation = deps.locks.reservations.tryReserve(reservePaths, reservationToken);
  if (releaseReservation === null) return;

  const lastActivitySeqBefore = deps.getActivitySeqForSource(sourcePath);
  initial.status = "claiming";
  initial.revision = nextClaimRevision;
  initial.updatedAtMs = deps.now();
  const st: ClaimExecutionState = {
    sourcePath,
    lastActivitySeqBefore,
    activeRevision: initial.revision,
    phaseAObs: null,
    phaseBObs: null,
    phaseAClosure: null,
    phaseBClosure: null,
    expectedPhaseALineageSeq: 0,
    expectedPhaseBLineageSeq: 0,
    preMoveArchivedRecords: [],
    postMoveArchivedRecords: [],
    committedSymlinkPath: null,
    handledInFence: false,
    deferredEvent: null,
  };
  deps.setActiveClaimState(sourcePath, {
    intentId: deps.intent.id,
    activeRevision: st.activeRevision,
    activityWatermark: lastActivitySeqBefore,
    closure: null,
  });
  deps.emit("claiming", { sourcePath });

  try {
    await deps.persist({ allowWhenClosed: true });
    const afterClaim = deps.isLiveIntent(sourcePath, deps.intent.id, st.activeRevision, "claiming");
    if (afterClaim === null || !deps.checkClaimAdmissions(afterClaim, "during")) {
      return;
    }
    if (deps.getActivitySeqForSource(sourcePath) > lastActivitySeqBefore) {
      throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "late host activity observed during claim persistence");
    }
    const result = await deps.rt.lifecycle.graduate(
      buildScheduledGraduateInput(deps, st, afterClaim, reservationToken),
    );
    const pendingEntry = deps.pendingRecoveryOpens.get(result.newPath);
    if (pendingEntry?.awaitingDurableCommitWitness === true) return;
    if (result.openWarning === null) deps.pendingRecoveryOpens.delete(result.newPath);
    deps.intents.delete(sourcePath);
    deps.recordGraduatedOutcome(sourcePath);
    await deps.persistSafely({ allowWhenClosed: true });
    deps.emit("graduated", { sourcePath, newPath: result.newPath });
  } catch (error) {
    deps.clearActiveClaimStateIfOwned(sourcePath, deps.intent.id);
    if (st.handledInFence && st.deferredEvent !== null) {
      deps.emit(st.deferredEvent.kind, st.deferredEvent.detail);
      return;
    }
    const mutated = applyGraduateFailureState({
      current: deps.intents.get(sourcePath),
      intentId: deps.intent.id,
      activeRevision: st.activeRevision,
      error,
      nowMs: deps.now(),
      nextRevision: deps.nextRevision,
      pauseIntent: (target, code, reason, opts) => deps.pauseIntent(target, code, reason, opts),
      emitAborted: (sp, reason) => deps.emit("aborted_to_armed", { sourcePath: sp, reason }),
    });
    if (mutated) await deps.persistSafely({ allowWhenClosed: true });
  } finally {
    releaseReservation();
    deps.clearActiveClaimStateIfOwned(sourcePath, deps.intent.id);
    const lingering = deps.intents.get(sourcePath);
    if (lingering !== undefined && lingering.id === deps.intent.id && lingering.status === "claiming") {
      lingering.status = "armed";
      lingering.quietSinceMs = null;
      lingering.revision = deps.nextRevision();
      lingering.updatedAtMs = deps.now();
      void deps.persistSafely({ allowWhenClosed: true });
    }
  }
}
