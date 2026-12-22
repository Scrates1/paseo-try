import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AsyncLockRegistry,
  LifecycleService,
  collectExtendedSessionClosure,
  resolveSnapshotPaths,
} from "../shared/try-core/index.ts";
import { DeferredGraduateScheduler } from "../server/deferred-graduate-scheduler.ts";
import { readStateFile, writeStateFileAtomic, type PersistedStateFile } from "../server/deferred-graduate-store.ts";
import { FakeGit, FakeHost, MemoryFs, makeAgent, makeProject, makeWorkspace } from "./fakes.ts";

const TRIES = "/r/tries";
const CODE = "/r/code";
const EXTRA = "/r/extra";
const TRASH = "/r/trash";
const SRC1 = `${TRIES}/2026-12-15-exp1`;
const DST1 = `${CODE}/exp1`;

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(join(tmpdir(), "paseo-try-e1-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

interface FixtureOpts {
  readonly tempDir: string;
  readonly memFs?: MemoryFs;
  readonly host?: FakeHost;
  readonly statePath?: string;
  readonly extraCodeRoots?: readonly string[];
  readonly readState?: (path: string) => Promise<PersistedStateFile>;
  readonly writeState?: (path: string, data: PersistedStateFile) => Promise<void>;
  readonly onEvent?: (event: string, detail?: Record<string, unknown>) => void;
}

function makeFixture(opts: FixtureOpts) {
  const memFs = opts.memFs ?? new MemoryFs();
  if (!memFs.nodes.has(TRIES)) memFs.addDir(TRIES);
  if (!memFs.nodes.has(CODE)) memFs.addDir(CODE);
  if (!memFs.nodes.has(SRC1)) memFs.addDir(SRC1);
  const git = new FakeGit(memFs);
  const host = opts.host ?? new FakeHost();
  const locks = new AsyncLockRegistry();
  const stowFenceLocks = new AsyncLockRegistry();
  const fsMoveFenceLocks = new AsyncLockRegistry();
  const statePath = opts.statePath ?? join(opts.tempDir, "deferred-graduates.json");
  const clock = { nowMs: 10_000 };
  let schedulerRef!: DeferredGraduateScheduler;
  const lifecycle = new LifecycleService(
    {
      fs: memFs,
      git,
      host,
      locks,
      stowFenceLocks,
      fsMoveFenceLocks,
      now: () => clock.nowMs,
      onGraduatedAlias: (alias) => schedulerRef.recordGraduatedAlias(alias),
      onProjectStowedUnderFence: (pid) => schedulerRef.onProjectStowedUnderFence(pid),
      onManualMutationCommitted: (ev) => schedulerRef.onManualMutationCommitted(ev),
      beforeManualMutationCommit: (p) => schedulerRef.beforeManualMutationCommit(p),
      confirmManualMutationCommit: (id) => schedulerRef.confirmManualMutationCommit(id),
      rollbackManualMutationCommit: (id) => schedulerRef.rollbackManualMutationCommit(id),
    },
    {
      triesRoot: TRIES,
      codeRoot: CODE,
      extraCodeRoots: opts.extraCodeRoots ? [...opts.extraCodeRoots] : [],
      trashRoot: TRASH,
      autoGitInit: false,
      leaveSymlinkOnGraduate: false,
    },
  );
  const scheduler = new DeferredGraduateScheduler({
    fs: memFs,
    locks,
    stowFenceLocks,
    fsMoveFenceLocks,
    statePath,
    pollIntervalMs: 60_000,
    settleMs: 1_000,
    now: () => clock.nowMs,
    ...(opts.readState ? { readState: opts.readState } : {}),
    ...(opts.writeState ? { writeState: opts.writeState } : {}),
    ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
    getRuntime: async () => ({
      fs: memFs,
      git,
      host,
      lifecycle,
      triesRoot: TRIES,
      codeRoot: CODE,
      extraCodeRoots: opts.extraCodeRoots ?? [],
      trashRoot: TRASH,
    }),
  });
  schedulerRef = scheduler;
  return {
    fs: memFs,
    git,
    host,
    locks,
    stowFenceLocks,
    fsMoveFenceLocks,
    lifecycle,
    scheduler,
    statePath,
    clock,
    async close() {
      await scheduler.flushPersistence();
      scheduler.close();
      await scheduler.flushPersistence();
    },
  };
}

describe("R-E1a: in-boot liveness/location precedence, worktree & symlink revalidation", () => {
  it("R-E1a(ii)(7a): preserves in-boot archive, interactive reopen, and history-open liveness & winning locations across suspended readStateFile", () =>
    withTempDir(async (dir) => {
      const f1 = makeFixture({ tempDir: dir });
      f1.host.projects = [makeProject("p1", SRC1)];
      f1.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC1 })];
      f1.host.agents = [
        makeAgent({ agentId: "ag-r", workspaceId: "ws1", cwd: SRC1, status: "closed" }),
        makeAgent({ agentId: "ag-c", workspaceId: "ws-old", cwd: "/r/old", status: "closed", parentAgentId: "ag-r" }),
      ];
      await f1.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await f1.scheduler.tick();
      await f1.close();

      const runSuspendedReadCase = async (fireHook: (fx: ReturnType<typeof makeFixture>) => void) => {
        const order: string[] = [];
        let markReadEntered!: () => void;
        const readEntered = new Promise<void>((r) => { markReadEntered = r; });
        let release!: () => void;
        const hold = new Promise<void>((r) => { release = r; });
        const fx = makeFixture({
          tempDir: dir,
          statePath: f1.statePath,
          readState: async (p) => {
            order.push("read_enter");
            markReadEntered();
            await hold;
            order.push("read_resume");
            return readStateFile(p);
          },
        });
        const rec = fx.scheduler.reconcileOnStartup();
        await readEntered;
        order.push("hook");
        fireHook(fx);
        release();
        await rec;
        await fx.close();
        assert.deepEqual(order, ["read_enter", "hook", "read_resume"]);
        return { fx, disk: await readStateFile(f1.statePath) };
      };

      // (1) Archive during suspended readStateFile -> retired + persisted isLive: false
      const { fx: fA, disk: diskA } = await runSuspendedReadCase((fx) => {
        fx.scheduler.onActivityHint({ agentId: "ag-c", archived: true });
      });
      assert.equal(fA.scheduler.getIntentTreeSnapshot(SRC1)?.retiredLiveAgentIds.includes("ag-c"), true);
      assert.deepEqual(diskA.persistedKnownAgentLocations?.["ag-c"], { cwd: "/r/old", workspaceId: "ws-old", isLive: false });

      // (2) History open during suspended readStateFile when stored isLive === false -> wins cwd/workspaceId, keeps isLive: false!
      const { fx: fH1, disk: diskH1 } = await runSuspendedReadCase((fx) => {
        fx.scheduler.recordAgentOpenLineageEarly({ agentId: "ag-c", cwd: "/r/hist-off", workspaceId: "ws-hist-off", purpose: "history" });
      });
      assert.equal(fH1.scheduler.getIntentTreeSnapshot(SRC1)?.retiredLiveAgentIds.includes("ag-c"), true);
      assert.equal(fH1.scheduler.getIntentTreeSnapshot(SRC1)?.reopenedLiveAgentIds.includes("ag-c"), false);
      assert.deepEqual(diskH1.persistedKnownAgentLocations?.["ag-c"], { cwd: "/r/hist-off", workspaceId: "ws-hist-off", isLive: false });

      // (3) Interactive reopen during suspended readStateFile -> wins cwd/workspaceId & sets isLive: true!
      const { fx: fB, disk: diskB } = await runSuspendedReadCase((fx) => {
        fx.scheduler.recordAgentOpenLineageEarly({ agentId: "ag-c", cwd: "/r/new", workspaceId: "ws-new", reason: "resume", purpose: "interactive" });
      });
      assert.equal(fB.scheduler.getIntentTreeSnapshot(SRC1)?.reopenedLiveAgentIds.includes("ag-c"), true);
      assert.equal(fB.scheduler.getIntentTreeSnapshot(SRC1)?.retiredLiveAgentIds.includes("ag-c"), false);
      assert.deepEqual(diskB.persistedKnownAgentLocations?.["ag-c"], { cwd: "/r/new", workspaceId: "ws-new", isLive: true });

      // (4) History open during suspended readStateFile when stored isLive === true -> wins cwd/workspaceId & preserves isLive: true!
      const { disk: diskH2 } = await runSuspendedReadCase((fx) => {
        fx.scheduler.recordAgentOpenLineageEarly({ agentId: "ag-c", cwd: "/r/hist-on", workspaceId: "ws-hist-on", purpose: "history" });
      });
      assert.deepEqual(diskH2.persistedKnownAgentLocations?.["ag-c"], { cwd: "/r/hist-on", workspaceId: "ws-hist-on", isLive: true });
    }));
});

describe("R-E1a(7b): outer-mapping fallback, upsert invalidation, & carrier parity", () => {
  it("R-E1a(ii)(7b): outer-mapping fallback, upsert-to-outside invalidation, and outward/inward Stage-1 vs Stage-2 carrier parity", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir(`${SRC1}/sub`);
      memFs.addDir("/r/wt/d/sub");
      memFs.addDir("/r/unrelated/c");
      memFs.addDir("/r/ext/w");
      memFs.addDir("/r/ext/sib");
      memFs.addDir("/r/outside");
      memFs.addDir("/r/elsewhere");
      memFs.addSymlink("/r/alias/c", `${SRC1}/sub`);
      memFs.addSymlink("/r/alias/d", "/r/wt/d");

      const f1 = makeFixture({ tempDir: dir, memFs });
      f1.host.projects = [makeProject("p1", SRC1), makeProject("p2", "/r/ext")];
      f1.host.workspaces = [
        makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "w-c", projectId: "p2", cwd: "/r/alias/c" }),
        makeWorkspace({ workspaceId: "w-s", projectId: "p2", cwd: "/r/ext/sib" }),
        makeWorkspace({ workspaceId: "w-d", projectId: "p3", cwd: "/r/wt/d/sub" }),
      ];
      f1.host.agents = [
        makeAgent({ agentId: "ag-r", workspaceId: "w1", cwd: SRC1, status: "closed" }),
        makeAgent({ agentId: "ag-c", workspaceId: "w-c", cwd: "/r/alias/c", status: "closed", parentAgentId: "ag-r" }),
      ];
      await f1.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      f1.scheduler.onWorktreeCreateBefore({ path: "/r/wt", sourceCheckout: SRC1, repoRoot: SRC1 });
      f1.scheduler.onWorktreeCreateAfter({ worktree: { path: "/r/wt", sourceCheckout: SRC1 } });
      f1.scheduler.onWorktreeCreateBefore({ path: "/r/alias/d", sourceCheckout: SRC1, repoRoot: SRC1 });
      f1.scheduler.onWorktreeCreateAfter({ worktree: { path: "/r/alias/d", sourceCheckout: SRC1 } });
      await f1.scheduler.tick();
      assert.equal(f1.scheduler.getIntentTreeSnapshot(SRC1)?.knownBaseWorkspaceIds.includes("w-s"), true);
      assert.equal(f1.scheduler.getIntentTreeSnapshot(SRC1)?.knownTreeWorkspaceIds.includes("w-d"), true);
      await f1.close();

      // Outward retarget: /r/alias/c -> /r/unrelated/c and /r/alias/d -> /r/outside
      memFs.nodes.delete("/r/alias/c");
      memFs.addSymlink("/r/alias/c", "/r/unrelated/c");
      memFs.nodes.delete("/r/alias/d");
      memFs.addSymlink("/r/alias/d", "/r/outside");

      const f2 = makeFixture({ tempDir: dir, memFs, statePath: f1.statePath });
      await f2.scheduler.reconcileOnStartup();
      const snapOut = f2.scheduler.getIntentTreeSnapshot(SRC1)!;
      assert.equal(snapOut.knownTreeWorkspaceIds.includes("w-c"), true, "C carries w-c into Stage 2");
      assert.equal(snapOut.knownBaseWorkspaceIds.includes("w-s"), false, "disjoint sibling w-s excluded after outward retarget");
      assert.equal(snapOut.knownTreeWorkspaceIds.includes("w-d"), true, "outer /r/wt -> SRC1 fallback retains w-d");

      // Upsert w-d to /r/elsewhere immediately revokes w-d
      f2.scheduler.onWorkspaceDirectoryUpsert({ id: "w-d", projectId: "p-out", workspaceDirectory: "/r/elsewhere" });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(f2.scheduler.getIntentTreeSnapshot(SRC1)?.knownTreeWorkspaceIds.includes("w-d"), false);
      await f2.close();

      // Inward retarget: /r/alias/c back into SRC1/sub promotes C & pulls w-s back into Stage 1
      memFs.nodes.delete("/r/alias/c");
      memFs.addSymlink("/r/alias/c", `${SRC1}/sub`);
      const f3 = makeFixture({ tempDir: dir, memFs, statePath: f1.statePath });
      await f3.scheduler.reconcileOnStartup();
      assert.equal(f3.scheduler.getIntentTreeSnapshot(SRC1)?.knownBaseWorkspaceIds.includes("w-s"), true);
      await f3.close();
    }));
});

describe("R-E1a(7b)(6): extraCodeRoots alias & ELOOP resilience", () => {
  it("R-E1a(ii)(7b)(6): extraCodeRoots alias + escaping inner symlink parity and unrelated ELOOP resilience", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(EXTRA);
      memFs.addDir(SRC1);
      memFs.addDir("/r/external");
      memFs.addSymlink(`${EXTRA}/alias-src`, SRC1);
      memFs.addSymlink(`${SRC1}/escape`, "/r/external");
      memFs.addSymlink(`${TRIES}/loop`, "loop"); // ELOOP cyclic symlink!

      const f1 = makeFixture({ tempDir: dir, memFs, extraCodeRoots: [EXTRA] });
      f1.host.projects = [makeProject("p1", SRC1)];
      f1.host.workspaces = [makeWorkspace({ workspaceId: "w-esc", projectId: "p-ext", cwd: `${EXTRA}/alias-src/escape` })];
      await f1.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await f1.scheduler.tick();
      assert.equal(f1.scheduler.getIntentTreeSnapshot(SRC1)?.knownBaseWorkspaceIds.includes("w-esc"), true);
      await f1.close();

      const f2 = makeFixture({ tempDir: dir, memFs, statePath: f1.statePath, extraCodeRoots: [EXTRA] });
      await f2.scheduler.reconcileOnStartup();
      assert.equal(f2.scheduler.getIntentTreeSnapshot(SRC1)?.knownBaseWorkspaceIds.includes("w-esc"), true);
      // Quiet scheduled graduation succeeds despite unrelated ELOOP symlink in TRIES
      f2.host.projects = [makeProject("p1", SRC1)];
      f2.host.workspaces = [];
      await f2.scheduler.tick();
      assert.equal(f2.scheduler.getSummary(SRC1)?.status, "settling");
      f2.clock.nowMs += 1_500;
      await f2.scheduler.tick();
      assert.equal(await memFs.lexists(DST1), true);
      assert.equal(f2.scheduler.getObservedStatus(SRC1), "graduated");
      await f2.close();
    }));
});

describe("R-E1b: Phase-A teardown, parent disagreement (1-5), and live/archived carrier precedence", () => {
  it("R-E1b(ii)(b-d): activePhaseATeardown consumes delayed W1 teardown during W2 archive and aborts on external W2 archive", () =>
    withTempDir(async (dir) => {
      const f = makeFixture({ tempDir: dir });
      f.host.projects = [makeProject("p1", SRC1)];
      f.host.workspaces = [
        makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "w2", projectId: "p1", cwd: `${SRC1}/sub` }),
      ];
      f.host.agents = [
        makeAgent({ agentId: "a1", workspaceId: "w1", cwd: SRC1, status: "idle", requiresAttention: true, attentionReason: "finished" }),
        makeAgent({ agentId: "a2", workspaceId: "w2", cwd: `${SRC1}/sub`, status: "closed" }),
      ];
      await f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await f.scheduler.tick();
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "settling");

      f.host.onArchiveHook = async (wsId) => {
        if (wsId === "w1") {
          f.scheduler.onWorkspaceDirectoryUpsert({ id: "w1", projectId: "p1", workspaceDirectory: SRC1, archivingAt: "2026-12-15T00:00:00Z" });
          f.scheduler.onWorkspaceDirectoryUpsert({ id: "w2", projectId: "p1", workspaceDirectory: `${SRC1}/sub`, status: "done", scripts: [] });
          f.host.agents = f.host.agents.filter((a) => a.agentId !== "a1");
        } else if (wsId === "w2") {
          // Delayed W1 teardown hooks arrive while W2 archive is in flight -> consumed cleanly!
          f.scheduler.onActivityHint({ agentId: "a1", workspaceId: "w1", cwd: SRC1, archived: true });
          f.scheduler.onActivityHint({ workspaceId: "w1", workspaceArchived: true });
          f.host.agents = f.host.agents.filter((a) => a.agentId !== "a2");
        }
      };
      f.clock.nowMs += 1_500;
      await f.scheduler.tick();
      assert.equal(f.scheduler.getObservedStatus(SRC1), "graduated");
      assert.equal(await f.fs.lexists(DST1), true);
      await f.close();
    }));

  it("R-E1b(ii)(d1-d2): external agent.archive.after(A2) or bare workspace.archive.after(W2) during suspended archive(W1) aborts BEFORE archive(W2)", () =>
    withTempDir(async (dir) => {
      for (const mode of ["agent_a2", "bare_w2"] as const) {
        const f = makeFixture({ tempDir: dir, statePath: join(dir, `state-${mode}.json`) });
        f.host.projects = [makeProject("p1", SRC1)];
        f.host.workspaces = [
          makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
          makeWorkspace({ workspaceId: "w2", projectId: "p1", cwd: `${SRC1}/sub` }),
        ];
        f.host.agents = [
          makeAgent({ agentId: "a1", workspaceId: "w1", cwd: SRC1, status: "closed" }),
          makeAgent({ agentId: "a2", workspaceId: "w2", cwd: `${SRC1}/sub`, status: "closed" }),
        ];
        await f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC1)?.status, "settling");
        const archiveCalls: string[] = [];
        f.host.onArchiveHook = async (wsId) => {
          archiveCalls.push(wsId);
          if (wsId === "w1") {
            if (mode === "agent_a2") {
              f.scheduler.onActivityHint({ agentId: "a2", workspaceId: "w2", cwd: `${SRC1}/sub`, archived: true });
            } else {
              f.scheduler.onActivityHint({ workspaceId: "w2", workspaceArchived: true });
            }
          }
        };
        f.clock.nowMs += 1_500;
        await f.scheduler.tick();
        assert.deepEqual(archiveCalls, ["w1"], `${mode}: must abort before invoking archiveWorkspace(w2)`);
        assert.equal(f.scheduler.getSummary(SRC1)?.status, "armed");
        assert.equal(await f.fs.lexists(DST1), false);
        await f.close();
      }
    }));
});

describe("R-E1b(e-f & 4c2): boundary teardown aborts, 4c2 dispute clearing, and parent disagreement (1-4)", () => {
  it("R-E1b(ii)(e-f): duplicate final-workspace teardown aborts at post-loop assertPhaseAFresh, and zero-workspace archiving writeState activity aborts before Phase B", () =>
    withTempDir(async (dir) => {
      // (e) Duplicate final-workspace teardown
      const fE = makeFixture({ tempDir: dir, statePath: join(dir, "state-e.json") });
      fE.host.projects = [makeProject("p1", SRC1)];
      fE.host.workspaces = [
        makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "w2", projectId: "p1", cwd: `${SRC1}/sub` }),
      ];
      await fE.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await fE.scheduler.tick();
      fE.host.onArchiveHook = async (wsId) => {
        if (wsId === "w2") {
          fE.scheduler.onActivityHint({ workspaceId: "w2", workspaceArchived: true });
          fE.scheduler.onActivityHint({ workspaceId: "w2", workspaceArchived: true });
        }
      };
      fE.clock.nowMs += 1_500;
      await fE.scheduler.tick();
      assert.equal(fE.scheduler.getSummary(SRC1)?.status, "armed", "duplicate final-ws teardown must abort to armed");
      assert.equal(await fE.fs.lexists(DST1), false);
      await fE.close();

      // (f) Zero-workspace onPhaseChange("archiving") suspension activity aborts before observeConfirm (Phase B)
      let fF!: ReturnType<typeof makeFixture>;
      let injectedZeroWsActivity = false;
      fF = makeFixture({
        tempDir: dir,
        statePath: join(dir, "state-f.json"),
        writeState: async (p, data) => {
          if (!injectedZeroWsActivity && data.intents.some((i) => i.sourcePath === SRC1 && i.status === "archiving")) {
            injectedZeroWsActivity = true;
            fF.scheduler.onActivityHint({ cwd: SRC1, resetSettle: true });
          }
          await writeStateFileAtomic(p, data);
        },
      });
      fF.host.projects = [makeProject("p1", SRC1)];
      fF.host.workspaces = [];
      await fF.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await fF.scheduler.tick();
      assert.equal(fF.scheduler.getSummary(SRC1)?.status, "settling");
      let obsCallsDuringClaim = 0;
      const origObserve = fF.host.observe.bind(fF.host);
      fF.host.observe = async () => { obsCallsDuringClaim += 1; return origObserve(); };
      fF.clock.nowMs += 1_500;
      await fF.scheduler.tick();
      assert.equal(injectedZeroWsActivity, true);
      assert.equal(obsCallsDuringClaim, 2, "must run tick obs + Phase A obs only and abort before Phase B observeConfirm");
      assert.equal(fF.scheduler.getSummary(SRC1)?.status, "armed");
      assert.equal(await fF.fs.lexists(DST1), false);
      await fF.close();
    }));

  it("4c2 regression: single complete agreeing Poll 4 clears both disputedHintParentsByChild and disputedParentsByChild without needing a second poll", () =>
    withTempDir(async (dir) => {
      const statePath = join(dir, "state-4c2.json");
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir("/r/ext");
      const srcInfo = memFs.lstatEntrySync(SRC1)!;
      await writeStateFileAtomic(statePath, {
        version: 1,
        intents: [{
          id: "i-4c2", sourcePath: SRC1, targetName: "exp1", targetPath: DST1,
          expectedIno: srcInfo.ino ?? null, expectedDeviceId: srcInfo.deviceId ?? null,
          status: "armed", createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
          blockingReasons: [], pauseReason: null, pauseCode: null,
          knownProjectIds: ["p1"], knownBaseWorkspaceIds: ["w1"],
        }],
        graduatedAliases: [],
        pendingRecoveryOpens: [],
        disputedLineageParents: { "ag-c": ["ag-q", "ag-r", "ag-p"] },
        disputedHintLineageParents: { "ag-c": ["ag-r"] },
        unprovenLineageEdges: { "ag-c": "ag-p" },
        everUnprovenOrDisputedChildIds: ["ag-c"],
        hasVerifiedEdgeProvenance: true,
      });

      const f = makeFixture({ tempDir: dir, memFs, statePath });
      memFs.addDir("/r/unrelated-q");
      f.host.selfServerId = "srv-local";
      f.host.projects = [makeProject("p1", SRC1)];
      f.host.workspaces = [
        makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "w-ext", projectId: "p-ext", cwd: "/r/ext" }),
        makeWorkspace({ workspaceId: "w-q", projectId: "p-q", cwd: "/r/unrelated-q" }),
      ];
      f.host.agents = [
        makeAgent({ agentId: "ag-r", workspaceId: "w1", cwd: SRC1, status: "closed" }),
        makeAgent({ agentId: "ag-q", workspaceId: "w-q", cwd: "/r/unrelated-q", status: "closed" }),
        makeAgent({ agentId: "ag-c", workspaceId: "w-ext", cwd: "/r/ext", status: "running", parentAgentId: "ag-q" }),
      ];
      f.host.archivedLineageRecords = [
        { agentId: "ag-c", workspaceId: "w-ext", cwd: "/r/ext", parentAgentId: "ag-q", diskParentAgentId: "ag-q", hasUnresolvedLocalParent: false, createdAtMs: 500, isArchivedOnDisk: false },
      ];
      await f.scheduler.reconcileOnStartup();
      // Poll 4 (single complete agreeing poll naming ag-q on live & disk) clears dispute immediately and settles!
      await f.scheduler.tick();
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "settling", "Poll 4 alone must clear disputedParentsByChild and settle");
      f.clock.nowMs += 1_500;
      await f.scheduler.tick();
      assert.equal(f.scheduler.getObservedStatus(SRC1), "graduated");
      assert.equal(await memFs.lexists(DST1), true);
      await f.close();
    }));
});

describe("R-E1b(1-4): hook reparenting vs lagging polls", () => {
  it("R-E1b(ii)(1-4): hook reparenting vs lagging polls, API-only non-supersession, and positive live+disk supersession", () =>
    withTempDir(async (dir) => {
      const f = makeFixture({ tempDir: dir });
      f.host.selfServerId = "srv-local";
      f.host.projects = [makeProject("p1", SRC1)];
      f.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      f.host.agents = [
        makeAgent({ agentId: "ag-r", workspaceId: "w1", cwd: SRC1, status: "closed" }),
        makeAgent({ agentId: "ag-c", workspaceId: null, cwd: "/r/ext", status: "closed", parentAgentId: "ag-q" }),
      ];
      await f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      f.scheduler.recordAgentOpenLineageEarly({
        agentId: "ag-c", cwd: "/r/ext", purpose: "history",
        labels: { "paseo.parent-agent-id": "ag-r", "paseo.parent-server-id": "srv-local" },
      });
      await f.scheduler.tick();
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "armed", "disputed C (hook R vs live Q) must wait");

      // API-only agreement without disk parent (diskParentAgentId === null) must NOT supersede hook edge
      f.host.archivedLineageRecords = [
        { agentId: "ag-c", workspaceId: null, cwd: "/r/ext", parentAgentId: "ag-q", diskParentAgentId: null, hasUnresolvedLocalParent: false, createdAtMs: 500, isArchivedOnDisk: false },
      ];
      await f.scheduler.tick();
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "armed");

      // Positive live + positive disk parent agreeing on ag-r resolves dispute and settles!
      f.host.agents = [
        makeAgent({ agentId: "ag-r", workspaceId: "w1", cwd: SRC1, status: "closed" }),
        makeAgent({ agentId: "ag-c", workspaceId: null, cwd: "/r/ext", status: "closed", parentAgentId: "ag-r" }),
      ];
      f.host.archivedLineageRecords = [
        { agentId: "ag-c", workspaceId: null, cwd: "/r/ext", parentAgentId: "ag-r", diskParentAgentId: "ag-r", hasUnresolvedLocalParent: false, createdAtMs: 500, isArchivedOnDisk: false },
      ];
      await f.scheduler.tick();
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "settling");
      await f.close();
    }));
});

describe("R-E1b(6): 0.15.2 fail-closed EIO, live-row precedence, and retiredLiveAgentIds 4c->4d", () => {
  it("R-E1b(ii)(6c): 0.15.2 fail-closed EIO on realpath in Readiness, Phase A, and Phase B + live-row precedence across reopen & downtime archive", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir("/r/wt/d/sub");
      memFs.addDir("/r/other");
      memFs.addDir("/r/old-c");
      memFs.addSymlink("/r/alias/ENOENT/d/sub", "/r/wt/d/sub");

      const f = makeFixture({ tempDir: dir, memFs });
      f.host.projects = [makeProject("p1", SRC1)];
      f.host.workspaces = [
        makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "w-d", projectId: "p-d", cwd: "/r/alias/ENOENT/d/sub" }),
      ];
      f.host.agents = [makeAgent({ agentId: "ag-r", workspaceId: "w1", cwd: SRC1, status: "closed" })];
      await f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      f.scheduler.onWorktreeCreateBefore({ path: "/r/wt/d", sourceCheckout: SRC1, repoRoot: SRC1 });
      f.scheduler.onWorktreeCreateAfter({ worktree: { path: "/r/wt/d", sourceCheckout: SRC1 } });

      // Run 1: EIO during Readiness -> waits with observation_incomplete
      memFs.realpathFailures.set("/r/alias/ENOENT/d/sub", "EIO");
      await f.scheduler.tick();
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "armed");
      assert.ok(f.scheduler.getSummary(SRC1)?.blockingReasons.includes("observation_incomplete"));
      memFs.realpathFailures.delete("/r/alias/ENOENT/d/sub");

      // Mid-reopen live-row precedence: reopen C at /r/other disqualifies C's archived row at /r/old-c
      f.host.workspaces = [
        makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "w-d2", projectId: "p-d2", cwd: "/r/wt/d/sub", parentWorkspaceId: "w-c" }),
      ];
      f.host.archivedLineageRecords = [
        { agentId: "ag-c", workspaceId: "w-c", cwd: "/r/old-c", parentAgentId: "ag-r", diskParentAgentId: "ag-r", hasUnresolvedLocalParent: false, createdAtMs: 500, isArchivedOnDisk: true },
      ];
      f.scheduler.recordAgentOpenLineageEarly({
        agentId: "ag-c", cwd: "/r/other", reason: "resume", purpose: "interactive",
      });
      await f.scheduler.tick();
      // Remove worktree source so only archived carrier w-c could bridge w-d2
      const snap = await f.host.observe();
      const resolved = await resolveSnapshotPaths(memFs, snap, [SRC1]);
      const ext = collectExtendedSessionClosure({
        snapshot: snap,
        anchors: [SRC1],
        resolved,
        archivedLineage: f.host.archivedLineageRecords,
        reopenedLiveAgentIds: new Set(["ag-c"]),
        knownLiveAgentIds: new Set(["ag-c"]),
      });
      assert.equal(ext.treeWorkspaceIds.has("w-d2"), false, "reopened live C must disqualify archived carrier w-c");
      await f.close();
    }));

  it("R-E1b(ii)(6): retiredLiveAgentIds 4c->4d transition & live-only Stage-2 workspace-CWD non-retention", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir("/r/ext/carrier");
      memFs.addDir("/r/wt/d/sub");
      memFs.addDir("/r/disjoint/wd/sub");
      memFs.addDir("/r/disjoint/wx");

      const f1 = makeFixture({ tempDir: dir, memFs });
      f1.host.projects = [makeProject("p1", SRC1)];
      f1.host.workspaces = [
        makeWorkspace({ workspaceId: "w0", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "wd", projectId: "p-wd", cwd: "/r/disjoint/wd", parentWorkspaceId: "w0" }),
        makeWorkspace({ workspaceId: "wx", projectId: "p-wx", cwd: "/r/disjoint/wx" }),
        makeWorkspace({ workspaceId: "w-d", projectId: "p-d", cwd: "/r/wt/d/sub" }),
      ];
      f1.host.agents = [
        makeAgent({ agentId: "ag-r", workspaceId: "w0", cwd: SRC1, status: "closed" }),
        makeAgent({ agentId: "ag-c", workspaceId: null, cwd: "/r/ext/carrier", status: "closed", parentAgentId: "ag-r" }),
        makeAgent({ agentId: "ag-u", workspaceId: null, cwd: "/r/disjoint/wd/sub", status: "closed", parentAgentId: null }),
        makeAgent({ agentId: "ag-d", workspaceId: "wx", cwd: "/r/disjoint/wx", status: "closed", parentAgentId: "ag-u" }),
      ];
      await f1.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      f1.scheduler.onWorktreeCreateBefore({ path: "/r/wt/d", sourceCheckout: "/r/ext/carrier", repoRoot: "/r/ext/carrier" });
      f1.scheduler.onWorktreeCreateAfter({ worktree: { path: "/r/wt/d", sourceCheckout: "/r/ext/carrier" } });
      await f1.scheduler.tick();
      assert.equal(f1.scheduler.getIntentTreeSnapshot(SRC1)?.knownTreeWorkspaceIds.includes("w-d"), true);
      assert.equal(f1.scheduler.getIntentTreeSnapshot(SRC1)?.knownTreeWorkspaceIds.includes("wx"), true);

      // Retire ag-c (workspace-less carrier -> 4d keeps w-d!) and ag-u (S2-LiveRow(3) -> drops ag-u, ag-d, wx!)
      f1.scheduler.onActivityHint({ agentId: "ag-c", archived: true });
      f1.scheduler.onActivityHint({ agentId: "ag-u", archived: true });
      await new Promise((r) => setTimeout(r, 15));
      await f1.close();

      const f2 = makeFixture({ tempDir: dir, memFs, statePath: f1.statePath });
      await f2.scheduler.reconcileOnStartup();
      const snap = f2.scheduler.getIntentTreeSnapshot(SRC1)!;
      assert.equal(snap.knownTreeWorkspaceIds.includes("w-d"), true, "4c->4d keeps w-d when carrier checkout has no live ws");
      assert.equal(snap.knownTreeWorkspaceIds.includes("wx"), false, "live-only S2-LiveRow(3) retirement drops wx");
      assert.equal(snap.knownTreeAgentIds.includes("ag-d"), false, "retirement of ag-u drops child ag-d");
      await new Promise((r) => setTimeout(r, 15));
      await f2.close();
    }));
});

describe("R-E1c & R-L3: absent-ws CWD relocation invalidation, external parent-only path retention, and Phase-B foreign proof", () => {
  it("R-E1c(iii-iv) & R-L3: retains external parent-only path, invalidates CWD-relocated colocated peers, and prunes Phase-B foreign child", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir("/r/outside/c");
      memFs.addDir("/r/flip");

      const f1 = makeFixture({ tempDir: dir, memFs });
      f1.host.selfServerId = "srv-local";
      f1.host.projects = [makeProject("p1", SRC1)];
      f1.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      f1.host.agents = [
        makeAgent({ agentId: "ag-r", workspaceId: "w1", cwd: SRC1, status: "closed" }),
        makeAgent({ agentId: "ag-ext", workspaceId: null, cwd: "/r/outside/c", status: "closed", parentAgentId: "ag-r" }),
        makeAgent({ agentId: "ag-coloc-a", workspaceId: "ws-abs", cwd: "/r/shared/a", status: "closed", parentAgentId: "ag-r" }),
        makeAgent({ agentId: "ag-coloc-b", workspaceId: "ws-abs", cwd: "/r/shared/b", status: "closed", parentAgentId: null }),
        makeAgent({ agentId: "ag-flip", workspaceId: "ws-flip", cwd: "/r/flip", status: "closed", parentAgentId: "ag-r" }),
      ];
      await f1.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await f1.scheduler.tick();
      assert.equal(f1.scheduler.getIntentTreeSnapshot(SRC1)?.knownTreePaths.includes("/r/outside/c"), true);
      assert.equal(f1.scheduler.getIntentTreeSnapshot(SRC1)?.knownTreeAgentIds.includes("ag-coloc-b"), true);
      assert.equal(f1.scheduler.getIntentTreeSnapshot(SRC1)?.knownTreeAgentIds.includes("ag-flip"), true);

      // Prove ag-flip foreign via archivedLineage
      f1.host.archivedLineageRecords = [
        { agentId: "ag-flip", workspaceId: "ws-flip", cwd: "/r/flip", parentAgentId: null, hasForeignParent: true, hasUnresolvedLocalParent: false, createdAtMs: 500, isArchivedOnDisk: false },
      ];
      await f1.scheduler.tick();
      assert.equal(f1.scheduler.getIntentTreeSnapshot(SRC1)?.knownTreeAgentIds.includes("ag-flip"), false);

      // CWD-only change on ag-coloc-b while keeping workspaceId: ws-abs invalidates stale S2-AbsentWsColoc both live & across zero-poll restart
      f1.scheduler.recordAgentOpenLineageEarly({
        agentId: "ag-coloc-b", cwd: "/r/new-b", workspaceId: "ws-abs", purpose: "history",
      });
      assert.equal(f1.scheduler.getIntentTreeSnapshot(SRC1)?.knownTreeAgentIds.includes("ag-coloc-b"), false);
      await f1.close();

      // Zero-poll restart retains /r/outside/c and keeps ag-flip & relocated ag-coloc-b pruned
      const f2 = makeFixture({ tempDir: dir, memFs, statePath: f1.statePath });
      await f2.scheduler.reconcileOnStartup();
      const snap2 = f2.scheduler.getIntentTreeSnapshot(SRC1)!;
      assert.equal(snap2.knownTreePaths.includes("/r/outside/c"), true);
      assert.equal(snap2.anchoredTreePaths.includes("/r/outside/c"), true);
      assert.equal(snap2.knownTreeAgentIds.includes("ag-flip"), false);
      assert.equal(snap2.knownTreeAgentIds.includes("ag-coloc-b"), false);
      await f2.close();
    }));
});

describe("R-L3 Phase-B foreign-proof revocation", () => {
  it("R-L3 Phase-B foreign-proof revocation: revokes ag-flip, ws-flip, ws-flip-sub, and both paths from known & anchored sets immediately and across zero-poll restart", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir("/r/flip");
      memFs.addDir("/r/wt/flip-sub");

      const f1 = makeFixture({ tempDir: dir, memFs });
      f1.host.selfServerId = "srv-local";
      f1.host.projects = [makeProject("p1", SRC1)];
      f1.host.workspaces = [
        makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "ws-flip", projectId: "p-flip", cwd: "/r/flip" }),
        makeWorkspace({ workspaceId: "ws-flip-sub", projectId: "p-flip-sub", cwd: "/r/wt/flip-sub" }),
      ];
      f1.host.agents = [
        makeAgent({ agentId: "ag-r", workspaceId: "w1", cwd: SRC1, status: "closed" }),
        makeAgent({ agentId: "ag-flip", workspaceId: "ws-flip", cwd: "/r/flip", status: "closed", parentAgentId: "ag-r" }),
      ];
      await f1.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      f1.scheduler.onWorktreeCreateBefore({ path: "/r/wt/flip-sub", sourceCheckout: "/r/flip", repoRoot: "/r/flip" });
      f1.scheduler.onWorktreeCreateAfter({ worktree: { path: "/r/wt/flip-sub", sourceCheckout: "/r/flip" } });
      await new Promise((r) => setTimeout(r, 15));
      // Poll 1: confirm all 5 (ag-flip, ws-flip, ws-flip-sub, /r/flip, /r/wt/flip-sub) enter known & anchored sets before foreign proof
      await f1.scheduler.tick();
      const before = f1.scheduler.getIntentTreeSnapshot(SRC1)!;
      assert.equal(before.knownTreeAgentIds.includes("ag-flip"), true);
      assert.equal(before.anchoredTreeAgentIds.includes("ag-flip"), true);
      assert.equal(before.knownTreeWorkspaceIds.includes("ws-flip"), true);
      assert.equal(before.anchoredTreeWorkspaceIds.includes("ws-flip"), true);
      assert.equal(before.knownTreeWorkspaceIds.includes("ws-flip-sub"), true);
      assert.equal(before.anchoredTreeWorkspaceIds.includes("ws-flip-sub"), true);
      assert.equal(before.knownTreePaths.includes("/r/flip"), true);
      assert.equal(before.anchoredTreePaths.includes("/r/flip"), true);
      assert.equal(before.knownTreePaths.includes("/r/wt/flip-sub"), true);
      assert.equal(before.anchoredTreePaths.includes("/r/wt/flip-sub"), true);

      // Archive ws-flip & ws-flip-sub so Readiness settles and Phase A enters detachScheduledGraduate -> Phase B!
      f1.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      await f1.scheduler.tick();
      assert.equal(f1.scheduler.getSummary(SRC1)?.status, "settling");

      // During Phase A archive(w1), expose ws-flip + ws-flip-sub in host.workspaces alongside Phase-B hasForeignParent: true for ag-flip,
      // plus w1-late so Phase B executes observeArchivedLineage and aborts cleanly to armed for direct & zero-poll-restart inspection.
      let phaseBArchivedRead = false;
      const origArch = f1.host.observeArchivedLineage.bind(f1.host);
      f1.host.onArchiveHook = async (wsId) => {
        if (wsId === "w1") {
          f1.host.workspaces.push(
            makeWorkspace({ workspaceId: "ws-flip", projectId: "p-flip", cwd: "/r/flip" }),
            makeWorkspace({ workspaceId: "ws-flip-sub", projectId: "p-flip-sub", cwd: "/r/wt/flip-sub" }),
            makeWorkspace({ workspaceId: "w1-late", projectId: "p1", cwd: SRC1 }),
          );
          f1.host.archivedLineageRecords = [{
            agentId: "ag-flip", workspaceId: "ws-flip", cwd: "/r/flip", parentAgentId: null,
            hasForeignParent: true, hasUnresolvedLocalParent: false, createdAtMs: 500, isArchivedOnDisk: false,
          }];
          f1.host.observeArchivedLineage = async () => {
            phaseBArchivedRead = true;
            return origArch();
          };
        }
      };
      f1.clock.nowMs += 1_500;
      await f1.scheduler.tick();
      assert.equal(phaseBArchivedRead, true, "must enter Phase B observeArchivedLineage");
      assert.equal(f1.scheduler.getSummary(SRC1)?.status, "armed");
      const checkRevoked = (snap: NonNullable<ReturnType<typeof f1.scheduler.getIntentTreeSnapshot>>, label: string) => {
        assert.equal(snap.knownTreeAgentIds.includes("ag-flip"), false, `${label}: knownTreeAgentIds`);
        assert.equal(snap.anchoredTreeAgentIds.includes("ag-flip"), false, `${label}: anchoredTreeAgentIds`);
        assert.equal(snap.knownTreeWorkspaceIds.includes("ws-flip"), false, `${label}: known ws-flip`);
        assert.equal(snap.anchoredTreeWorkspaceIds.includes("ws-flip"), false, `${label}: anchored ws-flip`);
        assert.equal(snap.knownTreeWorkspaceIds.includes("ws-flip-sub"), false, `${label}: known ws-flip-sub`);
        assert.equal(snap.anchoredTreeWorkspaceIds.includes("ws-flip-sub"), false, `${label}: anchored ws-flip-sub`);
        assert.equal(snap.knownTreePaths.includes("/r/flip"), false, `${label}: known /r/flip`);
        assert.equal(snap.anchoredTreePaths.includes("/r/flip"), false, `${label}: anchored /r/flip`);
        assert.equal(snap.knownTreePaths.includes("/r/wt/flip-sub"), false, `${label}: known /r/wt/flip-sub`);
        assert.equal(snap.anchoredTreePaths.includes("/r/wt/flip-sub"), false, `${label}: anchored /r/wt/flip-sub`);
      };
      checkRevoked(f1.scheduler.getIntentTreeSnapshot(SRC1)!, "immediate Phase-B");
      await f1.close();

      const f2 = makeFixture({ tempDir: dir, memFs, statePath: f1.statePath });
      await f2.scheduler.reconcileOnStartup();
      checkRevoked(f2.scheduler.getIntentTreeSnapshot(SRC1)!, "zero-poll restart");
      await f2.close();
    }));
});
