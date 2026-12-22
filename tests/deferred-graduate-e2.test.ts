import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AsyncLockRegistry,
  FS_MOVE_FENCE_KEY,
  LifecycleService,
  findActivePersistedTreeWorkspace,
  resolvePostMovePathSync,
  buildPostMoveAnchorSync,
} from "../shared/try-core/index.ts";
import { DeferredGraduateScheduler } from "../server/deferred-graduate-scheduler.ts";
import { drainRecoveryOpenEntries, readStateFile, writeStateFileAtomic, type PersistedStateFile } from "../server/deferred-graduate-store.ts";
import { NodeFsGitAdapter } from "../server/node-fs-git-adapter.ts";
import { PaseoDaemonHostAdapter, type PaseoRuntimeApi } from "../server/paseo-host-adapter.ts";
import { FakeGit, FakeHost, MemoryFs, makeProject, makeWorkspace } from "./fakes.ts";
import { renameSync, writeFileSync } from "node:fs";

const TRIES = "/r/tries";
const CODE = "/r/code";
const TRASH = "/r/trash";
const SRC1 = `${TRIES}/2026-12-15-exp1`;
const DST1 = `${CODE}/exp1`;
const SRC2 = `${TRIES}/2026-12-15-exp2`;

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(join(tmpdir(), "paseo-try-e2-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function makeFixture(opts: {
  readonly tempDir: string;
  readonly memFs?: MemoryFs;
  readonly host?: FakeHost;
  readonly statePath?: string;
  readonly pollIntervalMs?: number;
  readonly settleMs?: number;
  readonly readState?: (path: string) => Promise<PersistedStateFile>;
  readonly writeState?: (path: string, data: PersistedStateFile) => Promise<void>;
  readonly onEvent?: (event: string, detail?: Record<string, unknown>) => void;
  readonly onManualMutationCommitted?: (ev: unknown) => PromiseLike<void> | void;
}) {
  const memFs = opts.memFs ?? new MemoryFs();
  if (opts.memFs === undefined) {
    memFs.addDir(TRIES);
    memFs.addDir(CODE);
    memFs.addDir(SRC1);
  }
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
      onManualMutationCommitted: (ev) =>
        opts.onManualMutationCommitted ? opts.onManualMutationCommitted(ev) : schedulerRef.onManualMutationCommitted(ev),
      beforeManualMutationCommit: (p) => schedulerRef.beforeManualMutationCommit(p),
      confirmManualMutationCommit: (id) => schedulerRef.confirmManualMutationCommit(id),
      rollbackManualMutationCommit: (id) => schedulerRef.rollbackManualMutationCommit(id),
    },
    { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false, leaveSymlinkOnGraduate: false },
  );
  const scheduler = new DeferredGraduateScheduler({
    fs: memFs,
    locks,
    stowFenceLocks,
    fsMoveFenceLocks,
    statePath,
    pollIntervalMs: opts.pollIntervalMs ?? 60_000,
    settleMs: opts.settleMs ?? 1_000,
    now: () => clock.nowMs,
    ...(opts.readState ? { readState: opts.readState } : {}),
    ...(opts.writeState ? { writeState: opts.writeState } : {}),
    ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
    getRuntime: async () => ({ fs: memFs, git, host, lifecycle, triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH }),
  });
  schedulerRef = scheduler;
  return {
    fs: memFs, git, host, locks, stowFenceLocks, fsMoveFenceLocks, lifecycle, scheduler, statePath, clock,
    async close() {
      await scheduler.flushPersistence();
      scheduler.close();
      await scheduler.flushPersistence();
    },
  };
}

function atomicWriteJsonSync(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), "utf8");
  renameSync(tmp, filePath);
}

function makeDiskBackedScheduler(params: {
  readonly dir: string;
  readonly triesRoot: string;
  readonly codeRoot: string;
  readonly otherDir: string;
  readonly srcDir: string;
  readonly onArchive?: (wsId: string) => Promise<void>;
  readonly onMidStatBracketRead?: (filePath: string) => void;
}) {
  const { dir, triesRoot, codeRoot, otherDir, srcDir, onArchive, onMidStatBracketRead } = params;
  const done = { hasMore: false, nextCursor: null };
  let workspaces: Array<{ id: string; projectId: string; cwd: string }> = [
    { id: "w1", projectId: "p1", cwd: srcDir },
    { id: "w-other", projectId: "p-other", cwd: otherDir },
  ];
  const api: PaseoRuntimeApi = {
    projects: {
      list: async () => ({
        projects: [
          { projectId: "p1", projectRootPath: srcDir, projectDisplayName: "p1", projectKind: "directory" },
          { projectId: "p-other", projectRootPath: otherDir, projectDisplayName: "p-other", projectKind: "directory" },
        ],
      }),
    },
    workspaces: {
      list: async () => ({
        entries: workspaces.map((w) => ({
          id: w.id, projectId: w.projectId, workspaceDirectory: w.cwd, projectRootPath: w.cwd,
          name: w.id, title: w.id, workspaceKind: "directory", status: "done",
          pinnedAt: null, archivingAt: null, scripts: [], background: false,
          activityAt: null, lastUserMessageAt: null, statusEnteredAt: null, createdAt: null,
        })),
        pageInfo: done,
      }),
      archive: async (workspaceId: string) => {
        workspaces = workspaces.filter((w) => w.id !== workspaceId);
        await onArchive?.(workspaceId);
        return { archivedAt: "2026-12-15T00:00:00Z", error: null };
      },
      open: async () => ({ id: "ws-open", projectId: "p1", refresh: async () => null, setTitle: async () => {}, agents: { create: async () => ({ id: "ag" }) } }),
    },
    agents: { list: async () => ({ entries: [], pageInfo: done }) },
    terminals: { list: async () => ({ entries: [] }) },
    hosts: { list: async () => ({ self: { serverId: "srv-disk" } }) },
    config: { get: async () => ({ config: { agentProfiles: [] } }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  } as unknown as PaseoRuntimeApi;
  const adapter = new PaseoDaemonHostAdapter(api, {
    paseoHome: dir,
    runCli: async () => {},
    ...(onMidStatBracketRead ? { onMidStatBracketRead } : {}),
  });
  const nodeFs = new NodeFsGitAdapter(dir);
  const locks = new AsyncLockRegistry();
  const stowFenceLocks = new AsyncLockRegistry();
  const fsMoveFenceLocks = new AsyncLockRegistry();
  const clock = { nowMs: 10_000 };
  const statePath = join(dir, "deferred-graduates.json");
  let schedRef!: DeferredGraduateScheduler;
  const lifecycle = new LifecycleService(
    {
      fs: nodeFs, git: nodeFs, host: adapter, locks, stowFenceLocks, fsMoveFenceLocks,
      now: () => clock.nowMs,
      onGraduatedAlias: (alias) => schedRef.recordGraduatedAlias(alias),
      onProjectStowedUnderFence: (pid) => schedRef.onProjectStowedUnderFence(pid),
      onManualMutationCommitted: (ev) => schedRef.onManualMutationCommitted(ev),
    },
    { triesRoot, codeRoot, extraCodeRoots: [], trashRoot: join(dir, "trash"), autoGitInit: false, leaveSymlinkOnGraduate: false },
  );
  const scheduler = new DeferredGraduateScheduler({
    fs: nodeFs, locks, stowFenceLocks, fsMoveFenceLocks, statePath, pollIntervalMs: 60_000, settleMs: 1_000,
    now: () => clock.nowMs,
    getRuntime: async () => ({ fs: nodeFs, git: nodeFs, host: adapter, lifecycle, triesRoot, codeRoot, trashRoot: join(dir, "trash") }),
  });
  schedRef = scheduler;
  return { adapter, nodeFs, scheduler, clock, statePath };
}

describe("R-E1b(ii)(7): T_sync_read commit gate, multi-hop post-move remap, MovingHoldsBothFences, and disk reader hardening", () => {
  it("R-E1b(ii)(7)(iii-iv): detects Stage-1 sibling & multi-hop post-move virtual remap, excludes negative-veto boundaries, and commits synchronously before next microtask", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(`${DST1}/sub`);
      memFs.addSymlink(`${DST1}/bridge`, `${SRC1}/sub`);
      memFs.addSymlink("/r/alias/src", `${SRC1}/bridge`);
      const anchor = buildPostMoveAnchorSync({ fs: memFs, sourcePath: SRC1, targetPath: DST1 });
      const remapped = resolvePostMovePathSync({ fs: memFs, rawPath: "/r/alias/src", postMove: true, anchor });
      assert.equal(remapped, `${DST1}/sub`, "multi-hop post-move virtual remap must traverse SRC1 -> realDst");

      // Negative-veto check: Stage-1 boundary excludes unrelated Q's W4 and Stage-2 inactive W_C excludes W_other
      const noVeto = findActivePersistedTreeWorkspace({
        persistedWorkspaces: [
          { workspaceId: "w1", projectId: "P", cwd: SRC1, parentWorkspaceId: null, isActive: false },
          { workspaceId: "w2", projectId: "P", cwd: "/r/else/base", parentWorkspaceId: null, isActive: false },
          { workspaceId: "w3", projectId: "Q", cwd: "/r/else/base/nested", parentWorkspaceId: null, isActive: false },
          { workspaceId: "w4", projectId: "Q", cwd: "/r/else/other", parentWorkspaceId: null, isActive: true },
          { workspaceId: "w-c", projectId: "P2", cwd: "/r/shared", parentWorkspaceId: null, isActive: false },
          { workspaceId: "w-other", projectId: "P3", cwd: "/r/else", parentWorkspaceId: null, isActive: true },
        ],
        seedDirectSourcePaths: [SRC1],
        seedBaseProjectIds: ["P"],
        seedBaseWorkspaceIds: ["w1", "w2"],
        seedBaseAgentIds: [],
        seedActiveBasePaths: [],
        seedTreeAgentIds: ["ag-c"],
        seedTreeWorkspaceIds: [],
        seedActiveStage2WorkspacePaths: [],
        seedLiveAgentCwds: [],
        seedArchivedCarrierCwds: [],
        liveAgents: [{ agentId: "ag-b", cwd: "/r/shared/b", workspaceId: "w-other" }],
        archivedAgents: [
          { agentId: "ag-c", cwd: "/r/shared", workspaceId: "w-c", parentAgentId: "ag-r", hasUnresolvedLocalParent: false, createdAtMs: 1, isArchivedOnDisk: true },
          { agentId: "ag-a", cwd: "/r/ext-a", workspaceId: "w-c", parentAgentId: null, hasUnresolvedLocalParent: false, createdAtMs: 1, isArchivedOnDisk: true },
        ],
        candidateParentsByChild: new Map([["ag-b", ["ag-a"]]]),
      });
      assert.equal(noVeto, null, "unrelated W4 and inactive-W_C peer W_other must not false-veto");

      // Caller-frame zero-microtask proof: symlink + alias + opening already committed before next microtask
      const f = makeFixture({ tempDir: dir });
      f.host.projects = [makeProject("p1", SRC1)];
      f.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      await f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await f.scheduler.tick();
      let sawCommittedInNextMicrotask = false;
      f.host.onObservePersistedWorkspacesSync = () => {
        if (f.fs.lstatEntrySync(DST1)?.isDirectory) {
          queueMicrotask(() => {
            sawCommittedInNextMicrotask =
              f.fs.lstatEntrySync(SRC1)?.isSymlink === true &&
              f.scheduler.hasPersistedAliasEntry(SRC1) &&
              (f.scheduler.getObservedStatus(SRC1) === "opening" || f.scheduler.getObservedStatus(SRC1) === "graduated");
          });
        }
      };
      f.clock.nowMs += 1_500;
      await f.scheduler.tick();
      assert.equal(sawCommittedInNextMicrotask, true, "T_sync_read -> symlinkSync -> alias -> opening must run in same sync turn");
      await f.close();
    }));

  it("R-E1b(ii)(7)(vi): PaseoDaemonHostAdapter persisted workspace/agent readers fail closed on malformed JSON and server-id mismatch", () =>
    withTempDir(async (dir) => {
      await fs.mkdir(join(dir, "projects"), { recursive: true });
      await fs.writeFile(join(dir, "server-id"), "srv-disk\n");
      const adapter = new PaseoDaemonHostAdapter({
        projects: { list: async () => ({ projects: [] }) },
        workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
        terminals: { list: async () => ({ entries: [] }) },
        hosts: { list: async () => ({ self: { serverId: "srv-disk" } }) },
      } as unknown as PaseoRuntimeApi, { paseoHome: dir });
      assert.equal(await adapter.observeSelfServerId(), "srv-disk");

      // Missing workspaces.json -> complete: true, workspaces: []
      assert.equal((await adapter.observePersistedWorkspaces()).complete, true);
      assert.equal(adapter.observePersistedWorkspacesSync().complete, true);

      // Malformed JSON -> complete: false
      await fs.writeFile(join(dir, "projects", "workspaces.json"), "{bad json");
      assert.equal((await adapter.observePersistedWorkspaces()).complete, false);
      assert.equal(adapter.observePersistedWorkspacesSync().complete, false);

      // Valid JSON + server-id mismatch -> complete: false
      await fs.writeFile(join(dir, "projects", "workspaces.json"), "[]");
      assert.equal(adapter.observePersistedWorkspacesSync().complete, true);
      await fs.writeFile(join(dir, "server-id"), "srv-other\n");
      assert.equal((await adapter.observePersistedWorkspaces()).complete, false);
      assert.equal(adapter.observePersistedWorkspacesSync().complete, false);
    }));
});

async function setupDiskRaceEnv(dir: string, targetName: string) {
  const triesRoot = join(dir, "tries");
  const codeRoot = join(dir, "code");
  const otherDir = join(dir, "other");
  const srcDir = join(triesRoot, `2026-12-15-${targetName}`);
  const dstDir = join(codeRoot, targetName);
  const wsJson = join(dir, "projects", "workspaces.json");
  await fs.mkdir(srcDir, { recursive: true });
  await fs.mkdir(codeRoot, { recursive: true });
  await fs.mkdir(otherDir, { recursive: true });
  await fs.mkdir(join(dir, "projects"), { recursive: true });
  await fs.mkdir(join(dir, "agents"), { recursive: true });
  await fs.writeFile(join(dir, "server-id"), "srv-disk\n");
  const archivedRows = [
    { id: "w1", projectId: "p1", workspaceDirectory: srcDir, archivedAt: "2026-12-15T00:00:00Z" },
    { id: "w-other", projectId: "p-other", workspaceDirectory: otherDir, archivedAt: null },
  ];
  const restoredRows = [
    { id: "w1", projectId: "p1", workspaceDirectory: srcDir, archivedAt: null },
    { id: "w-other", projectId: "p-other", workspaceDirectory: otherDir, archivedAt: null },
  ];
  return { triesRoot, codeRoot, otherDir, srcDir, dstDir, wsJson, archivedRows, restoredRows };
}

describe("R-E1b(ii)(7)(ii & iv): disk-backed PaseoDaemonHostAdapter commit-gate races", () => {
  it("R-E1b(ii)(7)(ii & iv): disk-backed PaseoDaemonHostAdapter catches pre-broadcast workspaces.json restore during realpath(W_other) & atomic rename during sync/async verification", () =>
    withTempDir(async (dir) => {
      const { triesRoot, codeRoot, otherDir, srcDir, dstDir, wsJson, archivedRows, restoredRows } =
        await setupDiskRaceEnv(dir, "disk");
      atomicWriteJsonSync(wsJson, restoredRows);

      // (1) Pre-broadcast restore via atomic rename while fs.realpath(W_other) is suspended during async moving commit gate
      const d1 = makeDiskBackedScheduler({
        dir, triesRoot, codeRoot, otherDir, srcDir,
        onArchive: async (wsId) => { if (wsId === "w1") atomicWriteJsonSync(wsJson, archivedRows); },
      });
      let observeAsyncCalls = 0;
      const origObserveAsync = d1.adapter.observePersistedWorkspaces.bind(d1.adapter);
      d1.adapter.observePersistedWorkspaces = async () => { observeAsyncCalls += 1; return origObserveAsync(); };
      let injectedAsyncRestore = false;
      const origRealpath = d1.nodeFs.realpath.bind(d1.nodeFs);
      d1.nodeFs.realpath = async (p: string) => {
        if (!injectedAsyncRestore && p === otherDir && d1.scheduler.getSummary(srcDir)?.status === "moving") {
          injectedAsyncRestore = true;
          atomicWriteJsonSync(wsJson, restoredRows);
        }
        return origRealpath(p);
      };
      await d1.scheduler.schedule({ sourcePath: srcDir, targetName: "disk" });
      await d1.scheduler.tick();
      assert.equal(d1.scheduler.getSummary(srcDir)?.status, "settling");
      d1.clock.nowMs += 1_500;
      await d1.scheduler.tick();
      assert.equal(injectedAsyncRestore, true);
      assert.ok(observeAsyncCalls >= 3, `expected >= 3 observePersistedWorkspaces calls for two-snapshot retry, got ${observeAsyncCalls}`);
      assert.equal(d1.scheduler.getSummary(srcDir)?.status, "armed", "async realpath suspension restore must abort moving -> armed");
      assert.equal(await d1.nodeFs.lexists(dstDir), false, "0 filesystem moves on async disk veto");
      await d1.scheduler.flushPersistence();
      d1.scheduler.close();

      // (2) Atomic rename(tmp, workspaces.json) during post-move synchronous commit gate -> rolls DST -> SRC back to armed with 0 symlinks!
      atomicWriteJsonSync(wsJson, archivedRows);
      const d2 = makeDiskBackedScheduler({
        dir, triesRoot, codeRoot, otherDir, srcDir,
        onArchive: async (wsId) => { if (wsId === "w1") atomicWriteJsonSync(wsJson, archivedRows); },
      });
      let injectedSyncRestore = false;
      const origLstatSync = d2.nodeFs.lstatEntrySync.bind(d2.nodeFs);
      d2.nodeFs.lstatEntrySync = (p: string) => {
        const res = origLstatSync(p);
        if (!injectedSyncRestore && p === otherDir && origLstatSync(dstDir)?.isDirectory) {
          injectedSyncRestore = true;
          atomicWriteJsonSync(wsJson, restoredRows);
        }
        return res;
      };
      await d2.scheduler.tick();
      assert.equal(d2.scheduler.getSummary(srcDir)?.status, "settling");
      d2.clock.nowMs += 1_500;
      await d2.scheduler.tick();
      assert.equal(injectedSyncRestore, true);
      assert.equal(d2.scheduler.getSummary(srcDir)?.status, "armed", "post-move sync atomic rename restore must roll back to armed");
      assert.equal(d2.nodeFs.lstatEntrySync(srcDir)?.isDirectory, true);
      assert.equal(d2.nodeFs.lstatEntrySync(srcDir)?.isSymlink, false);
      assert.equal(d2.nodeFs.lstatEntrySync(dstDir), null);
      await d2.scheduler.flushPersistence();
      d2.scheduler.close();

      // (3) Caller-frame queueMicrotask after verifyPostMoveStillFresh() sees synchronous commit ALREADY done on passing move
      atomicWriteJsonSync(wsJson, archivedRows);
      const d3 = makeDiskBackedScheduler({
        dir, triesRoot, codeRoot, otherDir, srcDir,
        onArchive: async (wsId) => { if (wsId === "w1") atomicWriteJsonSync(wsJson, archivedRows); },
      });
      let microtaskSawCommitted = false;
      const origSyncRead = d3.adapter.observePersistedWorkspacesSync.bind(d3.adapter);
      d3.adapter.observePersistedWorkspacesSync = () => {
        const res = origSyncRead();
        if (d3.nodeFs.lstatEntrySync(dstDir)?.isDirectory) {
          queueMicrotask(() => {
            atomicWriteJsonSync(wsJson, restoredRows);
            microtaskSawCommitted =
              d3.nodeFs.lstatEntrySync(srcDir)?.isSymlink === true &&
              d3.scheduler.hasPersistedAliasEntry(srcDir) &&
              (d3.scheduler.getObservedStatus(srcDir) === "opening" || d3.scheduler.getObservedStatus(srcDir) === "graduated");
          });
        }
        return res;
      };
      await d3.scheduler.tick();
      d3.clock.nowMs += 1_500;
      await d3.scheduler.tick();
      assert.equal(microtaskSawCommitted, true, "caller-frame sync commit must complete before next microtask");
      await d3.scheduler.flushPersistence();
      d3.scheduler.close();
    }));
});

describe("R-E1b(ii)(7)(ii & iv): adapter beforeStat->read->afterStat inode-bracket retries", () => {
  it("R-E1b(ii)(7)(ii & iv): PaseoDaemonHostAdapter beforeStat->read->afterStat inode-bracket rejects stale readFile/readFileSync on atomic rename and retries", () =>
    withTempDir(async (dir) => {
      const { triesRoot, codeRoot, otherDir, srcDir, dstDir, wsJson, archivedRows, restoredRows } =
        await setupDiskRaceEnv(dir, "bracket");

      // (a) Async beforeStat -> readFile(stale archivedRows) -> atomicWriteJsonSync(restoredRows) -> afterStat mismatch -> retry reads restoredRows & vetoes!
      atomicWriteJsonSync(wsJson, restoredRows);
      let asyncBracketAttempts = 0;
      let injectedAsyncBracket = false;
      const dAsync = makeDiskBackedScheduler({
        dir, triesRoot, codeRoot, otherDir, srcDir,
        onArchive: async (wsId) => { if (wsId === "w1") atomicWriteJsonSync(wsJson, archivedRows); },
        onMidStatBracketRead: (filePath) => {
          if (filePath !== wsJson) return;
          asyncBracketAttempts += 1;
          if (!injectedAsyncBracket) {
            injectedAsyncBracket = true;
            atomicWriteJsonSync(wsJson, restoredRows);
          }
        },
      });
      await dAsync.scheduler.schedule({ sourcePath: srcDir, targetName: "bracket" });
      await dAsync.scheduler.tick();
      assert.equal(dAsync.scheduler.getSummary(srcDir)?.status, "settling");
      dAsync.clock.nowMs += 1_500;
      await dAsync.scheduler.tick();
      assert.equal(injectedAsyncBracket, true);
      assert.ok(asyncBracketAttempts >= 2, `expected async stat-bracket retry (>=2 attempts), got ${asyncBracketAttempts}`);
      assert.equal(dAsync.scheduler.getSummary(srcDir)?.status, "armed");
      assert.equal(await dAsync.nodeFs.lexists(dstDir), false);
      await dAsync.scheduler.flushPersistence();
      dAsync.scheduler.close();

      // (b) Sync beforeStat -> readFileSync(stale archivedRows) -> atomicWriteJsonSync(restoredRows) -> afterStat mismatch -> retry reads restoredRows & rolls DST -> SRC back!
      atomicWriteJsonSync(wsJson, archivedRows);
      let syncBracketAttempts = 0;
      let injectedSyncBracket = false;
      const dSync = makeDiskBackedScheduler({
        dir, triesRoot, codeRoot, otherDir, srcDir,
        onArchive: async (wsId) => { if (wsId === "w1") atomicWriteJsonSync(wsJson, archivedRows); },
        onMidStatBracketRead: (filePath) => {
          if (filePath !== wsJson || !dSync.nodeFs.lstatEntrySync(dstDir)?.isDirectory) return;
          syncBracketAttempts += 1;
          if (!injectedSyncBracket) {
            injectedSyncBracket = true;
            atomicWriteJsonSync(wsJson, restoredRows);
          }
        },
      });
      await dSync.scheduler.tick();
      assert.equal(dSync.scheduler.getSummary(srcDir)?.status, "settling");
      dSync.clock.nowMs += 1_500;
      await dSync.scheduler.tick();
      assert.equal(injectedSyncBracket, true);
      assert.ok(syncBracketAttempts >= 2, `expected sync stat-bracket retry (>=2 attempts), got ${syncBracketAttempts}`);
      assert.equal(dSync.scheduler.getSummary(srcDir)?.status, "armed");
      assert.equal(dSync.nodeFs.lstatEntrySync(srcDir)?.isDirectory, true);
      assert.equal(dSync.nodeFs.lstatEntrySync(srcDir)?.isSymlink, false);
      assert.equal(dSync.nodeFs.lstatEntrySync(dstDir), null);
      await dSync.scheduler.flushPersistence();
      dSync.scheduler.close();

      // (c) Direct single-call assertions on observePersistedWorkspaces() and observePersistedWorkspacesSync()
      for (const sync of [false, true]) {
        atomicWriteJsonSync(wsJson, archivedRows);
        let attempts = 0;
        const single = makeDiskBackedScheduler({
          dir, triesRoot, codeRoot, otherDir, srcDir,
          onArchive: async () => {},
          onMidStatBracketRead: (filePath) => {
            if (filePath === wsJson && ++attempts === 1) atomicWriteJsonSync(wsJson, restoredRows);
          },
        });
        try {
          await single.adapter.observeSelfServerId();
          const obs = sync ? single.adapter.observePersistedWorkspacesSync() : await single.adapter.observePersistedWorkspaces();
          assert.equal(obs.complete, true);
          assert.equal(attempts, 2, `expected 2 stat-bracket attempts inside single call (sync=${String(sync)})`);
          assert.equal(obs.workspaces.find((w) => w.workspaceId === "w1")?.isActive, true);
        } finally {
          single.scheduler.close();
        }
      }
    }));
});

describe("R-E1b(ii)(7): MovingHoldsBothFences & real-Git linked_worktree repairWorktree", () => {
  it("R-E1b(ii)(7): MovingHoldsBothFences holds across ALL exits (forward/reverse failure, pre/post-move abort, and success) sampled by queued FS_MOVE_FENCE_KEY waiter", () =>
    withTempDir(async (dir) => {
      const runSample = async (mode: "fail" | "fail_reverse" | "abort_pre" | "abort_post" | "success") => {
        let waiterStatus: string | null = null;
        let releaseWaiter!: () => void;
        const holdWaiter = new Promise<void>((r) => { releaseWaiter = r; });
        let waiterHolding = false;
        let pausedWhileWaiterHeld = false;
        let f!: ReturnType<typeof makeFixture>;
        f = makeFixture({
          tempDir: dir,
          statePath: join(dir, `fence-${mode}.json`),
          onEvent: (ev) => {
            if (ev === "moving") {
              void f.fsMoveFenceLocks.runExclusive([FS_MOVE_FENCE_KEY], async () => {
                waiterHolding = true;
                waiterStatus = f.scheduler.getObservedStatus(SRC1);
                if (mode === "fail" || mode === "fail_reverse") await holdWaiter;
                waiterHolding = false;
              });
            }
            if (ev === "paused") {
              pausedWhileWaiterHeld = waiterHolding;
              releaseWaiter();
            }
          },
        });
        f.host.projects = [makeProject("p1", SRC1)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
        if (mode === "fail") f.fs.failRename = true;
        if (mode === "abort_pre") {
          f.host.persistedWorkspaces = [{ workspaceId: "w1", projectId: "p1", cwd: SRC1, parentWorkspaceId: null, isActive: true }];
        }
        if (mode === "abort_post" || mode === "fail_reverse") {
          f.host.onObservePersistedWorkspacesSync = () => {
            if (f.fs.lstatEntrySync(DST1)?.isDirectory) {
              f.host.persistedWorkspaces = [{ workspaceId: "w1", projectId: "p1", cwd: SRC1, parentWorkspaceId: null, isActive: true }];
            }
          };
        }
        if (mode === "fail_reverse") {
          const origRename = f.fs.rename.bind(f.fs);
          f.fs.rename = async (from: string, to: string) => {
            if (from === DST1 && to === SRC1) {
              throw Object.assign(new Error("EIO reverse rollback"), { code: "EIO" });
            }
            return origRename(from, to);
          };
        }
        await f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
        await f.scheduler.tick();
        f.clock.nowMs += 1_500;
        await f.scheduler.tick();
        await new Promise((r) => setTimeout(r, 10));
        const srcEntry = f.fs.lstatEntrySync(SRC1);
        const resBase = {
          waiterStatus,
          pausedWhileWaiterHeld,
          srcIsDir: srcEntry?.isDirectory === true,
          srcExists: srcEntry !== null,
          dstExists: f.fs.lstatEntrySync(DST1) !== null,
        };
        await f.close();
        const stored = await readStateFile(f.statePath);
        const rollbackToArmedInProgress = stored.intents.find((i) => i.sourcePath === SRC1)?.rollbackToArmedInProgress === true;
        return { ...resBase, rollbackToArmedInProgress };
      };

      const rFail = await runSample("fail");
      assert.equal(rFail.waiterStatus, "paused");
      assert.equal(rFail.pausedWhileWaiterHeld, true, "paused must fire with graduateHoldsFsMoveFence === false while waiter holds fence");

      const rFailRev = await runSample("fail_reverse");
      assert.equal(rFailRev.waiterStatus, "paused");
      assert.equal(rFailRev.pausedWhileWaiterHeld, true, "reverse-rollback EIO paused must fire while waiter holds fence");
      assert.equal(rFailRev.rollbackToArmedInProgress, true, "reverse-rollback EIO paused intent must retain rollbackToArmedInProgress");
      assert.equal(rFailRev.srcIsDir, false);
      assert.equal(rFailRev.srcExists, false, "SRC1 must remain absent with 0 symlinks on reverse-rollback EIO");
      assert.equal(rFailRev.dstExists, true);

      const rPre = await runSample("abort_pre");
      assert.equal(rPre.waiterStatus, "armed");
      assert.equal(rPre.srcIsDir, true);
      assert.equal(rPre.dstExists, false);

      const rPost = await runSample("abort_post");
      assert.equal(rPost.waiterStatus, "armed");
      assert.equal(rPost.srcIsDir, true);
      assert.equal(rPost.dstExists, false);

      const rOk = await runSample("success");
      assert.equal(rOk.waiterStatus, "opening", "success exit must hand off fence at opening, never moving");
    }));
});

describe("R-E1b(ii)(7)(v)(a2): real-Git linked_worktree repairWorktree", () => {
  it("R-E1b(ii)(7)(v)(a2): real-Git linked_worktree repairWorktree heals both forward & reverse half-moved gitdir", () =>
    withTempDir(async (dir) => {
      const mainRepo = join(dir, "main-repo");
      const wt1 = join(dir, "wt1");
      const wt2 = join(dir, "wt2");
      await fs.mkdir(mainRepo, { recursive: true });
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      git(mainRepo, "init", "-b", "main");
      git(mainRepo, "config", "user.email", "test@example.com");
      git(mainRepo, "config", "user.name", "Test");
      await fs.writeFile(join(mainRepo, "README.md"), "hello\n");
      git(mainRepo, "add", ".");
      git(mainRepo, "commit", "-m", "init");
      git(mainRepo, "worktree", "add", "-b", "feat-wt", wt1);

      const adapter = new NodeFsGitAdapter(dir);
      // Simulate forward half-move: rename wt1 -> wt2 without updating gitdir
      await fs.rename(wt1, wt2);
      await adapter.repairWorktree({ mainRepoRoot: mainRepo, worktreeDir: wt2 });
      const listAfterFwd = git(mainRepo, "worktree", "list", "--porcelain");
      assert.ok(listAfterFwd.includes(wt2), "forward repairWorktree must update gitdir to wt2");

      // Simulate reverse half-move: rename wt2 -> wt1 without updating gitdir, then repair with mainRepoRoot omitted
      await fs.rename(wt2, wt1);
      await adapter.repairWorktree({ worktreeDir: wt1 });
      const listAfterRev = git(mainRepo, "worktree", "list", "--porcelain");
      assert.ok(listAfterRev.includes(wt1), "reverse repairWorktree must heal gitdir back to wt1");
      assert.equal(listAfterRev.includes("prunable"), false);
    }));
});

describe("R-E1b(ii)(7)(vii) & R-E2: startup R2 rollback, 2-crash armed restore, awaitingDurableCommitWitness, and durable suppressions", () => {
  it("R-E1b(ii)(7)(vii): R2 veto rolls back DST1->SRC1 with 0 symlinks, 2-crash restores armed, and failLink + writeState EIO blocks premature open", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir(SRC2);
      const srcInfo = memFs.lstatEntrySync(SRC1)!;
      const statePath = join(dir, "deferred-graduates.json");

      // Seed unverified "moving" with SRC1 moved to DST1 and active W in workspaces.json -> startup R2 veto rolls back to armed!
      memFs.moveRaw(SRC1, DST1);
      const seeded: PersistedStateFile = {
        version: 1,
        intents: [{
          id: "i-1", sourcePath: SRC1, targetName: "exp1", targetPath: DST1,
          expectedIno: srcInfo.ino ?? null, expectedDeviceId: srcInfo.deviceId ?? null,
          status: "moving", createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
          blockingReasons: [], pauseReason: null, pauseCode: null,
          knownProjectIds: ["p1"], knownBaseWorkspaceIds: ["w1"],
        }],
        graduatedAliases: [],
        pendingRecoveryOpens: [],
      };
      await writeStateFileAtomic(statePath, seeded);

      const host = new FakeHost();
      host.persistedWorkspaces = [{ workspaceId: "w1", projectId: "p1", cwd: SRC1, parentWorkspaceId: null, isActive: true }];
      const f1 = makeFixture({ tempDir: dir, memFs, host, statePath });
      await f1.scheduler.reconcileOnStartup();
      assert.equal(f1.scheduler.getSummary(SRC1)?.status, "armed", "startup R2 veto must roll back to armed");
      assert.equal(memFs.lstatEntrySync(SRC1)?.isDirectory, true);
      assert.equal(memFs.lstatEntrySync(DST1), null);
      await f1.close();

      // 2-crash test: SRC1 already rolled back on disk while persisted state still has rollbackToArmedInProgress: true
      await writeStateFileAtomic(statePath, {
        ...seeded,
        intents: [{ ...seeded.intents[0]!, rollbackToArmedInProgress: true }],
      });
      const f2 = makeFixture({ tempDir: dir, memFs, statePath });
      await f2.scheduler.reconcileOnStartup();
      assert.equal(f2.scheduler.getSummary(SRC1)?.status, "armed", "2-crash rollbackToArmedInProgress must restore armed");
      await f2.close();

      // failLink = TRUE + EIO on writeState("opening") blocks openDirectoryWorkspace(DST1) until writeState succeeds
      let blockOpeningWrite = true;
      const f3 = makeFixture({
        tempDir: dir,
        writeState: async (p, data) => {
          if (blockOpeningWrite && data.intents.some((i) => i.sourcePath === SRC1 && i.status === "opening")) {
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          }
          await writeStateFileAtomic(p, data);
        },
      });
      f3.fs.failSymlink = true;
      f3.host.projects = [makeProject("p1", SRC1)];
      f3.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      await f3.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await f3.scheduler.tick();
      f3.clock.nowMs += 1_500;
      await f3.scheduler.tick();
      assert.equal(f3.host.calls.filter((c) => c.startsWith(`open ${DST1}`)).length, 0, "must not open DST1 while awaitingDurableCommitWitness");
      blockOpeningWrite = false;
      await f3.scheduler.tick();
      assert.equal(f3.host.calls.filter((c) => c.startsWith(`open ${DST1}`)).length, 1, "must open DST1 once opening witness persists");
      assert.equal(f3.scheduler.getObservedStatus(SRC1), "graduated");
      await f3.close();
    }));
});

describe("R-E2, R-E3, D5(d)/E4, and E5 regressions", () => {
  it("R-E2(a)(1-7): durable suppression journal retires stale moving on manual graduate & partial hard_delete, and clears on scheduled moving", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addFile(`${SRC1}/a.txt`);
      const statePath = join(dir, "deferred-graduates.json");
      const srcInfo = memFs.lstatEntrySync(SRC1)!;

      // Partial hard_delete commits suppression up-front (committedOnDisk: true) and pauses intent with ERR_MANUAL_CLEANUP_INCOMPLETE when removeRecursive throws EACCES
      const f = makeFixture({ tempDir: dir, memFs, statePath });
      const scheduled = await f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      memFs.removeRecursive = async () => {
        memFs.nodes.delete(`${SRC1}/a.txt`);
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      };
      await f.lifecycle.cleanupEntries({ targetPaths: [SRC1], mode: "hard_delete", forceDirty: true });
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "paused", "partial hard_delete must pause surviving intent");
      assert.equal(f.scheduler.getSummary(SRC1)?.pauseCode, "ERR_MANUAL_CLEANUP_INCOMPLETE");
      await f.close();

      // Re-seed stale moving intent (matching scheduled.id) while suppression journal stays on disk -> next boot retires it cleanly with 0 symlinks
      memFs.moveRaw(SRC1, DST1);
      await writeStateFileAtomic(statePath, {
        version: 1,
        intents: [{
          id: scheduled.id, sourcePath: SRC1, targetName: "exp1", targetPath: DST1,
          expectedIno: srcInfo.ino ?? null, expectedDeviceId: srcInfo.deviceId ?? null,
          status: "moving", createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
          blockingReasons: [], pauseReason: null, pauseCode: null,
        }],
        graduatedAliases: [],
        pendingRecoveryOpens: [],
      });
      const f2 = makeFixture({ tempDir: dir, memFs, statePath });
      await f2.scheduler.reconcileOnStartup();
      assert.equal(f2.scheduler.getSummary(SRC1), null);
      assert.equal(memFs.lstatEntrySync(SRC1), null);
      assert.equal(f2.scheduler.pendingRecoveryOpenCount, 0);
      await f2.close();

      // Malformed suppression journal fails startup closed with mapsRestored === false
      await fs.writeFile(`${statePath}.suppressions.json`, "{corrupt");
      const f3 = makeFixture({ tempDir: dir, memFs, statePath });
      await assert.rejects(() => f3.scheduler.reconcileOnStartup());
      assert.equal(f3.scheduler.mapsRestored, false);
      await f3.close();
    }));
});

function makePartialMoveWorktreeEnv(params: {
  readonly dir: string;
  readonly name: string;
  readonly onEvent?: (event: string, detail?: Record<string, unknown>) => void;
}) {
  const memFs = new MemoryFs();
  memFs.addDir(TRIES);
  memFs.addDir(CODE);
  memFs.addDir(SRC1);
  memFs.addDir(SRC2);
  memFs.addFile(`${SRC1}/.git`);
  const f = makeFixture({
    tempDir: params.dir,
    memFs,
    statePath: join(params.dir, `wt-${params.name}.json`),
    ...(params.onEvent ? { onEvent: params.onEvent } : {}),
  });
  f.git.layouts.set(SRC1, { kind: "linked_worktree", isRepo: true, isWorktree: true, isDirty: false, mainRepoRoot: "/r/main", worktreeCount: 2 });
  f.git.moveWorktree = async (input) => {
    memFs.moveRaw(input.oldWorktreeDir, input.newWorktreeDir);
    throw Object.assign(new Error("EIO after move"), { code: "EIO" });
  };
  return { memFs, f };
}

describe("R-E2(a)(5): partial-commit GitPort.moveWorktree branches", () => {
  it("R-E2(a)(5): partial-commit GitPort.moveWorktree across manual, scheduled-direct, and scheduled-uncertain (schedule SRC2 + restart R2) branches", () =>
    withTempDir(async (dir) => {
      const mkWtEnv = (name: string, onEvent?: (event: string, detail?: Record<string, unknown>) => void) =>
        makePartialMoveWorktreeEnv({ dir, name, ...(onEvent ? { onEvent } : {}) });

      // (i) Manual graduate during startup statePath EIO on stale "moving" intent -> retires on restart with 0 symlinks & 0 recovery opens
      const b1 = mkWtEnv("manual");
      const info1 = b1.memFs.lstatEntrySync(SRC1)!;
      await writeStateFileAtomic(b1.f.statePath, {
        version: 1,
        intents: [{
          id: "i-wt1", sourcePath: SRC1, targetName: "exp1", targetPath: DST1,
          expectedIno: info1.ino ?? null, expectedDeviceId: info1.deviceId ?? null,
          status: "moving", createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
          blockingReasons: [], pauseReason: null, pauseCode: null,
        }],
        graduatedAliases: [],
        pendingRecoveryOpens: [],
      });
      await b1.f.close();
      const b1Boot2 = makeFixture({
        tempDir: dir, memFs: b1.memFs, statePath: b1.f.statePath,
        readState: async () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); },
      });
      b1Boot2.git.layouts.set(SRC1, { kind: "linked_worktree", isRepo: true, isWorktree: true, isDirty: false, mainRepoRoot: "/r/main", worktreeCount: 2 });
      b1Boot2.git.moveWorktree = async (input) => {
        b1.memFs.moveRaw(input.oldWorktreeDir, input.newWorktreeDir);
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      };
      await assert.rejects(() => b1Boot2.scheduler.ensureReady());
      await assert.rejects(() => b1Boot2.lifecycle.graduate({ sourcePath: SRC1, targetName: "exp1" }));
      await b1Boot2.close();
      const b1Boot3 = makeFixture({ tempDir: dir, memFs: b1.memFs, statePath: b1.f.statePath });
      await b1Boot3.scheduler.reconcileOnStartup();
      assert.equal(b1Boot3.scheduler.getSummary(SRC1), null, "manual partial moveWorktree suppression must retire stale moving");
      assert.equal(b1.memFs.lstatEntrySync(SRC1), null);
      assert.equal(b1Boot3.scheduler.pendingRecoveryOpenCount, 0);
      await b1Boot3.close();

      // (ii) Scheduled direct physical witness inside FS_MOVE_FENCE_KEY -> completes symlink + alias + opening + recovery open
      const b2Events: string[] = [];
      const b2 = mkWtEnv("direct", (ev) => { b2Events.push(ev); });
      b2.f.host.projects = [makeProject("p1", SRC1)];
      b2.f.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      await b2.f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await b2.f.scheduler.tick();
      b2.f.clock.nowMs += 1_500;
      await b2.f.scheduler.tick();
      assert.equal(b2.f.scheduler.getObservedStatus(SRC1), "graduated");
      assert.equal(b2Events.includes("move_committed"), true);
      assert.equal(b2Events.includes("opening"), true);
      assert.equal(b2.f.scheduler.hasPersistedAliasEntry(SRC1), true);
      assert.equal(b2.f.host.calls.filter((c) => c.startsWith(`open ${DST1}`)).length, 1);
      assert.equal(b2.memFs.lstatEntrySync(SRC1)?.isSymlink, true);
      assert.equal(b2.memFs.lstatEntrySync(DST1)?.isDirectory, true);
      assert.equal(b2.f.scheduler.pendingRecoveryOpenCount, 0);
      await b2.f.scheduler.flushPersistence();
      assert.deepEqual((await readStateFile(b2.f.statePath)).pendingRecoveryOpens, []);
      await b2.f.close();

      // (iii) Scheduled uncertain witness (one-shot lstatEntry(DST1) EIO -> recoverableMoveUncertain: true -> schedule(SRC2) -> restart R2)
      const b3 = mkWtEnv("uncertain");
      b3.f.host.projects = [makeProject("p1", SRC1)];
      b3.f.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      let failDstLstatOnce = true;
      const origLstat = b3.memFs.lstatEntry.bind(b3.memFs);
      b3.memFs.lstatEntry = async (p: string) => {
        if (failDstLstatOnce && p === DST1 && b3.memFs.lstatEntrySync(DST1)?.isDirectory) {
          failDstLstatOnce = false;
          throw Object.assign(new Error("EIO"), { code: "EIO" });
        }
        return origLstat(p);
      };
      await b3.f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await b3.f.scheduler.tick();
      b3.f.clock.nowMs += 1_500;
      await b3.f.scheduler.tick();
      assert.equal(b3.f.scheduler.getSummary(SRC1)?.status, "paused");
      await b3.f.scheduler.schedule({ sourcePath: SRC2, targetName: "other" });
      await b3.f.close();
      const persistedB3 = await readStateFile(b3.f.statePath);
      assert.equal(persistedB3.intents.find((i) => i.sourcePath === SRC1)?.recoverableMoveUncertain, true);

      const b3Restart = makeFixture({ tempDir: dir, memFs: b3.memFs, statePath: b3.f.statePath });
      await b3Restart.scheduler.reconcileOnStartup();
      assert.equal(b3.memFs.lstatEntrySync(SRC1)?.isSymlink, true, "R2 must repair SRC1 -> DST1 symlink");
      assert.equal(b3Restart.scheduler.hasPersistedAliasEntry(SRC1), true, "R2 must publish graduatedAliases[SRC1]");
      assert.equal(b3Restart.host.calls.filter((c) => c.startsWith(`open ${DST1}`)).length, 1, "R2 must queue & drain recovery open");
      await b3Restart.close();
    }));
});

describe("R-E3, D5(d)/E4, and E5 regressions", () => {
  it("R-E3, D5(d)/E4, and E5: post-lstatEntry recovery open recheck, .catch-less PromiseLike assimilation, and EISDIR startup retry", () =>
    withTempDir(async (dir) => {
      // D5(d)/E4: .catch-less PromiseLike<void> triggers onRejected without unhandledRejection
      let observedOnRejected = false;
      let unhandled = 0;
      const onUnhandled = () => { unhandled += 1; };
      process.on("unhandledRejection", onUnhandled);
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      const f = makeFixture({
        tempDir: dir,
        memFs,
        onManualMutationCommitted: () => ({
          then<TResult1 = void, TResult2 = never>(
            _onFulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
            onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
          ): PromiseLike<TResult1 | TResult2> {
            observedOnRejected = typeof onRejected === "function";
            if (onRejected) onRejected(new Error("boom-thenable"));
            return Promise.resolve() as unknown as PromiseLike<TResult1 | TResult2>;
          },
        }),
      });
      try {
        await f.lifecycle.renameEntry({ targetPath: SRC1, newBasename: "2026-12-15-exp1-ren" });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(observedOnRejected, true, ".then(undefined, onRejected) must receive rejection handler");
        assert.equal(unhandled, 0, "must emit zero unhandledRejection events");
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await f.close();
      }

      // R-E3: suspend lstatEntry(DST1) -> test BOTH deletion (0 opens) AND replacement with different expectedIno (0 opens & replacement preserved!)
    }));

  it("R-E3: mid-lstatEntry(DST1) deletion and replacement with different expectedIno prevent stale recovery open & preserve replacement", () =>
    withTempDir(async (dir) => {
      void dir;
      const memFsR3 = new MemoryFs();
      memFsR3.addDir(TRIES);
      memFsR3.addDir(CODE);
      memFsR3.addDir(DST1);
      const dstInfoR3 = memFsR3.lstatEntrySync(DST1)!;
      const pendingMap = new Map([
        [DST1, { targetPath: DST1, graduatedFromPath: SRC1, expectedIno: dstInfoR3.ino ?? null, expectedDeviceId: dstInfoR3.deviceId ?? null, recordedAtMs: 1_000 }],
      ]);
      const hostR3 = new FakeHost();
      const locksR3 = new AsyncLockRegistry();
      let releaseLstatDel!: () => void;
      const holdLstatDel = new Promise<void>((r) => { releaseLstatDel = r; });
      const origLstatR3 = memFsR3.lstatEntry.bind(memFsR3);
      let suspendNextLstat = true;
      memFsR3.lstatEntry = async (p: string) => {
        if (suspendNextLstat && p === DST1) { suspendNextLstat = false; await holdLstatDel; }
        return origLstatR3(p);
      };
      const drainDel = drainRecoveryOpenEntries({ pending: pendingMap, locks: locksR3, fs: memFsR3, host: hostR3 });
      await new Promise((r) => setTimeout(r, 10));
      pendingMap.delete(DST1);
      releaseLstatDel();
      await drainDel;
      assert.equal(hostR3.calls.filter((c) => c.startsWith(`open ${DST1}`)).length, 0, "deleted recovery entry must not open DST1");

      const origEntry = { targetPath: DST1, graduatedFromPath: SRC1, expectedIno: dstInfoR3.ino ?? null, expectedDeviceId: dstInfoR3.deviceId ?? null, recordedAtMs: 1_000 };
      const replacementEntry = { targetPath: DST1, graduatedFromPath: SRC1, expectedIno: (dstInfoR3.ino ?? 0) + 999, expectedDeviceId: dstInfoR3.deviceId ?? null, recordedAtMs: 2_000 };
      pendingMap.set(DST1, origEntry);
      let releaseLstatRep!: () => void;
      const holdLstatRep = new Promise<void>((r) => { releaseLstatRep = r; });
      let suspendRep = true;
      memFsR3.lstatEntry = async (p: string) => {
        if (suspendRep && p === DST1) { suspendRep = false; await holdLstatRep; }
        return origLstatR3(p);
      };
      const drainRep = drainRecoveryOpenEntries({ pending: pendingMap, locks: locksR3, fs: memFsR3, host: hostR3 });
      await new Promise((r) => setTimeout(r, 10));
      pendingMap.set(DST1, replacementEntry);
      releaseLstatRep();
      await drainRep;
      assert.equal(hostR3.calls.filter((c) => c.startsWith(`open ${DST1}`)).length, 0, "stale drain must not open replaced DST1");
      assert.equal(pendingMap.get(DST1), replacementEntry, "stale drain must not delete replacement entry");
    }));
});

describe("E5 startup fault & background-timer recovery", () => {
  it("E5 Sub-cases A & B: EISDIR manual retry and corrupt-JSON automatic background-timer recovery without manual ensureReady()", () =>
    withTempDir(async (dir) => {
      // E5 Sub-case A: EISDIR at statePath blocks startup without crashing timer; removing directory lets next tick succeed
      const eisdirState = join(dir, "state-as-dir");
      await fs.mkdir(eisdirState);
      const fE5 = makeFixture({ tempDir: dir, statePath: eisdirState, pollIntervalMs: 25 });
      await assert.rejects(() => fE5.scheduler.reconcileOnStartup());
      assert.equal(fE5.scheduler.mapsRestored, false);
      await new Promise((r) => setTimeout(r, 60));
      await fs.rm(eisdirState, { recursive: true, force: true });
      await fE5.scheduler.ensureReady();
      assert.equal(fE5.scheduler.mapsRestored, true);
      await fE5.close();

      // E5 Sub-case B: corrupt JSON in statePath recovered automatically by background poll timer with ZERO manual ensureReady()/tick() calls
      const corruptState = join(dir, "corrupt-state.json");
      await fs.writeFile(corruptState, "{corrupt json");
      const memFsB = new MemoryFs();
      memFsB.addDir(TRIES);
      memFsB.addDir(CODE);
      memFsB.addDir(SRC1);
      const srcInfoB = memFsB.lstatEntrySync(SRC1)!;
      const fB = makeFixture({ tempDir: dir, memFs: memFsB, statePath: corruptState, pollIntervalMs: 20, settleMs: 30 });
      fB.host.projects = [makeProject("p1", SRC1)];
      fB.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      // Let background timer fail closed >= 2 times with 0 moves
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(fB.scheduler.getTraceWitnessCounts().tickCalls >= 2);
      assert.equal(fB.scheduler.mapsRestored, false);
      assert.equal(memFsB.lstatEntrySync(DST1), null);
      // Atomically restore valid JSON with armed intent and advance clock so background timer ticks settle & graduate automatically!
      await writeStateFileAtomic(corruptState, {
        version: 1,
        intents: [{
          id: "i-e5b", sourcePath: SRC1, targetName: "exp1", targetPath: DST1,
          expectedIno: srcInfoB.ino ?? null, expectedDeviceId: srcInfoB.deviceId ?? null,
          status: "armed", createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
          blockingReasons: [], pauseReason: null, pauseCode: null,
        }],
        graduatedAliases: [],
        pendingRecoveryOpens: [],
      });
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && fB.scheduler.getObservedStatus(SRC1) !== "graduated") {
        fB.clock.nowMs += 50;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(fB.scheduler.mapsRestored, true);
      assert.equal(fB.scheduler.getObservedStatus(SRC1), "graduated", "background timer must recover & graduate without manual ensureReady()");
      assert.equal(memFsB.lstatEntrySync(DST1)?.isDirectory, true);
      await fB.close();
    }));
});
