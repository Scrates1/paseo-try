import {
  TryCoreError,
  buildPostMoveAnchor,
  buildPostMoveAnchorSync,
  configuredRootPaths,
  enumerateRootAliasesForSource,
  enumerateRootAliasesForSourceSync,
  findActivePersistedTreeWorkspace,
  normalizeDeferredPath,
  resolvePostMovePath,
  resolvePostMovePathSync,
} from "../shared/try-core/index.ts";
import type {
  ArchivedAgentLineageRecord,
  ArchivedLineageSnapshot,
  EventLineageTracker,
  ExtendedSessionClosure,
  FilesystemPort,
  KnownAgentLocation,
  KnownWorkspaceEntry,
  MutableIntent,
  PersistedDeferredIntent,
  PersistedVerifyLiveAgent,
  PersistedWorkspaceRow,
  WorkspaceHostPort,
} from "../shared/try-core/index.ts";

const MAX_STABILIZE_PASSES = 3;

export interface PersistedVerifyContext {
  readonly fs: FilesystemPort;
  readonly host: WorkspaceHostPort;
  readonly roots: readonly string[];
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly intent: MutableIntent | PersistedDeferredIntent;
  readonly phaseAClosure?: ExtendedSessionClosure;
  readonly phaseBClosure?: ExtendedSessionClosure;
  readonly phaseBSnapshotAgents?: readonly { readonly agentId: string; readonly cwd: string; readonly workspaceId: string | null; readonly hasForeignParent?: boolean }[];
  readonly previouslyLiveWorkspaceIds: ReadonlySet<string>;
  readonly lineage: EventLineageTracker;
  readonly knownWorkspacePaths: ReadonlyMap<string, KnownWorkspaceEntry>;
  readonly knownAgentPaths: Map<string, KnownAgentLocation>;
  readonly worktreeSourceByPath: ReadonlyMap<string, string>;
  readonly worktreeWriteSeqByKey: ReadonlyMap<string, number>;
  readonly retiredLiveAgentIds: Set<string>;
  readonly reopenedLiveAgentIds: Set<string>;
  readonly inBootAgentLivenessTransition: Map<string, "live" | "archived">;
  readonly agentLivenessSeqByAgent: ReadonlyMap<string, number>;
  readonly lastArchivedLineage: ArchivedLineageSnapshot | undefined;
}

function cloneWorkspaceRows(rows: readonly PersistedWorkspaceRow[]): PersistedWorkspaceRow[] {
  return rows.map((w) => ({
    workspaceId: w.workspaceId,
    projectId: w.projectId,
    cwd: w.cwd,
    parentWorkspaceId: w.parentWorkspaceId,
    isActive: w.isActive,
  }));
}

function cloneArchivedRecords(records: readonly ArchivedAgentLineageRecord[]): ArchivedAgentLineageRecord[] {
  return records.map((r) => ({
    ...r,
    ...(r.conflictingParentAgentIds !== undefined ? { conflictingParentAgentIds: [...r.conflictingParentAgentIds] } : {}),
  }));
}

function sigsStable(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null && b == null) return true;
  return typeof a === "string" && a === b;
}

function workspaceRowsEqual(a: readonly PersistedWorkspaceRow[], b: readonly PersistedWorkspaceRow[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.workspaceId !== y.workspaceId ||
      x.projectId !== y.projectId ||
      x.cwd !== y.cwd ||
      x.parentWorkspaceId !== y.parentWorkspaceId ||
      x.isActive !== y.isActive
    ) {
      return false;
    }
  }
  return true;
}

function sameOptionalStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const la = a?.length ?? 0;
  const lb = b?.length ?? 0;
  if (la !== lb) return false;
  for (let i = 0; i < la; i += 1) {
    if (a![i] !== b![i]) return false;
  }
  return true;
}

function archivedRowsEqual(a: readonly ArchivedAgentLineageRecord[], b: readonly ArchivedAgentLineageRecord[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.agentId !== y.agentId ||
      x.parentAgentId !== y.parentAgentId ||
      (x.diskParentAgentId ?? null) !== (y.diskParentAgentId ?? null) ||
      !sameOptionalStrings(x.conflictingParentAgentIds, y.conflictingParentAgentIds) ||
      (x.hasForeignParent === true) !== (y.hasForeignParent === true) ||
      x.workspaceId !== y.workspaceId ||
      x.cwd !== y.cwd ||
      x.createdAtMs !== y.createdAtMs ||
      (x.isArchivedOnDisk === true) !== (y.isArchivedOnDisk === true)
    ) {
      return false;
    }
  }
  return true;
}

function resolvedMapsEqual(a: ReadonlyMap<string, string | null>, b: ReadonlyMap<string, string | null>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a.entries()) {
    if (!b.has(k) || b.get(k) !== v) return false;
  }
  return true;
}

function stringSetsEqual(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const item of sa) {
    if (!sb.has(item)) return false;
  }
  return true;
}

function isMutableIntent(intent: MutableIntent | PersistedDeferredIntent): intent is MutableIntent {
  return intent.knownTreeAgentIds instanceof Set;
}

function readSetOrArray(val: ReadonlySet<string> | readonly string[] | undefined): readonly string[] {
  if (val === undefined) return [];
  return Array.isArray(val) ? val : [...val];
}

function collectCandidateParentsMap(
  lineage: EventLineageTracker,
  archRecords: readonly ArchivedAgentLineageRecord[],
  liveAgents: readonly PersistedVerifyLiveAgent[],
): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  const allIds = new Set<string>([
    ...archRecords.map((r) => r.agentId),
    ...liveAgents.map((a) => a.agentId),
    ...lineage.verifiedEdges.keys(),
    ...lineage.hookVerifiedEdges.keys(),
    ...lineage.unverifiedEdges.keys(),
    ...lineage.incompletePollEdges.keys(),
    ...lineage.legacyUnprovenEdges.keys(),
    ...lineage.disputedParentsByChild.keys(),
    ...lineage.disputedHintParentsByChild.keys(),
  ]);
  const archById = new Map(archRecords.map((r) => [r.agentId, r]));
  for (const id of allIds) {
    if (lineage.foreignChildIds.has(id)) continue;
    const rec = archById.get(id);
    if (rec?.hasForeignParent === true) continue;
    const parents = new Set<string>(lineage.effectiveParentsOf(id));
    if (rec?.parentAgentId) parents.add(rec.parentAgentId);
    if (rec?.diskParentAgentId) parents.add(rec.diskParentAgentId);
    for (const p of rec?.conflictingParentAgentIds ?? []) parents.add(p);
    if (parents.size > 0) out.set(id, [...parents]);
  }
  return out;
}

function collectVerifyLiveAgents(
  ctx: PersistedVerifyContext,
  archRecords: readonly ArchivedAgentLineageRecord[],
): PersistedVerifyLiveAgent[] {
  const diskArchById = new Map(archRecords.map((r) => [r.agentId, r]));
  const liveById = new Map<string, PersistedVerifyLiveAgent>();
  for (const rec of archRecords) {
    if (rec.isArchivedOnDisk === false && rec.hasForeignParent !== true && !ctx.lineage.foreignChildIds.has(rec.agentId)) {
      liveById.set(rec.agentId, { agentId: rec.agentId, cwd: rec.cwd, workspaceId: rec.workspaceId });
    }
  }
  for (const ag of ctx.phaseBSnapshotAgents ?? []) {
    if (ag.hasForeignParent === true || ctx.lineage.foreignChildIds.has(ag.agentId)) continue;
    if (ctx.retiredLiveAgentIds.has(ag.agentId) || ctx.knownAgentPaths.get(ag.agentId)?.isLive === false) continue;
    if (diskArchById.get(ag.agentId)?.isArchivedOnDisk === true) continue;
    if (!liveById.has(ag.agentId)) liveById.set(ag.agentId, { agentId: ag.agentId, cwd: ag.cwd, workspaceId: ag.workspaceId });
  }
  for (const [agId, info] of ctx.knownAgentPaths.entries()) {
    if (!info.isLive || ctx.lineage.foreignChildIds.has(agId) || ctx.retiredLiveAgentIds.has(agId)) continue;
    if (diskArchById.get(agId)?.isArchivedOnDisk === true) continue;
    if (!liveById.has(agId)) liveById.set(agId, { agentId: agId, cwd: info.cwd, workspaceId: info.workspaceId });
  }
  return [...liveById.values()];
}

function buildLiveAndSeedArgs(params: {
  readonly ctx: PersistedVerifyContext;
  readonly diskRows: readonly PersistedWorkspaceRow[];
  readonly archRecords: readonly ArchivedAgentLineageRecord[];
  readonly rootAliases: readonly string[];
  readonly resolved: ReadonlyMap<string, string | null>;
  readonly postMove: boolean;
}) {
  const { ctx, diskRows, archRecords, rootAliases, resolved, postMove } = params;
  const intent = ctx.intent;
  const liveAgents = collectVerifyLiveAgents(ctx, archRecords);
  const knownLiveAgentIds = new Set<string>(liveAgents.map((a) => a.agentId));
  const seedBaseProjectIds = [
    ...(ctx.phaseAClosure?.base.projectIds ?? []),
    ...(ctx.phaseBClosure?.base.projectIds ?? []),
    ...readSetOrArray(intent.knownProjectIds),
    ...readSetOrArray(intent.anchoredProjectIds),
  ];
  const seedBaseWorkspaceIds = [
    ...(ctx.phaseAClosure?.base.workspaces.map((w) => w.workspaceId) ?? []),
    ...(ctx.phaseBClosure?.base.workspaces.map((w) => w.workspaceId) ?? []),
    ...readSetOrArray(intent.knownBaseWorkspaceIds),
    ...readSetOrArray(intent.anchoredBaseWorkspaceIds),
  ];
  const seedBaseAgentIds = [
    ...(ctx.phaseBClosure?.base.agents.map((a) => a.agentId) ?? []),
    ...readSetOrArray(intent.knownBaseAgentIds),
    ...readSetOrArray(intent.anchoredBaseAgentIds),
  ].filter((id) => knownLiveAgentIds.has(id));
  const seedTreeAgentIds = [
    ...(ctx.phaseAClosure?.treeAgentIds ?? []),
    ...(ctx.phaseBClosure?.treeAgentIds ?? []),
    ...readSetOrArray(intent.knownTreeAgentIds),
    ...readSetOrArray(intent.anchoredTreeAgentIds),
  ];
  const seedTreeWorkspaceIds = [
    ...(ctx.phaseAClosure?.treeWorkspaceIds ?? []),
    ...(ctx.phaseBClosure?.treeWorkspaceIds ?? []),
    ...readSetOrArray(intent.knownTreeWorkspaceIds),
    ...readSetOrArray(intent.anchoredTreeWorkspaceIds),
  ];
  const seedBaseWsSet = new Set(seedBaseWorkspaceIds);
  const seedActiveBasePaths: string[] = [
    ...(ctx.phaseAClosure?.base.projects.map((p) => p.rootPath) ?? []),
    ...(ctx.phaseBClosure?.base.projects.map((p) => p.rootPath) ?? []),
  ];
  const seedActiveStage2WorkspacePaths: string[] = [];
  for (const w of diskRows) {
    if (!w.isActive) continue;
    if (seedBaseWsSet.has(w.workspaceId)) seedActiveBasePaths.push(w.cwd);
    else if (seedTreeWorkspaceIds.includes(w.workspaceId)) seedActiveStage2WorkspacePaths.push(w.cwd);
  }
  const seedDirectSourcePaths = [
    ctx.sourcePath,
    ...rootAliases,
    ...(isMutableIntent(intent) ? intent.persistedSourceAliases : (intent.persistedSourceAliases ?? [])),
  ];
  const admittedSeedAgentIds = new Set<string>([...seedBaseAgentIds, ...seedTreeAgentIds]);
  return {
    persistedWorkspaces: diskRows,
    resolved,
    seedDirectSourcePaths,
    seedBaseProjectIds,
    seedBaseWorkspaceIds,
    seedBaseAgentIds,
    seedActiveBasePaths,
    seedTreeAgentIds,
    seedTreeWorkspaceIds,
    seedActiveStage2WorkspacePaths,
    seedLiveAgentCwds: liveAgents.filter((a) => admittedSeedAgentIds.has(a.agentId)).map((a) => a.cwd),
    seedArchivedCarrierCwds: [],
    liveAgents,
    archivedAgents: archRecords,
    candidateParentsByChild: collectCandidateParentsMap(ctx.lineage, archRecords, liveAgents),
    foreignChildIds: ctx.lineage.foreignChildIds,
    knownLiveAgentIds,
    reopenedLiveAgentIds: ctx.reopenedLiveAgentIds,
    previouslyLiveWorkspaceIds: ctx.previouslyLiveWorkspaceIds,
    worktreeSourceByPath: ctx.worktreeSourceByPath,
    worktreeWriteSeqByKey: ctx.worktreeWriteSeqByKey,
    includeTargetPathAsMovedSource: postMove,
    targetPath: ctx.targetPath,
  };
}

function collectCandidatePathsForVerify(params: {
  readonly ctx: PersistedVerifyContext;
  readonly diskRows: readonly PersistedWorkspaceRow[];
  readonly archRecords: readonly ArchivedAgentLineageRecord[];
  readonly rootAliases: readonly string[];
  readonly postMove: boolean;
}): string[] {
  const out = new Set<string>([params.ctx.sourcePath, ...params.rootAliases]);
  if (params.postMove) out.add(params.ctx.targetPath);
  for (const [k, v] of params.ctx.worktreeSourceByPath.entries()) {
    out.add(k);
    out.add(v);
  }
  for (const w of params.diskRows) out.add(w.cwd);
  for (const r of params.archRecords) if (r.cwd) out.add(r.cwd);
  for (const a of params.ctx.phaseBSnapshotAgents ?? []) if (a.cwd) out.add(a.cwd);
  for (const a of params.ctx.knownAgentPaths.values()) if (a.cwd) out.add(a.cwd);
  for (const p of params.ctx.phaseAClosure?.base.projects ?? []) if (p.rootPath) out.add(p.rootPath);
  for (const p of params.ctx.phaseBClosure?.base.projects ?? []) if (p.rootPath) out.add(p.rootPath);
  return [...out];
}

function retireArchivedRecord(ctx: PersistedVerifyContext, rec: ArchivedAgentLineageRecord): void {
  ctx.reopenedLiveAgentIds.delete(rec.agentId);
  ctx.inBootAgentLivenessTransition.set(rec.agentId, "archived");
  ctx.retiredLiveAgentIds.add(rec.agentId);
  const prev = ctx.knownAgentPaths.get(rec.agentId);
  if (prev !== undefined) {
    ctx.knownAgentPaths.set(rec.agentId, { ...prev, isLive: false });
  } else {
    const cwd = normalizeDeferredPath(rec.cwd);
    if (cwd !== null) {
      ctx.knownAgentPaths.set(rec.agentId, { cwd, workspaceId: rec.workspaceId, isLive: false });
    }
  }
}

async function readDiskPassAsync(ctx: PersistedVerifyContext, hasAsyncArchiveReader: boolean) {
  const snap = await ctx.host.observePersistedWorkspaces!();
  if (!snap.complete) throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "persisted workspace registry read incomplete");
  const arch = hasAsyncArchiveReader ? await ctx.host.observePersistedArchivedAgents!() : ctx.lastArchivedLineage;
  if (arch != null && !arch.complete) {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "persisted archived agent lineage read incomplete");
  }
  return {
    wsSig: snap.statSignature,
    wsRows: cloneWorkspaceRows(snap.workspaces),
    archSig: arch && "statSignature" in arch ? arch.statSignature : undefined,
    archRecords: cloneArchivedRecords(arch?.records ?? []),
  };
}

function readDiskPassSync(
  ctx: PersistedVerifyContext,
  hasSyncArchiveReader: boolean,
  fallbackArch: readonly ArchivedAgentLineageRecord[],
) {
  const snap = ctx.host.observePersistedWorkspacesSync!();
  if (!snap.complete) throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "sync persisted workspace registry read incomplete");
  const arch = hasSyncArchiveReader
    ? ctx.host.observePersistedArchivedAgentsSync!()
    : { complete: true, records: fallbackArch, statSignature: undefined };
  if (!arch.complete) throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "sync persisted archived agent lineage read incomplete");
  return {
    wsSig: snap.statSignature,
    wsRows: cloneWorkspaceRows(snap.workspaces),
    archSig: arch.statSignature,
    archRecords: cloneArchivedRecords(arch.records),
  };
}

export async function verifyNoPersistedActiveTreeWorkspaces(
  ctx: PersistedVerifyContext,
  options?: { readonly postMove?: boolean; readonly throwOnVeto?: boolean },
): Promise<{ readonly allowed: boolean; readonly activeWsId: string | null; readonly archivedRecords: readonly ArchivedAgentLineageRecord[] }> {
  if (ctx.host.observePersistedWorkspaces === undefined) {
    return { allowed: true, activeWsId: null, archivedRecords: cloneArchivedRecords(ctx.lastArchivedLineage?.records ?? []) };
  }
  const postMove = options?.postMove === true;
  const hasAsyncArchiveReader = typeof ctx.host.observePersistedArchivedAgents === "function";

  for (let pass = 0; pass < MAX_STABILIZE_PASSES; pass += 1) {
    const livenessSeqAtReadStart = new Map(ctx.agentLivenessSeqByAgent);
    const first = await readDiskPassAsync(ctx, hasAsyncArchiveReader);
    const anchor = postMove
      ? await buildPostMoveAnchor({ fs: ctx.fs, sourcePath: ctx.sourcePath, targetPath: ctx.targetPath })
      : null;
    const rootAliases = await enumerateRootAliasesForSource({
      fs: ctx.fs, roots: ctx.roots, sourcePath: ctx.sourcePath, targetPath: ctx.targetPath, postMove, anchor,
    });
    const passResolved = new Map<string, string | null>();
    for (const rawPath of collectCandidatePathsForVerify({ ctx, diskRows: first.wsRows, archRecords: first.archRecords, rootAliases, postMove })) {
      const key = normalizeDeferredPath(rawPath);
      if (key === null || passResolved.has(key)) continue;
      passResolved.set(key, await resolvePostMovePath({ fs: ctx.fs, rawPath, postMove, anchor }));
    }
    const second = await readDiskPassAsync(ctx, hasAsyncArchiveReader);
    const wsStable = sigsStable(first.wsSig, second.wsSig) && workspaceRowsEqual(first.wsRows, second.wsRows);
    const archStable = !hasAsyncArchiveReader || (sigsStable(first.archSig, second.archSig) && archivedRowsEqual(first.archRecords, second.archRecords));
    if (!wsStable || !archStable) continue;

    if (hasAsyncArchiveReader) {
      for (const rec of first.archRecords) {
        if (rec.isArchivedOnDisk === true && (ctx.agentLivenessSeqByAgent.get(rec.agentId) ?? 0) === (livenessSeqAtReadStart.get(rec.agentId) ?? 0)) {
          retireArchivedRecord(ctx, rec);
        }
      }
    }
    const activeWsId = findActivePersistedTreeWorkspace(
      buildLiveAndSeedArgs({ ctx, diskRows: first.wsRows, archRecords: first.archRecords, rootAliases, resolved: passResolved, postMove }),
    );
    if (activeWsId !== null && options?.throwOnVeto !== false) {
      throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", `persisted active tree workspace detected: ${activeWsId}`);
    }
    return { allowed: activeWsId === null, activeWsId, archivedRecords: first.archRecords };
  }
  throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "persisted workspace/agent state did not stabilize across 3 passes");
}

function resolveCandidatePathsSync(params: {
  readonly ctx: PersistedVerifyContext;
  readonly diskRows: readonly PersistedWorkspaceRow[];
  readonly archRecords: readonly ArchivedAgentLineageRecord[];
  readonly postMove: boolean;
  readonly anchor: ReturnType<typeof buildPostMoveAnchorSync> | null;
}): { readonly resolved: Map<string, string | null>; readonly aliases: string[] } {
  const aliases = enumerateRootAliasesForSourceSync({
    fs: params.ctx.fs,
    roots: params.ctx.roots,
    sourcePath: params.ctx.sourcePath,
    targetPath: params.ctx.targetPath,
    postMove: params.postMove,
    anchor: params.anchor,
  });
  const resolved = new Map<string, string | null>();
  const paths = collectCandidatePathsForVerify({
    ctx: params.ctx,
    diskRows: params.diskRows,
    archRecords: params.archRecords,
    rootAliases: aliases,
    postMove: params.postMove,
  });
  for (const rawPath of paths) {
    const key = normalizeDeferredPath(rawPath);
    if (key === null || resolved.has(key)) continue;
    resolved.set(key, resolvePostMovePathSync({ fs: params.ctx.fs, rawPath, postMove: params.postMove, anchor: params.anchor }));
  }
  return { resolved, aliases };
}

export function verifyNoPersistedActiveTreeWorkspacesSync(
  ctx: PersistedVerifyContext,
  options?: {
    readonly postMove?: boolean;
    readonly throwOnVeto?: boolean;
    readonly fallbackArchivedRecords?: readonly ArchivedAgentLineageRecord[];
  },
): { readonly allowed: boolean; readonly activeWsId: string | null } {
  if (ctx.host.observePersistedWorkspacesSync === undefined) return { allowed: true, activeWsId: null };
  if (typeof ctx.fs.realpathSync !== "function") {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "realpathSync unavailable for sync commit verification");
  }
  const postMove = options?.postMove === true;
  const hasSyncArchiveReader = typeof ctx.host.observePersistedArchivedAgentsSync === "function";
  const fallbackArch = cloneArchivedRecords(options?.fallbackArchivedRecords ?? ctx.lastArchivedLineage?.records ?? []);

  for (let pass = 0; pass < MAX_STABILIZE_PASSES; pass += 1) {
    const read1 = readDiskPassSync(ctx, hasSyncArchiveReader, fallbackArch);
    const anchor1 = postMove ? buildPostMoveAnchorSync({ fs: ctx.fs, sourcePath: ctx.sourcePath, targetPath: ctx.targetPath }) : null;
    const first = resolveCandidatePathsSync({ ctx, diskRows: read1.wsRows, archRecords: read1.archRecords, postMove, anchor: anchor1 });
    const anchor2 = postMove ? buildPostMoveAnchorSync({ fs: ctx.fs, sourcePath: ctx.sourcePath, targetPath: ctx.targetPath }) : null;
    const second = resolveCandidatePathsSync({ ctx, diskRows: read1.wsRows, archRecords: read1.archRecords, postMove, anchor: anchor2 });
    const read2 = readDiskPassSync(ctx, hasSyncArchiveReader, read1.archRecords);

    const wsStable = sigsStable(read1.wsSig, read2.wsSig) && workspaceRowsEqual(read1.wsRows, read2.wsRows);
    const archStable = sigsStable(read1.archSig, read2.archSig) && archivedRowsEqual(read1.archRecords, read2.archRecords);
    const pathsStable = resolvedMapsEqual(first.resolved, second.resolved) && stringSetsEqual(first.aliases, second.aliases);
    if (!wsStable || !archStable || !pathsStable) continue;

    if (hasSyncArchiveReader) {
      for (const rec of read1.archRecords) {
        if (rec.isArchivedOnDisk === true) retireArchivedRecord(ctx, rec);
      }
    }
    const activeWsId = findActivePersistedTreeWorkspace(
      buildLiveAndSeedArgs({ ctx, diskRows: read1.wsRows, archRecords: read1.archRecords, rootAliases: first.aliases, resolved: first.resolved, postMove }),
    );
    if (activeWsId !== null && options?.throwOnVeto !== false) {
      throw new TryCoreError("ERR_CONCURRENT_HOST_CHANGE", `persisted active tree workspace detected: ${activeWsId}`);
    }
    return { allowed: activeWsId === null, activeWsId };
  }
  throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "sync persisted commit bracket did not stabilize across 3 passes");
}

export function buildVerifyRoots(rt: {
  readonly triesRoot: string;
  readonly codeRoot: string;
  readonly extraCodeRoots?: readonly string[];
  readonly trashRoot?: string;
  readonly archiveRoot?: string;
} | null): readonly string[] {
  return rt ? configuredRootPaths(rt) : [];
}
