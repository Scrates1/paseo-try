import {
  CANCELLABLE_DEFERRED_STATUSES,
  STOW_FENCE_KEY,
  TryCoreError,
  collectAttentionPauseReasons,
  describeActivityBlockers,
  intentToSummary,
  normalizeDeferredPath,
  snapshotIntentClosure,
} from "../shared/try-core/index.ts";
import type {
  DeferredGraduateStatus,
  DeferredGraduateSummary,
  HostSnapshot,
  ImmutableIntentClosureSnapshot,
  MutableIntent,
  TryErrorCode,
} from "../shared/try-core/index.ts";
import type { AcceptedObservationResult } from "./deferred-graduate-observe.ts";
import type { SchedulerStateCore } from "./deferred-graduate-state.ts";
import {
  createArmedIntent,
  prepareScheduleTarget,
  resolveIntentKeyForCancel,
  validateScheduleUnderLocks,
} from "./deferred-graduate-store.ts";

export interface ActiveReplacementTransaction {
  readonly sourcePath: string;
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

function latchObservationIntoReplacementTx(
  tx: ActiveReplacementTransaction | null,
  obs: AcceptedObservationResult | null,
  canonicalSource: string,
): void {
  if (tx === null || obs === null) return;
  if (!obs.snapshot.observationComplete || (obs.archivedLineage && !obs.archivedLineage.complete)) {
    tx.latchedActivityReset = true;
    return;
  }
  const ext = obs.closuresBySource.get(canonicalSource);
  if (ext === undefined) return;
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
  if (
    tx.latchedActivityReset ||
    (tx.originalStatus === "settling" && (replacement.quietSinceMs === null && replacement.blockingReasons.length > 0))
  ) {
    if (tx.originalStatus === "settling" || existing.quietSinceMs !== null) {
      existing.status = "armed";
      existing.quietSinceMs = null;
      st.queuePersist();
      return;
    }
  }
  existing.status = tx.originalStatus;
  existing.quietSinceMs = tx.originalQuietSinceMs;
  existing.pauseCode = tx.originalPauseCode;
  existing.pauseReason = tx.originalPauseReason;
  existing.blockingReasons = [...tx.originalBlockingReasons];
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
      const { targetPath, ino, deviceId } = await validateScheduleUnderLocks({ rt, canonicalSource, targetName });
      const existing = st.intents.get(canonicalSource);
      assertSchedulePreconditions(existing, input.expectedIntentId);
      const prevTerminal = st.lastTerminalOutcomeBySource.get(canonicalSource);
      const tx: ActiveReplacementTransaction | null =
        existing !== undefined
          ? {
              sourcePath: canonicalSource,
              replacementIntentId: "",
              prevClosureSnapshot: snapshotIntentClosure(existing),
              originalStatus: existing.status,
              originalPauseCode: existing.pauseCode,
              originalPauseReason: existing.pauseReason,
              originalBlockingReasons: [...existing.blockingReasons],
              originalQuietSinceMs: existing.quietSinceMs,
              latchedPause: null,
              latchedActivityReset: false,
            }
          : null;
      const intent = createArmedIntent({
        sourcePath: canonicalSource,
        targetName,
        targetPath,
        ino,
        deviceId,
        revision: ++st.revisionSeq,
        nowMs: st.now(),
        uncommittedSchedule: true,
        existing,
      });
      const boundTx: ActiveReplacementTransaction | null =
        tx !== null ? { ...tx, replacementIntentId: intent.id } : null;
      if (boundTx !== null) st.activeReplacementBySource.set(canonicalSource, boundTx);
      st.lastTerminalOutcomeBySource.delete(canonicalSource);
      if (existing !== undefined) st.clearActiveClaimStateIfOwned(canonicalSource, existing.id);
      st.intents.set(canonicalSource, intent);

      const obs = await st
        .collectAndApplyObservation({
          rt,
          extraAnchors: [canonicalSource],
          reconcileWorktrees: params.reconcileWorktrees,
          suppressPersist: true,
        })
        .catch(() => null);
      latchObservationIntoReplacementTx(boundTx, obs, canonicalSource);

      let rolledBack = false;
      const rollbackScheduleOnce = (): void => {
        if (rolledBack) return;
        rolledBack = true;
        st.activeReplacementBySource.delete(canonicalSource);
        intent.uncommittedSchedule = true;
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
        beforeBuild: () => {
          if (st.intents.get(canonicalSource) !== intent) {
            throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", "schedule superseded before commit");
          }
          intent.uncommittedSchedule = false;
        },
        onError: rollbackScheduleOnce,
      });
      st.activeReplacementBySource.delete(canonicalSource);
      delete intent.uncommittedPreviousIntent;
      return { summary: intentToSummary(intent, settleMs), targetPath };
    });
    st.emit("scheduled", { sourcePath: canonicalSource, targetPath: result.targetPath });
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
