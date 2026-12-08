/**
 * Multi-root catalog scanner: tries + code + extra code roots, broken symlink
 * quarantine, graduated-symlink folding by canonical realPath, alias-union
 * live state merge and C6 unified activity computation.
 */

import { containsProtectedRoot, errorMessage, isAgentBusy, normalizeRoot, resolveProtectedRoots } from "./guards.ts";
import { stripDatePrefix } from "./naming.ts";
import { basenamePosix, isStrictSubpath, normalizePosix } from "./posix-path.ts";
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
  const roots: CatalogRoot[] = [];
  const seen = new Set<string>();
  const push = (path: string, tier: ProjectTier, label: string): void => {
    const normalized = normalizeRoot(path, label);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    roots.push({ path: normalized, tier });
  };
  push(config.triesRoot, "try", "triesRoot");
  push(config.codeRoot, "code", "codeRoot");
  for (const extra of config.extraCodeRoots ?? []) push(extra, "code", "extraCodeRoots[]");
  return roots;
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
  const codeRootPaths = input.roots.filter((r) => r.tier === "code").map((r) => r.path);
  const tryRootPaths = input.roots.filter((r) => r.tier === "try").map((r) => r.path);
  const protectedRoots = input.protectedRoots ?? input.roots.map((r) => r.path);
  const quarantined: RawDirEntry[] = [];
  const groups = new Map<string, GroupedEntry[]>();

  for (const root of input.roots) {
    for (const entry of input.entriesByRoot.get(root.path) ?? []) {
      if (entry.name.startsWith(".")) continue;
      if (containsProtectedRoot(entry.entryPath, protectedRoots)) continue;
      if (entry.realPath !== null && containsProtectedRoot(entry.realPath, protectedRoots)) continue;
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
    const insideCodeRoot =
      codeRootPaths.some((root) => isStrictSubpath(root, realPath)) &&
      !tryRootPaths.some((root) => isStrictSubpath(root, realPath));
    const tier: ProjectTier = codeEntries.length > 0 || insideCodeRoot ? "code" : "try";

    const graduatedAlias = tier === "code" ? tryEntries.find((g) => g.entry.isSymlink) : undefined;
    let primary: GroupedEntry;
    let basename: string;
    if (codeEntries.length > 0) {
      primary = codeEntries.find((g) => !g.entry.isSymlink) ?? (codeEntries[0] as GroupedEntry);
      basename = primary.entry.name;
    } else if (tier === "code") {
      primary = grouped[0] as GroupedEntry;
      basename = basenamePosix(realPath);
    } else {
      primary = grouped.find((g) => !g.entry.isSymlink) ?? (grouped[0] as GroupedEntry);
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
  readonly #protectedRoots: readonly string[];

  constructor(deps: CatalogServiceDeps, config: CatalogRootConfig) {
    this.#deps = deps;
    this.#roots = resolveCatalogRoots(config);
    this.#protectedRoots = this.#roots.map((root) => root.path).concat(config.trashRoot ?? []);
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
    const protectedRoots = await resolveProtectedRoots(this.#deps.fs, this.#protectedRoots);
    return buildCatalog({ protectedRoots, roots: this.#roots, entriesByRoot, snapshot, rootErrors, resolvedPaths });
  }
}
