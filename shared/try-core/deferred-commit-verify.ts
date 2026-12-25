/**
 * Pure zero-dependency post-move virtual path resolution, root-alias enumeration,
 * and persisted-workspace active-tree verification for deferred auto-graduate.
 */

import { TryCoreError, errorMessage } from "./guards.ts";
import {
  basenamePosix,
  dirnamePosix,
  isAbsolutePosix,
  joinDialectWalkSegment,
  joinPosix,
  normalizeObservedPath,
  normalizePosix,
  observedPathsOverlap,
  parseDialectInitialWalk,
  parseDialectSymlinkStep,
} from "./posix-path.ts";
import { keysWithin, pathKeys } from "./session-graph.ts";
import type { ResolvedPathMap } from "./session-graph.ts";
import { findWorktreeSourceEntry, isMissingPathError, worktreeCheckoutOverlapsPath } from "./deferred-tree.ts";
import type {
  ArchivedAgentLineageRecord,
  FilesystemPort,
  PersistedWorkspaceRow,
  RawDirEntry,
} from "./types.ts";

const MAX_SYMLINK_HOPS = 40;

function norm(raw: string): string {
  return normalizePosix(raw);
}

function normOpt(raw: string | null | undefined): string | null {
  return normalizeObservedPath(raw);
}

function overlap(a: string, b: string): boolean {
  return observedPathsOverlap(a, b);
}

export function configuredRootPaths(rt: {
  readonly triesRoot: string;
  readonly codeRoot: string;
  readonly extraCodeRoots?: readonly string[];
  readonly trashRoot?: string;
  readonly archiveRoot?: string;
}): readonly string[] {
  const raw: (string | undefined)[] = [
    rt.triesRoot,
    rt.codeRoot,
    ...(rt.extraCodeRoots ?? []),
    rt.trashRoot,
    rt.archiveRoot,
  ];
  const out = new Set<string>();
  for (const r of raw) {
    const n = normOpt(r);
    if (n !== null && isAbsolutePosix(n)) out.add(n);
  }
  return [...out];
}

export interface PostMoveResolveAnchor {
  readonly sourcePath: string;
  readonly canonicalSourcePath: string;
  readonly realDst: string;
}

export async function buildPostMoveAnchor(params: {
  readonly fs: FilesystemPort;
  readonly sourcePath: string;
  readonly targetPath: string;
}): Promise<PostMoveResolveAnchor> {
  try {
    const srcNorm = norm(params.sourcePath);
    const realDst = norm(await params.fs.realpath(params.targetPath));
    const realSrcParent = norm(await params.fs.realpath(dirnamePosix(srcNorm)));
    const canonicalSourcePath = norm(joinPosix(realSrcParent, basenamePosix(srcNorm)));
    return { sourcePath: srcNorm, canonicalSourcePath, realDst };
  } catch (error) {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `post-move anchor realpath failed: ${errorMessage(error)}`);
  }
}

export function buildPostMoveAnchorSync(params: {
  readonly fs: FilesystemPort;
  readonly sourcePath: string;
  readonly targetPath: string;
}): PostMoveResolveAnchor {
  if (typeof params.fs.realpathSync !== "function") {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "realpathSync unavailable for post-move anchor");
  }
  try {
    const srcNorm = norm(params.sourcePath);
    const realDst = norm(params.fs.realpathSync(params.targetPath));
    const realSrcParent = norm(params.fs.realpathSync(dirnamePosix(srcNorm)));
    const canonicalSourcePath = norm(joinPosix(realSrcParent, basenamePosix(srcNorm)));
    return { sourcePath: srcNorm, canonicalSourcePath, realDst };
  } catch (error) {
    if (error instanceof TryCoreError) throw error;
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `sync post-move anchor realpath failed: ${errorMessage(error)}`);
  }
}

async function resolvePreMovePath(fs: FilesystemPort, rawPath: string): Promise<string | null> {
  const n = normOpt(rawPath);
  if (n === null || !isAbsolutePosix(n)) return null;
  try {
    return norm(await fs.realpath(n));
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `realpath(${n}) failed: ${errorMessage(error)}`);
  }
}

function resolvePreMovePathSync(fs: FilesystemPort, rawPath: string): string | null {
  const n = normOpt(rawPath);
  if (n === null || !isAbsolutePosix(n)) return null;
  if (typeof fs.realpathSync !== "function") {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "realpathSync unavailable");
  }
  try {
    return norm(fs.realpathSync(n));
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `realpathSync(${n}) failed: ${errorMessage(error)}`);
  }
}

async function readLinkSafe(fs: FilesystemPort, candidate: string): Promise<string | null> {
  if (typeof fs.readlink !== "function") {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `readlink unavailable for ${candidate}`);
  }
  try {
    const rawLink = await fs.readlink(candidate);
    return rawLink.length > 0 ? rawLink : null;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `readlink(${candidate}) failed: ${errorMessage(error)}`);
  }
}

function readLinkSafeSync(fs: FilesystemPort, candidate: string): string | null {
  if (typeof fs.readlinkSync !== "function") {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `readlinkSync unavailable for ${candidate}`);
  }
  try {
    const rawLink = fs.readlinkSync(candidate);
    return rawLink.length > 0 ? rawLink : null;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `readlinkSync(${candidate}) failed: ${errorMessage(error)}`);
  }
}

/**
 * Left-to-right dialect-aware component resolver with virtual `SRC -> realDst` symlink
 * remapping when `postMove === true` (up to 40 symlink hops).
 */
export async function resolvePostMovePath(params: {
  readonly fs: FilesystemPort;
  readonly rawPath: string;
  readonly postMove?: boolean;
  readonly anchor?: PostMoveResolveAnchor | null;
}): Promise<string | null> {
  if (params.postMove !== true) return resolvePreMovePath(params.fs, params.rawPath);
  const initial = parseDialectInitialWalk(params.rawPath);
  if (initial === null || !params.anchor) return null;
  const { sourcePath, canonicalSourcePath, realDst } = params.anchor;
  let resolved = initial.nextRoot;
  const queue = [...initial.segments];
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === "..") {
      resolved = dirnamePosix(resolved);
      continue;
    }
    const candidate = joinDialectWalkSegment(resolved, seg);
    if (candidate === canonicalSourcePath || candidate === sourcePath) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return null;
      resolved = realDst;
      continue;
    }
    let st;
    try {
      st = await params.fs.lstatEntry(candidate);
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `lstatEntry(${candidate}) failed: ${errorMessage(error)}`);
    }
    if (st === null) return null;
    if (st.isSymlink) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return null;
      const rawLink = await readLinkSafe(params.fs, candidate);
      const step = rawLink !== null ? parseDialectSymlinkStep(resolved, rawLink) : null;
      if (step === null) return null;
      resolved = step.nextRoot;
      queue.unshift(...step.segments);
      continue;
    }
    if (queue.length > 0 && !st.isDirectory) return null;
    resolved = candidate;
  }
  return resolved;
}

export function resolvePostMovePathSync(params: {
  readonly fs: FilesystemPort;
  readonly rawPath: string;
  readonly postMove?: boolean;
  readonly anchor?: PostMoveResolveAnchor | null;
}): string | null {
  if (params.postMove !== true) return resolvePreMovePathSync(params.fs, params.rawPath);
  const initial = parseDialectInitialWalk(params.rawPath);
  if (initial === null || !params.anchor) return null;
  if (typeof params.fs.lstatEntrySync !== "function") {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "lstatEntrySync unavailable");
  }
  const { sourcePath, canonicalSourcePath, realDst } = params.anchor;
  let resolved = initial.nextRoot;
  const queue = [...initial.segments];
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === "..") {
      resolved = dirnamePosix(resolved);
      continue;
    }
    const candidate = joinDialectWalkSegment(resolved, seg);
    if (candidate === canonicalSourcePath || candidate === sourcePath) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return null;
      resolved = realDst;
      continue;
    }
    let st;
    try {
      st = params.fs.lstatEntrySync(candidate);
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `lstatEntrySync(${candidate}) failed: ${errorMessage(error)}`);
    }
    if (st === null) return null;
    if (st.isSymlink) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return null;
      const rawLink = readLinkSafeSync(params.fs, candidate);
      const step = rawLink !== null ? parseDialectSymlinkStep(resolved, rawLink) : null;
      if (step === null) return null;
      resolved = step.nextRoot;
      queue.unshift(...step.segments);
      continue;
    }
    if (queue.length > 0 && !st.isDirectory) return null;
    resolved = candidate;
  }
  return resolved;
}

async function listRootEntriesFailClosed(fs: FilesystemPort, root: string): Promise<readonly RawDirEntry[] | null> {
  try {
    return await fs.listEntries(root);
  } catch (error) {
    if (isMissingPathError(error) || !(await fs.lexists(root))) return null;
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `cannot enumerate aliases under ${root}: ${errorMessage(error)}`);
  }
}

function listRootEntriesFailClosedSync(fs: FilesystemPort, root: string): readonly RawDirEntry[] | null {
  if (typeof fs.listEntriesSync !== "function") return null;
  try {
    return fs.listEntriesSync(root);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    if (typeof fs.lstatEntrySync === "function") {
      const exists = fs.lstatEntrySync(root);
      if (exists === null) return null;
    }
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", `cannot sync-enumerate aliases under ${root}: ${errorMessage(error)}`);
  }
}

export async function enumerateRootAliasesForSource(params: {
  readonly fs: FilesystemPort;
  readonly roots: readonly string[];
  readonly sourcePath: string;
  readonly targetPath?: string | null;
  readonly postMove?: boolean;
  readonly anchor?: PostMoveResolveAnchor | null;
}): Promise<string[]> {
  const srcNorm = norm(params.sourcePath);
  const out = new Set<string>([srcNorm]);
  const postMove = params.postMove === true;
  const anchor =
    postMove && params.anchor
      ? params.anchor
      : postMove && params.targetPath
        ? await buildPostMoveAnchor({ fs: params.fs, sourcePath: srcNorm, targetPath: params.targetPath })
        : null;
  const canonicalMatchTarget = postMove
    ? anchor?.realDst ?? (params.targetPath ? norm(params.targetPath) : srcNorm)
    : (await resolvePreMovePath(params.fs, srcNorm)) ?? srcNorm;

  for (const root of params.roots) {
    const entries = await listRootEntriesFailClosed(params.fs, root);
    if (entries === null) continue;
    for (const entry of entries) {
      const entryNorm = normOpt(entry.entryPath);
      if (entryNorm === null) continue;
      let resolvedEntry: string | null = null;
      if (postMove) {
        resolvedEntry = await resolvePostMovePath({ fs: params.fs, rawPath: entryNorm, postMove: true, anchor });
      } else if (entry.realPath !== null) {
        resolvedEntry = norm(entry.realPath);
      }
      if (resolvedEntry !== null && (resolvedEntry === canonicalMatchTarget || resolvedEntry === srcNorm)) {
        out.add(entryNorm);
      }
    }
  }
  return [...out];
}

export function enumerateRootAliasesForSourceSync(params: {
  readonly fs: FilesystemPort;
  readonly roots: readonly string[];
  readonly sourcePath: string;
  readonly targetPath?: string | null;
  readonly postMove?: boolean;
  readonly anchor?: PostMoveResolveAnchor | null;
}): string[] {
  const srcNorm = norm(params.sourcePath);
  const out = new Set<string>([srcNorm]);
  const postMove = params.postMove === true;
  const anchor =
    postMove && params.anchor
      ? params.anchor
      : postMove && params.targetPath
        ? buildPostMoveAnchorSync({ fs: params.fs, sourcePath: srcNorm, targetPath: params.targetPath })
        : null;
  const canonicalMatchTarget = postMove
    ? anchor?.realDst ?? (params.targetPath ? norm(params.targetPath) : srcNorm)
    : (typeof params.fs.realpathSync === "function" ? resolvePreMovePathSync(params.fs, srcNorm) : null) ?? srcNorm;

  for (const root of params.roots) {
    const entries = listRootEntriesFailClosedSync(params.fs, root);
    if (entries === null) continue;
    for (const entry of entries) {
      const entryNorm = normOpt(entry.entryPath);
      if (entryNorm === null) continue;
      let resolvedEntry: string | null = null;
      if (postMove) {
        resolvedEntry = resolvePostMovePathSync({ fs: params.fs, rawPath: entryNorm, postMove: true, anchor });
      } else if (entry.realPath !== null) {
        resolvedEntry = norm(entry.realPath);
      }
      if (resolvedEntry !== null && (resolvedEntry === canonicalMatchTarget || resolvedEntry === srcNorm)) {
        out.add(entryNorm);
      }
    }
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Shared Pure Persisted-Workspace Active-Tree Verification
// ---------------------------------------------------------------------------

export interface PersistedVerifyLiveAgent {
  readonly agentId: string;
  readonly cwd: string;
  readonly workspaceId: string | null;
}

export interface FindActivePersistedTreeWorkspaceParams {
  readonly persistedWorkspaces: readonly PersistedWorkspaceRow[];
  readonly resolved?: ResolvedPathMap;
  readonly seedDirectSourcePaths: readonly string[];
  readonly seedBaseProjectIds: readonly string[];
  readonly seedBaseWorkspaceIds: readonly string[];
  readonly seedBaseAgentIds: readonly string[];
  readonly seedActiveBasePaths: readonly string[];
  readonly seedTreeAgentIds: readonly string[];
  readonly seedTreeWorkspaceIds: readonly string[];
  readonly seedActiveStage2WorkspacePaths: readonly string[];
  readonly seedLiveAgentCwds: readonly string[];
  readonly seedArchivedCarrierCwds: readonly string[];
  readonly liveAgents?: readonly PersistedVerifyLiveAgent[];
  readonly archivedAgents?: readonly ArchivedAgentLineageRecord[];
  readonly candidateParentsByChild?: ReadonlyMap<string, readonly string[]>;
  readonly foreignChildIds?: ReadonlySet<string>;
  readonly knownLiveAgentIds?: ReadonlySet<string>;
  readonly reopenedLiveAgentIds?: ReadonlySet<string>;
  readonly previouslyLiveWorkspaceIds?: ReadonlySet<string>;
  readonly worktreeSourceByPath?: ReadonlyMap<string, string>;
  readonly worktreeWriteSeqByKey?: ReadonlyMap<string, number>;
  readonly includeTargetPathAsMovedSource?: boolean;
  readonly targetPath?: string | null;
}

interface PersistedVerifyState {
  readonly activePersistedWs: readonly PersistedWorkspaceRow[];
  readonly activePersistedWsIds: ReadonlySet<string>;
  readonly directSourceAnchorPaths: Set<string>;
  readonly expandedBaseProjectIds: Set<string>;
  readonly expandedBaseWsIds: Set<string>;
  readonly expandedBaseAgentIds: Set<string>;
  readonly expandedBaseMemberPaths: Set<string>;
  readonly expandedAgentIds: Set<string>;
  readonly expandedActiveOrLiveCarriedWsIds: Set<string>;
  readonly expandedParentChainWsIds: Set<string>;
  readonly expandedStage2WsPaths: Set<string>;
  readonly expandedCheckouts: Set<string>;
}

function addPathsInto(target: Set<string>, paths: Iterable<string>, resolved?: ResolvedPathMap): void {
  for (const p of paths) {
    for (const k of pathKeys(p, resolved)) target.add(k);
  }
}

function verifyStateSize(st: PersistedVerifyState): number {
  return (
    st.expandedBaseProjectIds.size +
    st.expandedBaseWsIds.size +
    st.expandedBaseAgentIds.size +
    st.expandedBaseMemberPaths.size +
    st.expandedAgentIds.size +
    st.expandedActiveOrLiveCarriedWsIds.size +
    st.expandedParentChainWsIds.size +
    st.expandedStage2WsPaths.size +
    st.expandedCheckouts.size
  );
}

function expandPersistedCandidateParentEdges(
  params: FindActivePersistedTreeWorkspaceParams,
  st: PersistedVerifyState,
): void {
  if (params.candidateParentsByChild === undefined) return;
  for (const [childId, parents] of params.candidateParentsByChild.entries()) {
    if (st.expandedAgentIds.has(childId) || params.foreignChildIds?.has(childId) === true) continue;
    if (parents.some((p) => st.expandedAgentIds.has(p))) st.expandedAgentIds.add(childId);
  }
}

function expandPersistedLiveAgents(params: FindActivePersistedTreeWorkspaceParams, st: PersistedVerifyState): void {
  const basePathsArr = [...st.expandedBaseMemberPaths];
  const allWsPathsArr = [...st.expandedBaseMemberPaths, ...st.expandedStage2WsPaths];
  for (const ag of params.liveAgents ?? []) {
    if (params.foreignChildIds?.has(ag.agentId)) continue;
    const agKeys = pathKeys(ag.cwd, params.resolved);
    const inBase =
      keysWithin(agKeys, basePathsArr) ||
      (ag.workspaceId !== null && st.expandedBaseWsIds.has(ag.workspaceId) && st.activePersistedWsIds.has(ag.workspaceId));
    if (!st.expandedBaseAgentIds.has(ag.agentId) && inBase) {
      st.expandedBaseAgentIds.add(ag.agentId);
      st.expandedAgentIds.add(ag.agentId);
    }
    if (st.expandedBaseAgentIds.has(ag.agentId)) {
      for (const k of agKeys) st.expandedCheckouts.add(k);
      if (ag.workspaceId !== null) {
        st.expandedActiveOrLiveCarriedWsIds.add(ag.workspaceId);
        st.expandedParentChainWsIds.add(ag.workspaceId);
        if (st.activePersistedWsIds.has(ag.workspaceId)) st.expandedBaseWsIds.add(ag.workspaceId);
      }
    }
    const parents = params.candidateParentsByChild?.get(ag.agentId) ?? [];
    const inStage2 =
      keysWithin(agKeys, allWsPathsArr) ||
      (ag.workspaceId !== null && st.expandedActiveOrLiveCarriedWsIds.has(ag.workspaceId)) ||
      parents.some((p) => st.expandedAgentIds.has(p));
    if (!st.expandedAgentIds.has(ag.agentId) && inStage2) st.expandedAgentIds.add(ag.agentId);
    if (st.expandedAgentIds.has(ag.agentId)) {
      for (const k of agKeys) st.expandedCheckouts.add(k);
      if (ag.workspaceId !== null) {
        st.expandedActiveOrLiveCarriedWsIds.add(ag.workspaceId);
        st.expandedParentChainWsIds.add(ag.workspaceId);
      }
    }
  }
}

function isArchivedRecordExcluded(rec: ArchivedAgentLineageRecord, params: FindActivePersistedTreeWorkspaceParams): boolean {
  return (
    rec.isArchivedOnDisk === false ||
    rec.hasForeignParent === true ||
    params.foreignChildIds?.has(rec.agentId) === true ||
    params.knownLiveAgentIds?.has(rec.agentId) === true ||
    params.reopenedLiveAgentIds?.has(rec.agentId) === true
  );
}

function expandPersistedArchivedAgents(params: FindActivePersistedTreeWorkspaceParams, st: PersistedVerifyState): void {
  const basePathsArr = [...st.expandedBaseMemberPaths];
  for (const rec of params.archivedAgents ?? []) {
    if (isArchivedRecordExcluded(rec, params)) continue;
    const recKeys = pathKeys(rec.cwd, params.resolved);
    const parents = params.candidateParentsByChild?.get(rec.agentId) ?? [];
    const matched =
      keysWithin(recKeys, basePathsArr) ||
      (rec.workspaceId !== null && st.expandedActiveOrLiveCarriedWsIds.has(rec.workspaceId)) ||
      parents.some((p) => st.expandedAgentIds.has(p));
    if (!st.expandedAgentIds.has(rec.agentId) && matched) st.expandedAgentIds.add(rec.agentId);
    if (!st.expandedAgentIds.has(rec.agentId)) continue;

    const hasLiveWsAtId = rec.workspaceId !== null && st.activePersistedWsIds.has(rec.workspaceId);
    const hasPreExistingLiveWsAtId =
      hasLiveWsAtId && params.previouslyLiveWorkspaceIds?.has(rec.workspaceId!) === true;
    const hasLiveWsOverlapping = st.activePersistedWs.some((aw) =>
      pathKeys(aw.cwd, params.resolved).some((wk) => recKeys.some((rk) => overlap(wk, rk))),
    );
    if (rec.workspaceId !== null && !hasPreExistingLiveWsAtId) {
      st.expandedParentChainWsIds.add(rec.workspaceId);
      if (st.activePersistedWsIds.has(rec.workspaceId)) st.expandedActiveOrLiveCarriedWsIds.add(rec.workspaceId);
    }
    const normRecCwd = normOpt(rec.cwd);
    const resolvedValid =
      params.resolved === undefined || (normRecCwd !== null && typeof params.resolved.get(normRecCwd) === "string");
    if (!hasLiveWsAtId && !hasLiveWsOverlapping && resolvedValid) {
      for (const k of recKeys) st.expandedCheckouts.add(k);
    }
  }
}

function matchesWorktreeCheckoutForRow(
  w: PersistedWorkspaceRow,
  checkoutsArr: readonly string[],
  params: FindActivePersistedTreeWorkspaceParams,
): boolean {
  const wtEntry = findWorktreeSourceEntry({
    ...(params.worktreeSourceByPath !== undefined ? { worktreeSourceByPath: params.worktreeSourceByPath } : {}),
    rawWsCwd: w.cwd,
    ...(params.resolved !== undefined ? { resolved: params.resolved } : {}),
    ...(params.worktreeWriteSeqByKey !== undefined ? { writeSeqByKey: params.worktreeWriteSeqByKey } : {}),
  });
  return (
    wtEntry !== null &&
    checkoutsArr.some((cp) => worktreeCheckoutOverlapsPath(wtEntry.sourceCheckout, cp, params.resolved))
  );
}

function expandPersistedWorkspaces(params: FindActivePersistedTreeWorkspaceParams, st: PersistedVerifyState): void {
  const directAnchorsArr = [...st.directSourceAnchorPaths];
  for (const w of st.activePersistedWs) {
    const wKeys = pathKeys(w.cwd, params.resolved);
    const isBase =
      st.expandedBaseWsIds.has(w.workspaceId) ||
      (w.projectId !== "" && st.expandedBaseProjectIds.has(w.projectId)) ||
      keysWithin(wKeys, directAnchorsArr);
    if (!isBase) continue;
    st.expandedBaseWsIds.add(w.workspaceId);
    st.expandedActiveOrLiveCarriedWsIds.add(w.workspaceId);
    st.expandedParentChainWsIds.add(w.workspaceId);
    if (w.projectId !== "") st.expandedBaseProjectIds.add(w.projectId);
    for (const k of wKeys) {
      st.expandedBaseMemberPaths.add(k);
      st.expandedCheckouts.add(k);
    }
  }
  const checkoutsArr = [...st.expandedCheckouts];
  for (const w of params.persistedWorkspaces) {
    const wKeys = pathKeys(w.cwd, params.resolved);
    if (!st.expandedParentChainWsIds.has(w.workspaceId)) {
      const byParent = w.parentWorkspaceId !== null && st.expandedParentChainWsIds.has(w.parentWorkspaceId);
      if (byParent || matchesWorktreeCheckoutForRow(w, checkoutsArr, params)) {
        st.expandedParentChainWsIds.add(w.workspaceId);
      }
    }
    if (w.isActive === true && st.expandedParentChainWsIds.has(w.workspaceId)) {
      st.expandedActiveOrLiveCarriedWsIds.add(w.workspaceId);
      if (!st.expandedBaseWsIds.has(w.workspaceId)) {
        for (const k of wKeys) {
          st.expandedStage2WsPaths.add(k);
          st.expandedCheckouts.add(k);
        }
      }
    }
  }
}

export function findActivePersistedTreeWorkspace(params: FindActivePersistedTreeWorkspaceParams): string | null {
  const activePersistedWs = params.persistedWorkspaces.filter((w) => w.isActive === true);
  const activePersistedWsIds = new Set(activePersistedWs.map((w) => w.workspaceId));
  const directSourceAnchorPaths = new Set<string>();
  addPathsInto(directSourceAnchorPaths, params.seedDirectSourcePaths, params.resolved);
  if (params.includeTargetPathAsMovedSource === true && params.targetPath) {
    addPathsInto(directSourceAnchorPaths, [params.targetPath], params.resolved);
  }
  const expandedBaseMemberPaths = new Set<string>(directSourceAnchorPaths);
  addPathsInto(expandedBaseMemberPaths, params.seedActiveBasePaths, params.resolved);
  const expandedStage2WsPaths = new Set<string>();
  addPathsInto(expandedStage2WsPaths, params.seedActiveStage2WorkspacePaths, params.resolved);
  const expandedCheckouts = new Set<string>([...expandedBaseMemberPaths, ...expandedStage2WsPaths]);
  addPathsInto(expandedCheckouts, params.seedLiveAgentCwds, params.resolved);
  addPathsInto(expandedCheckouts, params.seedArchivedCarrierCwds, params.resolved);

  const st: PersistedVerifyState = {
    activePersistedWs,
    activePersistedWsIds,
    directSourceAnchorPaths,
    expandedBaseProjectIds: new Set(params.seedBaseProjectIds.filter((s) => s.length > 0)),
    expandedBaseWsIds: new Set(params.seedBaseWorkspaceIds),
    expandedBaseAgentIds: new Set(params.seedBaseAgentIds),
    expandedBaseMemberPaths,
    expandedAgentIds: new Set([...params.seedBaseAgentIds, ...params.seedTreeAgentIds]),
    expandedActiveOrLiveCarriedWsIds: new Set(
      [...params.seedBaseWorkspaceIds, ...params.seedTreeWorkspaceIds].filter((id) => activePersistedWsIds.has(id)),
    ),
    expandedParentChainWsIds: new Set([...params.seedBaseWorkspaceIds, ...params.seedTreeWorkspaceIds]),
    expandedStage2WsPaths,
    expandedCheckouts,
  };

  let changed = true;
  while (changed) {
    const before = verifyStateSize(st);
    expandPersistedCandidateParentEdges(params, st);
    expandPersistedLiveAgents(params, st);
    expandPersistedArchivedAgents(params, st);
    expandPersistedWorkspaces(params, st);
    changed = verifyStateSize(st) !== before;
  }

  for (const w of params.persistedWorkspaces) {
    if (w.isActive === true && st.expandedParentChainWsIds.has(w.workspaceId)) {
      return w.workspaceId;
    }
  }
  return null;
}
