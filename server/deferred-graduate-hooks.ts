import {
  EventLineageTracker,
  HostAdmissionLedger,
  normalizeDeferredPath,
  stripCreateSeqEnv,
} from "../shared/try-core/index.ts";
import type {
  ActivityHintEvent,
  AdmissionOutcome,
  AgentCreateAfterEvent,
  AgentOpenBeforeRequest,
  ArchivedLineageSnapshot,
  HookTreeRecord,
  HostSnapshot,
  IntentMatchTarget,
  KnownAgentLocation,
  KnownWorkspaceEntry,
  MutableIntent,
  TryErrorCode,
  WorkspaceCreateAfterEvent,
} from "../shared/try-core/index.ts";

export interface ActivePhaseATeardownMatcher {
  readonly intentId: string;
  readonly initiatedWorkspaceIds: Set<string>;
  readonly consumedWorkspaceArchiveIds: Set<string>;
  readonly allowedAgentsById: Map<string, { readonly workspaceId: string; readonly cwd: string }>;
  readonly consumedAgentArchiveIds: Set<string>;
  readonly onConsumedTeardownIncrement: () => void;
}

export interface SchedulerHookContext {
  readonly intents: Map<string, MutableIntent>;
  readonly knownProjectPaths: Map<string, string>;
  readonly knownWorkspacePaths: Map<string, KnownWorkspaceEntry>;
  readonly knownAgentPaths: Map<string, KnownAgentLocation>;
  readonly worktreeSourceByPath: Map<string, string>;
  readonly retiredLiveAgentIds: Set<string>;
  readonly reopenedLiveAgentIds: Set<string>;
  readonly inBootAgentLocationIds: Set<string>;
  readonly inBootAgentLivenessTransition: Map<string, "live" | "archived">;
  readonly inBootWorkspaceIds: Set<string>;
  readonly inBootArchivedWorkspaceIds: Set<string>;
  readonly lastArchivedLineage: ArchivedLineageSnapshot | undefined;
  readonly activePhaseATeardown: ActivePhaseATeardownMatcher | null;
  readonly lineage: EventLineageTracker;
  readonly admissions: HostAdmissionLedger;
  readonly bumpLineageSeq: () => void;
  readonly bumpAgentLivenessSeq: (agentId: string) => void;
  readonly stampEntityActivity: (targets: {
    readonly agentIds?: readonly (string | null | undefined)[];
    readonly workspaceIds?: readonly (string | null | undefined)[];
    readonly paths?: readonly (string | null | undefined)[];
  }) => void;
  readonly registerWorkspaceFromHook: (ws: { readonly id: string; readonly cwd: string; readonly projectId: string }) => void;
  readonly registerWorktreeFromHook: (path: string, sourceCheckout: string) => void;
  readonly recomputeAllIntents: () => void;
  readonly queuePersist: () => void;
  readonly appendHookRecords: (records: readonly HookTreeRecord[], anchored?: boolean) => void;
  readonly applyOutcome: (outcome: AdmissionOutcome, projectId?: string | null) => void;
  readonly pauseMatching: (targets: IntentMatchTarget, code: TryErrorCode, reason: string) => void;
  readonly markActivity: (targets: IntentMatchTarget) => void;
}

function buildWorktreeHookRecords(params: {
  readonly rawTargetPath: string;
  readonly targetWorkspaceId: string | null;
  readonly sourcePath: string;
  readonly ctx: SchedulerHookContext;
}): HookTreeRecord[] {
  const { rawTargetPath, targetWorkspaceId, sourcePath, ctx } = params;
  const reqWtBase = { rawTargetPath, targetWorkspaceId };
  const addOut: Partial<HookTreeRecord> =
    targetWorkspaceId !== null ? { addWorkspaceIds: [targetWorkspaceId] } : { addPaths: [rawTargetPath] };
  const out: HookTreeRecord[] = [
    {
      requiredWorktreeSource: { ...reqWtBase, sourceOverlapKind: "base_paths" },
      originBasePaths: [sourcePath],
      ...addOut,
    },
  ];
  for (const wsId of ctx.knownWorkspacePaths.keys()) {
    if (wsId === targetWorkspaceId) continue;
    out.push({
      requiredWorktreeSource: { ...reqWtBase, sourceOverlapKind: "workspace", carrierWorkspaceId: wsId },
      originWorkspaceIds: [wsId],
      ...addOut,
    });
  }
  for (const [agId, info] of ctx.knownAgentPaths.entries()) {
    if (ctx.lineage.foreignChildIds.has(agId)) continue;
    out.push({
      contributorAgentId: agId,
      requiredWorktreeSource: { ...reqWtBase, sourceOverlapKind: "live_agent", rawCarrierCwd: info.cwd },
      requiredAgentLocation: { agentId: agId, expectedCwds: [info.cwd] },
      originAgentIds: [agId],
      ...addOut,
    });
  }
  for (const stored of ctx.lastArchivedLineage?.records ?? []) {
    if (stored.hasForeignParent === true || ctx.lineage.foreignChildIds.has(stored.agentId)) continue;
    if (ctx.knownAgentPaths.get(stored.agentId)?.isLive === true || ctx.reopenedLiveAgentIds.has(stored.agentId)) {
      continue;
    }
    const scwd = normalizeDeferredPath(stored.cwd);
    if (scwd === null) continue;
    out.push({
      contributorAgentId: stored.agentId,
      requiredWorktreeSource: { ...reqWtBase, sourceOverlapKind: "archived_agent" },
      requiredAbsentWorkspace: {
        ...(stored.workspaceId !== null ? { workspaceId: stored.workspaceId } : {}),
        rawCheckoutCwd: scwd,
      },
      originArchivedAgentIds: [stored.agentId],
      ...addOut,
    });
  }
  return out;
}

const HOOK_RECORD_KEY_FIELDS: readonly (keyof HookTreeRecord)[] = [
  "contributorAgentId",
  "requiredPathWithin",
  "requiredWorkspaceProject",
  "requiredWorktreeSource",
  "requiredAgentLocation",
  "requiredAgentLocations",
  "requiredAbsentWorkspace",
  "requiredParentEdge",
  "originBaseAgentIds",
  "originAgentIds",
  "originArchivedAgentIds",
  "originAnyAgentIds",
  "originBaseWorkspaceIds",
  "originWorkspaceIds",
  "originProjectIds",
  "originBasePaths",
  "originPaths",
  "addBaseAgentIds",
  "addAgentIds",
  "addArchivedAgentIds",
  "addIdOnlyAgentIds",
  "addBaseWorkspaceIds",
  "addBasePaths",
  "addWorkspaceIds",
  "addProjectIds",
  "addPaths",
];

function hookTreeRecordKey(r: HookTreeRecord): string {
  return JSON.stringify(HOOK_RECORD_KEY_FIELDS.map((field) => r[field] ?? null));
}

export function appendUniqueHookRecords(target: HookTreeRecord[], incoming: readonly HookTreeRecord[]): void {
  if (incoming.length === 0) return;
  const seen = new Set<string>(target.map(hookTreeRecordKey));
  for (const rec of incoming) {
    const key = hookTreeRecordKey(rec);
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(rec);
  }
}

function appendWorktreeHookRecordsForAllIntents(params: {
  readonly rawTargetPath: string;
  readonly targetWorkspaceId: string | null;
  readonly ctx: SchedulerHookContext;
}): void {
  if (params.ctx.worktreeSourceByPath.size === 0) return;
  for (const intent of params.ctx.intents.values()) {
    const recs = buildWorktreeHookRecords({
      rawTargetPath: params.rawTargetPath,
      targetWorkspaceId: params.targetWorkspaceId,
      sourcePath: intent.sourcePath,
      ctx: params.ctx,
    });
    appendUniqueHookRecords(intent.hookRecords, recs);
    appendUniqueHookRecords(intent.anchoredHookRecords, recs);
  }
}

function recordHasAnyAdd(r: HookTreeRecord): boolean {
  const lists = [
    r.addBaseAgentIds,
    r.addAgentIds,
    r.addArchivedAgentIds,
    r.addIdOnlyAgentIds,
    r.addBaseWorkspaceIds,
    r.addBasePaths,
    r.addWorkspaceIds,
    r.addProjectIds,
    r.addPaths,
  ];
  return lists.some((arr) => arr !== undefined && arr.length > 0);
}

function stripRetiredAgentFromRecords(records: HookTreeRecord[], agentId: string): HookTreeRecord[] {
  const out: HookTreeRecord[] = [];
  for (const r of records) {
    const nextAddAgents = r.addAgentIds?.filter((id) => id !== agentId);
    const nextAddBaseAgents = r.addBaseAgentIds?.filter((id) => id !== agentId);
    const isLiveContrib = r.contributorAgentId === agentId && !(r.addArchivedAgentIds?.length);
    const updated: HookTreeRecord = {
      ...r,
      ...(r.addAgentIds !== undefined ? { addAgentIds: nextAddAgents } : {}),
      ...(r.addBaseAgentIds !== undefined ? { addBaseAgentIds: nextAddBaseAgents } : {}),
      ...(isLiveContrib
        ? { addPaths: [], addWorkspaceIds: [], addBaseWorkspaceIds: [], addBasePaths: [], addProjectIds: [] }
        : {}),
    };
    if (recordHasAnyAdd(updated)) out.push(updated);
  }
  return out;
}

export function pruneSupersededHookRecordsOnCompletePoll(params: {
  readonly intents: Iterable<MutableIntent>;
  readonly snapshot: HostSnapshot;
  readonly retiredLiveAgentIds: ReadonlySet<string>;
}): void {
  const polledWsIds = new Set(params.snapshot.workspaces.map((w) => w.workspaceId));
  const polledAgentIds = new Set(params.snapshot.agents.map((a) => a.agentId));
  for (const intent of params.intents) {
    const filterList = (list: HookTreeRecord[]): HookTreeRecord[] => {
      let cur = list;
      for (const retiredId of params.retiredLiveAgentIds) {
        cur = stripRetiredAgentFromRecords(cur, retiredId);
      }
      return cur.filter((r) => {
        if (r.contributorAgentId && polledAgentIds.has(r.contributorAgentId)) return false;
        if (
          r.addWorkspaceIds &&
          r.addWorkspaceIds.length > 0 &&
          r.addWorkspaceIds.every((id) => polledWsIds.has(id)) &&
          !(r.addPaths?.length) &&
          !(r.addAgentIds?.length) &&
          !(r.addArchivedAgentIds?.length)
        ) {
          return false;
        }
        return true;
      });
    };
    intent.hookRecords = filterList(intent.hookRecords);
    intent.anchoredHookRecords = filterList(intent.anchoredHookRecords);
  }
}

export function reconcileSnapshotWorktrees(snapshot: HostSnapshot, ctx: SchedulerHookContext): void {
  if (!snapshot.observationComplete) return;
  for (const ws of snapshot.workspaces) {
    const W = normalizeDeferredPath(ws.cwd);
    if (W === null) continue;
    const stage2 = ctx.admissions.reconcileWorktreeStage2(W);
    if (!stage2.matched) continue;
    if (stage2.outcome.pauseReason !== null) {
      ctx.applyOutcome(stage2.outcome, ws.projectId);
    }
  }
}

function recordOpenLineageIfNeeded(params: {
  readonly request: AgentOpenBeforeRequest;
  readonly normCwd: string | null;
  readonly workspaceId: string | null;
  readonly isInteractive: boolean;
  readonly ctx: SchedulerHookContext;
}): void {
  const { request, normCwd, workspaceId, isInteractive, ctx } = params;
  const prev = request.agentId ? ctx.knownAgentPaths.get(request.agentId) : undefined;
  if (isInteractive && request.agentId) {
    ctx.inBootAgentLivenessTransition.set(request.agentId, "live");
    ctx.bumpAgentLivenessSeq(request.agentId);
    ctx.retiredLiveAgentIds.delete(request.agentId);
    ctx.reopenedLiveAgentIds.add(request.agentId);
  }
  if (request.agentId && normCwd !== null) {
    const nextIsLive = isInteractive ? true : (prev?.isLive ?? false);
    ctx.knownAgentPaths.set(request.agentId, { cwd: normCwd, workspaceId, isLive: nextIsLive });
    ctx.inBootAgentLocationIds.add(request.agentId);
    if (prev === undefined || prev.cwd !== normCwd || prev.workspaceId !== workspaceId || prev.isLive !== nextIsLive) {
      ctx.bumpLineageSeq();
    }
  }
  if (request.labels !== undefined && ctx.lineage.applyVerifiedLabels(request.agentId, request.labels)) {
    ctx.bumpLineageSeq();
  }
}

export function processAgentOpenAdmission(
  request: AgentOpenBeforeRequest,
  ctx: SchedulerHookContext,
  options?: { readonly lineageAlreadyRecorded?: boolean },
): { readonly normCwd: string | null; readonly stripped: Record<string, string> | undefined; readonly hadToken: boolean } {
  const { rawToken, stripped, hadToken } = stripCreateSeqEnv(request.env);
  const normCwd = normalizeDeferredPath(request.cwd);
  const workspaceId = request.workspaceId ?? null;
  const isInteractive = request.purpose !== "history";
  if (options?.lineageAlreadyRecorded !== true) {
    recordOpenLineageIfNeeded({ request, normCwd, workspaceId, isInteractive, ctx });
  }
  const isForeign = Boolean(request.agentId) && ctx.lineage.foreignChildIds.has(request.agentId);
  const ancestors = !isForeign ? ctx.lineage.collectLocalAncestors(request.agentId) : [];
  const agentIds = request.agentId && !isForeign ? [request.agentId, ...ancestors] : [];
  if (request.agentId && !isForeign && normCwd !== null) {
    emitAgentHookRecords({ agentId: request.agentId, cwd: normCwd, workspaceId, ancestors, ctx });
  }
  ctx.recomputeAllIntents();
  if (!isInteractive) return { normCwd, stripped, hadToken };

  ctx.stampEntityActivity({ agentIds, workspaceIds: [workspaceId], paths: [normCwd] });
  if (request.reason !== "create") {
    ctx.pauseMatching(
      { paths: [normCwd], workspaceId, agentId: request.agentId, agentIds },
      "ERR_CONCURRENT_HOST_CHANGE",
      `agent.open.before (${request.reason ?? "open"})`,
    );
    return { normCwd, stripped, hadToken };
  }
  const bound = ctx.admissions.bindAgentOpenToken(rawToken, request.agentId);
  if (!bound.matched) {
    ctx.pauseMatching(
      { paths: [normCwd], workspaceId, agentId: request.agentId, agentIds },
      "ERR_CONCURRENT_HOST_CHANGE",
      "unmatched or reused agent create token on agent.open.before",
    );
    return { normCwd, stripped, hadToken };
  }
  const effectiveWs = workspaceId ?? bound.reservation.workspaceId;
  const resCwd = normalizeDeferredPath(bound.reservation.cwd);
  if (!isForeign && resCwd !== null && resCwd !== normCwd) {
    emitAgentHookRecords({ agentId: request.agentId, cwd: resCwd, workspaceId: effectiveWs, ancestors, ctx });
    ctx.recomputeAllIntents();
  }
  const paths = [normCwd, bound.reservation.cwd];
  ctx.stampEntityActivity({ agentIds, workspaceIds: [effectiveWs], paths });
  ctx.markActivity({ paths, workspaceId: effectiveWs, agentId: request.agentId, agentIds });
  return { normCwd, stripped, hadToken };
}

function emitAgentHookRecords(params: {
  readonly agentId: string;
  readonly cwd: string;
  readonly workspaceId: string | null;
  readonly ancestors: readonly string[];
  readonly ctx: SchedulerHookContext;
}): void {
  const { agentId, cwd, workspaceId, ctx } = params;
  const parents = ctx.lineage.effectiveParentsOf(agentId);
  const recs: HookTreeRecord[] = [];
  for (const p of parents) {
    recs.push({
      contributorAgentId: agentId,
      requiredParentEdge: { childId: agentId, parentId: p },
      requiredAgentLocation: { agentId, expectedCwds: [cwd] },
      originAnyAgentIds: [p],
      addAgentIds: [agentId],
      addPaths: [cwd],
    });
    recs.push({
      contributorAgentId: agentId,
      requiredParentEdge: { childId: agentId, parentId: p },
      requiredAgentLocation: { agentId, expectedCwds: [cwd] },
      originAnyAgentIds: [p],
      addArchivedAgentIds: [agentId],
    });
  }
  if (workspaceId !== null) {
    recs.push({
      contributorAgentId: agentId,
      requiredAgentLocation: { agentId, expectedWorkspaceId: workspaceId, expectedCwds: [cwd] },
      originWorkspaceIds: [workspaceId],
      addAgentIds: [agentId],
      addPaths: [cwd],
    });
    recs.push({
      contributorAgentId: agentId,
      requiredAgentLocation: { agentId, expectedWorkspaceId: workspaceId },
      originAgentIds: [agentId],
      addWorkspaceIds: [workspaceId],
    });
  }
  if (recs.length > 0) ctx.appendHookRecords(recs, true);
}

export function processWorkspaceCreateAfter(event: WorkspaceCreateAfterEvent, ctx: SchedulerHookContext): void {
  const ws = event.workspace;
  const W = normalizeDeferredPath(ws.workspaceDirectory ?? ws.cwd ?? ws.projectRootPath);
  if (ws.id && W) {
    ctx.registerWorkspaceFromHook({ id: ws.id, cwd: W, projectId: ws.projectId ?? "" });
    if (ws.projectId) {
      ctx.knownProjectPaths.set(ws.projectId, normalizeDeferredPath(ws.projectRootPath) ?? W);
    }
  }
  if (W === null) return;
  const stage2 = ctx.admissions.reconcileWorktreeStage2(W);
  if (ws.id) {
    const recs: HookTreeRecord[] = [];
    if (ws.parentWorkspaceId != null) {
      recs.push({ originWorkspaceIds: [ws.parentWorkspaceId], addWorkspaceIds: [ws.id] });
    }
    if (ws.projectId) {
      recs.push({
        requiredWorkspaceProject: { workspaceId: ws.id, projectId: ws.projectId },
        originProjectIds: [ws.projectId],
        addBaseWorkspaceIds: [ws.id],
      });
    }
    for (const intent of ctx.intents.values()) {
      const direct: HookTreeRecord = {
        requiredPathWithin: { rawCandidatePath: W, candidateWorkspaceId: ws.id, anchorKind: "source", rawAnchorPath: intent.sourcePath },
        originBasePaths: [intent.sourcePath],
        addBaseWorkspaceIds: [ws.id],
      };
      const batch = [direct, ...recs];
      appendUniqueHookRecords(intent.hookRecords, batch);
      appendUniqueHookRecords(intent.anchoredHookRecords, batch);
    }
    appendWorktreeHookRecordsForAllIntents({ rawTargetPath: W, targetWorkspaceId: ws.id, ctx });
  }
  ctx.recomputeAllIntents();
  ctx.stampEntityActivity({ workspaceIds: [ws.id ?? null, ws.parentWorkspaceId ?? null], paths: [W, ...stage2.sourcePaths] });
  if (stage2.matched) {
    ctx.applyOutcome(stage2.outcome, ws.projectId ?? null);
  } else {
    ctx.pauseMatching(
      { paths: [W], projectId: ws.projectId ?? null, workspaceId: ws.parentWorkspaceId ?? null },
      "ERR_CONCURRENT_HOST_CHANGE",
      `workspace created at ${W}`,
    );
  }
}

export function processAgentCreateAfter(event: AgentCreateAfterEvent, ctx: SchedulerHookContext): void {
  const ag = event.agent;
  const cwd = normalizeDeferredPath(ag.cwd);
  const wsId = ag.workspaceId ?? null;
  const prev = ctx.knownAgentPaths.get(ag.id);
  ctx.inBootAgentLivenessTransition.set(ag.id, "live");
  ctx.bumpAgentLivenessSeq(ag.id);
  ctx.retiredLiveAgentIds.delete(ag.id);
  ctx.reopenedLiveAgentIds.add(ag.id);
  if (cwd !== null) {
    ctx.knownAgentPaths.set(ag.id, { cwd, workspaceId: wsId, isLive: true });
    ctx.inBootAgentLocationIds.add(ag.id);
    if (prev === undefined || prev.cwd !== cwd || prev.workspaceId !== wsId || prev.isLive !== true) {
      ctx.bumpLineageSeq();
    }
  }
  if (ctx.lineage.stageHookParentEdge(ag.id, ag.parentAgentId, { fromCreateHook: true })) ctx.bumpLineageSeq();
  if (ag.labels !== undefined && ctx.lineage.applyVerifiedLabels(ag.id, ag.labels)) ctx.bumpLineageSeq();
  const completed = ctx.admissions.completeAgentCreate(ag.id);
  const isForeign = ctx.lineage.foreignChildIds.has(ag.id);
  const ancestors = !isForeign ? ctx.lineage.collectLocalAncestors(ag.id, ag.parentAgentId) : [];
  const agentIds = !isForeign ? [ag.id, ...ancestors] : [];
  if (!isForeign && cwd !== null) {
    emitAgentHookRecords({ agentId: ag.id, cwd, workspaceId: wsId ?? completed?.workspaceId ?? null, ancestors, ctx });
  }
  ctx.recomputeAllIntents();
  ctx.stampEntityActivity({ agentIds, workspaceIds: [wsId, completed?.workspaceId ?? null], paths: [cwd, completed?.cwd] });
  if (completed !== null && completed.stalled) {
    ctx.pauseMatching(
      { paths: [completed.cwd, cwd], workspaceId: completed.workspaceId ?? wsId, agentId: ag.id, agentIds },
      "ERR_CONCURRENT_HOST_CHANGE",
      "stalled agent creation completed",
    );
  }
  ctx.markActivity({ paths: [cwd], workspaceId: wsId, agentId: ag.id, agentIds });
}

export function processWorktreeCreateBefore(
  request: { readonly path: string; readonly sourceCheckout: string; readonly repoRoot: string },
  ctx: SchedulerHookContext,
): void {
  const normP = normalizeDeferredPath(request.path);
  const normS = normalizeDeferredPath(request.sourceCheckout);
  if (normP !== null && normS !== null) {
    ctx.registerWorktreeFromHook(normP, normS);
    appendWorktreeHookRecordsForAllIntents({ rawTargetPath: normP, targetWorkspaceId: null, ctx });
    ctx.recomputeAllIntents();
  }
  ctx.stampEntityActivity({ paths: [request.path, request.sourceCheckout, request.repoRoot] });
  ctx.applyOutcome(ctx.admissions.onWorktreeCreateBefore(request));
}

export function processWorktreeCreateAfter(
  event: { readonly worktree: { readonly path: string; readonly sourceCheckout: string; readonly repoRoot?: string } },
  ctx: SchedulerHookContext,
): void {
  const wt = event.worktree;
  const normP = normalizeDeferredPath(wt.path);
  const normS = normalizeDeferredPath(wt.sourceCheckout);
  if (normP !== null && normS !== null) {
    ctx.registerWorktreeFromHook(normP, normS);
    appendWorktreeHookRecordsForAllIntents({ rawTargetPath: normP, targetWorkspaceId: null, ctx });
    ctx.recomputeAllIntents();
  }
  ctx.stampEntityActivity({ paths: [wt.path, wt.sourceCheckout, wt.repoRoot] });
  ctx.applyOutcome(ctx.admissions.onWorktreeCreateAfter(wt));
}

export function processAgentCreateBefore(
  request: { readonly cwd?: string; readonly workspaceId?: string; readonly env?: Record<string, string> },
  ctx: SchedulerHookContext,
): { readonly token: string; readonly env: Record<string, string> } {
  const resolvedCwd =
    request.cwd ?? (request.workspaceId ? ctx.knownWorkspacePaths.get(request.workspaceId)?.cwd : undefined);
  const started = ctx.admissions.beginAgentCreate({
    ...request,
    ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
  });
  ctx.stampEntityActivity({ workspaceIds: [started.workspaceId], paths: [started.cwd] });
  ctx.markActivity({ paths: [started.cwd], workspaceId: started.workspaceId });
  return { token: started.token, env: started.env };
}

function handleAgentArchiveHint(event: ActivityHintEvent, ctx: SchedulerHookContext, lineageChangedBefore: boolean): boolean {
  const agentId = event.agentId!;
  const prevLoc = ctx.knownAgentPaths.get(agentId);
  const normCwd = normalizeDeferredPath(event.cwd);
  ctx.inBootAgentLivenessTransition.set(agentId, "archived");
  ctx.bumpAgentLivenessSeq(agentId);
  ctx.retiredLiveAgentIds.add(agentId);
  ctx.reopenedLiveAgentIds.delete(agentId);
  if (prevLoc !== undefined || normCwd !== null) {
    ctx.inBootAgentLocationIds.add(agentId);
    ctx.knownAgentPaths.set(agentId, {
      cwd: normCwd ?? prevLoc?.cwd ?? "",
      workspaceId: event.workspaceId ?? prevLoc?.workspaceId ?? null,
      isLive: false,
    });
  }
  for (const intent of ctx.intents.values()) {
    intent.hookRecords = stripRetiredAgentFromRecords(intent.hookRecords, agentId);
    intent.anchoredHookRecords = stripRetiredAgentFromRecords(intent.anchoredHookRecords, agentId);
  }
  ctx.bumpLineageSeq();
  const active = ctx.activePhaseATeardown;
  const allowed = active?.allowedAgentsById.get(agentId);
  const matchedTeardown =
    active !== null &&
    allowed !== undefined &&
    !active.consumedAgentArchiveIds.has(agentId) &&
    (event.workspaceId ?? prevLoc?.workspaceId ?? null) === allowed.workspaceId &&
    (normCwd === null || normCwd === allowed.cwd) &&
    !lineageChangedBefore;
  if (matchedTeardown) {
    active.consumedAgentArchiveIds.add(agentId);
    active.onConsumedTeardownIncrement();
  }
  ctx.recomputeAllIntents();
  ctx.queuePersist();
  return matchedTeardown;
}

function handleWorkspaceArchiveHint(event: ActivityHintEvent, ctx: SchedulerHookContext): boolean {
  if (event.workspaceId) {
    ctx.knownWorkspacePaths.delete(event.workspaceId);
    ctx.inBootArchivedWorkspaceIds.add(event.workspaceId);
  }
  ctx.bumpLineageSeq();
  const active = ctx.activePhaseATeardown;
  const matchedTeardown =
    active !== null &&
    event.workspaceId != null &&
    active.initiatedWorkspaceIds.has(event.workspaceId) &&
    !active.consumedWorkspaceArchiveIds.has(event.workspaceId);
  if (matchedTeardown) {
    active.consumedWorkspaceArchiveIds.add(event.workspaceId!);
    active.onConsumedTeardownIncrement();
  }
  ctx.recomputeAllIntents();
  ctx.queuePersist();
  return matchedTeardown;
}

function applyResetSettleActivityHint(event: ActivityHintEvent, ctx: SchedulerHookContext): void {
  const normCwd = normalizeDeferredPath(event.cwd);
  const wsId = event.workspaceId ?? null;
  if (event.agentId && normCwd !== null) {
    const prev = ctx.knownAgentPaths.get(event.agentId);
    const nextWsId = wsId ?? prev?.workspaceId ?? null;
    const nextIsLive = prev?.isLive ?? false;
    ctx.knownAgentPaths.set(event.agentId, { cwd: normCwd, workspaceId: nextWsId, isLive: nextIsLive });
    ctx.inBootAgentLocationIds.add(event.agentId);
    if (prev === undefined || prev.cwd !== normCwd || prev.workspaceId !== nextWsId) {
      ctx.bumpLineageSeq();
    }
  }
  const isForeign = Boolean(event.agentId) && ctx.lineage.foreignChildIds.has(event.agentId!);
  const ancestors = !isForeign ? ctx.lineage.collectLocalAncestors(event.agentId ?? null, event.parentAgentId) : [];
  const agentIds = !isForeign ? (event.agentId ? [event.agentId, ...ancestors] : ancestors) : [];
  if (!isForeign && event.agentId && normCwd !== null) {
    emitAgentHookRecords({ agentId: event.agentId, cwd: normCwd, workspaceId: wsId, ancestors, ctx });
  }
  ctx.recomputeAllIntents();
  ctx.stampEntityActivity({ agentIds, workspaceIds: [wsId], paths: [normCwd] });
  ctx.markActivity({ paths: [normCwd], workspaceId: wsId, agentId: event.agentId ?? null, agentIds });
}

/** Returns `true` when self-induced Phase-A teardown should suppress `wake: true` tick(). */
export function processActivityHint(event: ActivityHintEvent, ctx: SchedulerHookContext): boolean {
  let stagedChanged = false;
  if (event.agentId && event.parentAgentId) {
    stagedChanged = ctx.lineage.stageHookParentEdge(event.agentId, event.parentAgentId);
    if (stagedChanged) ctx.bumpLineageSeq();
  }
  if (event.archived === true && event.agentId) return handleAgentArchiveHint(event, ctx, stagedChanged);
  if (event.workspaceArchived === true) return handleWorkspaceArchiveHint(event, ctx);
  if (!event.resetSettle) {
    if (stagedChanged) {
      ctx.recomputeAllIntents();
      ctx.queuePersist();
    }
    const active = ctx.activePhaseATeardown;
    return active !== null && event.agentId != null && active.allowedAgentsById.has(event.agentId);
  }
  applyResetSettleActivityHint(event, ctx);
  return false;
}

export function processWorkspaceCreateBefore(
  event: { readonly cwd?: string; readonly projectId?: string; readonly callerAgentId?: string },
  ctx: SchedulerHookContext,
): void {
  ctx.stampEntityActivity({ agentIds: [event.callerAgentId ?? null], paths: [event.cwd] });
  ctx.pauseMatching(
    { paths: [event.cwd], projectId: event.projectId ?? null, agentId: event.callerAgentId ?? null },
    "ERR_CONCURRENT_HOST_CHANGE",
    "workspace.create.before targeting active deferred graduate",
  );
}

export function processTerminalCreateBefore(
  request: { readonly cwd?: string; readonly workspaceId?: string },
  ctx: SchedulerHookContext,
): void {
  ctx.stampEntityActivity({ workspaceIds: [request.workspaceId ?? null], paths: [request.cwd] });
  ctx.pauseMatching(
    { paths: [request.cwd], workspaceId: request.workspaceId ?? null },
    "ERR_CONCURRENT_HOST_CHANGE",
    "terminal.create.before targeting active deferred graduate",
  );
}

export function processCommandRunBefore(
  request: { readonly cwd?: string; readonly workspaceId?: string; readonly purpose?: string },
  ctx: SchedulerHookContext,
): void {
  if (request.purpose === "teardown") return;
  ctx.stampEntityActivity({ workspaceIds: [request.workspaceId ?? null], paths: [request.cwd] });
  ctx.pauseMatching(
    { paths: [request.cwd], workspaceId: request.workspaceId ?? null },
    "ERR_CONCURRENT_HOST_CHANGE",
    `command.run.before (${request.purpose ?? "command"}) targeting active deferred graduate`,
  );
}
