import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AutoStowService, evaluateAutoStow } from "../shared/try-core/auto-stow.ts";
import type { AutoStowEvaluationInput } from "../shared/try-core/auto-stow.ts";
import { AsyncLockRegistry, STOW_FENCE_KEY, isTryCoreError } from "../shared/try-core/guards.ts";
import type {
  AutoStowBlockReason,
  HostProjectRecord,
  LiveAgentSummary,
  LiveWorkspaceSummary,
  ShallowActivityProbe,
} from "../shared/try-core/types.ts";
import { FakeHost, MemoryFs, makeAgent, makeProject, makeWorkspace } from "./fakes.ts";

const HOUR = 3_600_000;
const NOW = 10_000 * HOUR;
const OLD = NOW - 48 * HOUR;
const TRIES = "/w/tries";
const CODE = "/w/code";
const THRESHOLD = 12 * HOUR;

function probe(path: string, maxMtimeMs: number | null = OLD, complete = true): ShallowActivityProbe {
  return { path, maxMtimeMs, complete, probedCount: 3 };
}

function input(parts: {
  projects: HostProjectRecord[];
  workspaces?: LiveWorkspaceSummary[];
  agents?: LiveAgentSummary[];
  probes?: ShallowActivityProbe[];
  observationComplete?: boolean;
}): AutoStowEvaluationInput {
  const workspaces = parts.workspaces ?? [];
  const probes =
    parts.probes ??
    [...new Set([...parts.projects.map((p) => p.rootPath), ...workspaces.map((w) => w.cwd)])].map((p) => probe(p));
  return {
    snapshot: {
      observationComplete: parts.observationComplete ?? true,
      observedAtMs: NOW,
      projects: parts.projects,
      workspaces,
      agents: parts.agents ?? [],
      errors: [],
    },
    triesRoots: [TRIES],
    nowMs: NOW,
    idleThresholdMs: THRESHOLD,
    diskProbes: new Map(probes.map((p) => [p.path, p])),
  };
}

function reasonsOf(report: ReturnType<typeof evaluateAutoStow>, projectId: string): readonly AutoStowBlockReason[] {
  const decision = report.decisions.find((d) => d.projectId === projectId);
  assert.ok(decision !== undefined, `decision for ${projectId}`);
  return decision.reasons;
}

const ROOT = `${TRIES}/2026-12-01-exp`;

describe("auto-stow evaluator: whole-projectId decisions", () => {
  it("produces a two-phase plan for an idle tries project", () => {
    const report = evaluateAutoStow(
      input({
        projects: [makeProject("p", ROOT)],
        workspaces: [
          makeWorkspace({ workspaceId: "w1", cwd: ROOT, projectId: "p", activityAtMs: OLD }),
          makeWorkspace({ workspaceId: "w2", cwd: `${ROOT}/sub`, projectId: "p", activityAtMs: OLD }),
        ],
      }),
    );
    assert.equal(report.candidates.length, 1);
    assert.deepEqual(report.candidates[0], {
      projectId: "p",
      projectRootPath: ROOT,
      archiveWorkspaceIds: ["w1", "w2"],
      unregisterProjectAfterArchive: true,
    });
    assert.deepEqual(reasonsOf(report, "p"), []);
  });

  it("blocks the whole project when any member lives outside triesRoot (mixed areas)", () => {
    const report = evaluateAutoStow(
      input({
        projects: [makeProject("p", ROOT), makeProject("code", `${CODE}/foo`)],
        workspaces: [
          makeWorkspace({ workspaceId: "w1", cwd: ROOT, projectId: "p" }),
          makeWorkspace({ workspaceId: "w2", cwd: `${CODE}/foo-wt`, projectId: "p" }),
        ],
      }),
    );
    assert.ok(reasonsOf(report, "p").includes("outside_tries_root"));
    assert.ok(reasonsOf(report, "code").includes("outside_tries_root"));
    assert.equal(report.candidates.length, 0);
    const rootItself = evaluateAutoStow(input({ projects: [makeProject("root", TRIES)] }));
    assert.ok(reasonsOf(rootItself, "root").includes("outside_tries_root"));
  });

  it("blocks idle agents that still require attention", () => {
    const report = evaluateAutoStow(
      input({
        projects: [makeProject("p", ROOT)],
        workspaces: [makeWorkspace({ workspaceId: "w1", cwd: ROOT, projectId: "p" })],
        agents: [
          makeAgent({
            agentId: "a",
            cwd: ROOT,
            workspaceId: "w1",
            status: "idle",
            requiresAttention: true,
            attentionReason: "finished",
            activityAtMs: OLD,
          }),
        ],
      }),
    );
    assert.deepEqual(reasonsOf(report, "p"), ["agent_requires_attention"]);
  });

  it("blocks background workspaces with active agents (includeBackground visibility)", () => {
    const report = evaluateAutoStow(
      input({
        projects: [makeProject("p", ROOT)],
        workspaces: [makeWorkspace({ workspaceId: "bg", cwd: ROOT, projectId: "p", isBackground: true })],
        agents: [makeAgent({ agentId: "a", cwd: "/elsewhere", workspaceId: "bg", status: "running", isBackground: true, activityAtMs: OLD })],
      }),
    );
    assert.deepEqual(reasonsOf(report, "p"), ["agent_running"]);
    const initializing = evaluateAutoStow(
      input({
        projects: [makeProject("p", ROOT)],
        agents: [makeAgent({ agentId: "a", cwd: `${ROOT}/nested`, status: "initializing", activityAtMs: OLD })],
      }),
    );
    assert.deepEqual(reasonsOf(initializing, "p"), ["agent_running"], "cwd-bound agent without workspaceId");
  });

  it("blocks pins, archiving, scripts, terminals, busy buckets and pending permissions", () => {
    const cases: [Partial<LiveWorkspaceSummary>, AutoStowBlockReason][] = [
      [{ pinnedAt: OLD }, "pinned"],
      [{ archivingAt: OLD }, "archiving"],
      [{ hasRunningScripts: true }, "running_scripts"],
      [{ activeTerminalCount: 1 }, "active_terminals"],
      [{ status: "needs_input" }, "workspace_busy"],
      [{ status: "failed" }, "workspace_busy"],
      [{ status: "running" }, "workspace_busy"],
      [{ status: "attention" }, "workspace_busy"],
    ];
    for (const [overrides, reason] of cases) {
      const report = evaluateAutoStow(
        input({
          projects: [makeProject("p", ROOT)],
          workspaces: [makeWorkspace({ workspaceId: "w", cwd: ROOT, projectId: "p", ...overrides })],
        }),
      );
      assert.deepEqual(reasonsOf(report, "p"), [reason], JSON.stringify(overrides));
    }
    const pending = evaluateAutoStow(
      input({
        projects: [makeProject("p", ROOT)],
        agents: [makeAgent({ agentId: "a", cwd: ROOT, pendingPermissionCount: 1, activityAtMs: OLD })],
      }),
    );
    assert.deepEqual(reasonsOf(pending, "p"), ["agent_pending_permission"]);
  });

  it("blocks Paseo-managed worktrees", () => {
    const report = evaluateAutoStow(
      input({
        projects: [makeProject("p", ROOT)],
        workspaces: [makeWorkspace({ workspaceId: "w", cwd: `${ROOT}-wt`, projectId: "p", isPaseoManagedWorktree: true })],
      }),
    );
    assert.deepEqual(reasonsOf(report, "p"), ["managed_worktree"]);
  });

  it("C6: recent disk activity or recent host activity blocks; incomplete probes fail closed", () => {
    const recentDisk = evaluateAutoStow(
      input({ projects: [makeProject("p", ROOT)], probes: [probe(ROOT, NOW - HOUR)] }),
    );
    assert.deepEqual(reasonsOf(recentDisk, "p"), ["recently_active"]);
    const recentHost = evaluateAutoStow(
      input({
        projects: [makeProject("p", ROOT)],
        workspaces: [makeWorkspace({ workspaceId: "w", cwd: ROOT, projectId: "p", activityAtMs: NOW - 60_000 })],
      }),
    );
    assert.deepEqual(reasonsOf(recentHost, "p"), ["recently_active"]);
    const incomplete = evaluateAutoStow(
      input({ projects: [makeProject("p", ROOT)], probes: [probe(ROOT, OLD, false)] }),
    );
    assert.ok(reasonsOf(incomplete, "p").includes("disk_probe_incomplete"));
    const missingMember = evaluateAutoStow(
      input({
        projects: [makeProject("p", ROOT)],
        workspaces: [makeWorkspace({ workspaceId: "w", cwd: `${ROOT}/sub`, projectId: "p" })],
        probes: [probe(ROOT)],
      }),
    );
    assert.deepEqual(reasonsOf(missingMember, "p"), ["disk_probe_incomplete"]);
  });

  it("fails closed when the host observation is incomplete", () => {
    const report = evaluateAutoStow(input({ projects: [makeProject("p", ROOT)], observationComplete: false }));
    assert.equal(report.observationComplete, false);
    assert.ok(reasonsOf(report, "p").includes("observation_incomplete"));
    assert.equal(report.candidates.length, 0);
  });

  it("rejects invalid thresholds", () => {
    assert.throws(() => evaluateAutoStow({ ...input({ projects: [] }), idleThresholdMs: 0 }));
    assert.throws(() => evaluateAutoStow({ ...input({ projects: [] }), idleThresholdMs: Number.NaN }));
  });
});

function serviceSetup() {
  const fs = new MemoryFs();
  fs.addDir(TRIES);
  fs.addDir(CODE);
  const host = new FakeHost();
  const fenceLocks = new AsyncLockRegistry();
  const svc = new AutoStowService(
    { fs, host, fenceLocks, now: () => NOW },
    { triesRoot: TRIES, idleThresholdMs: THRESHOLD },
  );
  return { fs, host, svc, fenceLocks };
}

function hostMutations(host: FakeHost): string[] {
  return host.calls.filter((c) => c !== "observe");
}

describe("auto-stow service: read-only discovery and explicit two-phase stow", () => {
  it("computeCandidates is 100% read-only", async () => {
    const { fs, host, svc } = serviceSetup();
    fs.addDir(ROOT, { mtimeMs: OLD });
    host.projects = [makeProject("p", ROOT)];
    host.workspaces = [makeWorkspace({ workspaceId: "w", cwd: ROOT, projectId: "p", activityAtMs: OLD })];
    const report = await svc.computeCandidates();
    assert.equal(report.candidates.length, 1);
    assert.deepEqual(hostMutations(host), []);
    assert.deepEqual(fs.log, []);
  });

  it("C6: a recent .git/index or shallow child file mtime blocks stow", async () => {
    {
      const { fs, host, svc } = serviceSetup();
      fs.addDir(ROOT, { mtimeMs: OLD });
      fs.addDir(`${ROOT}/.git`, { mtimeMs: OLD });
      fs.addFile(`${ROOT}/.git/index`, { mtimeMs: NOW - HOUR });
      host.projects = [makeProject("p", ROOT)];
      const report = await svc.computeCandidates();
      assert.deepEqual(report.decisions[0]?.reasons, ["recently_active"]);
    }
    {
      const { fs, host, svc } = serviceSetup();
      fs.addDir(ROOT, { mtimeMs: OLD });
      fs.addFile(`${ROOT}/notes.md`, { mtimeMs: NOW - 2 * HOUR });
      host.projects = [makeProject("p", ROOT)];
      const report = await svc.computeCandidates();
      assert.deepEqual(report.decisions[0]?.reasons, ["recently_active"]);
    }
    {
      const { fs, host, svc } = serviceSetup();
      fs.addDir(ROOT, { mtimeMs: OLD });
      fs.probeFailures.add(ROOT);
      host.projects = [makeProject("p", ROOT)];
      const report = await svc.computeCandidates();
      assert.ok(report.decisions[0]?.reasons.includes("disk_probe_incomplete"));
      assert.equal(report.decisions[0]?.eligible, false);
      assert.equal(report.candidates.length, 0);
    }
  });

  it("refuses tries alias paths that resolve into codeRoot", async () => {
    const { fs, host, svc } = serviceSetup();
    fs.addDir(`${CODE}/foo`, { mtimeMs: OLD });
    fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
    host.projects = [makeProject("legacy", `${TRIES}/2026-11-01-foo`)];
    const report = await svc.computeCandidates();
    assert.ok(report.decisions[0]?.reasons.includes("outside_tries_root"));
    const result = await svc.stowProjects(["legacy"]);
    assert.deepEqual(result.stowedProjectIds, []);
    assert.deepEqual(hostMutations(host), []);
  });

  it("archives first, re-observes, then unregisters the empty project (files kept)", async () => {
    const { fs, host, svc } = serviceSetup();
    fs.addDir(ROOT, { mtimeMs: OLD });
    host.projects = [makeProject("p", ROOT)];
    host.workspaces = [
      makeWorkspace({ workspaceId: "w1", cwd: ROOT, projectId: "p", activityAtMs: OLD }),
      makeWorkspace({ workspaceId: "w2", cwd: ROOT, projectId: "p", activityAtMs: OLD }),
    ];
    const result = await svc.stowProjects();
    assert.deepEqual(result.stowedProjectIds, ["p"]);
    assert.deepEqual(result.archivedWorkspaceIds, ["w1", "w2"]);
    assert.deepEqual(host.calls, ["observe", "archive w1", "archive w2", "observe", "unregister p"]);
    assert.equal(await fs.exists(ROOT), true);
    assert.deepEqual(fs.log, []);
  });

  it("never unregisters when a workspace survives archive (project not empty)", async () => {
    const { fs, host, svc } = serviceSetup();
    fs.addDir(ROOT, { mtimeMs: OLD });
    host.projects = [makeProject("p", ROOT)];
    host.workspaces = [makeWorkspace({ workspaceId: "w1", cwd: ROOT, projectId: "p", activityAtMs: OLD })];
    host.stickyWorkspaceIds.add("w1");
    const result = await svc.stowProjects(["p"]);
    assert.deepEqual(result.stowedProjectIds, []);
    assert.deepEqual(result.skipped[0]?.reasons, ["project_not_empty"]);
    assert.ok(!host.calls.some((c) => c.startsWith("unregister")));
  });

  it("re-verifies activity between phases (agent appearing after archive blocks unregister)", async () => {
    const { fs, host, svc } = serviceSetup();
    fs.addDir(ROOT, { mtimeMs: OLD });
    host.projects = [makeProject("p", ROOT)];
    host.workspaces = [makeWorkspace({ workspaceId: "w1", cwd: ROOT, projectId: "p", activityAtMs: OLD })];
    const originalArchive = host.archiveWorkspace.bind(host);
    host.archiveWorkspace = async (id: string) => {
      await originalArchive(id);
      host.agents = [makeAgent({ agentId: "late", cwd: ROOT, status: "running", activityAtMs: NOW })];
    };
    const result = await svc.stowProjects(["p"]);
    assert.deepEqual(result.stowedProjectIds, []);
    assert.ok(result.skipped[0]?.reasons.includes("agent_running"));
    assert.ok(!host.calls.some((c) => c.startsWith("unregister")));
  });

  it("does nothing when observation fails", async () => {
    const { fs, host, svc } = serviceSetup();
    fs.addDir(ROOT, { mtimeMs: OLD });
    host.projects = [makeProject("p", ROOT)];
    host.failObserve = true;
    const result = await svc.stowProjects(["p"]);
    assert.deepEqual(result.skipped, [{ projectId: "p", reasons: ["observation_incomplete"], details: ["host observation incomplete"], stage: "precheck" }]);
    assert.deepEqual(hostMutations(host), []);
  });

  it("honors the dedicated stow fence (wait, timeout, abort)", async () => {
    const { fs, host, svc, fenceLocks } = serviceSetup();
    fs.addDir(ROOT, { mtimeMs: OLD });
    host.projects = [makeProject("p", ROOT)];
    const release = await fenceLocks.acquire([STOW_FENCE_KEY]);
    await assert.rejects(svc.stowProjects(["p"], { timeoutMs: 20 }), (e: unknown) => isTryCoreError(e, "ERR_LOCK_TIMEOUT"));
    const controller = new AbortController();
    const pendingAbort = svc.stowProjects(["p"], { signal: controller.signal });
    controller.abort();
    await assert.rejects(pendingAbort, (e: unknown) => isTryCoreError(e, "ERR_LOCK_ABORTED"));
    assert.deepEqual(hostMutations(host), []);
    const waiting = svc.stowProjects(["p"]);
    release();
    const result = await waiting;
    assert.deepEqual(result.stowedProjectIds, ["p"]);
    assert.equal(fenceLocks.isLocked(STOW_FENCE_KEY), false);
  });
});

// ---------------------------------------------------------------------------
// Cross-model review regressions (BLOCKER 2 & 3)
// ---------------------------------------------------------------------------

describe("regression B3: agents bound through symlink aliases (workspaceId = null)", () => {
  const A = `${TRIES}/a`;
  const ALIAS = `${TRIES}/alias`;

  it("pure evaluator binds alias-cwd agents via the canonical path map", () => {
    for (const agent of [
      makeAgent({ agentId: "loose", cwd: ALIAS, workspaceId: null, status: "running", activityAtMs: OLD }),
      makeAgent({
        agentId: "loose",
        cwd: ALIAS,
        workspaceId: null,
        status: "idle",
        requiresAttention: true,
        attentionReason: "finished",
        activityAtMs: OLD,
      }),
    ]) {
      const base = input({
        projects: [makeProject("p", A)],
        workspaces: [makeWorkspace({ workspaceId: "w", cwd: A, projectId: "p", activityAtMs: OLD })],
        agents: [agent],
      });
      const report = evaluateAutoStow({
        ...base,
        resolvedPaths: new Map([
          [A, A],
          [ALIAS, A],
          [TRIES, TRIES],
        ]),
      });
      const expected = agent.status === "running" ? "agent_running" : "agent_requires_attention";
      assert.deepEqual(reasonsOf(report, "p"), [expected]);
      assert.equal(report.candidates.length, 0);
    }
  });

  it("service resolves real symlinks: loose alias agent blocks discovery and explicit stow", async () => {
    for (const status of ["running", "idle"] as const) {
      const { fs, host, svc } = serviceSetup();
      fs.addDir(A, { mtimeMs: OLD });
      fs.addSymlink(ALIAS, A);
      host.projects = [makeProject("p", A)];
      host.workspaces = [makeWorkspace({ workspaceId: "w", cwd: A, projectId: "p", activityAtMs: OLD })];
      host.agents = [
        makeAgent({
          agentId: "loose",
          cwd: ALIAS,
          workspaceId: null,
          status,
          requiresAttention: status === "idle",
          activityAtMs: OLD,
        }),
      ];
      const report = await svc.computeCandidates();
      assert.equal(report.decisions[0]?.eligible, false, status);
      assert.ok(
        report.decisions[0]?.reasons.includes(status === "running" ? "agent_running" : "agent_requires_attention"),
        status,
      );
      const result = await svc.stowProjects(["p"]);
      assert.deepEqual(result.stowedProjectIds, [], status);
      assert.deepEqual(hostMutations(host), [], status);
    }
  });
});

describe("regression B2: whole projectId with an external managed worktree", () => {
  it("auto-stow blocks the project when its managed worktree lives outside triesRoot", async () => {
    const { fs, host, svc } = serviceSetup();
    fs.addDir(ROOT, { mtimeMs: OLD });
    host.projects = [makeProject("p1", ROOT)];
    host.workspaces = [
      makeWorkspace({ workspaceId: "ws-main", cwd: ROOT, projectId: "p1", pinnedAt: OLD, activityAtMs: OLD }),
      makeWorkspace({
        workspaceId: "ws-wt",
        cwd: "/h/.paseo/worktrees/0cx/feat-a",
        projectId: "p1",
        isPaseoManagedWorktree: true,
        status: "running",
        activityAtMs: OLD,
      }),
    ];
    host.agents = [
      makeAgent({ agentId: "ag", cwd: "/h/.paseo/worktrees/0cx/feat-a", workspaceId: "ws-wt", status: "running" }),
    ];
    const report = await svc.computeCandidates();
    const reasons = report.decisions[0]?.reasons ?? [];
    for (const reason of ["outside_tries_root", "managed_worktree", "pinned", "workspace_busy", "agent_running"] as const) {
      assert.ok(reasons.includes(reason), reason);
    }
    const result = await svc.stowProjects(["p1"]);
    assert.deepEqual(result.stowedProjectIds, []);
    assert.equal(result.skipped[0]?.stage, "precheck");
    assert.deepEqual(hostMutations(host), []);
  });
});

describe("stow ownership under nested and overlapping roots", () => {
  it("requires both paths of every project and workspace to belong to the try root", async () => {
    const fs = new MemoryFs();
    const host = new FakeHost();
    const code = `${TRIES}/code`;
    const extra = `${TRIES}/extra`;
    const trash = `${TRIES}/trash`;
    const alias = `${TRIES}/2026-11-01-my-app`;
    for (const dir of [code, extra, trash]) fs.addDir(`${dir}/my-app`);
    fs.addDir(ROOT);
    fs.addDir(`${TRIES}/safe`);
    fs.addSymlink(alias, `${code}/my-app`);
    fs.addSymlink(`${code}/outgoing`, ROOT);
    const paths = [`${code}/my-app`, `${extra}/my-app`, `${trash}/my-app`, alias, `${code}/outgoing`, ROOT];
    host.projects = [...paths.map((path) => makeProject(path, path)), makeProject("safe", `${TRIES}/safe`)];
    host.workspaces = [makeWorkspace({ projectId: ROOT, workspaceId: "sibling", cwd: alias })];
    const svc = new AutoStowService({ fs, host, now: () => NOW }, {
      triesRoot: TRIES, codeRoot: code, extraCodeRoots: [extra], trashRoot: trash, idleThresholdMs: THRESHOLD,
    });
    const report = await svc.computeCandidates();
    assert.deepEqual(report.candidates.map((p) => p.projectId), ["safe"]);
    for (const id of paths) assert.ok(reasonsOf(report, id).includes("outside_tries_root"), id);
    const result = await svc.stowProjects(paths);
    assert.deepEqual(result.stowedProjectIds, []);
    assert.equal(result.skipped.length, paths.length);
    assert.deepEqual(hostMutations(host), []);
  });

  it("uses code over try for equally deep roots reached through different names", async () => {
    const fs = new MemoryFs();
    fs.addDir(ROOT);
    fs.addSymlink(CODE, TRIES);
    const host = new FakeHost();
    host.projects = [makeProject("app", ROOT)];
    const svc = new AutoStowService({ fs, host }, { triesRoot: TRIES, codeRoot: CODE, idleThresholdMs: 1 });
    assert.ok(reasonsOf(await svc.computeCandidates(), "app").includes("outside_tries_root"));
  });
});
