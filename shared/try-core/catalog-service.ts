/**
 * Multi-root catalog scanner: tries + code + extra code roots, broken symlink
 * quarantine, graduated-symlink folding by canonical realPath, alias-union
 * live state merge and C6 unified activity computation.
 */

import { configuredRoots, containsProtectedRoot, errorMessage, isAgentBusy, owningTier, resolveRootTopology } from "./guards.ts";
import type { RootTopology, TypedRoot } from "./guards.ts";
import { stripDatePrefix } from "./naming.ts";
import { basenamePosix, normalizePosix } from "./posix-path.ts";
import { collectSessionClosure, resolveSnapshotPaths } from "./session-graph.ts";
import type { ResolvedPathMap } from "./session-graph.ts";
import type {
  CatalogRootConfig,
  CatalogSnapshot,
  FilesystemPort,
  HostSnapshot,
  LiveAgentSummary,
  LiveWorkspaceState,
  LiveWorkspaceSummary,
  ProjectTier,
  RawDirEntry,
  TryCatalogItem,
  WorkspaceHostPort,
} from "./types.ts";

export interface CatalogRoot {
  readonly path: string;
  readonly tier: ProjectTier;
}

export function emptyHostSnapshot(observationComplete: boolean, errors: readonly string[] = []): HostSnapshot {
  return { observationComplete, observedAtMs: 0, projects: [], workspaces: [], agents: [], errors };
}

/** Never throws: any host failure yields an incomplete (fail-closed) snapshot. */
export async function observeHostSafely(host: WorkspaceHostPort | null | undefined): Promise<HostSnapshot> {
  if (host === null || host === undefined) return emptyHostSnapshot(false, ["host port unavailable"]);
  try {
    return await host.observe();
  } catch (error) {
    return emptyHostSnapshot(false, [`host observation failed: ${errorMessage(error)}`]);
  }
}

/** Ordered, deduplicated scan roots: tries first, then code, then extra code roots. */
export function resolveCatalogRoots(config: CatalogRootConfig): CatalogRoot[] {
  return scanRoots(configuredRoots(config));
}

function scanRoots(configured: readonly TypedRoot[]): CatalogRoot[] {
  const scan = new Map<string, CatalogRoot>();
  for (const { path, tier } of configured) {
    if (tier !== "trash") scan.set(path, { path, tier });
  }
  return [...scan.values()];
}

export function computeAggregateState(
  workspaces: readonly LiveWorkspaceSummary[],
  agents: readonly LiveAgentSummary[],
): LiveWorkspaceState {
  if (workspaces.length === 0 && agents.length === 0) return "unregistered";
  if (agents.some((a) => a.pendingPermissionCount > 0) || workspaces.some((w) => w.status === "needs_input")) {
    return "needs_input";
  }
  if (agents.some(isAgentBusy) || workspaces.some((w) => w.status === "running")) return "running";
  if (
    agents.some((a) => a.requiresAttention) ||
    workspaces.some((w) => w.status === "attention" || w.status === "failed")
  ) {
    return "attention";
  }
  if (workspaces.some((w) => w.archivingAt !== null)) return "archiving";
  return "idle";
}

interface GroupedEntry {
  readonly entry: RawDirEntry;
  readonly tier: ProjectTier;
}

function maxOf(values: readonly (number | null | undefined)[]): number {
  let best = 0;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > best) best = value;
  }
  return best;
}

export interface BuildCatalogInput {
  readonly roots: readonly CatalogRoot[];
  readonly topology?: RootTopology;
  readonly protectedRoots?: readonly string[];
  readonly entriesByRoot: ReadonlyMap<string, readonly RawDirEntry[]>;
  readonly snapshot: HostSnapshot | null;
  readonly rootErrors?: readonly { readonly rootPath: string; readonly message: string }[];
  /** Best-effort realpaths of host paths (raw + canonical session matching). */
  readonly resolvedPaths?: ResolvedPathMap;
}

/** Pure catalog construction from raw scan results and a host snapshot. */
export function buildCatalog(input: BuildCatalogInput): CatalogSnapshot {
  const snapshot = input.snapshot ?? emptyHostSnapshot(false, ["no host snapshot"]);
  const roots = input.topology?.roots ?? input.roots;
  const protectedRoots = input.topology?.ancestorProtectedPaths ?? input.protectedRoots ?? roots.map((root) => root.path);
  const excluded = (path: string) => containsProtectedRoot(path, protectedRoots) || owningTier(path, roots) === "trash";
  const quarantined: RawDirEntry[] = [];
  const groups = new Map<string, GroupedEntry[]>();

  for (const root of input.roots) {
    for (const entry of input.entriesByRoot.get(root.path) ?? []) {
      if (entry.name.startsWith(".")) continue;
      if (excluded(entry.entryPath)) continue;
      if (entry.realPath !== null && excluded(entry.realPath)) continue;
      if (entry.brokenSymlink || entry.realPath === null) {
        quarantined.push(entry);
        continue;
      }
      if (!entry.isDirectory) continue;
      const key = normalizePosix(entry.realPath);
      const list = groups.get(key) ?? [];
      list.push({ entry, tier: root.tier });
      groups.set(key, list);
    }
  }

  const items: TryCatalogItem[] = [];
  for (const [realPath, grouped] of groups) {
    const codeEntries = grouped.filter((g) => g.tier === "code");
    const tryEntries = grouped.filter((g) => g.tier === "try");
    const owner = owningTier(realPath, roots);
    const insideCodeRoot = owner === "code" || (owner === null && codeEntries.length > 0);
    const tier: ProjectTier = insideCodeRoot ? "code" : "try";

    const graduatedAlias = tier === "code" ? tryEntries.find((g) => g.entry.isSymlink) : undefined;
    let primary: GroupedEntry;
    let basename: string;
    if (tier === "code" && codeEntries.length > 0) {
      primary = codeEntries.find((g) => !g.entry.isSymlink) ?? (codeEntries[0] as GroupedEntry);
      basename = primary.entry.name;
    } else if (tier === "code") {
      primary = grouped[0] as GroupedEntry;
      basename = basenamePosix(realPath);
    } else {
      primary = tryEntries.find((g) => !g.entry.isSymlink) ?? tryEntries[0] ?? grouped[0];
      basename = primary.entry.name;
    }
    const entryEntry = graduatedAlias ?? primary;
    const entryPath = normalizePosix(entryEntry.entry.entryPath);
    const aliasPaths = [
      ...new Set([entryPath, realPath, ...grouped.map((g) => normalizePosix(g.entry.entryPath))]),
    ];

    const { datePrefix, rest } = stripDatePrefix(basename);
    const mtimeMs = maxOf(grouped.map((g) => g.entry.mtimeMs));
    const ctimeMs = maxOf(grouped.map((g) => g.entry.ctimeMs));
    const diskActivityMs = maxOf(grouped.flatMap((g) => [g.entry.mtimeMs, g.entry.shallowActivityMs]));
    const diskProbeComplete = grouped.every((g) => g.entry.diskProbeComplete);

    const sessions = collectSessionClosure(snapshot, aliasPaths, input.resolvedPaths);
    const projectIds = [
      ...new Set([...sessions.projects.map((p) => p.projectId), ...sessions.workspaces.map((w) => w.projectId)]),
    ];
    const effectiveActivityMs = maxOf([
      diskActivityMs,
      ...sessions.workspaces.map((w) => w.activityAtMs),
      ...sessions.agents.map((a) => a.activityAtMs),
    ]);
    const gitKinds = grouped.map((g) => g.entry.gitKind);

    items.push({
      id: `${tier}:${realPath}`,
      tier,
      basename,
      displayName: rest,
      datePrefix,
      realPath,
      entryPath,
      aliasPaths,
      isSymlink: entryEntry.entry.isSymlink,
      graduatedFromTryName: graduatedAlias?.entry.name ?? null,
      isGitRepo: gitKinds.some((k) => k === "dir" || k === "file"),
      isGitWorktree: gitKinds.some((k) => k === "file"),
      deviceId: primary.entry.deviceId,
      mtimeMs,
      ctimeMs,
      diskActivityMs,
      diskProbeComplete,
      effectiveActivityMs,
      projectIds,
      workspaces: sessions.workspaces,
      agents: sessions.agents,
      aggregateState: computeAggregateState(sessions.workspaces, sessions.agents),
    });
  }

  items.sort((a, b) =>
    b.effectiveActivityMs !== a.effectiveActivityMs
      ? b.effectiveActivityMs - a.effectiveActivityMs
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0,
  );

  return {
    items,
    quarantined,
    rootErrors: input.rootErrors ?? [],
    observationComplete: snapshot.observationComplete,
  };
}

/** Finds the catalog item owning `targetPath` (any alias path). */
export function findCatalogItemByPath(items: readonly TryCatalogItem[], targetPath: string): TryCatalogItem | null {
  const normalized = normalizePosix(targetPath);
  return items.find((item) => item.aliasPaths.includes(normalized)) ?? null;
}

export interface CatalogServiceDeps {
  readonly fs: FilesystemPort;
  readonly host?: WorkspaceHostPort | null;
}

export class CatalogService {
  readonly #deps: CatalogServiceDeps;
  readonly #roots: readonly CatalogRoot[];
  readonly #configuredRoots: readonly TypedRoot[];

  constructor(deps: CatalogServiceDeps, config: CatalogRootConfig) {
    this.#deps = deps;
    this.#configuredRoots = configuredRoots(config);
    this.#roots = scanRoots(this.#configuredRoots);
  }

  get roots(): readonly CatalogRoot[] {
    return this.#roots;
  }

  /** Lists every root with isolated failures, observes the host and merges. */
  async scan(): Promise<CatalogSnapshot> {
    const entriesByRoot = new Map<string, readonly RawDirEntry[]>();
    const rootErrors: { rootPath: string; message: string }[] = [];
    for (const root of this.#roots) {
      try {
        entriesByRoot.set(root.path, await this.#deps.fs.listEntries(root.path));
      } catch (error) {
        rootErrors.push({ rootPath: root.path, message: errorMessage(error) });
      }
    }
    const snapshot = await observeHostSafely(this.#deps.host);
    const resolvedPaths = await resolveSnapshotPaths(this.#deps.fs, snapshot);
    const topology = await resolveRootTopology(this.#deps.fs, this.#configuredRoots);
    return buildCatalog({ topology, roots: this.#roots, entriesByRoot, snapshot, rootErrors, resolvedPaths });
  }
}
