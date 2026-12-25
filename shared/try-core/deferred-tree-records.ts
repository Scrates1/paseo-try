/**
 * Pure zero-dependency Stage-1 & Stage-2 symbolic HookTreeRecord emission
 * for deferred auto-graduate forward-vs-replay equivalence.
 */

import { normalizeObservedPath, normalizePosix } from "./posix-path.ts";
import type {
  ArchivedAgentLineageRecord,
  HookTreeRecord,
  HostSnapshot,
  LiveAgentSummary,
  LiveWorkspaceSummary,
} from "./types.ts";

function norm(raw: string): string {
  return normalizePosix(raw);
}

function normOpt(raw: string | null | undefined): string | null {
  return normalizeObservedPath(raw);
}

export interface BuildClosureRecordsParams {
  readonly sourcePath: string;
  readonly snapshot: HostSnapshot;
  readonly archivedLineage?: readonly ArchivedAgentLineageRecord[];
  readonly foreignChildIds: ReadonlySet<string>;
  readonly reopenedLiveAgentIds?: ReadonlySet<string>;
  readonly knownLiveAgentIds?: ReadonlySet<string>;
  readonly worktreeSourceByPath?: ReadonlyMap<string, string>;
  readonly verifiedEdges: ReadonlyMap<string, string>;
  readonly hookVerifiedEdges?: ReadonlyMap<string, string>;
  readonly unverifiedEdges?: ReadonlyMap<string, string>;
  readonly incompletePollEdges?: ReadonlyMap<string, string>;
  readonly legacyUnprovenEdges?: ReadonlyMap<string, string>;
  readonly disputedParentsByChild?: ReadonlyMap<string, readonly string[]>;
  readonly effectiveParentsOf: (childId: string) => readonly string[];
}

function isForeignRow(
  agentId: string,
  hasForeignParent: boolean | undefined,
  foreignChildIds: ReadonlySet<string>,
): boolean {
  return hasForeignParent === true || foreignChildIds.has(agentId);
}

function collectCandidateParentsForRecord(params: {
  readonly agentId: string;
  readonly liveParent?: string | null;
  readonly storedParent?: string | null;
  readonly ctx: BuildClosureRecordsParams;
}): string[] {
  const parents = new Set<string>();
  const add = (p: string | null | undefined): void => {
    if (typeof p === "string" && p.length > 0) parents.add(p);
  };
  add(params.liveParent);
  add(params.storedParent);
  for (const p of params.ctx.effectiveParentsOf(params.agentId)) add(p);
  return [...parents];
}

function emitStage1Records(params: {
  readonly ctx: BuildClosureRecordsParams;
  readonly nonForeignAgents: readonly LiveAgentSummary[];
  readonly out: HookTreeRecord[];
}): void {
  const { ctx, nonForeignAgents, out } = params;
  const src = norm(ctx.sourcePath);
  const { workspaces, projects } = ctx.snapshot;
  const projById = new Map(projects.map((p) => [p.projectId, p]));

  for (const w of workspaces) {
    const wcwd = normOpt(w.cwd);
    if (wcwd !== null) {
      out.push({
        requiredPathWithin: { rawCandidatePath: wcwd, candidateWorkspaceId: w.workspaceId, anchorKind: "source", rawAnchorPath: src },
        originBasePaths: [src],
        addBaseWorkspaceIds: [w.workspaceId],
      });
    }
    if (w.projectId) {
      const p = projById.get(w.projectId);
      const pRoot = normOpt(p?.rootPath);
      out.push({
        requiredWorkspaceProject: { workspaceId: w.workspaceId, projectId: w.projectId },
        originBaseWorkspaceIds: [w.workspaceId],
        addBaseWorkspaceIds: [w.workspaceId],
        addProjectIds: [w.projectId],
        ...(pRoot !== null ? { addBasePaths: [pRoot] } : {}),
      });
      out.push({
        requiredWorkspaceProject: { workspaceId: w.workspaceId, projectId: w.projectId },
        originProjectIds: [w.projectId],
        addBaseWorkspaceIds: [w.workspaceId],
      });
    }
  }
  for (const p of projects) {
    const pRoot = normOpt(p.rootPath);
    if (pRoot !== null) {
      out.push({
        requiredPathWithin: { rawCandidatePath: pRoot, anchorKind: "source", rawAnchorPath: src },
        originBasePaths: [src],
        addProjectIds: [p.projectId],
        addBasePaths: [pRoot],
      });
    }
  }
  for (const ag of nonForeignAgents) {
    emitStage1BaseAgentRecords({ ag, src, workspaces, projects, out });
  }
}

function emitStage1BaseAgentRecords(params: {
  readonly ag: LiveAgentSummary;
  readonly src: string;
  readonly workspaces: readonly LiveWorkspaceSummary[];
  readonly projects: HostSnapshot["projects"];
  readonly out: HookTreeRecord[];
}): void {
  const { ag, src, workspaces, projects, out } = params;
  const acwd = normOpt(ag.cwd);
  if (acwd === null) return;
  const loc = { agentId: ag.agentId, expectedCwds: [acwd] };
  out.push({
    contributorAgentId: ag.agentId,
    requiredPathWithin: { rawCandidatePath: acwd, anchorKind: "source", rawAnchorPath: src },
    requiredAgentLocation: loc,
    originBasePaths: [src],
    addBaseAgentIds: [ag.agentId],
    addPaths: [acwd],
  });
  if (ag.workspaceId !== null) {
    out.push({
      contributorAgentId: ag.agentId,
      requiredAgentLocation: { agentId: ag.agentId, expectedWorkspaceId: ag.workspaceId, expectedCwds: [acwd] },
      originBaseWorkspaceIds: [ag.workspaceId],
      addBaseAgentIds: [ag.agentId],
      addPaths: [acwd],
    });
    out.push({
      contributorAgentId: ag.agentId,
      requiredAgentLocation: { agentId: ag.agentId, expectedWorkspaceId: ag.workspaceId },
      originBaseAgentIds: [ag.agentId],
      addBaseWorkspaceIds: [ag.workspaceId],
    });
  }
  for (const w1 of workspaces) {
    out.push({
      contributorAgentId: ag.agentId,
      requiredPathWithin: { rawCandidatePath: acwd, anchorKind: "workspace", anchorWorkspaceId: w1.workspaceId },
      requiredAgentLocation: loc,
      originBaseWorkspaceIds: [w1.workspaceId],
      addBaseAgentIds: [ag.agentId],
      addPaths: [acwd],
    });
  }
  for (const p of projects) {
    const pRoot = normOpt(p.rootPath);
    if (pRoot === null) continue;
    out.push({
      contributorAgentId: ag.agentId,
      requiredPathWithin: { rawCandidatePath: acwd, anchorKind: "project", rawAnchorPath: pRoot },
      requiredAgentLocation: loc,
      originProjectIds: [p.projectId],
      addBaseAgentIds: [ag.agentId],
      addPaths: [acwd],
    });
  }
}

function emitStage2ChildWsRecords(params: {
  readonly ctx: BuildClosureRecordsParams;
  readonly nonForeignAgents: readonly LiveAgentSummary[];
  readonly nonForeignArchived: readonly ArchivedAgentLineageRecord[];
  readonly out: HookTreeRecord[];
}): void {
  const { ctx, nonForeignAgents, nonForeignArchived, out } = params;
  const src = norm(ctx.sourcePath);
  const hasWt = (ctx.worktreeSourceByPath?.size ?? 0) > 0;
  for (const ws of ctx.snapshot.workspaces) {
    const wcwd = normOpt(ws.cwd);
    if (ws.parentWorkspaceId != null) {
      out.push({ originWorkspaceIds: [ws.parentWorkspaceId], addWorkspaceIds: [ws.workspaceId] });
      for (const ag of nonForeignAgents) {
        if (ag.workspaceId !== ws.parentWorkspaceId) continue;
        const acwd = normOpt(ag.cwd);
        out.push({
          contributorAgentId: ag.agentId,
          requiredAgentLocation: { agentId: ag.agentId, expectedWorkspaceId: ws.parentWorkspaceId },
          requiredAbsentWorkspace: { workspaceId: ws.parentWorkspaceId },
          originAgentIds: [ag.agentId],
          addWorkspaceIds: [ws.workspaceId],
        });
        out.push({
          contributorAgentId: ag.agentId,
          requiredAgentLocation: {
            agentId: ag.agentId,
            expectedWorkspaceId: ws.parentWorkspaceId,
            ...(acwd !== null ? { expectedCwds: [acwd] } : {}),
          },
          requiredAbsentWorkspace: { workspaceId: ws.parentWorkspaceId },
          originArchivedAgentIds: [ag.agentId],
          addWorkspaceIds: [ws.workspaceId],
        });
      }
      for (const stored of nonForeignArchived) {
        if (stored.workspaceId !== ws.parentWorkspaceId) continue;
        out.push({
          contributorAgentId: stored.agentId,
          requiredAbsentWorkspace: { workspaceId: ws.parentWorkspaceId },
          originArchivedAgentIds: [stored.agentId],
          addWorkspaceIds: [ws.workspaceId],
        });
      }
    }
    if (hasWt && wcwd !== null) {
      emitStage2WorktreeWsRecords({ ws, wcwd, src, workspaces: ctx.snapshot.workspaces, nonForeignAgents, nonForeignArchived, out });
    }
  }
}

function emitStage2WorktreeWsRecords(params: {
  readonly ws: LiveWorkspaceSummary;
  readonly wcwd: string;
  readonly src: string;
  readonly workspaces: readonly LiveWorkspaceSummary[];
  readonly nonForeignAgents: readonly LiveAgentSummary[];
  readonly nonForeignArchived: readonly ArchivedAgentLineageRecord[];
  readonly out: HookTreeRecord[];
}): void {
  const { ws, wcwd, src, workspaces, nonForeignAgents, nonForeignArchived, out } = params;
  const reqWtBase = { rawTargetPath: wcwd, targetWorkspaceId: ws.workspaceId };
  out.push({
    requiredWorktreeSource: { ...reqWtBase, sourceOverlapKind: "base_paths" },
    originBasePaths: [src],
    addWorkspaceIds: [ws.workspaceId],
  });
  for (const w of workspaces) {
    if (w.workspaceId === ws.workspaceId) continue;
    out.push({
      requiredWorktreeSource: { ...reqWtBase, sourceOverlapKind: "workspace", carrierWorkspaceId: w.workspaceId },
      originWorkspaceIds: [w.workspaceId],
      addWorkspaceIds: [ws.workspaceId],
    });
  }
  for (const ag of nonForeignAgents) {
    const acwd = normOpt(ag.cwd);
    if (acwd === null) continue;
    out.push({
      contributorAgentId: ag.agentId,
      requiredWorktreeSource: { ...reqWtBase, sourceOverlapKind: "live_agent", rawCarrierCwd: acwd },
      requiredAgentLocation: { agentId: ag.agentId, expectedCwds: [acwd] },
      originAgentIds: [ag.agentId],
      addWorkspaceIds: [ws.workspaceId],
    });
    out.push({
      contributorAgentId: ag.agentId,
      requiredWorktreeSource: { ...reqWtBase, sourceOverlapKind: "archived_agent" },
      requiredAgentLocation: {
        agentId: ag.agentId,
        expectedCwds: [acwd],
        ...(ag.workspaceId !== null ? { expectedWorkspaceId: ag.workspaceId } : {}),
      },
      requiredAbsentWorkspace: {
        ...(ag.workspaceId !== null ? { workspaceId: ag.workspaceId } : {}),
        rawCheckoutCwd: acwd,
      },
      originArchivedAgentIds: [ag.agentId],
      addWorkspaceIds: [ws.workspaceId],
    });
  }
  for (const stored of nonForeignArchived) {
    const scwd = normOpt(stored.cwd);
    if (scwd === null) continue;
    out.push({
      contributorAgentId: stored.agentId,
      requiredWorktreeSource: { ...reqWtBase, sourceOverlapKind: "archived_agent" },
      requiredAbsentWorkspace: {
        ...(stored.workspaceId !== null ? { workspaceId: stored.workspaceId } : {}),
        rawCheckoutCwd: scwd,
      },
      originArchivedAgentIds: [stored.agentId],
      addWorkspaceIds: [ws.workspaceId],
    });
  }
}

function emitStage2AbsentWsColoc(params: {
  readonly ctx: BuildClosureRecordsParams;
  readonly nonForeignAgents: readonly LiveAgentSummary[];
  readonly nonForeignArchived: readonly ArchivedAgentLineageRecord[];
  readonly isDisqualifiedArchived: (id: string) => boolean;
  readonly out: HookTreeRecord[];
}): void {
  const { ctx, nonForeignAgents, nonForeignArchived, isDisqualifiedArchived, out } = params;
  const allSnapWsIds = new Set(ctx.snapshot.workspaces.map((w) => w.workspaceId));
  for (const ag of nonForeignAgents) {
    if (ag.workspaceId === null || allSnapWsIds.has(ag.workspaceId)) continue;
    const acwd = normOpt(ag.cwd);
    if (acwd === null) continue;
    const agLoc = { agentId: ag.agentId, expectedWorkspaceId: ag.workspaceId, expectedCwds: [acwd] };
    for (const other of nonForeignAgents) {
      if (other.agentId === ag.agentId || other.workspaceId !== ag.workspaceId) continue;
      const ocwd = normOpt(other.cwd);
      if (ocwd === null) continue;
      const locs = [agLoc, { agentId: other.agentId, expectedWorkspaceId: ag.workspaceId, expectedCwds: [ocwd] }];
      out.push({
        contributorAgentId: other.agentId,
        requiredAgentLocations: locs,
        requiredAbsentWorkspace: { workspaceId: ag.workspaceId },
        originAgentIds: [ag.agentId],
        addAgentIds: [other.agentId],
        addPaths: [ocwd],
      });
      out.push({
        contributorAgentId: other.agentId,
        requiredAgentLocations: locs,
        requiredAbsentWorkspace: { workspaceId: ag.workspaceId },
        originAgentIds: [ag.agentId],
        addArchivedAgentIds: [other.agentId],
      });
    }
    for (const stored of nonForeignArchived) {
      if (isDisqualifiedArchived(stored.agentId) || stored.workspaceId !== ag.workspaceId) continue;
      const scwd = normOpt(stored.cwd);
      if (scwd === null) continue;
      out.push({
        contributorAgentId: stored.agentId,
        requiredAgentLocations: [agLoc, { agentId: stored.agentId, expectedWorkspaceId: ag.workspaceId, expectedCwds: [scwd] }],
        requiredAbsentWorkspace: { workspaceId: ag.workspaceId },
        originAgentIds: [ag.agentId],
        addArchivedAgentIds: [stored.agentId],
      });
    }
  }
}

function emitStage2ArchivedRowForEntity(params: {
  readonly agentId: string;
  readonly cwd: string | null;
  readonly workspaceId: string | null;
  readonly fromLive: boolean;
  readonly parents: readonly string[];
  readonly src: string;
  readonly workspaces: readonly LiveWorkspaceSummary[];
  readonly projects: HostSnapshot["projects"];
  readonly out: HookTreeRecord[];
}): void {
  const { agentId, cwd, workspaceId, fromLive, parents, src, workspaces, projects, out } = params;
  const cwdLoc = fromLive && cwd !== null ? { requiredAgentLocation: { agentId, expectedCwds: [cwd] } } : {};
  const wsLoc =
    fromLive && workspaceId !== null
      ? { requiredAgentLocation: { agentId, expectedWorkspaceId: workspaceId, ...(cwd !== null ? { expectedCwds: [cwd] } : {}) } }
      : {};
  if (cwd !== null) {
    out.push({
      contributorAgentId: agentId,
      requiredPathWithin: { rawCandidatePath: cwd, anchorKind: "source", rawAnchorPath: src },
      ...cwdLoc,
      originBasePaths: [src],
      addArchivedAgentIds: [agentId],
    });
    for (const w of workspaces) {
      out.push({
        contributorAgentId: agentId,
        requiredPathWithin: { rawCandidatePath: cwd, anchorKind: "workspace", anchorWorkspaceId: w.workspaceId },
        ...cwdLoc,
        originBaseWorkspaceIds: [w.workspaceId],
        addArchivedAgentIds: [agentId],
      });
    }
    for (const p of projects) {
      const pRoot = normOpt(p.rootPath);
      if (pRoot === null) continue;
      out.push({
        contributorAgentId: agentId,
        requiredPathWithin: { rawCandidatePath: cwd, anchorKind: "project", rawAnchorPath: pRoot },
        ...cwdLoc,
        originProjectIds: [p.projectId],
        addArchivedAgentIds: [agentId],
      });
    }
  }
  if (workspaceId !== null) {
    out.push({ contributorAgentId: agentId, ...wsLoc, originBaseWorkspaceIds: [workspaceId], addArchivedAgentIds: [agentId] });
    out.push({ contributorAgentId: agentId, ...wsLoc, originWorkspaceIds: [workspaceId], addArchivedAgentIds: [agentId] });
  }
  for (const p of parents) {
    out.push({
      contributorAgentId: agentId,
      requiredParentEdge: { childId: agentId, parentId: p },
      ...cwdLoc,
      originAnyAgentIds: [p],
      addArchivedAgentIds: [agentId],
    });
  }
}

function emitStage2AgentAndEdgeRecords(params: {
  readonly ctx: BuildClosureRecordsParams;
  readonly nonForeignAgents: readonly LiveAgentSummary[];
  readonly nonForeignArchived: readonly ArchivedAgentLineageRecord[];
  readonly out: HookTreeRecord[];
}): void {
  const { ctx, nonForeignAgents, nonForeignArchived, out } = params;
  const src = norm(ctx.sourcePath);
  const archivedById = new Map(nonForeignArchived.map((r) => [r.agentId, r]));
  for (const ag of nonForeignAgents) {
    const acwd = normOpt(ag.cwd);
    const stored = archivedById.get(ag.agentId);
    const parents = collectCandidateParentsForRecord({ agentId: ag.agentId, liveParent: ag.parentAgentId, storedParent: stored?.parentAgentId, ctx });
    if (ag.workspaceId !== null) {
      out.push({
        contributorAgentId: ag.agentId,
        requiredAgentLocation: { agentId: ag.agentId, expectedWorkspaceId: ag.workspaceId },
        originAgentIds: [ag.agentId],
        addWorkspaceIds: [ag.workspaceId],
      });
    }
    if (acwd !== null) {
      for (const p of parents) {
        out.push({
          contributorAgentId: ag.agentId,
          requiredParentEdge: { childId: ag.agentId, parentId: p },
          requiredAgentLocation: { agentId: ag.agentId, expectedCwds: [acwd] },
          originAnyAgentIds: [p],
          addAgentIds: [ag.agentId],
          addPaths: [acwd],
        });
      }
      if (ag.workspaceId !== null) {
        out.push({
          contributorAgentId: ag.agentId,
          requiredAgentLocation: { agentId: ag.agentId, expectedWorkspaceId: ag.workspaceId, expectedCwds: [acwd] },
          originWorkspaceIds: [ag.workspaceId],
          addAgentIds: [ag.agentId],
          addPaths: [acwd],
        });
      }
      for (const ws of ctx.snapshot.workspaces) {
        out.push({
          contributorAgentId: ag.agentId,
          requiredPathWithin: { rawCandidatePath: acwd, anchorKind: "workspace", anchorWorkspaceId: ws.workspaceId },
          requiredAgentLocation: { agentId: ag.agentId, expectedCwds: [acwd] },
          originWorkspaceIds: [ws.workspaceId],
          addAgentIds: [ag.agentId],
          addPaths: [acwd],
        });
      }
    }
    emitStage2ArchivedRowForEntity({
      agentId: ag.agentId, cwd: acwd, workspaceId: ag.workspaceId, fromLive: true,
      parents, src, workspaces: ctx.snapshot.workspaces, projects: ctx.snapshot.projects, out,
    });
  }
  for (const stored of nonForeignArchived) {
    const parents = collectCandidateParentsForRecord({ agentId: stored.agentId, storedParent: stored.parentAgentId, ctx });
    emitStage2ArchivedRowForEntity({
      agentId: stored.agentId, cwd: normOpt(stored.cwd), workspaceId: stored.workspaceId, fromLive: false,
      parents, src, workspaces: ctx.snapshot.workspaces, projects: ctx.snapshot.projects, out,
    });
  }
  emitStage2IdOnlyEdges(ctx, out);
}

function emitStage2IdOnlyEdges(ctx: BuildClosureRecordsParams, out: HookTreeRecord[]): void {
  const seen = new Set<string>();
  const addEdge = (childId: string, parentId: string): void => {
    if (ctx.foreignChildIds.has(childId)) return;
    const key = `${childId}\0${parentId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      contributorAgentId: childId,
      requiredParentEdge: { childId, parentId },
      originAnyAgentIds: [parentId],
      addIdOnlyAgentIds: [childId],
    });
  };
  for (const [c, p] of ctx.verifiedEdges.entries()) addEdge(c, p);
  for (const [c, p] of ctx.hookVerifiedEdges?.entries() ?? []) addEdge(c, p);
  for (const map of [ctx.unverifiedEdges, ctx.incompletePollEdges, ctx.legacyUnprovenEdges]) {
    for (const [c, p] of map?.entries() ?? []) {
      if (!ctx.disputedParentsByChild?.has(c)) addEdge(c, p);
    }
  }
}

export function buildClosureHookRecords(params: BuildClosureRecordsParams): HookTreeRecord[] {
  const out: HookTreeRecord[] = [];
  const liveIds = new Set(params.snapshot.agents.map((a) => a.agentId));
  const nonForeignAgents = params.snapshot.agents.filter(
    (a) => !isForeignRow(a.agentId, a.hasForeignParent, params.foreignChildIds),
  );
  const nonForeignArchived = (params.archivedLineage ?? []).filter(
    (r) => !isForeignRow(r.agentId, r.hasForeignParent, params.foreignChildIds),
  );
  const isDisqualifiedArchived = (id: string): boolean =>
    liveIds.has(id) || params.reopenedLiveAgentIds?.has(id) === true || params.knownLiveAgentIds?.has(id) === true;

  emitStage1Records({ ctx: params, nonForeignAgents, out });
  emitStage2ChildWsRecords({ ctx: params, nonForeignAgents, nonForeignArchived, out });
  emitStage2AbsentWsColoc({ ctx: params, nonForeignAgents, nonForeignArchived, isDisqualifiedArchived, out });
  emitStage2AgentAndEdgeRecords({ ctx: params, nonForeignAgents, nonForeignArchived, out });
  return out;
}
