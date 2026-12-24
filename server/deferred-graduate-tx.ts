import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { unlink } from "node:fs/promises";
import {
  CANCELLABLE_DEFERRED_STATUSES,
  STOW_FENCE_KEY,
  TryCoreError,
  collectAttentionPauseReasons,
  collectManualMutationPaths,
  describeActivityBlockers,
  intentToSummary,
  normalizeDeferredPath,
  pathsOverlap,
  snapshotIntentClosure,
  serializeIntents,
} from "../shared/try-core/index.ts";
import type {
  DeferredGraduateStatus,
  DeferredGraduateSummary,
  HostSnapshot,
  ImmutableIntentClosureSnapshot,
  ManualMutationEvent,
  MutableIntent,
  TryErrorCode,
} from "../shared/try-core/index.ts";
import {
  buildExtendedClosureForIntent,
  type AcceptedObservationResult,
  type SchedulerCachesView,
} from "./deferred-graduate-observe.ts";
import type { SchedulerStateCore } from "./deferred-graduate-state.ts";
import {
  createArmedIntent,
  writeReplacementFile,
  type PersistedStateFile,
  prepareScheduleTarget,
  resolveIntentKeyForCancel,
  validateScheduleUnderLocks,
} from "./deferred-graduate-store.ts";

export interface ActiveReplacementTransaction {
  readonly sourcePath: string;
  readonly originalIntentId: string;
  readonly originalTargetPath: string;
  readonly replacementIntentId: string;
  readonly prevClosureSnapshot: ImmutableIntentClosureSnapshot;
  readonly originalStatus: DeferredGraduateStatus;
  readonly originalPauseCode: string | null;
  readonly originalPauseReason: string | null;
  readonly originalBlockingReasons: readonly string[];
  readonly originalQuietSinceMs: number | null;
  latchedPause: {
    readonly code: TryErrorCode;
    readonly reason: string;
    readonly details?: readonly string[];
  } | null;
  latchedActivityReset: boolean;
  prepared: boolean;
  invalidatedByConcurrentRemoval: boolean;
}

export function invalidateReplacementsForManualMutation(
  st: SchedulerStateCore,
  event: ManualMutationEvent,
): boolean {
  if (st.activeReplacementBySource.size === 0 || event.kind === "stow") return false;
  const candidates = collectManualMutationPaths(event);
  if (candidates.length === 0) return false;
  let changed = false;
  for (const [src, tx] of st.activeReplacementBySource.entries()) {
    const cur = st.intents.get(src);
    const paths = [src, tx.originalTargetPath, cur?.targetPath, cur?.uncommittedPreviousIntent?.targetPath].filter(
      (p): p is string => typeof p === "string",
    );
    if (!paths.some((tp) => candidates.some((cp) => pathsOverlap(tp, cp)))) continue;
    if (event.incompleteCleanup === true) {
      const reason = "manual cleanup did not complete; verify files on disk";
      tx.latchedPause = { code: "ERR_MANUAL_CLEANUP_INCOMPLETE", reason, details: [reason] };
      continue;
    }
    tx.invalidatedByConcurrentRemoval = true;
    if (cur !== undefined) {
      delete cur.uncommittedPreviousIntent;
      st.intents.delete(src);
      changed = true;
    }
  }
  return changed;
}

export function buildReplacementClosureMap(
  txBySource: ReadonlyMap<string, ActiveReplacementTransaction>,
): ReadonlyMap<string, ImmutableIntentClosureSnapshot> | undefined {
  if (txBySource.size === 0) return undefined;
  const out = new Map<string, ImmutableIntentClosureSnapshot>();
  for (const [src, tx] of txBySource.entries()) out.set(src, tx.prevClosureSnapshot);
  return out;
}

function assertSchedulePreconditions(
  existing: MutableIntent | undefined,
  expectedIntentId: string | null | undefined,
): void {
  if (existing !== undefined && !CANCELLABLE_DEFERRED_STATUSES.has(existing.status)) {
    throw new TryCoreError(
      "ERR_CONCURRENT_HOST_CHANGE",
      `cannot replace deferred graduate in status ${existing.status}`,
    );
  }
  if (expectedIntentId === undefined) return;
  if (expectedIntentId === null) {
    if (existing !== undefined) {
      throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred graduate intent already exists for sourcePath");
    }
    return;
  }
  if (existing === undefined || existing.id !== expectedIntentId) {
    throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred graduate intent ID changed concurrently");
  }
}

function latchClosureIntoReplacementTx(
  tx: ActiveReplacementTransaction,
  ext: NonNullable<ReturnType<AcceptedObservationResult["closuresBySource"]["get"]>>,
): void {
  const attention = collectAttentionPauseReasons(ext.allWorkspaces, ext.allAgents);
  if (attention.length > 0 && tx.latchedPause === null) {
    tx.latchedPause = { code: "ERR_ATTENTION_REQUIRED", reason: attention.join("; "), details: attention };
    return;
  }
  const busyBlockers = describeActivityBlockers(
    [...ext.allWorkspaces, ...ext.potentialDisputedWorkspaces],
    [...ext.allAgents, ...ext.potentialDisputedAgents],
    { includePins: false, allowFinishedAttention: true, includeBackgroundWork: true },
  );
  const hasTreeWait =
    busyBlockers.length > 0 ||
    ext.descendantWorkspaces.length > 0 ||
    ext.potentialDisputedWorkspaces.length > 0 ||
    ext.unresolvedDetachedAgents.length > 0 ||
    ext.unverifiedEdgeAgentIds.length > 0 ||
    ext.disputedChildIds.length > 0;
  if (hasTreeWait) tx.latchedActivityReset = true;
}

export function latchObservationForActiveReplacements(
  txBySource: ReadonlyMap<string, ActiveReplacementTransaction>,
  obs: AcceptedObservationResult,
  caches: SchedulerCachesView,
): void {
  if (txBySource.size === 0) return;
  const incomplete = !obs.snapshot.observationComplete || Boolean(obs.archivedLineage && !obs.archivedLineage.complete);
  for (const [src, tx] of txBySource.entries()) {
    if (incomplete) {
      tx.latchedActivityReset = true;
      continue;
    }
    const liveClosure = obs.closuresBySource.get(src);
    if (liveClosure !== undefined) latchClosureIntoReplacementTx(tx, liveClosure);
    const prevAnchors = [...new Set([src, ...tx.prevClosureSnapshot.sourceAliases, ...tx.prevClosureSnapshot.treePaths])];
    const prevClosure = buildExtendedClosureForIntent({
      sourcePath: src,
      anchors: prevAnchors,
      snapshot: obs.snapshot,
      archivedLineage: obs.archivedLineage,
      sanitizedResolved: obs.sanitizedResolved,
      caches,
    });
    latchClosureIntoReplacementTx(tx, prevClosure);
    const snapWs = obs.snapshot.workspaces.filter(
      (w) => tx.prevClosureSnapshot.treeWorkspaceIds.has(w.workspaceId) || tx.prevClosureSnapshot.projectIds.has(w.projectId),
    );
    const snapAg = obs.snapshot.agents.filter((a) => tx.prevClosureSnapshot.treeAgentIds.has(a.agentId));
    if (snapWs.length === 0 && snapAg.length === 0) continue;
    const prevAttn = collectAttentionPauseReasons(snapWs, snapAg);
    if (prevAttn.length > 0 && tx.latchedPause === null) {
      tx.latchedPause = { code: "ERR_ATTENTION_REQUIRED", reason: prevAttn.join("; "), details: prevAttn };
    } else if (
      describeActivityBlockers(snapWs, snapAg, {
        includePins: false,
        allowFinishedAttention: true,
        includeBackgroundWork: true,
      }).length > 0
    ) {
      tx.latchedActivityReset = true;
    }
  }
}

function restoreRolledBackExistingIntent(params: {
  readonly st: SchedulerStateCore;
  readonly existing: MutableIntent;
  readonly replacement: MutableIntent;
  readonly tx: ActiveReplacementTransaction;
}): void {
  const { st, existing, replacement, tx } = params;
  existing.revision = ++st.revisionSeq;
  existing.updatedAtMs = st.now();
  const replacementPaused =
    tx.latchedPause !== null
      ? tx.latchedPause
      : replacement.status === "paused"
        ? {
            code: ((replacement.pauseCode as TryErrorCode | null) ?? "ERR_CONCURRENT_HOST_CHANGE"),
            reason: replacement.pauseReason ?? "concurrent host change",
            details: replacement.blockingReasons,
          }
        : null;
  if (replacementPaused !== null) {
    existing.status = "paused";
    existing.pauseCode = replacementPaused.code;
    existing.pauseReason = replacementPaused.reason;
    existing.quietSinceMs = null;
    existing.blockingReasons = replacementPaused.details?.length
      ? [...replacementPaused.details]
      : [replacementPaused.reason];
    st.queuePersist();
    return;
  }
  if (tx.originalStatus === "paused") {
    existing.status = "paused";
    existing.pauseCode = tx.originalPauseCode;
    existing.pauseReason = tx.originalPauseReason;
    existing.blockingReasons = [...tx.originalBlockingReasons];
    existing.quietSinceMs = null;
    return;
  }
  if (tx.latchedActivityReset || replacement.quietSinceMs === null || replacement.blockingReasons.length > 0) {
    existing.status = "armed";
    existing.quietSinceMs = null;
    existing.pauseCode = null;
    existing.pauseReason = null;
    existing.blockingReasons = [...replacement.blockingReasons];
    st.queuePersist();
    return;
  }
  existing.status = tx.originalStatus;
  existing.quietSinceMs = tx.originalQuietSinceMs;
  existing.pauseCode = tx.originalPauseCode;
  existing.pauseReason = tx.originalPauseReason;
  existing.blockingReasons = [...tx.originalBlockingReasons];
}

function applyPostPersistReplacementLatch(params: {
  readonly st: SchedulerStateCore;
  readonly intent: MutableIntent;
  readonly boundTx: ActiveReplacementTransaction;
}): boolean {
  const { st, intent, boundTx } = params;
  if (boundTx.latchedPause !== null) {
    if (intent.status === "paused" && intent.pauseCode === boundTx.latchedPause.code &&
        intent.pauseReason === boundTx.latchedPause.reason) return false;
    intent.status = "paused";
    intent.pauseCode = boundTx.latchedPause.code;
    intent.pauseReason = boundTx.latchedPause.reason;
    intent.blockingReasons = boundTx.latchedPause.details?.length
      ? [...boundTx.latchedPause.details]
      : [boundTx.latchedPause.reason];
    intent.quietSinceMs = null;
    intent.revision = ++st.revisionSeq;
    intent.updatedAtMs = st.now();
    return true;
  }
  if (boundTx.latchedActivityReset && intent.quietSinceMs !== null) {
    intent.status = "armed";
    intent.quietSinceMs = null;
    intent.revision = ++st.revisionSeq;
    intent.updatedAtMs = st.now();
    return true;
  }
  return false;
}

function buildInitialReplacementTx(canonicalSource: string, existing: MutableIntent | undefined): ActiveReplacementTransaction | null {
  if (existing === undefined) return null;
  return {
    sourcePath: canonicalSource,
    originalIntentId: existing.id,
    originalTargetPath: existing.targetPath,
    replacementIntentId: "",
    prevClosureSnapshot: snapshotIntentClosure(existing),
    originalStatus: existing.status,
    originalPauseCode: existing.pauseCode,
    originalPauseReason: existing.pauseReason,
    originalBlockingReasons: [...existing.blockingReasons],
    originalQuietSinceMs: existing.quietSinceMs,
    latchedPause: null,
    latchedActivityReset: false,
    prepared: false,
    invalidatedByConcurrentRemoval: false,
  };
}

function assertScheduleBeforeBuild(params: {
  readonly st: SchedulerStateCore;
  readonly canonicalSource: string;
  readonly intent: MutableIntent;
  readonly existing: MutableIntent | undefined;
  readonly boundTx: ActiveReplacementTransaction | null;
  readonly expectedIntentId: string | null | undefined;
}): void {
  const { st, canonicalSource, intent, existing, boundTx, expectedIntentId } = params;
  if (boundTx?.invalidatedByConcurrentRemoval === true) {
    throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred graduate intent retired concurrently during replacement");
  }
  if (st.intents.get(canonicalSource) !== intent) {
    throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "schedule superseded before commit");
  }
  const prevCommittedId = existing?.id ?? null;
  if (expectedIntentId !== undefined && prevCommittedId !== expectedIntentId) {
    throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred graduate intent ID changed before commit");
  }
  if (
    typeof expectedIntentId === "string" &&
    (intent.uncommittedPreviousIntent === undefined || intent.uncommittedPreviousIntent.id !== expectedIntentId)
  ) {
    throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "previous deferred graduate intent retired before commit");
  }
  if (existing !== undefined && !CANCELLABLE_DEFERRED_STATUSES.has(boundTx?.originalStatus ?? existing.status)) {
    throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred graduate status not replaceable before commit");
  }
  if (!boundTx) intent.uncommittedSchedule = false;
}

interface Publication {
  st: SchedulerStateCore;
  intent: MutableIntent;
  boundTx: ActiveReplacementTransaction;
}

function assertCurrent({ st, intent, boundTx }: Publication): void {
  if (boundTx.invalidatedByConcurrentRemoval || st.intents.get(intent.sourcePath) !== intent ||
      st.activeReplacementBySource.get(intent.sourcePath) !== boundTx || intent.id !== boundTx.replacementIntentId ||
      intent.uncommittedPreviousIntent?.id !== boundTx.originalIntentId || st.closed || !st.mapsRestored) {
    throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "replacement invalidated before publication");
  }
}

function replacementSnapshot({ st, intent }: Publication, prepare: boolean): PersistedStateFile {
  const snapshot = st.buildPersistedStateSnapshot();
  const candidate = serializeIntents([{ ...intent, uncommittedSchedule: false }])[0]!;
  const row = prepare ? { ...candidate, status: "paused" as const, quietSinceMs: null } : candidate;
  return {
    ...snapshot,
    ...(prepare ? { preparedReplacementId: intent.id } : {}),
    intents: snapshot.intents.map(i => i.sourcePath === intent.sourcePath ? row : i),
  };
}

async function stageAndPublish(ctx: Publication): Promise<PersistedStateFile | null> {
  const { st, intent } = ctx;
  const path = `${st.statePath}.${randomUUID()}.stage`;
  applyPostPersistReplacementLatch(ctx);
  const contents = replacementSnapshot(ctx, false);
  const generation = intent.revision;
  const expected = JSON.stringify(contents);
  const stage = { path, contents, written: false };
  try {
    await writeReplacementFile(st.writeState, replacementSnapshot(ctx, true), stage);
    assertCurrent(ctx);
    if (applyPostPersistReplacementLatch(ctx) || generation !== intent.revision ||
        expected !== JSON.stringify(replacementSnapshot(ctx, false))) return null;
    // No await, callback or queue admission between validation and both commits.
    renameSync(path, st.statePath);
    stage.written = false;
    intent.uncommittedSchedule = false;
    delete intent.uncommittedPreviousIntent;
    st.activeReplacementBySource.delete(intent.sourcePath);
    return contents;
  } finally {
    if (stage.written) await unlink(path).catch(() => undefined);
  }
}

async function publishReplacement(ctx: Publication): Promise<PersistedStateFile> {
  const { st, boundTx } = ctx;
  const contents = replacementSnapshot(ctx, true);
  const prepare = { path: st.statePath, contents, written: false };
  try {
    try {
      await writeReplacementFile(st.writeState, contents, prepare);
    } finally {
      boundTx.prepared = prepare.written;
    }
    // A hook may have changed the closure during staging. Restage a changed
    // generation only, never retry a failed write or an invalid transaction.
    for (let attempt = 0; attempt < 3; attempt++) {
      assertCurrent(ctx);
      const result = await stageAndPublish(ctx);
      if (result) return result;
    }
    throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "replacement did not stabilize");
  } catch (error) {
    assertCurrent(ctx);
    throw error;
  }
}

export async function executeScheduleTransaction(params: {
  readonly st: SchedulerStateCore;
  readonly settleMs: number;
  readonly input: { readonly sourcePath: string; readonly targetName: string; readonly expectedIntentId?: string | null };
  readonly ensureReconciled: (fs?: SchedulerStateCore["fs"]) => Promise<void>;
  readonly reconcileWorktrees: (snapshot: HostSnapshot) => void;
}): Promise<DeferredGraduateSummary> {
  const { st, settleMs, input } = params;
  st.witness.scheduleCalls += 1;
  if (st.closed) throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "deferred graduate scheduler is closed");
  const rt = await st.getRuntime();
  if (rt === null) throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "host runtime is not ready");
  await params.ensureReconciled(rt.fs);
  if (!st.mapsRestored || st.closed) {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "deferred state maps not ready");
  }
  const { canonicalSource, targetName } = await prepareScheduleTarget({
    rt,
    sourcePath: input.sourcePath,
    targetName: input.targetName,
  });
  return st.locks.runExclusive([`path:${canonicalSource}`], async () => {
    const result = await st.stowFence.runExclusive([STOW_FENCE_KEY], async () => {
      st.locks.reservations.assertNotReservedByOther(canonicalSource, "ERR_CONCURRENT_HOST_CHANGE", "schedule source");
      const initialExisting = st.intents.get(canonicalSource);
      assertSchedulePreconditions(initialExisting, input.expectedIntentId);
      const { targetPath, ino, deviceId } = await validateScheduleUnderLocks({ rt, canonicalSource, targetName });
      st.locks.reservations.assertNotReservedByOther(targetPath, "ERR_TARGET_EXISTS", "schedule target");
      const existing = st.intents.get(canonicalSource);
      assertSchedulePreconditions(existing, input.expectedIntentId);
      const prevTerminal = st.lastTerminalOutcomeBySource.get(canonicalSource);
      const tx = buildInitialReplacementTx(canonicalSource, existing);
      const intent = createArmedIntent({
        sourcePath: canonicalSource, targetName, targetPath, ino, deviceId,
        revision: ++st.revisionSeq, nowMs: st.now(), uncommittedSchedule: true, existing,
      });
      const boundTx = tx !== null ? { ...tx, replacementIntentId: intent.id } : null;
      if (boundTx !== null) st.activeReplacementBySource.set(canonicalSource, boundTx);
      st.lastTerminalOutcomeBySource.delete(canonicalSource);
      if (existing !== undefined) st.clearActiveClaimStateIfOwned(canonicalSource, existing.id);
      st.intents.set(canonicalSource, intent);

      const obs = await st
        .collectAndApplyObservation({
          rt, extraAnchors: [canonicalSource], reconcileWorktrees: params.reconcileWorktrees, suppressPersist: true,
        })
        .catch(() => "error" as const);
      if (obs === "error" && boundTx !== null) boundTx.latchedActivityReset = true;

      let rolledBack = false;
      const rollbackScheduleOnce = (): void => {
        if (rolledBack) return;
        rolledBack = true;
        st.activeReplacementBySource.delete(canonicalSource);
        intent.uncommittedSchedule = true;
        if (boundTx?.invalidatedByConcurrentRemoval || boundTx?.prepared) {
          const cur = st.intents.get(canonicalSource);
          if (cur === intent || cur === existing) st.intents.delete(canonicalSource);
          st.queuePersist();
          return;
        }
        if (st.intents.get(canonicalSource) === intent) {
          if (existing !== undefined && boundTx !== null) {
            st.intents.set(canonicalSource, existing);
            restoreRolledBackExistingIntent({ st, existing, replacement: intent, tx: boundTx });
          } else {
            st.intents.delete(canonicalSource);
          }
        }
        if (existing === undefined && prevTerminal !== undefined) {
          st.lastTerminalOutcomeBySource.set(canonicalSource, prevTerminal);
        }
      };

      await st.persist({
        requireDurableWrite: true,
        beforeBuild: () =>
          assertScheduleBeforeBuild({
            st, canonicalSource, intent, existing, boundTx, expectedIntentId: input.expectedIntentId,
          }),
        publishReplacement: boundTx ? () => publishReplacement({ st, intent, boundTx }) : undefined,
        onError: rollbackScheduleOnce,
      });
      if (!boundTx && st.intents.get(canonicalSource) !== intent) {
        await st.persistSafely({ allowWhenClosed: true });
        throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "schedule invalidated by concurrent manual mutation");
      }
      return { summary: intentToSummary(intent, settleMs), targetPath };
    });
    try {
      st.emit("scheduled", { sourcePath: canonicalSource, targetPath: result.targetPath });
    } catch (error) {
      // A notification failure cannot turn a committed schedule into a rejection.
      void error;
    }
    return result.summary;
  });
}

export async function executeCancelTransaction(params: {
  readonly st: SchedulerStateCore;
  readonly input: { readonly sourcePath: string; readonly expectedIntentId?: string };
  readonly ensureReconciled: (fs?: SchedulerStateCore["fs"]) => Promise<void>;
}): Promise<{ readonly canceled: boolean; readonly sourcePath: string }> {
  const { st, input } = params;
  st.witness.cancelCalls += 1;
  if (st.closed) throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "deferred graduate scheduler is closed");
  const rt = await st.getRuntime();
  await params.ensureReconciled(rt?.fs);
  if (!st.mapsRestored || st.closed) {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "deferred state maps not ready");
  }
  const normSrc = normalizeDeferredPath(input.sourcePath);
  if (normSrc === null) {
    if (input.expectedIntentId !== undefined) {
      throw new TryCoreError("ERR_INVALID_INPUT", "sourcePath must be an absolute path");
    }
    return { canceled: false, sourcePath: input.sourcePath };
  }
  const key = await resolveIntentKeyForCancel(st.intents, st.fs ?? rt?.fs ?? null, normSrc);
  return st.locks.runExclusive([`path:${key}`], async () => {
    const out = await st.stowFence.runExclusive([STOW_FENCE_KEY], async () => {
      const intent = st.intents.get(key);
      if (!intent) {
        if (input.expectedIntentId !== undefined) {
          throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred graduate intent no longer exists");
        }
        return { canceled: false, sourcePath: key };
      }
      if (input.expectedIntentId !== undefined && intent.id !== input.expectedIntentId) {
        throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred graduate intent ID changed concurrently");
      }
      if (!CANCELLABLE_DEFERRED_STATUSES.has(intent.status)) {
        throw new TryCoreError(
          "ERR_CONCURRENT_HOST_CHANGE",
          `cannot cancel deferred graduate in status ${intent.status}`,
        );
      }
      let rolledBack = false;
      const rollbackCancelOnce = (): void => {
        if (rolledBack) return;
        rolledBack = true;
        intent.uncommittedCancel = false;
      };
      await st.persist({
        requireDurableWrite: true,
        beforeBuild: () => {
          const cur = st.intents.get(key);
          if (cur !== intent || !CANCELLABLE_DEFERRED_STATUSES.has(cur.status)) {
            throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred graduate intent changed before cancel commit");
          }
          if (input.expectedIntentId !== undefined && cur.id !== input.expectedIntentId) {
            throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "deferred graduate intent ID changed before cancel commit");
          }
          intent.uncommittedCancel = true;
        },
        onError: rollbackCancelOnce,
      });
      intent.uncommittedCancel = false;
      if (st.intents.get(key) === intent) st.intents.delete(key);
      st.clearActiveClaimStateIfOwned(key, intent.id);
      st.lastTerminalOutcomeBySource.set(key, "canceled");
      return { canceled: true, sourcePath: key };
    });
    if (out.canceled) st.emit("canceled", { sourcePath: key });
    return out;
  });
}
