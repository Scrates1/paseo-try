import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  AsyncLockRegistry,
  EventLineageTracker,
  FS_MOVE_FENCE_KEY,
  HostAdmissionLedger,
  TryCoreError,
  collectExtraClosurePaths,
  collectManualMutationPaths,
  collectRetainedPremisePaths,
  configuredRootPaths,
  enumerateRootAliasesForSource,
  normalizeDeferredPath,
  observeHostSafely,
  pathsOverlap,
  projectedRealpath,
  resolveSnapshotPaths,
} from "../shared/try-core/index.ts";
import type {
  ArchivedLineageSnapshot,
  CachedRealpathEntry,
  ExtendedSessionClosure,
  FilesystemPort,
  HostSnapshot,
  KnownAgentLocation,
  KnownWorkspaceEntry,
  ManualMutationEvent,
  MutableIntent,
  NodeIdentity,
  PendingRecoveryOpen,
  PersistedGraduatedAlias,
  WorkspaceHostPort,
} from "../shared/try-core/index.ts";
import type { ActivePhaseATeardownMatcher } from "./deferred-graduate-hooks.ts";
import {
  buildPersistedStateSnapshotFromCore,
  ensureSuppressionJournalLoaded,
  flushSuppressionJournalBestEffort,
  lookupWorkspaceRealpathForCore,
  lookupWorktreeKeyRealpathBestEffort,
  preloadAliasesLockFree,
  reconcileCanonicalWorktreeKeys,
  reconcileLoadedMutationSeqAndScope,
} from "./deferred-graduate-cache.ts";
import { latchObservationForActiveReplacements, type ActiveReplacementTransaction } from "./deferred-graduate-tx.ts";
import {
  applyObservationToIntents,
  buildSanitizedResolvedMap,
  installWorktreeRealpathsFromPoll,
  recomputeIntentFromCaches,
  refreshKnownHostMapsWithRealpath,
  updateAllRealpathCachesFromSanitized,
  type AcceptedObservationResult,
  type ObservationToken,
  type SchedulerCachesView,
} from "./deferred-graduate-observe.ts";
import {
  reconcileStoredIntentsStep4,
  restorePersistedMapsStep2,
  revalidateStartupRealpathCachesStep3,
  type StartupRecoveryState,
} from "./deferred-graduate-recovery.ts";
import {
  defaultStatePath,
  journalRecordOverlapsPair,
  readStateFile,
  suppressionJournalPath,
  withoutPreparedReplacement,
  writeStateFileAtomic,
  writeSuppressionJournalAtomic,
  type DeferredGraduateSchedulerOptions,
  type ManualSuppressionJournalRecord,
  type PersistedStateFile,
  type SchedulerRuntimeContext,
} from "./deferred-graduate-store.ts";

const DEFAULT_ADMISSION_STALL_MS = 150_000;
const PERSIST_LOCK_KEY = "deferred-graduate:persist";
const SUPPRESSION_LOCK_KEY = "deferred-graduate:suppressions";

export class SchedulerStateCore {
  readonly fs: FilesystemPort | undefined;
  readonly host: WorkspaceHostPort | undefined;
  readonly requireHostForR2Verification: boolean;
  readonly locks: AsyncLockRegistry;
  readonly stowFence: AsyncLockRegistry;
  readonly fsMoveFence: AsyncLockRegistry | undefined;
  readonly writerContext = new AsyncLocalStorage<{ active: boolean }>();
  #replayNotifications?: Array<() => void>;
  readonly persistLocks = new AsyncLockRegistry();
  readonly suppressionLocks = new AsyncLockRegistry();
  readonly getRuntime: () => Promise<SchedulerRuntimeContext | null>;
  readonly statePath: string;
  readonly suppressionPath: string;
  readonly now: () => number;
  readonly onEvent: ((event: string, detail?: Record<string, unknown>) => void) | undefined;
  readonly readState: (filePath: string) => Promise<PersistedStateFile>;
  readonly writeState: (filePath: string, data: PersistedStateFile) => Promise<void>;
  readonly bootUuid: string;
  readonly pluginBootAtMs: number;
  readonly admissions: HostAdmissionLedger;
  readonly lineage: EventLineageTracker;

  readonly intents = new Map<string, MutableIntent>();
  readonly pendingRecoveryOpens = new Map<string, PendingRecoveryOpen>();
  readonly graduatedAliases = new Map<string, PersistedGraduatedAlias>();
  replayAliases?: Map<string, PersistedGraduatedAlias>;

  publishAliases(staged: Map<string, PersistedGraduatedAlias>): void {
    this.graduatedAliases.clear();
    // Keep the Map stable but invalidate readers holding the old row identity.
    for (const [key, alias] of staged) this.graduatedAliases.set(key, { ...alias });
  }
  readonly activitySeqBySource = new Map<string, number>();
  readonly entityActivityByAgentId = new Map<string, number>();
  readonly entityActivityByWorkspaceId = new Map<string, number>();
  readonly entityActivityByPath = new Map<string, number>();
  readonly knownProjectPaths = new Map<string, string>();
  readonly knownWorkspacePaths = new Map<string, KnownWorkspaceEntry>();
  readonly knownAgentPaths = new Map<string, KnownAgentLocation>();
  readonly worktreeSourceByPath = new Map<string, string>();
  readonly worktreeRealpathByKey = new Map<string, { readonly canonicalPath: string; readonly writeSeq: number }>();
  readonly worktreeWriteSeqByKey = new Map<string, number>();
  readonly worktreePendingAttemptByKey = new Map<string, number>();
  readonly basePathRealpathByRawPath = new Map<string, CachedRealpathEntry>();
  readonly targetRealpathByRawPath = new Map<string, CachedRealpathEntry>();
  readonly archivedCarrierRealpathByRawCwd = new Map<string, CachedRealpathEntry>();
  readonly sourceCheckoutRealpathByRawPath = new Map<string, CachedRealpathEntry>();
  readonly sourceAliasesBySource = new Map<string, readonly string[]>();
  readonly retiredLiveAgentIds = new Set<string>();
  readonly reopenedLiveAgentIds = new Set<string>();
  readonly inBootAgentLocationIds = new Set<string>();
  readonly inBootAgentLivenessTransition = new Map<string, "live" | "archived">();
  readonly inBootWorkspaceIds = new Set<string>();
  readonly inBootArchivedWorkspaceIds = new Set<string>();
  readonly inBootWorktreePaths = new Set<string>();
  readonly agentLivenessSeqByAgent = new Map<string, number>();
  readonly preReconcileEvents: Array<() => void> = [];
  readonly preReconcileManualMutations: ManualMutationEvent[] = [];
  readonly durableManualSuppressions: ManualSuppressionJournalRecord[] = [];
  readonly liftedSuppressionSeqById = new Map<string, number>();
  readonly lastTerminalOutcomeBySource = new Map<string, "graduated" | "canceled">();
  readonly activeReplacementBySource = new Map<string, ActiveReplacementTransaction>();
  readonly activeClaimStateBySource = new Map<
    string,
    {
      readonly intentId: string;
      readonly activeRevision: number;
      readonly activityWatermark: number;
      readonly closure: ExtendedSessionClosure | null;
    }
  >();
  readonly witness = {
    lifecycleEmissionCount: 0,
    onAgentCreateBeforeCalls: 0,
    onAgentCreateCompleteCalls: 0,
    onActivityHintCalls: 0,
    tickCalls: 0,
    scheduleCalls: 0,
    cancelCalls: 0,
  };

  lastArchivedLineage: ArchivedLineageSnapshot | undefined = undefined;
  activePhaseATeardown: ActivePhaseATeardownMatcher | null = null;
  pendingPostRollbackRealpathRefresh = false;
  aliasesLoaded = false;
  initialDiskLoadPromise: Promise<PersistedStateFile> | null = null;
  mapsRestored = false;
  suppressionJournalLoaded = false;
  replayingPreReconcile = false;
  reconciled = false;
  closed = false;
  mutationSeq = 0;
  revisionSeq = 0;
  activitySeq = 0;
  obsSeq = 0;
  appliedObsSeq = 0;
  lineageSeq = 0;
  workspaceWriteSeq = 0;
  workspaceRealpathAttemptSeq = 0;
  worktreeWriteSeq = 0;
  worktreeRealpathAttemptSeq = 0;
  agentLivenessSeq = 0;

  constructor(options: DeferredGraduateSchedulerOptions) {
    this.fs = options.fs;
    this.host = options.host;
    this.requireHostForR2Verification = options.getRuntime !== undefined && options.host === undefined;
    this.locks = options.locks;
    this.stowFence = options.stowFenceLocks;
    this.fsMoveFence = options.fsMoveFenceLocks;
    this.getRuntime = options.getRuntime ?? (async () => null);
    this.statePath = options.statePath ?? defaultStatePath(options.paseoHome);
    this.suppressionPath = suppressionJournalPath(this.statePath);
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
    const reader = options.readState;
    this.readState = reader ? async path => withoutPreparedReplacement(await reader(path)) : readStateFile;
    const writer = options.writeState;
    this.writeState = writer ? (path, data) => {
      const context = { active: true };
      return this.writerContext.run(context, async () => {
        try {
          await writer(path, data);
        } finally {
          context.active = false;
        }
      });
    } : writeStateFileAtomic;
    this.bootUuid = randomUUID();
    this.pluginBootAtMs = this.now();
    this.lineage = new EventLineageTracker(() => {
      this.queuePersist();
    });
    this.admissions = new HostAdmissionLedger({
      bootUuid: this.bootUuid,
      admissionStallMs: options.admissionStallMs ?? DEFAULT_ADMISSION_STALL_MS,
      now: this.now,
    });
  }

  emit(event: string, detail?: Record<string, unknown>): void {
    if (this.#replayNotifications) {
      this.#replayNotifications.push(() => this.emit(event, detail));
      return;
    }
    this.witness.lifecycleEmissionCount += 1;
    try {
      void Promise.resolve(this.onEvent?.(event, detail)).catch(() => undefined);
    } catch (error) {
      // Observer failures cannot reverse a state change or reject a committed operation.
      void error;
    }
  }

  nextMutationSeq(): number {
    return ++this.mutationSeq;
  }

  clearActiveClaimStateIfOwned(sourcePath: string, intentId: string): void {
    const cur = this.activeClaimStateBySource.get(sourcePath);
    if (cur !== undefined && cur.intentId === intentId) {
      this.activeClaimStateBySource.delete(sourcePath);
    }
  }

  runOrBufferMapMutation(fn: () => void): void {
    if (!this.mapsRestored && !this.replayingPreReconcile) {
      this.preReconcileEvents.push(fn);
      return;
    }
    fn();
  }

  async flushPersistence(): Promise<void> {
    await this.persistLocks.runExclusive([PERSIST_LOCK_KEY], async () => {});
  }

  async seedSelfServerIdBestEffort(): Promise<void> {
    try {
      const rt = await this.getRuntime();
      if (rt?.host.observeSelfServerId === undefined) return;
      const id = await rt.host.observeSelfServerId();
      if (id !== null && this.lineage.recordSelfServerId(id)) {
        this.lineageSeq += 1;
        this.recomputeAllIntentsFromCaches();
      }
    } catch (error) {
      void error;
    }
  }

  buildPersistedStateSnapshot(): PersistedStateFile {
    return buildPersistedStateSnapshotFromCore(this);
  }

  async persist(options?: {
    readonly allowWhenClosed?: boolean;
    readonly requireDurableWrite?: boolean;
    readonly beforeBuild?: () => void;
    readonly publishReplacement?: () => Promise<PersistedStateFile>;
    readonly onError?: () => void;
  }): Promise<void> {
    let errorHandled = false;
    const invokeOnErrorOnce = (): void => {
      if (errorHandled) return;
      errorHandled = true;
      options?.onError?.();
    };
    if (!this.mapsRestored) {
      invokeOnErrorOnce();
      throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "deferred state maps not yet restored");
    }
    if (this.closed && options?.allowWhenClosed !== true) {
      if (options?.requireDurableWrite === true) {
        invokeOnErrorOnce();
        throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "deferred graduate scheduler is closed");
      }
      return;
    }
    await this.persistLocks.runExclusive([PERSIST_LOCK_KEY], async () => {
      if (!this.mapsRestored) {
        invokeOnErrorOnce();
        throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "deferred state maps not yet restored");
      }
      if (this.closed && options?.allowWhenClosed !== true) {
        if (options?.requireDurableWrite === true) {
          invokeOnErrorOnce();
          throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "deferred graduate scheduler is closed");
        }
        return;
      }
      const capturedRecoveryEntries = new Map(this.pendingRecoveryOpens);
      const capturedAppliedIds = new Set(
        this.durableManualSuppressions.filter((r) => r.appliedToMaps === true).map((r) => r.id),
      );
      let snapshot: PersistedStateFile;
      try {
        options?.beforeBuild?.();
        if (options?.publishReplacement) {
          snapshot = await options.publishReplacement();
        } else {
          snapshot = this.buildPersistedStateSnapshot();
          await this.writeState(this.statePath, snapshot);
        }
      } catch (error) {
        invokeOnErrorOnce();
        throw error;
      }

      for (const [targetPath, capturedEntry] of capturedRecoveryEntries.entries()) {
        if (capturedEntry.awaitingDurableCommitWitness !== true) continue;
        if (this.pendingRecoveryOpens.get(targetPath) !== capturedEntry) continue;
        const persistedRow = snapshot.pendingRecoveryOpens.some(
          (r) => r.targetPath === targetPath && r.graduatedFromPath === capturedEntry.graduatedFromPath,
        );
        const stillNonOpeningIntent = snapshot.intents.some(
          (i) => i.sourcePath === capturedEntry.graduatedFromPath && i.status !== "opening",
        );
        if (persistedRow && !stillNonOpeningIntent) {
          capturedEntry.awaitingDurableCommitWitness = false;
        }
      }
      if (capturedAppliedIds.size > 0) {
        // State publication is final. Retain the journal for idempotent replay if pruning fails.
        await this.pruneAppliedSuppressions(capturedAppliedIds).catch(() => undefined);
      }
    });
  }

  async pruneAppliedSuppressions(appliedIds: ReadonlySet<string>): Promise<void> {
    await this.suppressionLocks.runExclusive([SUPPRESSION_LOCK_KEY], async () => {
      await ensureSuppressionJournalLoaded(this);
      const remaining = this.durableManualSuppressions.filter((r) => !appliedIds.has(r.id));
      if (remaining.length === this.durableManualSuppressions.length) return;
      try {
        await writeSuppressionJournalAtomic(this.suppressionPath, remaining);
        this.durableManualSuppressions.length = 0;
        this.durableManualSuppressions.push(...remaining);
        for (const id of appliedIds) this.liftedSuppressionSeqById.delete(id);
      } catch (error) {
        void error;
      }
    });
  }

  async persistSafely(options?: { readonly allowWhenClosed?: boolean }): Promise<void> {
    try {
      await this.persist(options);
    } catch (error) {
      void error;
    }
  }

  queuePersist(): void {
    if (!this.mapsRestored || this.closed) return;
    void this.persistSafely();
  }

  async beforeManualMutationCommit(params: {
    readonly event: ManualMutationEvent;
    readonly preSourceIdentity: NodeIdentity;
    readonly preSourceIsSymlink: boolean;
    readonly committedOnDisk?: boolean;
  }): Promise<string> {
    return this.suppressionLocks.runExclusive([SUPPRESSION_LOCK_KEY], async () => {
      await ensureSuppressionJournalLoaded(this);
      const id = randomUUID();
      const mutationSeq = this.nextMutationSeq();
      const evPaths = collectManualMutationPaths(params.event);
      let scopedIntentIds: readonly string[] | null = null;
      let affectedIntentIds: readonly string[] | null = null;
      if (this.mapsRestored) {
        const allIds = new Set<string>();
        const hitIds = new Set<string>();
        for (const it of this.intents.values()) {
          allIds.add(it.id);
          if (evPaths.some((p) => pathsOverlap(p, it.sourcePath) || pathsOverlap(p, it.targetPath))) {
            hitIds.add(it.id);
          }
          if (it.uncommittedPreviousIntent !== undefined) {
            const prev = it.uncommittedPreviousIntent;
            allIds.add(prev.id);
            if (evPaths.some((p) => pathsOverlap(p, prev.sourcePath) || pathsOverlap(p, prev.targetPath))) {
              hitIds.add(prev.id);
            }
          }
        }
        scopedIntentIds = [...allIds];
        affectedIntentIds = [...hitIds];
      }
      const rec: ManualSuppressionJournalRecord = {
        id,
        event: params.event,
        preSourceIdentity: params.preSourceIdentity,
        preSourceIsSymlink: params.preSourceIsSymlink,
        mutationSeq,
        pendingStateSeqLift: !this.mapsRestored,
        committedOnDisk: params.committedOnDisk === true,
        scopedIntentIds,
        affectedIntentIds,
        appliedToMaps: false,
      };
      await writeSuppressionJournalAtomic(this.suppressionPath, [...this.durableManualSuppressions, rec]);
      this.durableManualSuppressions.push(rec);
      return id;
    });
  }

  async confirmManualMutationCommit(id: string, updatedEvent?: ManualMutationEvent): Promise<void> {
    await this.suppressionLocks.runExclusive([SUPPRESSION_LOCK_KEY], async () => {
      await ensureSuppressionJournalLoaded(this);
      const rec = this.durableManualSuppressions.find((r) => r.id === id);
      if (rec === undefined || (rec.committedOnDisk === true && updatedEvent === undefined)) return;
      rec.committedOnDisk = true;
      if (updatedEvent !== undefined) {
        (rec as { event: ManualMutationEvent }).event = updatedEvent;
      }
      await writeSuppressionJournalAtomic(this.suppressionPath, this.durableManualSuppressions);
    });
  }

  async rollbackManualMutationCommit(id: string): Promise<void> {
    await this.suppressionLocks.runExclusive([SUPPRESSION_LOCK_KEY], async () => {
      await ensureSuppressionJournalLoaded(this);
      const idx = this.durableManualSuppressions.findIndex((r) => r.id === id);
      if (idx < 0) return;
      this.durableManualSuppressions.splice(idx, 1);
      await writeSuppressionJournalAtomic(this.suppressionPath, this.durableManualSuppressions);
    });
  }

  async clearOverlappingSuppressions(
    sourcePath: string,
    targetPath: string,
    maxMutationSeq?: number,
  ): Promise<void> {
    await this.suppressionLocks.runExclusive([SUPPRESSION_LOCK_KEY], async () => {
      await ensureSuppressionJournalLoaded(this);
      const remaining = this.durableManualSuppressions.filter(
        (r) =>
          !journalRecordOverlapsPair(r, sourcePath, targetPath) ||
          (maxMutationSeq !== undefined && r.mutationSeq > maxMutationSeq),
      );
      if (remaining.length === this.durableManualSuppressions.length) return;
      this.durableManualSuppressions.length = 0;
      this.durableManualSuppressions.push(...remaining);
      await writeSuppressionJournalAtomic(this.suppressionPath, this.durableManualSuppressions);
    });
  }

  verifiedCanonicalWorktreePath(wtKey: string): string | null {
    const entry = this.worktreeRealpathByKey.get(wtKey);
    if (entry === undefined) return null;
    return entry.writeSeq === this.worktreeWriteSeqByKey.get(wtKey) ? entry.canonicalPath : null;
  }

  reconcileCanonicalWorktreeClass(canonicalRealpath: string): void {
    reconcileCanonicalWorktreeKeys(this, canonicalRealpath);
  }

  async startWorkspaceRealpathLookup(wsId: string, options?: { readonly suppressRecompute?: boolean }): Promise<void> {
    await lookupWorkspaceRealpathForCore(this, wsId, options);
  }

  async resolveWorktreeKeyRealpathBestEffort(
    normPath: string,
    normSrc: string,
    writeSeq: number,
    attemptSeq: number,
  ): Promise<void> {
    await lookupWorktreeKeyRealpathBestEffort(this, { normPath, normSrc, writeSeq, attemptSeq });
  }

  cachesView(): SchedulerCachesView {
    return {
      hasFilesystem: this.fs !== undefined,
      pluginBootAtMs: this.pluginBootAtMs,
      lineage: this.lineage,
      intents: this.intents,
      knownProjectPaths: this.knownProjectPaths,
      knownWorkspacePaths: this.knownWorkspacePaths,
      knownAgentPaths: this.knownAgentPaths,
      worktreeSourceByPath: this.worktreeSourceByPath,
      worktreeRealpathByKey: this.worktreeRealpathByKey,
      worktreeWriteSeqByKey: this.worktreeWriteSeqByKey,
      worktreePendingAttemptByKey: this.worktreePendingAttemptByKey,
      basePathRealpathByRawPath: this.basePathRealpathByRawPath,
      targetRealpathByRawPath: this.targetRealpathByRawPath,
      archivedCarrierRealpathByRawCwd: this.archivedCarrierRealpathByRawCwd,
      sourceCheckoutRealpathByRawPath: this.sourceCheckoutRealpathByRawPath,
      sourceAliasesBySource: this.sourceAliasesBySource,
      retiredLiveAgentIds: this.retiredLiveAgentIds,
      reopenedLiveAgentIds: this.reopenedLiveAgentIds,
      inBootAgentLocationIds: this.inBootAgentLocationIds,
      inBootAgentLivenessTransition: this.inBootAgentLivenessTransition,
      nextWorkspaceWriteSeq: () => ++this.workspaceWriteSeq,
      nextWorkspaceAttemptSeq: () => ++this.workspaceRealpathAttemptSeq,
      nextWorktreeAttemptSeq: () => ++this.worktreeRealpathAttemptSeq,
      bumpAgentLivenessSeq: (agId) => {
        this.agentLivenessSeqByAgent.set(agId, ++this.agentLivenessSeq);
      },
      startWorkspaceRealpathLookup: (wsId) => this.startWorkspaceRealpathLookup(wsId),
      verifiedCanonicalWorktreePath: (wtKey) => this.verifiedCanonicalWorktreePath(wtKey),
      reconcileCanonicalWorktreeClass: (canon) => this.reconcileCanonicalWorktreeClass(canon),
    };
  }

  recomputeAllIntentsFromCaches(): void {
    if (!this.mapsRestored && !this.replayingPreReconcile) return;
    const view = this.cachesView();
    for (const intent of this.intents.values()) recomputeIntentFromCaches(intent, view);
  }

  stampEntityActivity(targets: {
    readonly agentIds?: readonly (string | null | undefined)[];
    readonly workspaceIds?: readonly (string | null | undefined)[];
    readonly paths?: readonly (string | null | undefined)[];
  }): void {
    const seq = ++this.activitySeq;
    for (const id of targets.agentIds ?? []) if (id) this.entityActivityByAgentId.set(id, seq);
    for (const id of targets.workspaceIds ?? []) if (id) this.entityActivityByWorkspaceId.set(id, seq);
    for (const raw of targets.paths ?? []) {
      const n = normalizeDeferredPath(raw);
      if (n !== null) this.entityActivityByPath.set(n, seq);
    }
  }

  hasClosureActivitySince(closure: ExtendedSessionClosure | null, watermark: number): boolean {
    if (closure === null) return false;
    for (const id of [...closure.treeAgentIds, ...closure.potentialDisputedAgentIds]) {
      if ((this.entityActivityByAgentId.get(id) ?? 0) > watermark) return true;
    }
    for (const id of [...closure.treeWorkspaceIds, ...closure.potentialDisputedWorkspaceIds]) {
      if ((this.entityActivityByWorkspaceId.get(id) ?? 0) > watermark) return true;
    }
    for (const p of [...closure.treePaths, ...closure.potentialDisputedPaths]) {
      for (const [actPath, seq] of this.entityActivityByPath.entries()) {
        if (seq > watermark && pathsOverlap(p, actPath)) return true;
      }
    }
    return false;
  }

  beginHostObservation(): ObservationToken {
    return {
      obsSeq: ++this.obsSeq,
      appliedObsSeqAtStart: this.appliedObsSeq,
      lineageSeqAtStart: this.lineageSeq,
      activitySeqAtObsStart: this.activitySeq,
    };
  }

  async collectAndApplyObservation(params: {
    readonly rt: SchedulerRuntimeContext;
    readonly observeHost?: () => Promise<HostSnapshot>;
    readonly extraAnchors?: readonly string[];
    readonly reconcileWorktrees: (snapshot: HostSnapshot) => void;
    readonly suppressPersist?: boolean;
  }): Promise<AcceptedObservationResult | null> {
    const token = this.beginHostObservation();
    let snapshot = params.observeHost ? await params.observeHost() : await observeHostSafely(params.rt.host);
    const archivedLineage = params.rt.host.observeArchivedLineage
      ? await params.rt.host.observeArchivedLineage().catch(() => ({
          complete: false,
          records: [] as readonly [],
          errors: ["observeArchivedLineage failed"],
        }))
      : undefined;

    const roots = configuredRootPaths(params.rt);
    const allIntents = [...this.intents.values()];
    const discoveredAliases = new Map<string, readonly string[]>();
    let aliasEnumFailed = false;
    for (const intent of allIntents) {
      try {
        discoveredAliases.set(
          intent.sourcePath,
          await enumerateRootAliasesForSource({ fs: params.rt.fs, roots, sourcePath: intent.sourcePath }),
        );
      } catch (error) {
        void error;
        aliasEnumFailed = true;
      }
    }
    if (aliasEnumFailed && snapshot.observationComplete) {
      snapshot = { ...snapshot, observationComplete: false, errors: [...snapshot.errors, "alias enumeration failed"] };
    }

    const wtWriteSeqAtStart = new Map(this.worktreeWriteSeqByKey);
    const wsWriteSeqAtStart = new Map<string, number>();
    for (const [wsId, info] of this.knownWorkspacePaths.entries()) wsWriteSeqAtStart.set(wsId, info.writeSeq);

    const anchors = [
      ...(params.extraAnchors ?? []),
      ...allIntents.flatMap((i) => discoveredAliases.get(i.sourcePath) ?? [i.sourcePath]),
      ...[...this.activeReplacementBySource.values()].flatMap((tx) => [
        ...tx.prevClosureSnapshot.sourceAliases,
        ...tx.prevClosureSnapshot.treePaths,
      ]),
    ];
    const extraPaths = collectExtraClosurePaths({
      anchors,
      ...(archivedLineage !== undefined ? { archivedLineage: archivedLineage.records } : {}),
      worktreeSourceByPath: this.worktreeSourceByPath,
      retainedPremisePaths: collectRetainedPremisePaths(allIntents, this.knownAgentPaths, this.knownWorkspacePaths),
    });
    const rawResolved = await resolveSnapshotPaths(params.rt.fs, snapshot, extraPaths);
    return this.applyHostObservation({
      token,
      snapshot,
      archivedLineage,
      rawResolved,
      wtWriteSeqAtStart,
      wsWriteSeqAtStart,
      discoveredAliases,
      reconcileWorktrees: params.reconcileWorktrees,
      ...(params.suppressPersist === true ? { suppressPersist: true } : {}),
    });
  }

  applyHostObservation(params: {
    readonly token: ObservationToken;
    readonly snapshot: HostSnapshot;
    readonly archivedLineage: ArchivedLineageSnapshot | undefined;
    readonly rawResolved: ReadonlyMap<string, string | null>;
    readonly wtWriteSeqAtStart: ReadonlyMap<string, number>;
    readonly wsWriteSeqAtStart: ReadonlyMap<string, number>;
    readonly discoveredAliases: ReadonlyMap<string, readonly string[]>;
    readonly reconcileWorktrees: (snapshot: HostSnapshot) => void;
    readonly suppressPersist?: boolean;
  }): AcceptedObservationResult | null {
    const { token, snapshot, archivedLineage, rawResolved, wtWriteSeqAtStart, wsWriteSeqAtStart } = params;
    if (
      token.obsSeq <= this.appliedObsSeq ||
      token.appliedObsSeqAtStart !== this.appliedObsSeq ||
      this.lineageSeq !== token.lineageSeqAtStart
    ) {
      return null;
    }
    this.appliedObsSeq = token.obsSeq;
    this.lastArchivedLineage = archivedLineage;
    for (const [src, aliases] of params.discoveredAliases.entries()) this.sourceAliasesBySource.set(src, aliases);

    const view = this.cachesView();
    const sanitizedResolved = buildSanitizedResolvedMap({ rawResolved, wtWriteSeqAtStart, caches: view });
    installWorktreeRealpathsFromPoll({ sanitizedResolved, wtWriteSeqAtStart, caches: view });
    updateAllRealpathCachesFromSanitized({ snapshot, archivedLineage, sanitizedResolved, caches: view });
    refreshKnownHostMapsWithRealpath({ snapshot, archivedLineage, sanitizedResolved, wsWriteSeqAtStart, caches: view });

    this.lineage.reconcileObservation(snapshot, archivedLineage);
    const closuresBySource = applyObservationToIntents({ snapshot, archivedLineage, sanitizedResolved, caches: view });
    params.reconcileWorktrees(snapshot);
    const accepted: AcceptedObservationResult = {
      acceptedObsSeq: this.appliedObsSeq,
      acceptedLineageSeq: this.lineageSeq,
      activitySeqAtObsStart: token.activitySeqAtObsStart,
      snapshot,
      archivedLineage,
      sanitizedResolved,
      closuresBySource,
    };
    latchObservationForActiveReplacements(this.activeReplacementBySource, accepted, view);
    if (params.suppressPersist !== true) this.queuePersist();
    return accepted;
  }

  async ensureInitialDiskLoaded(fallbackFs?: FilesystemPort, allowRetryJoined = true): Promise<PersistedStateFile> {
    if (this.initialDiskLoadPromise !== null) {
      try {
        return await this.initialDiskLoadPromise;
      } catch (err) {
        if (!allowRetryJoined) throw err;
        return this.ensureInitialDiskLoaded(fallbackFs, false);
      }
    }
    const p = preloadAliasesLockFree(this, SUPPRESSION_LOCK_KEY, fallbackFs).catch((err) => {
      if (this.initialDiskLoadPromise === p) this.initialDiskLoadPromise = null;
      throw err;
    });
    this.initialDiskLoadPromise = p;
    return p;
  }

  async runStartupReconciliation(
    fallbackFs?: FilesystemPort,
    options?: { readonly fromReentrantHook?: boolean },
  ): Promise<void> {
    await this.seedSelfServerIdBestEffort();
    const rt = await this.getRuntime().catch(() => null);
    const fs = this.fs ?? fallbackFs ?? rt?.fs ?? null;
    if (fs === null) return;

    const stored = await this.persistLocks.runExclusive([PERSIST_LOCK_KEY], () => this.ensureInitialDiskLoaded(fs));

    const startupPathLockSet = new Set<string>();
    for (const it of stored.intents) {
      startupPathLockSet.add(`path:${it.sourcePath}`);
      startupPathLockSet.add(`path:${it.targetPath}`);
      startupPathLockSet.add(`path:${await projectedRealpath(fs, it.sourcePath)}`);
      startupPathLockSet.add(`path:${await projectedRealpath(fs, it.targetPath)}`);
    }
    const startupPathLocks = [...startupPathLockSet];
    if (options?.fromReentrantHook === true && startupPathLocks.some((k) => this.locks.isLocked(k))) {
      throw new TryCoreError(
        "ERR_CONCURRENT_HOST_CHANGE",
        "startup reconciliation deferred inside reentrant hook while path lock is held",
      );
    }

    const liftedAny = reconcileLoadedMutationSeqAndScope(this, stored);
    if (liftedAny) {
      await this.suppressionLocks.runExclusive([SUPPRESSION_LOCK_KEY], async () => {
        await flushSuppressionJournalBestEffort(this);
      });
    }

    const recoveryState = this.#buildRecoveryState(fs, rt);
    restorePersistedMapsStep2(stored, recoveryState);
    await revalidateStartupRealpathCachesStep3(stored.intents, recoveryState);

    const runStep4 = () => reconcileStoredIntentsStep4(stored, recoveryState);
    const runFencedStep4 = () =>
      this.fsMoveFence !== undefined ? this.fsMoveFence.runExclusive([FS_MOVE_FENCE_KEY], runStep4) : runStep4();
    if (startupPathLocks.length > 0) await this.locks.runExclusive(startupPathLocks, runFencedStep4);
    else await runFencedStep4();

    if (this.pendingPostRollbackRealpathRefresh && this.fs !== undefined) {
      await revalidateStartupRealpathCachesStep3(stored.intents, recoveryState);
      this.pendingPostRollbackRealpathRefresh = false;
    }
    const distinctCanonicals = new Set<string>();
    for (const entry of this.worktreeRealpathByKey.values()) distinctCanonicals.add(entry.canonicalPath);
    for (const canon of distinctCanonicals) this.reconcileCanonicalWorktreeClass(canon);

    const notifications: Array<() => void> = [];
    this.#replayNotifications = notifications;
    this.replayAliases = recoveryState.graduatedAliases;
    this.replayingPreReconcile = true;
    try {
      this.recomputeAllIntentsFromCaches();
      for (const apply of this.preReconcileEvents) apply();
      this.recomputeAllIntentsFromCaches();
    } finally {
      this.#replayNotifications = undefined;
      this.replayAliases = undefined;
      this.replayingPreReconcile = false;
    }
    this.publishAliases(recoveryState.graduatedAliases);
    this.preReconcileEvents.length = 0;
    this.preReconcileManualMutations.length = 0;
    this.mapsRestored = true;
    for (const notify of notifications) notify();
    await this.persistSafely({ allowWhenClosed: true });
    this.reconciled = true;
  }

  registerWorkspaceFromHook(ws: { readonly id: string; readonly cwd: string; readonly projectId: string }): void {
    const wsSeq = ++this.workspaceWriteSeq;
    this.inBootWorkspaceIds.add(ws.id);
    this.inBootArchivedWorkspaceIds.delete(ws.id);
    if (this.fs !== undefined) {
      this.targetRealpathByRawPath.delete(ws.cwd);
      this.basePathRealpathByRawPath.delete(ws.cwd);
    }
    this.knownWorkspacePaths.set(ws.id, {
      cwd: ws.cwd,
      realCwd: this.fs ? null : ws.cwd,
      realpathState: this.fs ? "pending" : "resolved",
      realpathPending: Boolean(this.fs),
      writeSeq: wsSeq,
      pendingAttemptSeq: 0,
      projectId: ws.projectId,
    });
    this.lineageSeq += 1;
    this.recomputeAllIntentsFromCaches();
    this.queuePersist();
    void this.startWorkspaceRealpathLookup(ws.id);
  }

  registerWorktreeFromHook(normPath: string, normSrc: string): void {
    const writeSeq = ++this.worktreeWriteSeq;
    const attemptSeq = ++this.worktreeRealpathAttemptSeq;
    this.worktreeWriteSeqByKey.set(normPath, writeSeq);
    this.worktreePendingAttemptByKey.set(normPath, attemptSeq);
    this.inBootWorktreePaths.add(normPath);
    this.worktreeRealpathByKey.delete(normPath);
    this.targetRealpathByRawPath.delete(normPath);
    this.sourceCheckoutRealpathByRawPath.delete(normSrc);
    this.worktreeSourceByPath.delete(normPath);
    this.worktreeSourceByPath.set(normPath, normSrc);
    this.lineageSeq += 1;
    this.recomputeAllIntentsFromCaches();
    this.queuePersist();
    if (this.fs !== undefined) {
      void this.resolveWorktreeKeyRealpathBestEffort(normPath, normSrc, writeSeq, attemptSeq);
    }
  }

  #buildRecoveryState(fs: FilesystemPort, rt: SchedulerRuntimeContext | null): StartupRecoveryState {
    const resolvedHost = rt?.host ?? this.host;
    return {
      fs,
      ...(rt?.git !== undefined ? { git: rt.git } : {}),
      ...(resolvedHost !== undefined ? { host: resolvedHost } : {}),
      requireHostForR2Verification: this.requireHostForR2Verification,
      roots: rt ? configuredRootPaths(rt) : [],
      hasFilesystem: this.fs !== undefined,
      now: this.now,
      nextMutationSeq: () => this.nextMutationSeq(),
      nextRevision: () => ++this.revisionSeq,
      nextWorkspaceWriteSeq: () => ++this.workspaceWriteSeq,
      nextWorkspaceAttemptSeq: () => ++this.workspaceRealpathAttemptSeq,
      nextWorktreeWriteSeq: () => ++this.worktreeWriteSeq,
      nextWorktreeAttemptSeq: () => ++this.worktreeRealpathAttemptSeq,
      intents: this.intents,
      pendingRecoveryOpens: this.pendingRecoveryOpens,
      graduatedAliases: new Map(),
      lineage: this.lineage,
      knownWorkspacePaths: this.knownWorkspacePaths,
      knownAgentPaths: this.knownAgentPaths,
      worktreeSourceByPath: this.worktreeSourceByPath,
      worktreeRealpathByKey: this.worktreeRealpathByKey,
      worktreeWriteSeqByKey: this.worktreeWriteSeqByKey,
      worktreePendingAttemptByKey: this.worktreePendingAttemptByKey,
      basePathRealpathByRawPath: this.basePathRealpathByRawPath,
      targetRealpathByRawPath: this.targetRealpathByRawPath,
      archivedCarrierRealpathByRawCwd: this.archivedCarrierRealpathByRawCwd,
      sourceCheckoutRealpathByRawPath: this.sourceCheckoutRealpathByRawPath,
      sourceAliasesBySource: this.sourceAliasesBySource,
      retiredLiveAgentIds: this.retiredLiveAgentIds,
      reopenedLiveAgentIds: this.reopenedLiveAgentIds,
      inBootAgentLocationIds: this.inBootAgentLocationIds,
      inBootAgentLivenessTransition: this.inBootAgentLivenessTransition,
      inBootWorkspaceIds: this.inBootWorkspaceIds,
      inBootArchivedWorkspaceIds: this.inBootArchivedWorkspaceIds,
      inBootWorktreePaths: this.inBootWorktreePaths,
      agentLivenessSeqByAgent: this.agentLivenessSeqByAgent,
      lastArchivedLineage: this.lastArchivedLineage,
      preReconcileManualMutations: this.preReconcileManualMutations,
      durableManualSuppressions: this.durableManualSuppressions,
      startWorkspaceRealpathLookup: (wsId, opts) => this.startWorkspaceRealpathLookup(wsId, opts),
      persistStoredRollbackFlag: async (s, intentId) => {
        await this.persistLocks.runExclusive([PERSIST_LOCK_KEY], async () => {
          const updatedIntents = s.intents.map((it) =>
            it.id === intentId ? { ...it, rollbackToArmedInProgress: true } : it,
          );
          await this.writeState(this.statePath, { ...s, intents: updatedIntents });
        });
      },
      setPendingPostRollbackRealpathRefresh: () => {
        this.pendingPostRollbackRealpathRefresh = true;
      },
    };
  }
}
