import {
  FS_MOVE_FENCE_KEY,
  PASEO_TRY_CREATE_SEQ_ENV,
  TryCoreError,
  applyCheckClaimAdmissions,
  applyGraduatedAliasToOpenHook,
  applyManualMutationToMaps,
  applyWaitDecisionToIntent,
  findMatchingIntents,
  hasActiveIntentForKnownProject,
  intentToSummary,
  joinPosix,
  normalizeDeferredPath,
  normalizePosix,
  pauseIntentState,
  transitionIntentToSettling,
  verifyGraduatedAliasOnDisk,
} from "../shared/try-core/index.ts";
import type {
  ActivityHintEvent,
  AdmissionOutcome,
  AgentCreateAfterEvent,
  AgentOpenBeforeRequest,
  DeferredGraduateStatus,
  DeferredGraduateSummary,
  FilesystemPort,
  GraduatedAliasEvent,
  HookTreeRecord,
  IntentMatchTarget,
  ManualMutationEvent,
  MutableIntent,
  TryErrorCode,
  WorkspaceCreateAfterEvent,
  WorktreeReservation,
} from "../shared/try-core/index.ts";
import { runClaimAndGraduate } from "./deferred-graduate-claim.ts";
import {
  appendUniqueHookRecords,
  processActivityHint,
  processAgentCreateAfter,
  processAgentCreateBefore,
  processAgentOpenAdmission,
  processCommandRunBefore,
  processTerminalCreateBefore,
  processWorkspaceCreateAfter,
  processWorkspaceCreateBefore,
  processWorktreeCreateAfter,
  processWorktreeCreateBefore,
  reconcileSnapshotWorktrees,
  type SchedulerHookContext,
} from "./deferred-graduate-hooks.ts";
import {
  evaluateSingleIntentTick,
  type AcceptedObservationResult,
} from "./deferred-graduate-observe.ts";
import { SchedulerStateCore } from "./deferred-graduate-state.ts";
import { resolveGraduatedTargetForCore } from "./deferred-graduate-cache.ts";
import {
  drainRecoveryOpenEntries,
  type DeferredGraduateSchedulerOptions,
  type SchedulerRuntimeContext,
} from "./deferred-graduate-store.ts";
import {
  buildReplacementClosureMap,
  executeCancelTransaction,
  executeScheduleTransaction,
  invalidateReplacementsForManualMutation,
} from "./deferred-graduate-tx.ts";

export { PASEO_TRY_CREATE_SEQ_ENV };
export type { DeferredGraduateSchedulerOptions, SchedulerRuntimeContext };

const DEFAULT_POLL_MS = 1_500;
const DEFAULT_SETTLE_MS = 15_000;

export interface TraceWitnessCounts {
  readonly lifecycleEmissionCount: number;
  readonly onAgentCreateBeforeCalls: number;
  readonly onAgentCreateCompleteCalls: number;
  readonly onActivityHintCalls: number;
  readonly tickCalls: number;
  readonly scheduleCalls: number;
  readonly cancelCalls: number;
}

export interface WorkspaceDirectoryUpsertPayload {
  readonly id?: string;
  readonly projectId?: string;
  readonly workspaceDirectory?: string;
  readonly projectRootPath?: string;
  readonly status?: string;
  readonly archivingAt?: string | null;
  readonly scripts?: readonly { readonly lifecycle: string }[];
}

export class DeferredGraduateScheduler {
  readonly #st: SchedulerStateCore;
  readonly #settleMs: number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #tickDeferred = false;
  #tickInFlight: Promise<void> | null = null;
  #reconcilePromise: Promise<void> | null = null;

  constructor(options: DeferredGraduateSchedulerOptions) {
    this.#st = new SchedulerStateCore(options);
    this.#settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;

    const intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
    if (intervalMs > 0) {
      this.#timer = setInterval(() => {
        void this.tick().catch((err: unknown) => {
          void err;
        });
      }, intervalMs);
      this.#timer.unref();
    }
  }

  get bootUuid(): string { return this.#st.bootUuid; }
  get pluginBootAtMs(): number { return this.#st.pluginBootAtMs; }
  get pendingAgentCreateCount(): number { return this.#st.admissions.pendingAgentCreateCount; }
  get worktreeReservations(): readonly WorktreeReservation[] { return this.#st.admissions.worktreeReservations; }
  get pendingRecoveryOpenCount(): number { return this.#st.pendingRecoveryOpens.size; }
  get mapsRestored(): boolean { return this.#st.mapsRestored; }

  hasPendingAgentAdmission(token: string): boolean {
    return this.#st.admissions.hasPendingAgentAdmission(token);
  }

  getObservedStatus(sourcePath: string): DeferredGraduateStatus | "none" {
    const key = normalizeDeferredPath(sourcePath);
    if (key === null) return "none";
    const summary = this.getSummary(key);
    if (summary !== null) return summary.status;
    return this.#st.lastTerminalOutcomeBySource.get(key) ?? "none";
  }

  isActiveClaimDirty(sourcePath: string): boolean {
    const key = normalizeDeferredPath(sourcePath);
    if (key === null) return false;
    const active = this.#st.activeClaimStateBySource.get(key);
    if (active === undefined) return false;
    const intent = this.#st.intents.get(key);
    if (intent === undefined || intent.id !== active.intentId || intent.revision !== active.activeRevision) {
      return true;
    }
    if ((this.#st.activitySeqBySource.get(key) ?? 0) > active.activityWatermark) return true;
    return this.#st.hasClosureActivitySince(active.closure, active.activityWatermark);
  }

  getTraceWitnessCounts(): TraceWitnessCounts {
    return { ...this.#st.witness };
  }

  hasPersistedAliasEntry(sourcePath: string): boolean {
    const key = normalizeDeferredPath(sourcePath);
    return key !== null && this.#st.graduatedAliases.has(key);
  }

  getSummary(sourcePath: string): DeferredGraduateSummary | null {
    const key = normalizeDeferredPath(sourcePath);
    if (key === null) return null;
    const intent = this.#st.intents.get(key);
    return intent ? intentToSummary(intent, this.#settleMs) : null;
  }

  getIntentTreeSnapshot(sourcePath: string) {
    const key = normalizeDeferredPath(sourcePath);
    const intent = key !== null ? this.#st.intents.get(key) : undefined;
    if (intent === undefined) return null;
    return {
      knownBaseWorkspaceIds: [...intent.knownBaseWorkspaceIds],
      knownTreeWorkspaceIds: [...intent.knownTreeWorkspaceIds],
      anchoredBaseWorkspaceIds: [...intent.anchoredBaseWorkspaceIds],
      anchoredTreeWorkspaceIds: [...intent.anchoredTreeWorkspaceIds],
      knownTreeAgentIds: [...intent.knownTreeAgentIds],
      anchoredTreeAgentIds: [...intent.anchoredTreeAgentIds],
      knownTreePaths: [...intent.knownTreePaths],
      anchoredTreePaths: [...intent.anchoredTreePaths],
      retiredLiveAgentIds: [...this.#st.retiredLiveAgentIds],
      reopenedLiveAgentIds: [...this.#st.reopenedLiveAgentIds],
    };
  }

  async getSummaryForPaths(paths: readonly string[]): Promise<ReadonlyMap<string, DeferredGraduateSummary | null>> {
    const rt = await this.#st.getRuntime();
    await this.#ensureReconciled(rt?.fs);
    const out = new Map<string, DeferredGraduateSummary | null>();
    for (const p of paths) out.set(p, this.getSummary(p));
    return out;
  }

  async ensureReady(options?: { readonly fromReentrantHook?: boolean }): Promise<void> {
    if (!this.#st.lineage.hasSelfServerId()) await this.#st.seedSelfServerIdBestEffort();
    await this.#ensureReconciled(undefined, options);
  }

  async ensureAliasesLoaded(fallbackFs?: FilesystemPort): Promise<void> {
    if (this.#st.mapsRestored || this.#st.aliasesLoaded) return;
    await this.#st.ensureInitialDiskLoaded(fallbackFs);
  }

  listSummaries(): readonly DeferredGraduateSummary[] {
    return [...this.#st.intents.values()].map((i) => intentToSummary(i, this.#settleMs));
  }

  hasActiveIntentForProject(projectId: string, rootPath: string): boolean {
    return hasActiveIntentForKnownProject({
      intents: this.#st.intents,
      knownProjectPaths: this.#st.knownProjectPaths,
      projectId,
      rootPath,
    });
  }

  close(): void {
    this.#st.closed = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  async flushPersistence(): Promise<void> {
    await this.#st.flushPersistence();
  }

  beforeManualMutationCommit(params: Parameters<SchedulerStateCore["beforeManualMutationCommit"]>[0]): Promise<string> {
    return this.#st.beforeManualMutationCommit(params);
  }
  confirmManualMutationCommit(id: string, updatedEvent?: ManualMutationEvent): Promise<void> {
    return this.#st.confirmManualMutationCommit(id, updatedEvent);
  }
  rollbackManualMutationCommit(id: string): Promise<void> { return this.#st.rollbackManualMutationCommit(id); }

  // Intent helpers

  #isLiveIntent(
    sourcePath: string,
    expectedId: string,
    expectedRevision: number,
    expectedStatus: DeferredGraduateStatus,
  ): MutableIntent | null {
    const current = this.#st.intents.get(sourcePath);
    if (
      current === undefined ||
      current.id !== expectedId ||
      current.revision !== expectedRevision ||
      current.status !== expectedStatus
    ) {
      return null;
    }
    return current;
  }

  #matchingIntents(candidates: IntentMatchTarget & { readonly activeOnly?: boolean }): MutableIntent[] {
    const extraClosureSnapshots = buildReplacementClosureMap(this.#st.activeReplacementBySource);
    return findMatchingIntents({
      ...candidates,
      intents: this.#st.intents,
      knownProjectPaths: this.#st.knownProjectPaths,
      knownWorkspacePaths: this.#st.knownWorkspacePaths,
      knownAgentPaths: this.#st.knownAgentPaths,
      ...(extraClosureSnapshots !== undefined ? { extraClosureSnapshots } : {}),
    });
  }

  #admissionStateFor(intent: MutableIntent): { readonly blocking: boolean; readonly ambiguous: boolean } {
    return this.#st.admissions.stateFor(
      intent.sourcePath,
      (id) => this.#st.knownWorkspacePaths.get(id)?.cwd,
      {
        treePaths: intent.knownTreePaths,
        treeWorkspaceIds: intent.knownTreeWorkspaceIds,
        treeAgentIds: intent.knownTreeAgentIds,
      },
    );
  }

  #pauseIntent(
    intent: MutableIntent,
    code: TryErrorCode,
    reason: string,
    options?: { readonly details?: readonly string[]; readonly allowFromMoving?: boolean },
  ): void {
    const activeTx = this.#st.activeReplacementBySource.get(intent.sourcePath);
    if (activeTx !== undefined && activeTx.replacementIntentId === intent.id) {
      activeTx.latchedPause = {
        code,
        reason,
        ...(options?.details !== undefined ? { details: options.details } : {}),
      };
    }
    const paused = pauseIntentState({
      intent,
      code,
      reason,
      nowMs: this.#st.now(),
      nextRevision: () => ++this.#st.revisionSeq,
      ...(options?.details !== undefined ? { details: options.details } : {}),
      ...(options?.allowFromMoving !== undefined ? { allowFromMoving: options.allowFromMoving } : {}),
    });
    if (!paused) return;
    this.#st.clearActiveClaimStateIfOwned(intent.sourcePath, intent.id);
    this.#st.emit("paused", { sourcePath: intent.sourcePath, code, reason });
    this.#st.queuePersist();
  }

  #pauseMatching(targets: IntentMatchTarget, code: TryErrorCode, reason: string): void {
    this.#st.runOrBufferMapMutation(() => {
      for (const intent of this.#matchingIntents({ ...targets, activeOnly: true })) {
        this.#pauseIntent(intent, code, reason);
      }
    });
  }

  #markActivity(targets: IntentMatchTarget): void {
    const now = this.#st.now();
    this.#st.runOrBufferMapMutation(() => {
      for (const intent of this.#matchingIntents({ ...targets, activeOnly: true })) {
        const activeTx = this.#st.activeReplacementBySource.get(intent.sourcePath);
        if (activeTx !== undefined && activeTx.replacementIntentId === intent.id) {
          activeTx.latchedActivityReset = true;
        }
        this.#st.activitySeqBySource.set(intent.sourcePath, ++this.#st.activitySeq);
        if (intent.status === "settling") {
          intent.status = "armed";
          intent.revision = ++this.#st.revisionSeq;
          intent.quietSinceMs = null;
          intent.updatedAtMs = now;
          this.#st.emit("settle_reset", { sourcePath: intent.sourcePath });
          this.#st.queuePersist();
        }
      }
    });
  }

  #applyAdmissionOutcome(outcome: AdmissionOutcome, projectId: string | null = null): void {
    if (outcome.pauseReason !== null) {
      this.#pauseMatching(
        {
          paths: outcome.pausePaths,
          projectId,
          workspaceId: outcome.pauseWorkspaceId ?? null,
          agentId: outcome.pauseAgentId ?? null,
        },
        "ERR_CONCURRENT_HOST_CHANGE",
        outcome.pauseReason,
      );
    }
    if (outcome.activityPaths.length > 0) this.#markActivity({ paths: outcome.activityPaths });
  }

  // Public operations

  async schedule(input: {
    readonly sourcePath: string;
    readonly targetName: string;
    readonly expectedIntentId?: string | null;
  }): Promise<DeferredGraduateSummary> {
    return executeScheduleTransaction({
      st: this.#st,
      settleMs: this.#settleMs,
      input,
      ensureReconciled: (fs) => this.#ensureReconciled(fs),
      reconcileWorktrees: (snap) => reconcileSnapshotWorktrees(snap, this.#hookCtx()),
    });
  }

  async cancel(input: {
    readonly sourcePath: string;
    readonly expectedIntentId?: string;
  }): Promise<{ readonly canceled: boolean; readonly sourcePath: string }> {
    return executeCancelTransaction({
      st: this.#st,
      input,
      ensureReconciled: (fs) => this.#ensureReconciled(fs),
    });
  }

  recordGraduatedAlias(alias: GraduatedAliasEvent): void {
    const sourcePath = normalizeDeferredPath(alias.sourcePath);
    const targetPath = normalizeDeferredPath(alias.targetPath);
    if (sourcePath === null || targetPath === null) return;
    const graduatedAtMs = this.#st.now();
    if (this.#st.aliasesLoaded && !this.#st.mapsRestored && !this.#st.replayingPreReconcile) {
      this.#st.graduatedAliases.set(sourcePath, { sourcePath, targetPath, graduatedAtMs });
    }
    this.#st.runOrBufferMapMutation(() => {
      const mutationSeq = this.#st.nextMutationSeq();
      (this.#st.replayAliases ?? this.#st.graduatedAliases).set(sourcePath, { sourcePath, targetPath, graduatedAtMs, mutationSeq });
      this.#st.emit("alias_published", { sourcePath, targetPath });
      this.#st.queuePersist();
    });
  }

  async resolveGraduatedTarget(cwd: string | null): Promise<string | null> {
    return resolveGraduatedTargetForCore(this.#st, cwd);
  }

  onProjectStowedUnderFence(projectId: string): void {
    this.#pauseMatching({ projectId }, "ERR_STOWED", `project ${projectId} was stowed`);
  }

  onManualMutationCommitted(event: ManualMutationEvent): void {
    if (!this.#st.mapsRestored && !this.#st.replayingPreReconcile) {
      this.#st.preReconcileManualMutations.push(event);
      if (this.#st.aliasesLoaded) {
        applyManualMutationToMaps({
          event,
          intents: new Map(),
          graduatedAliases: this.#st.graduatedAliases,
          onStowIntent: () => {},
        });
      }
    }
    this.#st.runOrBufferMapMutation(() => {
      const maxMutationSeq = this.#st.nextMutationSeq();
      const txInvalidated = invalidateReplacementsForManualMutation(this.#st, event);
      const changed = applyManualMutationToMaps({
        event,
        intents: this.#st.intents,
        graduatedAliases: this.#st.replayAliases ?? this.#st.graduatedAliases,
        pendingRecoveryOpens: this.#st.pendingRecoveryOpens,
        maxMutationSeq,
        onStowIntent: (intent) => this.#pauseIntent(intent, "ERR_STOWED", "project was manually stowed"),
        onIncompleteCleanupIntent: (intent) =>
          this.#pauseIntent(
            intent,
            "ERR_MANUAL_CLEANUP_INCOMPLETE",
            "manual cleanup did not complete; verify files on disk",
          ),
      });
      for (const p of [event.sourcePath, event.targetPath]) {
        const n = normalizeDeferredPath(p);
        if (n !== null && event.kind !== "stow" && event.incompleteCleanup !== true) {
          this.#st.lastTerminalOutcomeBySource.delete(n);
        }
      }
      if (changed || txInvalidated) this.#st.queuePersist();
    });
  }

  onWorkspaceDirectoryUpsert(ws: WorkspaceDirectoryUpsertPayload): void {
    const normW = normalizeDeferredPath(ws.workspaceDirectory ?? ws.projectRootPath);
    if (!ws.id || normW === null || (ws.archivingAt ?? null) !== null) return;
    const projectId = ws.projectId ?? "";
    const existing = this.#st.knownWorkspacePaths.get(ws.id);
    const hasLiveRuntimeActivity =
      ws.status === "running" || (ws.scripts ?? []).some((s) => s.lifecycle !== "stopped");
    if (existing !== undefined && existing.cwd === normW && existing.projectId === projectId) {
      if (!hasLiveRuntimeActivity) return;
      this.#st.stampEntityActivity({ workspaceIds: [ws.id], paths: [normW] });
      this.#markActivity({ workspaceId: ws.id, paths: [normW] });
      if (!this.#st.closed) void this.tick().catch((err: unknown) => { void err; });
      return;
    }
    this.#st.registerWorkspaceFromHook({ id: ws.id, cwd: normW, projectId });
    this.#st.stampEntityActivity({ workspaceIds: [ws.id], paths: [normW, existing?.cwd] });
    this.#markActivity({ workspaceId: ws.id, paths: [normW, existing?.cwd] });
    if (!this.#st.closed) void this.tick().catch((err: unknown) => { void err; });
  }

  #markInteractiveOpenActivity(params: {
    readonly agentId: string;
    readonly wsId: string | null;
    readonly normCwd: string | null;
    readonly prevLoc: { readonly cwd: string; readonly workspaceId: string | null } | undefined;
  }): void {
    const ancestors = params.agentId ? this.#st.lineage.collectLocalAncestors(params.agentId) : [];
    const agentIds = params.agentId ? [params.agentId, ...ancestors] : [];
    const prevWs = params.prevLoc?.workspaceId ?? null;
    const prevCwd = params.prevLoc?.cwd ?? null;
    this.#st.stampEntityActivity({
      agentIds,
      workspaceIds: [params.wsId, prevWs],
      paths: [params.normCwd, prevCwd],
    });
    this.#markActivity({
      agentId: params.agentId || null,
      agentIds,
      workspaceId: params.wsId ?? prevWs,
      paths: [params.normCwd, prevCwd],
    });
  }

  recordAgentOpenLineageEarly(request: AgentOpenBeforeRequest): void {
    const normCwd = normalizeDeferredPath(request.cwd);
    const wsId = request.workspaceId ?? null;
    const prevLoc = request.agentId ? this.#st.knownAgentPaths.get(request.agentId) : undefined;
    const isInteractiveOpen = request.purpose !== "history";
    let stateMutated = false;
    if (isInteractiveOpen && request.agentId) {
      this.#st.inBootAgentLivenessTransition.set(request.agentId, "live");
      this.#st.agentLivenessSeqByAgent.set(request.agentId, ++this.#st.agentLivenessSeq);
      this.#st.retiredLiveAgentIds.delete(request.agentId);
      this.#st.reopenedLiveAgentIds.add(request.agentId);
      stateMutated = true;
    }
    if (request.agentId && normCwd !== null) {
      const nextIsLive = isInteractiveOpen ? true : (prevLoc?.isLive ?? false);
      this.#st.knownAgentPaths.set(request.agentId, { cwd: normCwd, workspaceId: wsId, isLive: nextIsLive });
      this.#st.inBootAgentLocationIds.add(request.agentId);
      if (prevLoc === undefined || prevLoc.cwd !== normCwd || prevLoc.workspaceId !== wsId || prevLoc.isLive !== nextIsLive) {
        this.#st.lineageSeq += 1;
        this.#st.recomputeAllIntentsFromCaches();
        stateMutated = true;
      }
    }
    if (request.labels !== undefined && this.#st.lineage.applyVerifiedLabels(request.agentId, request.labels)) {
      this.#st.lineageSeq += 1;
      this.#st.recomputeAllIntentsFromCaches();
      stateMutated = true;
    }
    if (stateMutated) this.#st.queuePersist();
    if (isInteractiveOpen) {
      this.#markInteractiveOpenActivity({ agentId: request.agentId, wsId, normCwd, prevLoc });
    }
  }

  #hookCtx(): SchedulerHookContext {
    return {
      intents: this.#st.intents,
      knownProjectPaths: this.#st.knownProjectPaths,
      knownWorkspacePaths: this.#st.knownWorkspacePaths,
      knownAgentPaths: this.#st.knownAgentPaths,
      worktreeSourceByPath: this.#st.worktreeSourceByPath,
      retiredLiveAgentIds: this.#st.retiredLiveAgentIds,
      reopenedLiveAgentIds: this.#st.reopenedLiveAgentIds,
      inBootAgentLocationIds: this.#st.inBootAgentLocationIds,
      inBootAgentLivenessTransition: this.#st.inBootAgentLivenessTransition,
      inBootWorkspaceIds: this.#st.inBootWorkspaceIds,
      inBootArchivedWorkspaceIds: this.#st.inBootArchivedWorkspaceIds,
      lastArchivedLineage: this.#st.lastArchivedLineage,
      activePhaseATeardown: this.#st.activePhaseATeardown,
      lineage: this.#st.lineage,
      admissions: this.#st.admissions,
      bumpLineageSeq: () => {
        this.#st.lineageSeq += 1;
      },
      bumpAgentLivenessSeq: (agId) => {
        this.#st.agentLivenessSeqByAgent.set(agId, ++this.#st.agentLivenessSeq);
      },
      stampEntityActivity: (targets) => this.#st.stampEntityActivity(targets),
      registerWorkspaceFromHook: (ws) => this.#st.registerWorkspaceFromHook(ws),
      registerWorktreeFromHook: (normPath, normSrc) => this.#st.registerWorktreeFromHook(normPath, normSrc),
      recomputeAllIntents: () => this.#st.recomputeAllIntentsFromCaches(),
      queuePersist: () => this.#st.queuePersist(),
      appendHookRecords: (records: readonly HookTreeRecord[], anchored = false) => {
        this.#st.runOrBufferMapMutation(() => {
          for (const intent of this.#st.intents.values()) {
            appendUniqueHookRecords(intent.hookRecords, records);
            if (anchored) appendUniqueHookRecords(intent.anchoredHookRecords, records);
          }
          this.#st.recomputeAllIntentsFromCaches();
          this.#st.queuePersist();
        });
      },
      applyOutcome: (outcome, projectId = null) => this.#applyAdmissionOutcome(outcome, projectId),
      pauseMatching: (targets, code, reason) => this.#pauseMatching(targets, code, reason),
      markActivity: (targets) => this.#markActivity(targets),
    };
  }

  // Lifecycle Hooks

  onWorkspaceCreateBefore(event: { readonly cwd?: string; readonly projectId?: string; readonly callerAgentId?: string }): void { processWorkspaceCreateBefore(event, this.#hookCtx()); }
  onWorkspaceCreateAfter(event: WorkspaceCreateAfterEvent): void { processWorkspaceCreateAfter(event, this.#hookCtx()); }
  onWorktreeCreateBefore(request: { readonly path: string; readonly sourceCheckout: string; readonly repoRoot: string }): void { processWorktreeCreateBefore(request, this.#hookCtx()); }
  onWorktreeCreateAfter(event: { readonly worktree: { readonly path: string; readonly sourceCheckout: string; readonly repoRoot?: string } }): void { processWorktreeCreateAfter(event, this.#hookCtx()); }
  onAgentCreateBefore(request: { readonly cwd?: string; readonly workspaceId?: string; readonly env?: Record<string, string> }): { readonly token: string; readonly env: Record<string, string> } {
    this.#st.witness.onAgentCreateBeforeCalls += 1;
    return processAgentCreateBefore(request, this.#hookCtx());
  }

  async #handleAgentOpenBefore(
    request: AgentOpenBeforeRequest,
    options: { readonly supportsV20: boolean; readonly lineageAlreadyRecorded?: boolean },
  ): Promise<{ readonly env?: Record<string, string>; readonly appendSystemPrompt?: readonly string[] } | undefined> {
    const { normCwd, stripped, hadToken } = processAgentOpenAdmission(request, this.#hookCtx(), {
      ...(options.lineageAlreadyRecorded !== undefined ? { lineageAlreadyRecorded: options.lineageAlreadyRecorded } : {}),
    });
    const fs = this.#st.fs ?? (await this.#st.getRuntime())?.fs ?? null;
    if (!this.#st.mapsRestored && !this.#st.aliasesLoaded) {
      await this.ensureAliasesLoaded(fs ?? undefined).catch(() => {});
    }
    const alias =
      (this.#st.mapsRestored || this.#st.aliasesLoaded) && this.#st.graduatedAliases.size > 0 && fs !== null
        ? await verifyGraduatedAliasOnDisk({
            aliases: this.#st.graduatedAliases,
            fs,
            cwd: normCwd,
            onPruned: () => {
              if (this.#st.mapsRestored) this.#st.queuePersist();
            },
          })
        : null;
    return applyGraduatedAliasToOpenHook({
      alias,
      ...(request.purpose !== undefined ? { purpose: request.purpose } : {}),
      strippedEnv: stripped,
      hadToken,
      ...(request.appendSystemPrompt !== undefined ? { appendSystemPrompt: request.appendSystemPrompt } : {}),
      supportsV20: options.supportsV20,
    });
  }

  async onAgentOpenBefore(
    request: AgentOpenBeforeRequest,
    options: { readonly supportsV20: boolean; readonly alreadyFenced?: boolean; readonly lineageAlreadyRecorded?: boolean },
  ): Promise<{ readonly env?: Record<string, string>; readonly appendSystemPrompt?: readonly string[] } | undefined> {
    if (options.alreadyFenced !== true && this.#st.fsMoveFence !== undefined) {
      return this.#st.fsMoveFence.runExclusive([FS_MOVE_FENCE_KEY], () =>
        this.#handleAgentOpenBefore(request, options),
      );
    }
    return this.#handleAgentOpenBefore(request, options);
  }

  onAgentCreateAfter(event: AgentCreateAfterEvent): void {
    this.#st.witness.onAgentCreateCompleteCalls += 1;
    processAgentCreateAfter(event, this.#hookCtx());
  }
  onTerminalCreateBefore(request: { readonly cwd?: string; readonly workspaceId?: string }): void { processTerminalCreateBefore(request, this.#hookCtx()); }
  onCommandRunBefore(request: { readonly cwd?: string; readonly workspaceId?: string; readonly purpose?: string }): void { processCommandRunBefore(request, this.#hookCtx()); }

  onActivityHint(event: ActivityHintEvent): void {
    this.#st.witness.onActivityHintCalls += 1;
    const suppressWake = processActivityHint(event, this.#hookCtx());
    if (event.wake && !suppressWake && !this.#st.closed) {
      void this.tick().catch((err: unknown) => {
        void err;
      });
    }
  }

  // Startup Reconciliation & Recovery Drain

  async #ensureReconciled(
    fallbackFs?: FilesystemPort,
    options?: { readonly fromReentrantHook?: boolean; readonly noRetryJoined?: boolean },
  ): Promise<void> {
    if (this.#st.reconciled) return;
    if (options?.fromReentrantHook === true) {
      if (this.#reconcilePromise !== null || this.#st.locks.hasActiveLocks()) return;
    }
    if (this.#reconcilePromise !== null) {
      try {
        await this.#reconcilePromise;
        return;
      } catch (err) {
        if (options?.noRetryJoined === true || options?.fromReentrantHook === true) throw err;
        return this.#ensureReconciled(fallbackFs, { ...options, noRetryJoined: true });
      }
    }
    const promise = this.#st.runStartupReconciliation(fallbackFs, options).finally(() => {
      if (this.#reconcilePromise === promise) this.#reconcilePromise = null;
    });
    this.#reconcilePromise = promise;
    await promise;
  }

  async reconcileOnStartup(): Promise<void> {
    await this.#ensureReconciled();
    if (!this.#st.mapsRestored) return;
    await this.drainPendingRecoveryOpens();
  }

  async drainPendingRecoveryOpens(): Promise<void> {
    await this.#ensureReconciled();
    if (!this.#st.mapsRestored || this.#st.pendingRecoveryOpens.size === 0) return;
    const rt = await this.#st.getRuntime();
    if (rt === null) return;
    if ([...this.#st.pendingRecoveryOpens.values()].some((e) => e.awaitingDurableCommitWitness === true)) {
      await this.#st.persistSafely({ allowWhenClosed: true });
    }
    const changed = await drainRecoveryOpenEntries({
      pending: this.#st.pendingRecoveryOpens,
      locks: this.#st.locks,
      fs: rt.fs,
      host: rt.host,
      onOpened: (entry) => {
        const live = this.#st.intents.get(entry.graduatedFromPath);
        if (live && live.status === "opening") {
          this.#st.intents.delete(entry.graduatedFromPath);
          this.#st.lastTerminalOutcomeBySource.set(entry.graduatedFromPath, "graduated");
          this.#st.emit("graduated", { sourcePath: entry.graduatedFromPath, newPath: entry.targetPath });
        }
      },
    });
    if (changed) await this.#st.persistSafely({ allowWhenClosed: true });
  }

  async tick(): Promise<void> {
    this.#st.witness.tickCalls += 1;
    if (this.#st.closed) return;
    if (this.#st.writerContext.getStore()?.active) {
      // A writer cannot join its own tick or wait for another write in its queue.
      if (this.#tickInFlight || this.#tickDeferred) return;
      this.#tickDeferred = true;
      void this.#st.flushPersistence().then(() => {
        this.#tickDeferred = false;
        return this.tick();
      }).catch(() => undefined);
      return;
    }
    if (this.#tickInFlight !== null) return this.#tickInFlight;
    const run = this.#runTick();
    this.#tickInFlight = run;
    try {
      await run;
    } finally {
      if (this.#tickInFlight === run) this.#tickInFlight = null;
    }
  }

  async #runTick(): Promise<void> {
    const rt = await this.#st.getRuntime();
    if (rt === null) return;
    await this.#ensureReconciled(rt.fs);
    if (!this.#st.mapsRestored) return;
    for (const stall of this.#st.admissions.sweepStalls()) this.#applyAdmissionOutcome(stall);
    await this.drainPendingRecoveryOpens();

    const active = [...this.#st.intents.values()].filter(
      (i) => i.uncommittedSchedule !== true && (i.status === "armed" || i.status === "settling"),
    );
    if (active.length === 0) return;

    const obs = await this.#st.collectAndApplyObservation({
      rt,
      reconcileWorktrees: (snap) => reconcileSnapshotWorktrees(snap, this.#hookCtx()),
    });
    if (obs === null) return;

    for (const intent of active) {
      if (this.#st.closed) return;
      const live = this.#st.intents.get(intent.sourcePath);
      if (!live || live.id !== intent.id || live.uncommittedSchedule === true) continue;
      if (live.status !== "armed" && live.status !== "settling") continue;
      await this.#evaluateIntentTick(rt, live, obs);
    }
  }

  async #evaluateIntentTick(
    rt: SchedulerRuntimeContext,
    intent: MutableIntent,
    obs: AcceptedObservationResult,
  ): Promise<void> {
    const expectedRevision = intent.revision;
    const expectedStatus = intent.status;
    const sourcePath = intent.sourcePath;
    const evaluated = await evaluateSingleIntentTick({
      rt,
      intent,
      obs,
      isLive: () => this.#isLiveIntent(sourcePath, intent.id, expectedRevision, expectedStatus),
      isObsStillFresh: () =>
        this.#st.appliedObsSeq === obs.acceptedObsSeq && this.#st.lineageSeq === obs.acceptedLineageSeq,
      admissionStateFor: (cur) => this.#admissionStateFor(cur),
      aliasesForIntent: (cur) => this.#st.sourceAliasesBySource.get(cur.sourcePath) ?? cur.persistedSourceAliases,
    });
    if (evaluated === null) return;
    const { current, decision } = evaluated;
    const now = this.#st.now();
    if (decision.kind === "pause") {
      this.#pauseIntent(current, decision.code, decision.reasons.join("; "), { details: decision.reasons });
      return;
    }
    if (decision.kind === "wait") {
      if (applyWaitDecisionToIntent({ intent: current, reasons: decision.reasons, nowMs: now, nextRevision: () => ++this.#st.revisionSeq })) {
        await this.#st.persistSafely();
      }
      return;
    }
    if (current.status === "armed") {
      transitionIntentToSettling({ intent: current, nowMs: now, nextRevision: () => ++this.#st.revisionSeq });
      this.#st.emit("settling", { sourcePath });
      await this.#st.persistSafely();
      return;
    }
    if (current.status === "settling" && current.quietSinceMs !== null && now - current.quietSinceMs >= this.#settleMs) {
      await this.#claimAndGraduate(rt, current, expectedRevision);
    }
  }

  #assertExecutionStillValid(params: {
    readonly sourcePath: string;
    readonly intentId: string;
    readonly expectedRevision: number;
    readonly expectedStatus: DeferredGraduateStatus;
    readonly lastActivitySeqBefore: number;
  }): void {
    const live = this.#isLiveIntent(params.sourcePath, params.intentId, params.expectedRevision, params.expectedStatus);
    if (live === null) throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred intent was paused or superseded");
    const adm = this.#admissionStateFor(live);
    if (adm.blocking || adm.ambiguous) {
      throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "host admission active before move");
    }
    if ((this.#st.activitySeqBySource.get(params.sourcePath) ?? 0) > params.lastActivitySeqBefore) {
      throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "late host activity observed before move");
    }
  }

  #checkClaimAdmissions(intent: MutableIntent, stage: "before" | "during"): boolean {
    return applyCheckClaimAdmissions({
      intent,
      stage,
      adm: this.#admissionStateFor(intent),
      nowMs: this.#st.now(),
      nextRevision: () => ++this.#st.revisionSeq,
      pauseIntent: (target, code, reason) => this.#pauseIntent(target, code, reason),
      emitAborted: (sourcePath, reason) => this.#st.emit("aborted_to_armed", { sourcePath, reason }),
      queuePersist: () => this.#st.queuePersist(),
    });
  }

  async #claimAndGraduate(rt: SchedulerRuntimeContext, intent: MutableIntent, expectedRevision: number): Promise<void> {
    let codeReal: string;
    try {
      if (!(await rt.fs.lexists(rt.codeRoot))) await rt.fs.mkdir(rt.codeRoot);
      codeReal = normalizePosix(await rt.fs.realpath(rt.codeRoot));
    } catch {
      return;
    }
    const liveBeforeClaim = this.#isLiveIntent(intent.sourcePath, intent.id, expectedRevision, "settling");
    if (liveBeforeClaim === null) return;
    liveBeforeClaim.targetPath = joinPosix(codeReal, liveBeforeClaim.targetName);
    await runClaimAndGraduate({
      rt,
      locks: this.#st.locks,
      intent,
      expectedRevision,
      pluginBootAtMs: this.#st.pluginBootAtMs,
      lineage: this.#st.lineage,
      intents: this.#st.intents,
      pendingRecoveryOpens: this.#st.pendingRecoveryOpens,
      knownWorkspacePaths: this.#st.knownWorkspacePaths,
      knownAgentPaths: this.#st.knownAgentPaths,
      worktreeSourceByPath: this.#st.worktreeSourceByPath,
      worktreeWriteSeqByKey: this.#st.worktreeWriteSeqByKey,
      retiredLiveAgentIds: this.#st.retiredLiveAgentIds,
      reopenedLiveAgentIds: this.#st.reopenedLiveAgentIds,
      inBootAgentLivenessTransition: this.#st.inBootAgentLivenessTransition,
      agentLivenessSeqByAgent: this.#st.agentLivenessSeqByAgent,
      getLastArchivedLineage: () => this.#st.lastArchivedLineage,
      now: this.#st.now,
      nextRevision: () => ++this.#st.revisionSeq,
      currentMutationSeq: () => this.#st.mutationSeq,
      nextMutationSeq: () => this.#st.nextMutationSeq(),
      getAppliedObsSeq: () => this.#st.appliedObsSeq,
      getLineageSeq: () => this.#st.lineageSeq,
      getActivitySeqForSource: (sp) => this.#st.activitySeqBySource.get(sp) ?? 0,
      isLiveIntent: (sp, id, rev, st) => this.#isLiveIntent(sp, id, rev, st),
      checkClaimAdmissions: (it, stage) => this.#checkClaimAdmissions(it, stage),
      assertExecutionStillValid: (p) => this.#assertExecutionStillValid(p),
      hasClosureActivitySince: (c, wm) => this.#st.hasClosureActivitySince(c, wm),
      collectAndApplyPhaseObs: (p) =>
        this.#st.collectAndApplyObservation({
          rt: p.rt,
          observeHost: p.observeHost,
          extraAnchors: p.anchors,
          reconcileWorktrees: (snap) => reconcileSnapshotWorktrees(snap, this.#hookCtx()),
        }),
      clearOverlappingSuppressions: (sp, tp, seq) => this.#st.clearOverlappingSuppressions(sp, tp, seq),
      setActivePhaseATeardown: (m) => {
        this.#st.activePhaseATeardown = m;
      },
      setActiveClaimState: (sp, st) => {
        this.#st.activeClaimStateBySource.set(sp, st);
      },
      clearActiveClaimStateIfOwned: (sp, id) => {
        this.#st.clearActiveClaimStateIfOwned(sp, id);
      },
      persist: (opts) => this.#st.persist(opts),
      persistSafely: (opts) => this.#st.persistSafely(opts),
      pauseIntent: (it, code, reason, opts) => this.#pauseIntent(it, code, reason, opts),
      emit: (ev, detail) => this.#st.emit(ev, detail),
      recordGraduatedOutcome: (sp) => {
        this.#st.lastTerminalOutcomeBySource.set(sp, "graduated");
      },
    });
  }
}
