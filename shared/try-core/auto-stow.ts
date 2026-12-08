/**
 * Whole-projectId stow evaluator (pure, deterministic) and the shared
 * two-phase stow executor used by both the sweeper and manual stow.
 *
 * Stage 1 (Paseo 0.15.2) contract: background schedulers only call the
 * read-only `computeCandidates()` (dry run). Mutating stow runs exclusively on
 * explicit user action, under the dedicated stow fence lock, and remains
 * best-effort against concurrent external host mutations until Stage 2 adds
 * daemon-side CAS preconditions.
 */

import { observeHostSafely } from "./catalog-service.ts";
import {
  AsyncLockRegistry,
  STOW_FENCE_KEY,
  TryCoreError,
  containsProtectedRoot,
  resolveProtectedRoots,
  describeActivityBlockers,
  errorMessage,
  normalizeRoot,
} from "./guards.ts";
import type { LockAcquireOptions } from "./guards.ts";
import { isAbsolutePosix, isStrictSubpath, normalizePosix } from "./posix-path.ts";
import { collectProjectMembers, resolveSnapshotPaths } from "./session-graph.ts";
import type { ProjectMembers, ResolvedPathMap } from "./session-graph.ts";
import type {
  AutoStowBlockReason,
  AutoStowDecision,
  AutoStowReport,
  FilesystemPort,
  HostSnapshot,
  ShallowActivityProbe,
  StowExecutionResult,
  StowPlan,
  WorkspaceHostPort,
} from "./types.ts";

export interface AutoStowEvaluationInput {
  readonly snapshot: HostSnapshot;
  /** Configured triesRoot plus its canonical realpath when different. */
  readonly triesRoots: readonly string[];
  readonly protectedRoots?: readonly string[];
  readonly nowMs: number;
  readonly idleThresholdMs: number;
  /** C6 disk probes keyed by normalized absolute path (ignored in manual mode). */
  readonly diskProbes: ReadonlyMap<string, ShallowActivityProbe>;
  /**
   * Best-effort canonical realpaths keyed by normalized raw path (project roots,
   * workspace cwds, agent cwds). When provided, every member path must resolve
   * inside triesRoot and agents bind to projects through symlink aliases.
   */
  readonly resolvedPaths?: ResolvedPathMap;
  /** Restrict evaluation to these projects. */
  readonly onlyProjectIds?: readonly string[];
  /**
   * `"auto"` (default) additionally requires complete C6 disk probes and an
   * idle period above the threshold; `"manual"` (explicit user stow) skips the
   * time threshold but keeps every structural / activity blocker.
   */
  readonly mode?: "auto" | "manual";
}

type SkippedEntry = StowExecutionResult["skipped"][number];

function finiteMax(values: readonly (number | null | undefined)[]): number | null {
  let best: number | null = null;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && (best === null || value > best)) best = value;
  }
  return best;
}

function insideAnyRoot(path: string, roots: readonly string[]): boolean {
  return isAbsolutePosix(path) && roots.some((root) => isStrictSubpath(root, path));
}

function protectsMember(paths: readonly string[], roots: readonly string[], resolved?: ResolvedPathMap): boolean {
  return paths.some((path) => containsProtectedRoot(path, roots) || containsProtectedRoot(resolved?.get(path) ?? path, roots));
}

/** Evaluates one whole project; every blocker is collected independently. */
export function evaluateProjectStow(members: ProjectMembers, input: AutoStowEvaluationInput): AutoStowDecision {
  const mode = input.mode ?? "auto";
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

  if (protectsMember(paths, input.protectedRoots ?? input.triesRoots, input.resolvedPaths)) {
    block("outside_tries_root", "project or workspace contains a protected root");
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

  const diskTimes: (number | null)[] = [];
  if (mode === "auto") {
    // C6: disk probes for every member path must be complete.
    if (paths.length === 0) block("disk_probe_incomplete", "no member path to probe");
    for (const path of paths) {
      const probe = input.diskProbes.get(path);
      if (probe === undefined || !probe.complete) {
        block("disk_probe_incomplete", `disk probe incomplete for ${path}`);
        continue;
      }
      diskTimes.push(probe.maxMtimeMs);
    }
  }

  const effectiveActivityMs = finiteMax([
    ...diskTimes,
    ...workspaces.map((w) => w.activityAtMs),
    ...agents.map((a) => a.activityAtMs),
  ]);
  const idleMs = effectiveActivityMs === null ? null : input.nowMs - effectiveActivityMs;
  if (mode === "auto") {
    if (idleMs === null) {
      block("activity_unknown", "no disk or host activity timestamp available");
    } else if (idleMs < input.idleThresholdMs) {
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
  const decisions = collectProjectMembers(input.snapshot, input.resolvedPaths)
    .filter((m) => only === null || only.has(m.project.projectId))
    .map((m) => evaluateProjectStow(m, input));
  return {
    observationComplete: input.snapshot.observationComplete,
    decisions,
    candidates: decisions.flatMap((d) => (d.plan === null ? [] : [d.plan])),
  };
}

/** Re-evaluates the given projects against a fresh snapshot. */
export type StowEvaluator = (snapshot: HostSnapshot, onlyProjectIds?: readonly string[]) => Promise<AutoStowReport>;

export interface TwoPhaseStowOptions {
  /** Manual stow: refuse every mutation unless ALL requested projects are eligible. */
  readonly requireAll?: boolean;
}

/**
 * Shared two-phase stow (caller must hold the stow fence):
 * phase A archives the idle non-managed member workspaces; phase B re-observes
 * the host, re-evaluates, and unregisters the project only when it has zero
 * remaining workspaces and is still eligible. Files are never touched.
 */
export async function runTwoPhaseStow(
  host: WorkspaceHostPort,
  evaluate: StowEvaluator,
  projectIds?: readonly string[],
  options: TwoPhaseStowOptions = {},
): Promise<StowExecutionResult> {
  const stowedProjectIds: string[] = [];
  const archivedWorkspaceIds: string[] = [];
  const skipped: SkippedEntry[] = [];

  const first = await evaluate(await observeHostSafely(host), projectIds);
  if (!first.observationComplete) {
    for (const id of projectIds ?? []) {
      skipped.push({
        projectId: id,
        reasons: ["observation_incomplete"],
        details: ["host observation incomplete"],
        stage: "precheck",
      });
    }
    return { stowedProjectIds, archivedWorkspaceIds, skipped };
  }
  const seen = new Set(first.decisions.map((d) => d.projectId));
  for (const id of projectIds ?? []) {
    if (!seen.has(id)) skipped.push({ projectId: id, reasons: [], details: ["project not found in host"], stage: "precheck" });
  }
  for (const decision of first.decisions) {
    if (decision.plan === null && projectIds !== undefined) {
      skipped.push({ projectId: decision.projectId, reasons: decision.reasons, details: decision.details, stage: "precheck" });
    }
  }
  if (options.requireAll === true && skipped.length > 0) {
    return { stowedProjectIds, archivedWorkspaceIds, skipped };
  }

  for (const decision of first.decisions) {
    if (decision.plan === null) continue;
    const plan = decision.plan;
    // Phase A: archive member workspaces.
    let archiveFailed: string | null = null;
    for (const workspaceId of plan.archiveWorkspaceIds) {
      try {
        await host.archiveWorkspace(workspaceId);
        archivedWorkspaceIds.push(workspaceId);
      } catch (error) {
        archiveFailed = `archive ${workspaceId} failed: ${errorMessage(error)}`;
        break;
      }
    }
    if (archiveFailed !== null) {
      skipped.push({ projectId: plan.projectId, reasons: ["project_not_empty"], details: [archiveFailed], stage: "archive" });
      continue;
    }
    // Phase B: re-observe and confirm the project is empty and still eligible.
    const second = await evaluate(await observeHostSafely(host), [plan.projectId]);
    if (!second.observationComplete) {
      skipped.push({
        projectId: plan.projectId,
        reasons: ["observation_incomplete"],
        details: ["re-observation incomplete"],
        stage: "confirm",
      });
      continue;
    }
    const recheck = second.decisions.find((d) => d.projectId === plan.projectId);
    if (recheck === undefined) {
      skipped.push({ projectId: plan.projectId, reasons: [], details: ["project vanished before unregister"], stage: "confirm" });
      continue;
    }
    const remaining = recheck.plan?.archiveWorkspaceIds.length ?? 0;
    if (recheck.plan === null || remaining > 0) {
      const reasons: AutoStowBlockReason[] = recheck.plan === null ? [...recheck.reasons] : ["project_not_empty"];
      skipped.push({
        projectId: plan.projectId,
        reasons,
        details: recheck.plan === null ? recheck.details : [`${remaining} workspace(s) remain or appeared after archive`],
        stage: "confirm",
      });
      continue;
    }
    try {
      await host.unregisterProjectKeepFiles(plan.projectId);
      stowedProjectIds.push(plan.projectId);
    } catch (error) {
      skipped.push({
        projectId: plan.projectId,
        reasons: [],
        details: [`unregister failed: ${errorMessage(error)}`],
        stage: "unregister",
      });
    }
  }
  return { stowedProjectIds, archivedWorkspaceIds, skipped };
}

/** Configured triesRoot plus its canonical realpath (best effort). */
export async function resolveTriesRoots(fs: Pick<FilesystemPort, "realpath">, triesRoot: string): Promise<string[]> {
  const roots = new Set<string>([normalizePosix(triesRoot)]);
  try {
    const real = normalizePosix(await fs.realpath(triesRoot));
    if (real !== "/") roots.add(real);
  } catch {
    // Missing triesRoot: nothing can be inside it anyway.
  }
  return [...roots];
}

export interface AutoStowConfig {
  readonly codeRoot?: string;
  readonly extraCodeRoots?: readonly string[];
  readonly trashRoot?: string;
  readonly triesRoot: string;
  readonly idleThresholdMs: number;
}

export interface AutoStowDeps {
  readonly fs: FilesystemPort;
  readonly host: WorkspaceHostPort;
  /** Dedicated stow fence registry (shared with manual stow, never the lifecycle write locks). */
  readonly fenceLocks?: AsyncLockRegistry;
  readonly now?: () => number;
}

export class AutoStowService {
  readonly #fs: FilesystemPort;
  readonly #host: WorkspaceHostPort;
  readonly #fence: AsyncLockRegistry;
  readonly #now: () => number;
  readonly #triesRoot: string;
  readonly #protectedRoots: readonly string[];
  readonly #idleThresholdMs: number;

  constructor(deps: AutoStowDeps, config: AutoStowConfig) {
    assertThreshold(config.idleThresholdMs);
    this.#fs = deps.fs;
    this.#host = deps.host;
    this.#fence = deps.fenceLocks ?? new AsyncLockRegistry();
    this.#now = deps.now ?? (() => Date.now());
    this.#triesRoot = normalizeRoot(config.triesRoot, "triesRoot");
    const roots = [this.#triesRoot, ...(config.extraCodeRoots ?? [])];
    if (config.codeRoot !== undefined) roots.push(config.codeRoot);
    if (config.trashRoot !== undefined) roots.push(config.trashRoot);
    this.#protectedRoots = roots;
    this.#idleThresholdMs = config.idleThresholdMs;
  }

  get fenceLocks(): AsyncLockRegistry {
    return this.#fence;
  }

  /** Read-only: realpaths every host path and C6-probes projects inside triesRoot. */
  async #evaluate(snapshot: HostSnapshot, onlyProjectIds?: readonly string[]): Promise<AutoStowReport> {
    const triesRoots = await resolveTriesRoots(this.#fs, this.#triesRoot);
    const protectedRoots = await resolveProtectedRoots(this.#fs, this.#protectedRoots);
    const diskProbes = new Map<string, ShallowActivityProbe>();
    const resolvedPaths = await resolveSnapshotPaths(this.#fs, snapshot, triesRoots);
    if (snapshot.observationComplete) {
      const only = onlyProjectIds === undefined ? null : new Set(onlyProjectIds);
      for (const members of collectProjectMembers(snapshot, resolvedPaths)) {
        if (only !== null && !only.has(members.project.projectId)) continue;
        if (protectsMember(members.paths, protectedRoots, resolvedPaths)) continue;
        if (!members.paths.every((p) => insideAnyRoot(p, triesRoots))) continue;
        for (const path of members.paths) {
          if (diskProbes.has(path)) continue;
          try {
            diskProbes.set(path, await this.#fs.probeShallowActivity(path));
          } catch {
            diskProbes.set(path, { path, maxMtimeMs: null, complete: false, probedCount: 0 });
          }
        }
      }
    }
    return evaluateAutoStow({
      snapshot,
      triesRoots,
      protectedRoots,
      nowMs: this.#now(),
      idleThresholdMs: this.#idleThresholdMs,
      diskProbes,
      resolvedPaths,
      mode: "auto",
      ...(onlyProjectIds !== undefined ? { onlyProjectIds } : {}),
    });
  }

  /** 100% read-only dry run (safe for background timers). */
  async computeCandidates(): Promise<AutoStowReport> {
    const snapshot = await observeHostSafely(this.#host);
    return this.#evaluate(snapshot);
  }

  /** Explicit, user-triggered two-phase stow under the stow fence. */
  async stowProjects(
    projectIds?: readonly string[],
    lockOptions: LockAcquireOptions = {},
  ): Promise<StowExecutionResult> {
    return this.#fence.runExclusive(
      [STOW_FENCE_KEY],
      () => runTwoPhaseStow(this.#host, (snapshot, only) => this.#evaluate(snapshot, only), projectIds),
      lockOptions,
    );
  }
}
