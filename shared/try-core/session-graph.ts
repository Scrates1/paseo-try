/**
 * Canonical session graph: raw + best-effort realpath path keys and the full
 * transitive closure  paths <-> projectIds <-> sibling workspaces <-> agents
 * (by workspaceId OR canonical cwd). Shared by catalog, lifecycle and stow.
 */

import { describeActivityBlockers } from "./guards.ts";
import type { MatchedSessions } from "./guards.ts";
import { isAbsolutePosix, isFilesystemRoot, isObservedSameOrSubpath, normalizePosix, observedPathsOverlap } from "./posix-path.ts";
import {
  collectBaseCheckoutPaths,
  findWorktreeSourceEntry,
  isArchivedCarrierWithAbsentWorkspace,
  isMissingPathError,
  worktreeCheckoutOverlapsPath,
} from "./deferred-tree.ts";
import type {
  ArchivedAgentLineageRecord,
  FilesystemPort,
  HostProjectRecord,
  HostSnapshot,
  LiveAgentSummary,
  LiveWorkspaceSummary,
} from "./types.ts";

export {
  HostAdmissionLedger,
  PASEO_TRY_CREATE_SEQ_ENV,
  stripCreateSeqEnv,
  type AdmissionMatchContext,
  type AdmissionOutcome,
} from "./host-admission-ledger.ts";

/** Normalized raw path -> canonical realpath (`null` when unresolvable). */
export type ResolvedPathMap = ReadonlyMap<string, string | null>;

const incompleteResolvedMaps = new WeakSet<ResolvedPathMap>();
const failedNonMissingKeys = new WeakMap<ResolvedPathMap, Set<string>>();

export function isResolvedPathMapComplete(resolved?: ResolvedPathMap): boolean {
  return resolved === undefined || !incompleteResolvedMaps.has(resolved);
}

export function isResolvedPathEntryMissing(resolved: ResolvedPathMap, key: string): boolean {
  const normKey = normalizePosix(key);
  if (!resolved.has(normKey) || resolved.get(normKey) !== null) return false;
  return !(failedNonMissingKeys.get(resolved)?.has(normKey) === true);
}

export function copyResolvedMapMetadata(from: ResolvedPathMap | undefined, to: Map<string, string | null>): void {
  if (from === undefined) return;
  if (incompleteResolvedMaps.has(from)) incompleteResolvedMaps.add(to);
  const failed = failedNonMissingKeys.get(from);
  if (failed !== undefined && failed.size > 0) {
    failedNonMissingKeys.set(to, new Set(failed));
  }
}

export function markResolvedKeyNonMissingFailure(map: Map<string, string | null>, key: string): void {
  incompleteResolvedMaps.add(map);
  let set = failedNonMissingKeys.get(map);
  if (set === undefined) {
    set = new Set<string>();
    failedNonMissingKeys.set(map, set);
  }
  set.add(normalizePosix(key));
}

/** Best-effort realpath of every absolute path (errors map to `null`, non-missing errors tagged). */
export async function resolvePathsBestEffort(
  fs: Pick<FilesystemPort, "realpath">,
  paths: Iterable<string>,
  into: Map<string, string | null> = new Map(),
): Promise<Map<string, string | null>> {
  for (const raw of paths) {
    if (typeof raw !== "string" || !isAbsolutePosix(raw)) continue;
    const key = normalizePosix(raw);
    if (into.has(key)) continue;
    try {
      into.set(key, normalizePosix(await fs.realpath(key)));
    } catch (error) {
      into.set(key, null);
      if (!isMissingPathError(error)) markResolvedKeyNonMissingFailure(into, key);
    }
  }
  return into;
}

/** Every project root, workspace cwd and agent cwd of a snapshot. */
export function snapshotPaths(snapshot: HostSnapshot): string[] {
  return [
    ...snapshot.projects.map((p) => p.rootPath),
    ...snapshot.workspaces.map((w) => w.cwd),
    ...snapshot.agents.map((a) => a.cwd),
  ];
}

export async function resolveSnapshotPaths(
  fs: Pick<FilesystemPort, "realpath">,
  snapshot: HostSnapshot,
  extraPaths: Iterable<string> = [],
): Promise<Map<string, string | null>> {
  return resolvePathsBestEffort(fs, [...snapshotPaths(snapshot), ...extraPaths]);
}

/** `[raw]` or `[raw, real]` keys of one path (empty for non-absolute input). */
export function pathKeys(path: string, resolved?: ResolvedPathMap): string[] {
  if (typeof path !== "string" || !isAbsolutePosix(path)) return [];
  const raw = normalizePosix(path);
  const real = resolved?.get(raw);
  return typeof real === "string" && real !== raw ? [raw, real] : [raw];
}

/** Union of keys of many paths. */
export function anchorKeys(paths: readonly string[], resolved?: ResolvedPathMap): string[] {
  return [...new Set(paths.flatMap((p) => pathKeys(p, resolved)))];
}

/** `true` when any candidate key equals or lives below any anchor key (roots never anchor). */
export function keysWithin(candidate: readonly string[], anchors: readonly string[]): boolean {
  return candidate.some((c) => anchors.some((a) => !isFilesystemRoot(normalizePosix(a)) && isObservedSameOrSubpath(a, c)));
}

function overlapPosix(a: string, b: string): boolean {
  return observedPathsOverlap(a, b);
}

export interface SessionClosure extends MatchedSessions {
  /** Every projectId in the closure (including ids without a project record). */
  readonly projectIds: readonly string[];
  /** Workspaces whose own cwd matched the anchors directly. */
  readonly directWorkspaceIds: readonly string[];
}

export interface SessionClosureOptions {
  /** Use only the raw anchor strings (do not add their realpaths), e.g. for `unlink_alias`. */
  readonly rawAnchors?: boolean;
}

export function collectSessionClosure(
  snapshot: HostSnapshot,
  anchors: readonly string[],
  resolved?: ResolvedPathMap,
  options: SessionClosureOptions = {},
): SessionClosure {
  const anchorSet = options.rawAnchors
    ? [...new Set(anchors.filter((a) => isAbsolutePosix(a)).map((a) => normalizePosix(a)))]
    : anchorKeys(anchors, resolved);
  const workspaceById = new Map(snapshot.workspaces.map((w) => [w.workspaceId, w]));
  const projectIds = new Set<string>();
  const workspaceIds = new Set<string>();
  const agentIds = new Set<string>();
  const directWorkspaceIds: string[] = [];

  for (const project of snapshot.projects) {
    if (keysWithin(pathKeys(project.rootPath, resolved), anchorSet)) projectIds.add(project.projectId);
  }
  for (const ws of snapshot.workspaces) {
    if (keysWithin(pathKeys(ws.cwd, resolved), anchorSet)) {
      workspaceIds.add(ws.workspaceId);
      directWorkspaceIds.push(ws.workspaceId);
    }
  }
  for (const agent of snapshot.agents) {
    if (keysWithin(pathKeys(agent.cwd, resolved), anchorSet)) agentIds.add(agent.agentId);
  }

  let changed = true;
  while (changed) {
    const before = projectIds.size + workspaceIds.size + agentIds.size;
    for (const agent of snapshot.agents) {
      if (agentIds.has(agent.agentId) && agent.workspaceId !== null && workspaceById.has(agent.workspaceId)) {
        workspaceIds.add(agent.workspaceId);
      }
    }
    for (const id of workspaceIds) {
      const ws = workspaceById.get(id);
      if (ws !== undefined) projectIds.add(ws.projectId);
    }
    for (const ws of snapshot.workspaces) {
      if (projectIds.has(ws.projectId)) workspaceIds.add(ws.workspaceId);
    }
    const memberKeys = [
      ...anchorSet,
      ...snapshot.workspaces.filter((w) => workspaceIds.has(w.workspaceId)).flatMap((w) => pathKeys(w.cwd, resolved)),
      ...snapshot.projects.filter((p) => projectIds.has(p.projectId)).flatMap((p) => pathKeys(p.rootPath, resolved)),
    ];
    for (const agent of snapshot.agents) {
      if (agentIds.has(agent.agentId)) continue;
      if (
        (agent.workspaceId !== null && workspaceIds.has(agent.workspaceId)) ||
        keysWithin(pathKeys(agent.cwd, resolved), memberKeys)
      ) {
        agentIds.add(agent.agentId);
      }
    }
    changed = projectIds.size + workspaceIds.size + agentIds.size !== before;
  }

  return {
    projectIds: [...projectIds].sort(),
    projects: snapshot.projects.filter((p) => projectIds.has(p.projectId)),
    workspaces: snapshot.workspaces.filter((w) => workspaceIds.has(w.workspaceId)),
    agents: snapshot.agents.filter((a) => agentIds.has(a.agentId)),
    directWorkspaceIds,
  };
}

/** Workspaces of the closure whose canonical cwd is NOT inside the target keys. */
export function externalWorkspaces(
  closure: SessionClosure,
  targetKeys: readonly string[],
  resolved?: ResolvedPathMap,
): LiveWorkspaceSummary[] {
  return closure.workspaces.filter((w) => !keysWithin(pathKeys(w.cwd, resolved), targetKeys));
}

/** `true` when no closure agent is busy, needs attention or awaits permission. */
export function agentsQuiet(agents: readonly LiveAgentSummary[]): boolean {
  return describeActivityBlockers([], agents).length === 0;
}

export interface ProjectMembers {
  readonly project: HostProjectRecord;
  readonly workspaces: readonly LiveWorkspaceSummary[];
  readonly agents: readonly LiveAgentSummary[];
  readonly paths: readonly string[];
}

export function collectProjectMembers(snapshot: HostSnapshot, resolved?: ResolvedPathMap): ProjectMembers[] {
  const records = new Map<string, HostProjectRecord>();
  for (const project of snapshot.projects) records.set(project.projectId, project);
  for (const ws of snapshot.workspaces) {
    if (!records.has(ws.projectId)) {
      records.set(ws.projectId, { projectId: ws.projectId, rootPath: "", displayName: null, kind: null });
    }
  }
  const out: ProjectMembers[] = [];
  for (const project of records.values()) {
    const workspaces = snapshot.workspaces.filter((w) => w.projectId === project.projectId);
    const workspaceIds = new Set(workspaces.map((w) => w.workspaceId));
    const rawPaths = [project.rootPath, ...workspaces.map((w) => w.cwd)].filter((p) => isAbsolutePosix(p));
    const paths = [...new Set(rawPaths.map((p) => normalizePosix(p)))];
    const memberKeys = anchorKeys(paths, resolved);
    const agents = snapshot.agents.filter(
      (a) =>
        (a.workspaceId !== null && workspaceIds.has(a.workspaceId)) || keysWithin(pathKeys(a.cwd, resolved), memberKeys),
    );
    out.push({ project, workspaces, agents, paths });
  }
  out.sort((a, b) =>
    a.project.projectId < b.project.projectId ? -1 : a.project.projectId > b.project.projectId ? 1 : 0,
  );
  return out;
}

export interface ExtendedSessionClosureInput {
  readonly snapshot: HostSnapshot;
  readonly anchors: readonly string[];
  readonly resolved?: ResolvedPathMap;
  readonly archivedLineage?: readonly ArchivedAgentLineageRecord[];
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
  readonly pluginBootAtMs?: number;
}

export interface ExtendedSessionClosure {
  readonly base: SessionClosure;
  readonly descendantAgents: readonly LiveAgentSummary[];
  readonly descendantWorkspaces: readonly LiveWorkspaceSummary[];
  readonly allAgents: readonly LiveAgentSummary[];
  readonly allWorkspaces: readonly LiveWorkspaceSummary[];
  readonly unresolvedDetachedAgents: readonly LiveAgentSummary[];
  readonly unverifiedEdgeAgentIds: readonly string[];
  readonly disputedChildIds: readonly string[];
  readonly potentialDisputedAgents: readonly LiveAgentSummary[];
  readonly potentialDisputedWorkspaces: readonly LiveWorkspaceSummary[];
  readonly potentialDisputedAgentIds: ReadonlySet<string>;
  readonly potentialDisputedWorkspaceIds: ReadonlySet<string>;
  readonly potentialDisputedPaths: ReadonlySet<string>;
  readonly treeAgentIds: ReadonlySet<string>;
  readonly treeWorkspaceIds: ReadonlySet<string>;
  readonly treePaths: ReadonlySet<string>;
}

function isProvenForeignAgent(params: {
  readonly agentId: string;
  readonly live?: LiveAgentSummary;
  readonly stored?: ArchivedAgentLineageRecord;
  readonly foreignChildIds?: ReadonlySet<string>;
}): boolean {
  return (
    params.live?.hasForeignParent === true ||
    params.stored?.hasForeignParent === true ||
    params.foreignChildIds?.has(params.agentId) === true
  );
}

export function effectiveCreatedAtMs(
  liveCreatedAtMs: number | null | undefined,
  storedCreatedAtMs: number | null | undefined,
): number | null {
  const liveOk = typeof liveCreatedAtMs === "number" && Number.isFinite(liveCreatedAtMs);
  const storedOk = typeof storedCreatedAtMs === "number" && Number.isFinite(storedCreatedAtMs);
  if (liveOk && storedOk) return Math.min(liveCreatedAtMs, storedCreatedAtMs);
  if (liveOk) return liveCreatedAtMs;
  if (storedOk) return storedCreatedAtMs;
  return null;
}

function resolveCandidateParentsForId(params: {
  readonly agentId: string;
  readonly liveById: ReadonlyMap<string, LiveAgentSummary>;
  readonly archivedById: ReadonlyMap<string, ArchivedAgentLineageRecord>;
  readonly input: ExtendedSessionClosureInput;
  readonly includeDisputed?: boolean;
}): string[] {
  const out: string[] = [];
  const live = params.liveById.get(params.agentId);
  const stored = params.archivedById.get(params.agentId);
  if (isProvenForeignAgent({ agentId: params.agentId, live, stored, foreignChildIds: params.input.foreignChildIds })) {
    return [];
  }
  const disputed = params.input.disputedParentsByChild?.get(params.agentId);
  const sources: (string | null | undefined)[] = [
    live?.parentAgentId,
    stored?.parentAgentId,
    params.input.eventParentEdges?.get(params.agentId),
    params.input.hookVerifiedEdges?.get(params.agentId),
    params.input.unverifiedEventEdges?.get(params.agentId),
    params.input.incompletePollEdges?.get(params.agentId),
    params.input.legacyUnprovenEdges?.get(params.agentId),
    ...(params.includeDisputed === true && disputed !== undefined ? disputed : []),
  ];
  for (const id of sources) {
    if (typeof id === "string" && id.length > 0 && !out.includes(id)) out.push(id);
  }
  return out;
}

function collectUnresolvedDetached(params: {
  readonly input: ExtendedSessionClosureInput;
  readonly knownAgentIds: ReadonlySet<string>;
  readonly archivedAncestorIds: ReadonlySet<string>;
  readonly liveById: ReadonlyMap<string, LiveAgentSummary>;
  readonly archivedById: ReadonlyMap<string, ArchivedAgentLineageRecord>;
}): LiveAgentSummary[] {
  const liveWorkspaceIds = new Set(params.input.snapshot.workspaces.map((w) => w.workspaceId));
  const unresolved: LiveAgentSummary[] = [];
  for (const agent of params.input.snapshot.agents) {
    if (params.knownAgentIds.has(agent.agentId)) continue;
    const isActiveOrOpen = agent.status !== "closed" || (agent.workspaceId !== null && liveWorkspaceIds.has(agent.workspaceId));
    if (!isActiveOrOpen) continue;
    const stored = params.archivedById.get(agent.agentId);
    if (isProvenForeignAgent({ agentId: agent.agentId, live: agent, stored, foreignChildIds: params.input.foreignChildIds })) {
      continue;
    }
    const unresolvedLocal = agent.hasUnresolvedLocalParent === true || stored?.hasUnresolvedLocalParent === true;
    const parents = resolveCandidateParentsForId({
      agentId: agent.agentId,
      liveById: params.liveById,
      archivedById: params.archivedById,
      input: params.input,
      includeDisputed: true,
    });
    const hasMissingParent = parents.some((p) => !params.liveById.has(p) && !params.archivedById.has(p));
    const createdAt = effectiveCreatedAtMs(agent.createdAtMs, stored?.createdAtMs);
    const preBoot = params.input.pluginBootAtMs !== undefined && (createdAt === null || createdAt <= params.input.pluginBootAtMs);
    const preBootDetachRisk = preBoot && params.archivedAncestorIds.size > 0 && parents.length === 0;
    if (unresolvedLocal || hasMissingParent || preBootDetachRisk) unresolved.push(agent);
  }
  return unresolved;
}

interface ClosureExpansionState {
  readonly input: ExtendedSessionClosureInput;
  readonly treeBase: SessionClosure;
  readonly baseCheckoutPaths: readonly string[];
  readonly archived: readonly ArchivedAgentLineageRecord[];
  readonly liveById: ReadonlyMap<string, LiveAgentSummary>;
  readonly archivedById: ReadonlyMap<string, ArchivedAgentLineageRecord>;
  readonly liveWorkspacesById: ReadonlyMap<string, LiveWorkspaceSummary>;
  readonly baseWorkspaceIds: ReadonlySet<string>;
  readonly includeDisputed: boolean;
  readonly agentIds: Set<string>;
  readonly workspaceIds: Set<string>;
  readonly archivedAncestorIds: Set<string>;
}

function seedArchivedAncestors(
  archived: readonly ArchivedAgentLineageRecord[],
  workspaceIds: ReadonlySet<string>,
  baseMemberKeys: readonly string[],
  params: { readonly resolved?: ResolvedPathMap; readonly foreignChildIds?: ReadonlySet<string> },
): Set<string> {
  const archivedAncestorIds = new Set<string>();
  for (const rec of archived) {
    if (rec.hasForeignParent === true || params.foreignChildIds?.has(rec.agentId)) continue;
    const inBaseWs = rec.workspaceId !== null && workspaceIds.has(rec.workspaceId);
    if (inBaseWs || keysWithin(pathKeys(rec.cwd, params.resolved), baseMemberKeys)) {
      archivedAncestorIds.add(rec.agentId);
    }
  }
  return archivedAncestorIds;
}

function expandLineageEdges(state: ClosureExpansionState, edges: ReadonlyMap<string, string> | undefined): void {
  if (edges === undefined) return;
  for (const [childId, parentId] of edges.entries()) {
    if (state.agentIds.has(childId) || state.archivedAncestorIds.has(childId)) continue;
    if (
      isProvenForeignAgent({
        agentId: childId,
        live: state.liveById.get(childId),
        stored: state.archivedById.get(childId),
        foreignChildIds: state.input.foreignChildIds,
      })
    ) {
      continue;
    }
    if (!state.agentIds.has(parentId) && !state.archivedAncestorIds.has(parentId)) continue;
    if (state.liveById.has(childId)) state.agentIds.add(childId);
    else state.archivedAncestorIds.add(childId);
  }
}

function expandDisputedEdges(state: ClosureExpansionState): void {
  if (!state.includeDisputed || !state.input.disputedParentsByChild) return;
  for (const [childId, parents] of state.input.disputedParentsByChild.entries()) {
    if (state.agentIds.has(childId) || state.archivedAncestorIds.has(childId)) continue;
    if (
      isProvenForeignAgent({
        agentId: childId,
        live: state.liveById.get(childId),
        stored: state.archivedById.get(childId),
        foreignChildIds: state.input.foreignChildIds,
      })
    ) {
      continue;
    }
    if (!parents.some((p) => state.agentIds.has(p) || state.archivedAncestorIds.has(p))) continue;
    if (state.liveById.has(childId)) state.agentIds.add(childId);
    else state.archivedAncestorIds.add(childId);
  }
}

function expandArchivedAndLiveAgents(state: ClosureExpansionState): void {
  for (const rec of state.archived) {
    if (state.archivedAncestorIds.has(rec.agentId)) continue;
    if (isProvenForeignAgent({ agentId: rec.agentId, live: state.liveById.get(rec.agentId), stored: rec, foreignChildIds: state.input.foreignChildIds })) {
      continue;
    }
    const parents = resolveCandidateParentsForId({
      agentId: rec.agentId,
      liveById: state.liveById,
      archivedById: state.archivedById,
      input: state.input,
      includeDisputed: state.includeDisputed,
    });
    const parentMatched = parents.some((p) => state.agentIds.has(p) || state.archivedAncestorIds.has(p));
    const wsMatched = rec.workspaceId !== null && state.workspaceIds.has(rec.workspaceId);
    if (parentMatched || wsMatched) state.archivedAncestorIds.add(rec.agentId);
  }
  expandLineageEdges(state, state.input.eventParentEdges);
  expandLineageEdges(state, state.input.hookVerifiedEdges);
  expandLineageEdges(state, state.input.unverifiedEventEdges);
  expandLineageEdges(state, state.input.incompletePollEdges);
  expandLineageEdges(state, state.input.legacyUnprovenEdges);
  expandDisputedEdges(state);

  const absentCarriedWsIds = new Set<string>();
  for (const ag of state.input.snapshot.agents) {
    if (state.agentIds.has(ag.agentId) && ag.workspaceId !== null && !state.liveWorkspacesById.has(ag.workspaceId)) {
      absentCarriedWsIds.add(ag.workspaceId);
    }
  }
  for (const agent of state.input.snapshot.agents) {
    if (state.agentIds.has(agent.agentId)) continue;
    if (isProvenForeignAgent({ agentId: agent.agentId, live: agent, stored: state.archivedById.get(agent.agentId), foreignChildIds: state.input.foreignChildIds })) {
      continue;
    }
    const parents = resolveCandidateParentsForId({
      agentId: agent.agentId,
      liveById: state.liveById,
      archivedById: state.archivedById,
      input: state.input,
      includeDisputed: state.includeDisputed,
    });
    const fromParent = parents.some((p) => state.agentIds.has(p) || state.archivedAncestorIds.has(p));
    const fromWs =
      agent.workspaceId !== null &&
      (state.workspaceIds.has(agent.workspaceId) || absentCarriedWsIds.has(agent.workspaceId));
    if (fromParent || fromWs) state.agentIds.add(agent.agentId);
  }
  for (const rec of state.archived) {
    if (state.archivedAncestorIds.has(rec.agentId)) continue;
    if (rec.workspaceId !== null && absentCarriedWsIds.has(rec.workspaceId)) {
      if (!isProvenForeignAgent({ agentId: rec.agentId, live: state.liveById.get(rec.agentId), stored: rec, foreignChildIds: state.input.foreignChildIds })) {
        state.archivedAncestorIds.add(rec.agentId);
      }
    }
  }
}

function worktreeMatchesState(params: {
  readonly srcCheckout: string;
  readonly state: ClosureExpansionState;
  readonly eligibleArchived: readonly { readonly rec: ArchivedAgentLineageRecord; readonly canBridgeCheckout: boolean }[];
}): boolean {
  const { srcCheckout, state, eligibleArchived } = params;
  const resolved = state.input.resolved;
  if (state.baseCheckoutPaths.some((bp) => worktreeCheckoutOverlapsPath(srcCheckout, bp, resolved))) return true;
  for (const w of state.input.snapshot.workspaces) {
    if (state.workspaceIds.has(w.workspaceId) && worktreeCheckoutOverlapsPath(srcCheckout, w.cwd, resolved)) return true;
  }
  for (const ag of state.input.snapshot.agents) {
    if (state.agentIds.has(ag.agentId) && worktreeCheckoutOverlapsPath(srcCheckout, ag.cwd, resolved)) return true;
  }
  for (const item of eligibleArchived) {
    if (!item.canBridgeCheckout) continue;
    if (resolved !== undefined) {
      const ns = normalizePosix(srcCheckout);
      const nc = normalizePosix(item.rec.cwd);
      const rs = resolved.get(ns);
      const rc = resolved.get(nc);
      if (typeof rs === "string" && typeof rc === "string" && overlapPosix(rs, rc)) return true;
    } else if (worktreeCheckoutOverlapsPath(srcCheckout, item.rec.cwd, undefined)) {
      return true;
    }
  }
  return false;
}

function collectEligibleArchivedBridges(
  state: ClosureExpansionState,
  liveSnapshotAgentIds: ReadonlySet<string>,
): { readonly rec: ArchivedAgentLineageRecord; readonly canBridgeWs: boolean; readonly canBridgeCheckout: boolean }[] {
  const out: { readonly rec: ArchivedAgentLineageRecord; readonly canBridgeWs: boolean; readonly canBridgeCheckout: boolean }[] = [];
  for (const recId of state.archivedAncestorIds) {
    const disqualified =
      liveSnapshotAgentIds.has(recId) ||
      state.input.reopenedLiveAgentIds?.has(recId) === true ||
      state.input.knownLiveAgentIds?.has(recId) === true;
    if (disqualified) continue;
    const rec = state.archivedById.get(recId);
    if (rec === undefined) continue;
    const bridge = isArchivedCarrierWithAbsentWorkspace(rec, state.input.snapshot.workspaces, state.input.resolved);
    out.push({ rec, canBridgeWs: bridge.canBridgeWorkspaceId, canBridgeCheckout: bridge.canBridgeCheckoutPath });
  }
  return out;
}

function expandAgentsInExtraWorkspaces(state: ClosureExpansionState): void {
  const { snapshot, resolved } = state.input;
  const extraWsKeys = anchorKeys(
    snapshot.workspaces
      .filter((w) => state.workspaceIds.has(w.workspaceId) && !state.baseWorkspaceIds.has(w.workspaceId))
      .map((w) => w.cwd),
    resolved,
  );
  if (extraWsKeys.length === 0) return;
  for (const agent of snapshot.agents) {
    if (state.agentIds.has(agent.agentId)) continue;
    if (isProvenForeignAgent({ agentId: agent.agentId, live: agent, stored: state.archivedById.get(agent.agentId), foreignChildIds: state.input.foreignChildIds })) {
      continue;
    }
    if (keysWithin(pathKeys(agent.cwd, resolved), extraWsKeys)) state.agentIds.add(agent.agentId);
  }
}

function expandChildWorkspaces(state: ClosureExpansionState): void {
  const { snapshot, resolved } = state.input;
  const liveSnapshotAgentIds = new Set(snapshot.agents.map((a) => a.agentId));
  for (const agent of snapshot.agents) {
    if (state.agentIds.has(agent.agentId) && agent.workspaceId !== null && state.liveWorkspacesById.has(agent.workspaceId)) {
      state.workspaceIds.add(agent.workspaceId);
    }
  }
  const eligibleArchived = collectEligibleArchivedBridges(state, liveSnapshotAgentIds);
  for (const ws of snapshot.workspaces) {
    if (state.workspaceIds.has(ws.workspaceId)) continue;
    const parentId = ws.parentWorkspaceId ?? null;
    if (
      parentId !== null &&
      (state.workspaceIds.has(parentId) ||
        eligibleArchived.some((e) => e.canBridgeWs && e.rec.workspaceId === parentId) ||
        snapshot.agents.some((ag) => state.agentIds.has(ag.agentId) && ag.workspaceId === parentId))
    ) {
      state.workspaceIds.add(ws.workspaceId);
      continue;
    }
    const wtEntry = findWorktreeSourceEntry({
      ...(state.input.worktreeSourceByPath !== undefined ? { worktreeSourceByPath: state.input.worktreeSourceByPath } : {}),
      rawWsCwd: ws.cwd,
      ...(resolved !== undefined ? { resolved } : {}),
      ...(state.input.worktreeWriteSeqByKey !== undefined ? { writeSeqByKey: state.input.worktreeWriteSeqByKey } : {}),
    });
    if (wtEntry !== null && worktreeMatchesState({ srcCheckout: wtEntry.sourceCheckout, state, eligibleArchived })) {
      state.workspaceIds.add(ws.workspaceId);
    }
  }
  expandAgentsInExtraWorkspaces(state);
}

function runExpansionFixpoint(state: ClosureExpansionState): void {
  let changed = true;
  while (changed) {
    const before = state.agentIds.size + state.workspaceIds.size + state.archivedAncestorIds.size;
    expandArchivedAndLiveAgents(state);
    expandChildWorkspaces(state);
    changed = state.agentIds.size + state.workspaceIds.size + state.archivedAncestorIds.size !== before;
  }
}

function collectUnverifiedTreeEdges(params: {
  readonly unverifiedEventEdges?: ReadonlyMap<string, string>;
  readonly agentIds: ReadonlySet<string>;
  readonly archivedAncestorIds: ReadonlySet<string>;
  readonly liveById: ReadonlyMap<string, LiveAgentSummary>;
  readonly archivedById: ReadonlyMap<string, ArchivedAgentLineageRecord>;
  readonly foreignChildIds?: ReadonlySet<string>;
}): string[] {
  if (params.unverifiedEventEdges === undefined) return [];
  const blocked: string[] = [];
  for (const [childId, parentId] of params.unverifiedEventEdges.entries()) {
    if (
      isProvenForeignAgent({
        agentId: childId,
        live: params.liveById.get(childId),
        stored: params.archivedById.get(childId),
        foreignChildIds: params.foreignChildIds,
      })
    ) {
      continue;
    }
    if (
      params.agentIds.has(parentId) ||
      params.archivedAncestorIds.has(parentId) ||
      params.agentIds.has(childId)
    ) {
      blocked.push(childId);
    }
  }
  return blocked;
}

function collectDisputedTreeChildren(params: {
  readonly disputedParentsByChild?: ReadonlyMap<string, readonly string[]>;
  readonly agentIds: ReadonlySet<string>;
  readonly archivedAncestorIds: ReadonlySet<string>;
  readonly foreignChildIds?: ReadonlySet<string>;
}): string[] {
  if (params.disputedParentsByChild === undefined) return [];
  const out: string[] = [];
  for (const [childId, parents] of params.disputedParentsByChild.entries()) {
    if (params.foreignChildIds?.has(childId)) continue;
    if (
      params.agentIds.has(childId) ||
      params.archivedAncestorIds.has(childId) ||
      parents.some((p) => params.agentIds.has(p) || params.archivedAncestorIds.has(p))
    ) {
      out.push(childId);
    }
  }
  return out;
}

function collectTreeMembershipSets(params: {
  readonly anchors: readonly string[];
  readonly base: SessionClosure;
  readonly allAgents: readonly LiveAgentSummary[];
  readonly allWorkspaces: readonly LiveWorkspaceSummary[];
  readonly state: ClosureExpansionState;
}): {
  readonly treeAgentIds: ReadonlySet<string>;
  readonly treeWorkspaceIds: ReadonlySet<string>;
  readonly treePaths: ReadonlySet<string>;
} {
  const treeAgentIds = new Set<string>([...params.state.agentIds, ...params.state.archivedAncestorIds]);
  const treeWorkspaceIds = new Set<string>(params.allWorkspaces.map((w) => w.workspaceId));
  const treePaths = new Set<string>();
  const addPath = (raw: string | null | undefined): void => {
    if (typeof raw === "string" && isAbsolutePosix(raw)) treePaths.add(normalizePosix(raw));
  };
  for (const anchor of params.anchors) addPath(anchor);
  for (const project of params.base.projects) addPath(project.rootPath);
  for (const ws of params.allWorkspaces) addPath(ws.cwd);
  for (const agent of params.allAgents) addPath(agent.cwd);
  return { treeAgentIds, treeWorkspaceIds, treePaths };
}

export function collectExtendedSessionClosure(input: ExtendedSessionClosureInput): ExtendedSessionClosure {
  const archived = input.archivedLineage ?? [];
  const archivedById = new Map(archived.map((r) => [r.agentId, r]));
  const liveById = new Map(input.snapshot.agents.map((a) => [a.agentId, a]));
  const nonForeignAgents = input.snapshot.agents.filter(
    (a) => !isProvenForeignAgent({ agentId: a.agentId, live: a, stored: archivedById.get(a.agentId), foreignChildIds: input.foreignChildIds }),
  );
  const nonForeignSnapshot: HostSnapshot = { ...input.snapshot, agents: nonForeignAgents };
  const treeBase = collectSessionClosure(nonForeignSnapshot, input.anchors, input.resolved);

  const anchorSet = anchorKeys(input.anchors, input.resolved);
  const directOccupantAgents = input.snapshot.agents.filter(
    (a) => !treeBase.agents.some((b) => b.agentId === a.agentId) && keysWithin(pathKeys(a.cwd, input.resolved), anchorSet),
  );
  const baseWithDirect: SessionClosure =
    directOccupantAgents.length > 0
      ? { ...treeBase, agents: [...treeBase.agents, ...directOccupantAgents] }
      : treeBase;

  const baseAgentIds = new Set(treeBase.agents.map((a) => a.agentId));
  const baseWorkspaceIds = new Set(treeBase.workspaces.map((w) => w.workspaceId));
  const baseCheckoutPaths = collectBaseCheckoutPaths(input.anchors, treeBase);
  const baseMemberKeys = anchorKeys(baseCheckoutPaths, input.resolved);
  const liveWorkspacesById = new Map(input.snapshot.workspaces.map((w) => [w.workspaceId, w]));

  const state: ClosureExpansionState = {
    input,
    treeBase,
    baseCheckoutPaths,
    archived,
    liveById,
    archivedById,
    liveWorkspacesById,
    baseWorkspaceIds,
    includeDisputed: false,
    agentIds: new Set(baseAgentIds),
    workspaceIds: new Set(baseWorkspaceIds),
    archivedAncestorIds: seedArchivedAncestors(archived, baseWorkspaceIds, baseMemberKeys, {
      ...(input.resolved !== undefined ? { resolved: input.resolved } : {}),
      ...(input.foreignChildIds !== undefined ? { foreignChildIds: input.foreignChildIds } : {}),
    }),
  };
  runExpansionFixpoint(state);

  const disputedState: ClosureExpansionState = {
    ...state,
    includeDisputed: true,
    agentIds: new Set(state.agentIds),
    workspaceIds: new Set(state.workspaceIds),
    archivedAncestorIds: new Set(state.archivedAncestorIds),
  };
  runExpansionFixpoint(disputedState);

  const directOccupantIds = new Set(directOccupantAgents.map((a) => a.agentId));
  const allAgents = input.snapshot.agents.filter((a) => state.agentIds.has(a.agentId) || directOccupantIds.has(a.agentId));
  const allWorkspaces = input.snapshot.workspaces.filter((w) => state.workspaceIds.has(w.workspaceId));
  const potentialDisputedAgents = input.snapshot.agents.filter(
    (a) => disputedState.agentIds.has(a.agentId) && !state.agentIds.has(a.agentId),
  );
  const potentialDisputedWorkspaces = input.snapshot.workspaces.filter(
    (w) => disputedState.workspaceIds.has(w.workspaceId) && !state.workspaceIds.has(w.workspaceId),
  );
  const tree = collectTreeMembershipSets({ anchors: input.anchors, base: baseWithDirect, allAgents, allWorkspaces, state });
  const disputedTree = collectTreeMembershipSets({
    anchors: input.anchors,
    base: baseWithDirect,
    allAgents: input.snapshot.agents.filter((a) => disputedState.agentIds.has(a.agentId) || directOccupantIds.has(a.agentId)),
    allWorkspaces: input.snapshot.workspaces.filter((w) => disputedState.workspaceIds.has(w.workspaceId)),
    state: disputedState,
  });

  return {
    base: baseWithDirect,
    descendantAgents: allAgents.filter((a) => !baseAgentIds.has(a.agentId) && !directOccupantIds.has(a.agentId)),
    descendantWorkspaces: allWorkspaces.filter((w) => !baseWorkspaceIds.has(w.workspaceId)),
    allAgents,
    allWorkspaces,
    unresolvedDetachedAgents: collectUnresolvedDetached({
      input,
      knownAgentIds: disputedState.agentIds,
      archivedAncestorIds: disputedState.archivedAncestorIds,
      liveById,
      archivedById,
    }),
    unverifiedEdgeAgentIds: collectUnverifiedTreeEdges({
      unverifiedEventEdges: input.unverifiedEventEdges,
      agentIds: disputedState.agentIds,
      archivedAncestorIds: disputedState.archivedAncestorIds,
      liveById,
      archivedById,
      foreignChildIds: input.foreignChildIds,
    }),
    disputedChildIds: collectDisputedTreeChildren({
      disputedParentsByChild: input.disputedParentsByChild,
      agentIds: disputedState.agentIds,
      archivedAncestorIds: disputedState.archivedAncestorIds,
      foreignChildIds: input.foreignChildIds,
    }),
    potentialDisputedAgents,
    potentialDisputedWorkspaces,
    potentialDisputedAgentIds: disputedTree.treeAgentIds,
    potentialDisputedWorkspaceIds: disputedTree.treeWorkspaceIds,
    potentialDisputedPaths: disputedTree.treePaths,
    treeAgentIds: tree.treeAgentIds,
    treeWorkspaceIds: tree.treeWorkspaceIds,
    treePaths: tree.treePaths,
  };
}
