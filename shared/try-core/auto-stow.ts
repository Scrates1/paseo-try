/**
 * Whole-projectId auto-stow evaluator (pure, deterministic) and the explicit
 * two-phase stow executor.
 *
 * Stage 1 (Paseo 0.15.2) contract: background schedulers only call the
 * read-only `computeCandidates()` (dry run). Mutating `stowProjects()` runs
 * exclusively on explicit user action, under the dedicated stow fence lock,
 * and remains best-effort against concurrent external host mutations until
 * Stage 2 adds daemon-side CAS preconditions.
 */

import { observeHostSafely } from "./catalog-service.ts";
import { AsyncLockRegistry, TryCoreError, describeActivityBlockers, errorMessage, normalizeRoot } from "./guards.ts";
import type { LockAcquireOptions } from "./guards.ts";
import { isAbsolutePosix, isSameOrSubpath, isStrictSubpath, normalizePosix } from "./posix-path.ts";
import type {
  AutoStowBlockReason,
  AutoStowDecision,
  AutoStowReport,
  FilesystemPort,
  HostProjectRecord,
  HostSnapshot,
  LiveAgentSummary,
  LiveWorkspaceSummary,
  ShallowActivityProbe,
  StowExecutionResult,
  StowPlan,
  WorkspaceHostPort,
} from "./types.ts";

/** Single fence key shared by explicit stow and the host `waits: true` hooks. */
export const STOW_FENCE_KEY = "stow:fence";

export interface AutoStowEvaluationInput {
  readonly snapshot: HostSnapshot;
  /** Configured triesRoot plus its canonical realpath when different. */
  readonly triesRoots: readonly string[];
  readonly nowMs: number;
  readonly idleThresholdMs: number;
  /** C6 disk probes keyed by normalized absolute path. */
  readonly diskProbes: ReadonlyMap<string, ShallowActivityProbe>;
  /** Optional canonical realpaths keyed by normalized path (`null` = unresolvable). */
  readonly resolvedPaths?: ReadonlyMap<string, string | null>;
  /** Restrict evaluation to these projects. */
  readonly onlyProjectIds?: readonly string[];
}

export interface ProjectMembers {
  readonly project: HostProjectRecord;
  readonly workspaces: readonly LiveWorkspaceSummary[];
  readonly agents: readonly LiveAgentSummary[];
  /** Project root + every member workspace cwd (normalized, deduplicated). */
  readonly paths: readonly string[];
}

function finiteMax(values: readonly (number | null | undefined)[]): number | null {
  let best: number | null = null;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && (best === null || value > best)) best = value;
  }
  return best;
}

/** Groups the whole projectId: project record, member workspaces and bound agents. */
export function collectProjectMembers(snapshot: HostSnapshot): ProjectMembers[] {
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
    const paths = [
      ...new Set(
        [project.rootPath, ...workspaces.map((w) => w.cwd)].filter((p) => p !== "").map((p) => normalizePosix(p)),
      ),
    ];
    const rootPath = project.rootPath === "" ? null : normalizePosix(project.rootPath);
    const agents = snapshot.agents.filter(
      (a) =>
        (a.workspaceId !== null && workspaceIds.has(a.workspaceId)) ||
        (rootPath !== null && rootPath !== "/" && isSameOrSubpath(rootPath, a.cwd)) ||
        workspaces.some((w) => normalizePosix(w.cwd) !== "/" && isSameOrSubpath(w.cwd, a.cwd)),
    );
    out.push({ project, workspaces, agents, paths });
  }
  out.sort((a, b) => (a.project.projectId < b.project.projectId ? -1 : a.project.projectId > b.project.projectId ? 1 : 0));
  return out;
}

function insideAnyRoot(path: string, roots: readonly string[]): boolean {
  return isAbsolutePosix(path) && roots.some((root) => isStrictSubpath(root, path));
}

/** Evaluates one whole project; every blocker is collected independently. */
export function evaluateProjectStow(members: ProjectMembers, input: AutoStowEvaluationInput): AutoStowDecision {
  const reasons = new Set<AutoStowBlockReason>();
  const details: string[] = [];
  const block = (reason: AutoStowBlockReason, detail: string): void => {
    reasons.add(reason);
    details.push(detail);
  };
  const { project, workspaces, agents, paths } = members;

  if (!input.snapshot.observationComplete) {
    block("observation_incomplete", "host observation incomplete (fail closed)");
  }

  // Containment: project root and every member workspace must live inside triesRoot.
  if (project.rootPath === "" || !insideAnyRoot(project.rootPath, input.triesRoots)) {
    block("outside_tries_root", `project root ${project.rootPath || "<unknown>"} is not inside triesRoot`);
  }
  for (const ws of workspaces) {
    if (!insideAnyRoot(ws.cwd, input.triesRoots)) {
      block("outside_tries_root", `workspace ${ws.workspaceId} cwd ${ws.cwd} is not inside triesRoot`);
    }
    if (ws.isPaseoManagedWorktree) {
      block("managed_worktree", `workspace ${ws.workspaceId} is a Paseo-managed worktree`);
    }
  }
  if (input.resolvedPaths !== undefined) {
    for (const path of paths) {
      const resolved = input.resolvedPaths.get(path);
      if (resolved === undefined || resolved === null) {
        block("disk_probe_incomplete", `cannot resolve canonical path of ${path}`);
      } else if (!insideAnyRoot(resolved, input.triesRoots)) {
        block("outside_tries_root", `${path} resolves outside triesRoot (${resolved})`);
      }
    }
  }

  // Host activity blockers (pins, archiving, busy buckets, scripts, terminals, agents).
  for (const blocker of describeActivityBlockers(workspaces, agents)) block(blocker.reason, blocker.detail);

  // C6: disk probes for every member path must be complete.
  const diskTimes: (number | null)[] = [];
  if (paths.length === 0) block("disk_probe_incomplete", "no member path to probe");
  for (const path of paths) {
    const probe = input.diskProbes.get(path);
    if (probe === undefined || !probe.complete) {
      block("disk_probe_incomplete", `disk probe incomplete for ${path}`);
      continue;
    }
    diskTimes.push(probe.maxMtimeMs);
  }

  const effectiveActivityMs = finiteMax([
    ...diskTimes,
    ...workspaces.map((w) => w.activityAtMs),
    ...agents.map((a) => a.activityAtMs),
  ]);
  let idleMs: number | null = null;
  if (effectiveActivityMs === null) {
    block("activity_unknown", "no disk or host activity timestamp available");
  } else {
    idleMs = input.nowMs - effectiveActivityMs;
    if (idleMs < input.idleThresholdMs) {
      block(
        "recently_active",
        `last activity ${Math.max(0, Math.round(idleMs / 1000))}s ago < threshold ${Math.round(input.idleThresholdMs / 1000)}s`,
      );
    }
  }

  const eligible = reasons.size === 0;
  const plan: StowPlan | null = eligible
    ? {
        projectId: project.projectId,
        projectRootPath: normalizePosix(project.rootPath),
        archiveWorkspaceIds: workspaces.map((w) => w.workspaceId),
        unregisterProjectAfterArchive: true,
      }
    : null;
  return {
    projectId: project.projectId,
    projectRootPath: project.rootPath,
    eligible,
    reasons: [...reasons],
    details,
    effectiveActivityMs,
    idleMs,
    plan,
  };
}

function assertThreshold(idleThresholdMs: number): void {
  if (!Number.isFinite(idleThresholdMs) || idleThresholdMs <= 0) {
    throw new TryCoreError("ERR_INVALID_INPUT", "idleThresholdMs must be a positive finite number");
  }
}

/** Pure whole-snapshot evaluation. */
export function evaluateAutoStow(input: AutoStowEvaluationInput): AutoStowReport {
  assertThreshold(input.idleThresholdMs);
  const only = input.onlyProjectIds === undefined ? null : new Set(input.onlyProjectIds);
  const decisions = collectProjectMembers(input.snapshot)
    .filter((m) => only === null || only.has(m.project.projectId))
    .map((m) => evaluateProjectStow(m, input));
  return {
    observationComplete: input.snapshot.observationComplete,
    decisions,
    candidates: decisions.flatMap((d) => (d.plan === null ? [] : [d.plan])),
  };
}

export interface AutoStowConfig {
  readonly triesRoot: string;
  readonly idleThresholdMs: number;
}

export interface AutoStowDeps {
  readonly fs: FilesystemPort;
  readonly host: WorkspaceHostPort;
  /** Dedicated stow fence registry (never the lifecycle write-lock registry). */
  readonly fenceLocks?: AsyncLockRegistry;
  readonly now?: () => number;
}

export class AutoStowService {
  readonly #fs: FilesystemPort;
  readonly #host: WorkspaceHostPort;
  readonly #fence: AsyncLockRegistry;
  readonly #now: () => number;
  readonly #triesRoot: string;
  readonly #idleThresholdMs: number;

  constructor(deps: AutoStowDeps, config: AutoStowConfig) {
    assertThreshold(config.idleThresholdMs);
    this.#fs = deps.fs;
    this.#host = deps.host;
    this.#fence = deps.fenceLocks ?? new AsyncLockRegistry();
    this.#now = deps.now ?? (() => Date.now());
    this.#triesRoot = normalizeRoot(config.triesRoot, "triesRoot");
    this.#idleThresholdMs = config.idleThresholdMs;
  }

  get fenceLocks(): AsyncLockRegistry {
    return this.#fence;
  }

  async #triesRoots(): Promise<string[]> {
    const roots = new Set<string>([this.#triesRoot]);
    try {
      const real = normalizePosix(await this.#fs.realpath(this.#triesRoot));
      if (real !== "/") roots.add(real);
    } catch {
      // Missing triesRoot: nothing can be inside it anyway.
    }
    return [...roots];
  }

  /** Probes (read-only) every member path of projects that live inside triesRoot. */
  async #evaluate(snapshot: HostSnapshot, onlyProjectIds?: readonly string[]): Promise<AutoStowReport> {
    const triesRoots = await this.#triesRoots();
    const diskProbes = new Map<string, ShallowActivityProbe>();
    const resolvedPaths = new Map<string, string | null>();
    if (snapshot.observationComplete) {
      const only = onlyProjectIds === undefined ? null : new Set(onlyProjectIds);
      for (const members of collectProjectMembers(snapshot)) {
        if (only !== null && !only.has(members.project.projectId)) continue;
        if (!members.paths.every((p) => insideAnyRoot(p, triesRoots))) continue;
        for (const path of members.paths) {
          if (diskProbes.has(path)) continue;
          try {
            const probe = await this.#fs.probeShallowActivity(path);
            diskProbes.set(path, probe);
          } catch {
            diskProbes.set(path, { path, maxMtimeMs: null, complete: false, probedCount: 0 });
          }
          try {
            const lst = await this.#fs.lstatEntry(path);
            resolvedPaths.set(path, lst === null ? null : normalizePosix(await this.#fs.realpath(path)));
          } catch {
            resolvedPaths.set(path, null);
          }
        }
      }
    }
    return evaluateAutoStow({
      snapshot,
      triesRoots,
      nowMs: this.#now(),
      idleThresholdMs: this.#idleThresholdMs,
      diskProbes,
      resolvedPaths,
      ...(onlyProjectIds !== undefined ? { onlyProjectIds } : {}),
    });
  }

  /** 100% read-only dry run (safe for background timers). */
  async computeCandidates(): Promise<AutoStowReport> {
    const snapshot = await observeHostSafely(this.#host);
    return this.#evaluate(snapshot);
  }

  /**
   * Explicit, user-triggered two-phase stow under the stow fence:
   * phase 1 archives idle non-managed member workspaces; phase 2 re-observes,
   * re-probes and re-evaluates, and unregisters the project only if it is now
   * empty and still eligible. Files are never touched.
   */
  async stowProjects(
    projectIds?: readonly string[],
    lockOptions: LockAcquireOptions = {},
  ): Promise<StowExecutionResult> {
    return this.#fence.runExclusive(
      [STOW_FENCE_KEY],
      async () => {
        const stowedProjectIds: string[] = [];
        const archivedWorkspaceIds: string[] = [];
        const skipped: StowExecutionResult["skipped"][number][] = [];

        const first = await this.#evaluate(await observeHostSafely(this.#host), projectIds);
        if (!first.observationComplete) {
          for (const id of projectIds ?? []) {
            skipped.push({ projectId: id, reasons: ["observation_incomplete"], details: ["host observation incomplete"] });
          }
          return { stowedProjectIds, archivedWorkspaceIds, skipped };
        }
        const seen = new Set(first.decisions.map((d) => d.projectId));
        for (const id of projectIds ?? []) {
          if (!seen.has(id)) skipped.push({ projectId: id, reasons: [], details: ["project not found in host"] });
        }

        for (const decision of first.decisions) {
          if (decision.plan === null) {
            if (projectIds !== undefined) {
              skipped.push({ projectId: decision.projectId, reasons: decision.reasons, details: decision.details });
            }
            continue;
          }
          const plan = decision.plan;
          // Phase 1: archive member workspaces.
          let archiveFailed: string | null = null;
          for (const workspaceId of plan.archiveWorkspaceIds) {
            try {
              await this.#host.archiveWorkspace(workspaceId);
              archivedWorkspaceIds.push(workspaceId);
            } catch (error) {
              archiveFailed = `archive ${workspaceId} failed: ${errorMessage(error)}`;
              break;
            }
          }
          if (archiveFailed !== null) {
            skipped.push({ projectId: plan.projectId, reasons: ["project_not_empty"], details: [archiveFailed] });
            continue;
          }
          // Phase 2: re-observe and confirm the project is empty and still eligible.
          const second = await this.#evaluate(await observeHostSafely(this.#host), [plan.projectId]);
          const recheck = second.decisions.find((d) => d.projectId === plan.projectId);
          if (!second.observationComplete) {
            skipped.push({ projectId: plan.projectId, reasons: ["observation_incomplete"], details: ["re-observation incomplete"] });
            continue;
          }
          if (recheck === undefined) {
            skipped.push({ projectId: plan.projectId, reasons: [], details: ["project vanished before unregister"] });
            continue;
          }
          if (recheck.plan === null || recheck.plan.archiveWorkspaceIds.length > 0) {
            const reasons: AutoStowBlockReason[] =
              recheck.plan !== null ? ["project_not_empty"] : [...recheck.reasons];
            skipped.push({
              projectId: plan.projectId,
              reasons,
              details: recheck.plan !== null ? ["workspaces remain after archive"] : recheck.details,
            });
            continue;
          }
          try {
            await this.#host.unregisterProjectKeepFiles(plan.projectId);
            stowedProjectIds.push(plan.projectId);
          } catch (error) {
            skipped.push({
              projectId: plan.projectId,
              reasons: [],
              details: [`unregister failed: ${errorMessage(error)}`],
            });
          }
        }
        return { stowedProjectIds, archivedWorkspaceIds, skipped };
      },
      lockOptions,
    );
  }
}
