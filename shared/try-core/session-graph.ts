/**
 * Canonical session graph: raw + best-effort realpath path keys and the full
 * transitive closure  paths <-> projectIds <-> sibling workspaces <-> agents
 * (by workspaceId OR canonical cwd). Shared by catalog, lifecycle and stow.
 */

import { describeActivityBlockers } from "./guards.ts";
import type { MatchedSessions } from "./guards.ts";
import { isAbsolutePosix, isSameOrSubpath, normalizePosix } from "./posix-path.ts";
import type {
  FilesystemPort,
  HostProjectRecord,
  HostSnapshot,
  LiveAgentSummary,
  LiveWorkspaceSummary,
} from "./types.ts";

/** Normalized raw path -> canonical realpath (`null` when unresolvable). */
export type ResolvedPathMap = ReadonlyMap<string, string | null>;

/** Best-effort realpath of every absolute path (errors map to `null`, never throw). */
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
    } catch {
      into.set(key, null);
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

/** `true` when any candidate key equals or lives below any anchor key (`/` never anchors). */
export function keysWithin(candidate: readonly string[], anchors: readonly string[]): boolean {
  return candidate.some((c) => anchors.some((a) => a !== "/" && isSameOrSubpath(a, c)));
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

/**
 * Full transitive closure from anchor paths:
 * anchors -> projects (rootPath) / workspaces (cwd) / agents (cwd), then
 * projectIds -> ALL sibling workspaces, workspaces -> agents (workspaceId),
 * agents -> their workspace's project, and agents whose canonical cwd lives
 * under any closure workspace cwd or project root, until a fixpoint.
 */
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
  /** Project root + every member workspace cwd (normalized raw, deduplicated). */
  readonly paths: readonly string[];
}

/**
 * Groups each whole projectId: record, member workspaces and agents bound by
 * workspaceId OR by canonical cwd (raw + realpath keys, so symlink aliases bind).
 */
export function collectProjectMembers(snapshot: HostSnapshot, resolved?: ResolvedPathMap): ProjectMembers[] {
  const records = new Map<string, HostProjectRecord>();
  for (const project of snapshot.projects) records.set(project.projectId, project);
  for (const ws of snapshot.workspaces) {
    if (!records.has(ws.projectId)) {
      // Workspace referencing an unknown project: unverifiable root => blocked later.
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
