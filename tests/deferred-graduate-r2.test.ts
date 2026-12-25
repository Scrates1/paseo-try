import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import "./setup.ts";
import {
  AsyncLockRegistry,
  LifecycleService,
  isObservedSameOrSubpath,
  isSameOrSubpath,
  isStrictSubpath,
  isValidEntryName,
  normalizeDeferredPath,
  observedPathsOverlap,
  pathMatchesAliases,
} from "../shared/try-core/index.ts";
import { DeferredGraduateScheduler } from "../server/deferred-graduate-scheduler.ts";
import { readStateFile, writeStateFileAtomic, type PersistedStateFile } from "../server/deferred-graduate-store.ts";
import { NodeFsGitAdapter } from "../server/node-fs-git-adapter.ts";
import { PaseoDaemonHostAdapter, type PaseoRuntimeApi } from "../server/paseo-host-adapter.ts";
import { FakeGit, FakeHost, MemoryFs, makeAgent, makeProject, makeWorkspace } from "./fakes.ts";

const { default: contribute } = await import("../index.server.ts");
const { tryCatalogQueryRpc } = await import("../shared/contracts.ts");
const { trySettings } = await import("../shared/settings.ts");

const TRIES = "/r/tries";
const CODE = "/r/code";
const TRASH = "/r/trash";
const SRC1 = `${TRIES}/2026-12-15-exp1`;
const DST1 = `${CODE}/exp1`;

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(join(tmpdir(), "paseo-try-r2-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function makeFakeApi(): PaseoRuntimeApi {
  const done = { hasMore: false, nextCursor: null };
  return {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: done }),
      archive: async () => ({ archivedAt: "2026-12-15T00:00:00Z", error: null }),
      open: async () => ({ id: "ws", projectId: "p1", refresh: async () => null, setTitle: async () => {}, agents: { create: async () => ({ id: "ag" }) } }),
    },
    agents: { list: async () => ({ entries: [], pageInfo: done }) },
    terminals: { list: async () => ({ entries: [] }) },
    hosts: { list: async () => ({ self: { serverId: "srv-r2" } }) },
    config: { get: async () => ({ config: { agentProfiles: [] } }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  } as unknown as PaseoRuntimeApi;
}

function makeMemFixture(opts: {
  readonly tempDir: string;
  readonly memFs?: MemoryFs;
  readonly host?: FakeHost;
  readonly statePath?: string;
  readonly writeState?: (path: string, data: PersistedStateFile) => Promise<void>;
  readonly onEvent?: (event: string, detail?: Record<string, unknown>) => void;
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
  let schedRef!: DeferredGraduateScheduler;
  const lifecycle = new LifecycleService(
    {
      fs: memFs, git, host, locks, stowFenceLocks, fsMoveFenceLocks,
      now: () => clock.nowMs,
      onGraduatedAlias: (alias) => schedRef.recordGraduatedAlias(alias),
      onProjectStowedUnderFence: (pid) => schedRef.onProjectStowedUnderFence(pid),
      onManualMutationCommitted: (ev) => schedRef.onManualMutationCommitted(ev),
    },
    { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false, leaveSymlinkOnGraduate: false },
  );
  const scheduler = new DeferredGraduateScheduler({
    fs: memFs, locks, stowFenceLocks, fsMoveFenceLocks, statePath, pollIntervalMs: 60_000, settleMs: 1_000,
    now: () => clock.nowMs,
    ...(opts.writeState ? { writeState: opts.writeState } : {}),
    ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
    getRuntime: async () => ({ fs: memFs, git, host, lifecycle, triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH }),
  });
  schedRef = scheduler;
  return {
    fs: memFs, git, host, scheduler, statePath, clock,
    async close() {
      await scheduler.flushPersistence();
      scheduler.close();
      await scheduler.flushPersistence();
    },
  };
}

async function setupContributeR2Case(params: {
  readonly dir: string;
  readonly dstActive: boolean;
  readonly failSettingsOnce?: boolean;
}) {
  const triesRoot = join(params.dir, "tries");
  const codeRoot = join(params.dir, "code");
  const srcDir = join(triesRoot, "2026-12-15-r2");
  const dstDir = join(codeRoot, "r2");
  const statePath = join(params.dir, "deferred-graduates.json");
  await fs.mkdir(triesRoot, { recursive: true });
  await fs.mkdir(dstDir, { recursive: true });
  await fs.mkdir(join(params.dir, "projects"), { recursive: true });
  await fs.mkdir(join(params.dir, "agents"), { recursive: true });
  await fs.writeFile(join(params.dir, "server-id"), "srv-r2\n");
  await fs.writeFile(
    join(params.dir, "projects", "workspaces.json"),
    JSON.stringify([{
      id: "w-dst",
      projectId: "p1",
      workspaceDirectory: dstDir,
      archivedAt: params.dstActive ? null : "2026-12-15T00:00:00Z",
    }]),
  );
  const dstStat = await fs.lstat(dstDir);
  await writeStateFileAtomic(statePath, {
    version: 1,
    intents: [{
      id: "i-r2", sourcePath: srcDir, targetName: "r2", targetPath: dstDir,
      expectedIno: dstStat.ino, expectedDeviceId: dstStat.dev,
      status: "moving", createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
      blockingReasons: [], pauseReason: null, pauseCode: null,
      knownProjectIds: ["p1"], knownBaseWorkspaceIds: ["w-dst"],
    }],
    graduatedAliases: [],
    pendingRecoveryOpens: [],
  });
  let settingsShouldFail = params.failSettingsOnce === true;
  const handlers = new Map<string, (v: unknown) => Promise<unknown>>();
  const api = makeFakeApi();
  const serverCtx: PluginServerContext = {
    registerSettings(def) {
      const vals = trySettings.schema.parse({ triesRoot, codeRoot, trashRoot: join(params.dir, "trash"), extraCodeRoots: [], autoGitInit: false });
      return {
        read: async () =>
          settingsShouldFail
            ? ({ status: "error", error: "transient settings failure" } as never)
            : { status: "ready", values: def.schema.parse(vals) },
      };
    },
    addHook() { return () => {}; },
    handle(contract, fn) {
      handlers.set(contract.name, async (v) => contract.output.parse(await fn(contract.input.parse(v), { paseo: api } as never)));
    },
  };
  const close = contribute(serverCtx, {
    home: params.dir, paseoHome: params.dir, deferredStatePath: statePath,
    deferredPollIntervalMs: 60_000, deferredSettleMs: 60_000, runCli: async () => {},
  });
  const queryCatalog = () => handlers.get(tryCatalogQueryRpc.name)!({});
  const setSettingsFail = (next: boolean) => { settingsShouldFail = next; };
  return { srcDir, dstDir, queryCatalog, setSettingsFail, close };
}

describe("Lens A R2 regressions (items 1-6)", () => {
  it("Items 1 & 2: contribute() + warm PaseoDaemonHostAdapter handles zero-poll startup R2 repair, active-DST rollback, and settings.read() fail-closed recovery", () =>
    withTempDir(async (root) => {
      // (a) Healthy host + archived DST -> first catalog query succeeds and repairs SRC -> DST symlink with ZERO prior observe() calls
      const cA = await setupContributeR2Case({ dir: join(root, "case-a"), dstActive: false });
      try {
        await cA.queryCatalog();
        const srcStat = await fs.lstat(cA.srcDir);
        assert.equal(srcStat.isSymbolicLink(), true, "archived DST must repair SRC -> DST symlink on first call");
      } finally { cA.close(); }

      // (b) Healthy host + active DST -> rolls DST -> SRC back to armed with 0 symlinks
      const cB = await setupContributeR2Case({ dir: join(root, "case-b"), dstActive: true });
      try {
        const resB = await cB.queryCatalog() as { entries: Array<{ item: { realPath: string; deferredGraduate?: { status: string } | null } }> };
        const srcStat = await fs.lstat(cB.srcDir);
        assert.equal(srcStat.isDirectory(), true);
        assert.equal(srcStat.isSymbolicLink(), false);
        assert.equal(await fs.lstat(cB.dstDir).catch(() => null), null);
        const entry = resB.entries.find((e) => e.item.realPath === cB.srcDir);
        assert.equal(entry?.item.deferredGraduate?.status, "armed");
      } finally { cB.close(); }

      // (c) Failing settings.read() + active DST -> rejects ERR_OBSERVATION_INCOMPLETE with 0 symlinks, then rolls back once settings.read() succeeds!
      const cC = await setupContributeR2Case({ dir: join(root, "case-c"), dstActive: true, failSettingsOnce: true });
      try {
        await assert.rejects(() => cC.queryCatalog(), /host runtime unavailable for startup R2 verification|ERR_OBSERVATION_INCOMPLETE/);
        assert.equal(await fs.lstat(cC.srcDir).catch(() => null), null, "must create 0 symlinks while runtime unavailable");
        assert.equal((await fs.lstat(cC.dstDir)).isDirectory(), true);
        cC.setSettingsFail(false);
        await cC.queryCatalog();
        assert.equal((await fs.lstat(cC.srcDir)).isDirectory(), true);
        assert.equal((await fs.lstat(cC.srcDir)).isSymbolicLink(), false);
        assert.equal(await fs.lstat(cC.dstDir).catch(() => null), null);
      } finally { cC.close(); }

      // (d) Linked worktree R2 with unavailable git runtime fails closed with ERR_OBSERVATION_INCOMPLETE
      const dirD = join(root, "case-d");
      const nodeFs = new NodeFsGitAdapter(dirD);
      const srcD = join(dirD, "tries", "2026-12-15-wt");
      const dstD = join(dirD, "code", "wt");
      await fs.mkdir(srcD, { recursive: true });
      await fs.writeFile(join(srcD, ".git"), "gitdir: /tmp/fake\n");
      const srcStatD = await fs.lstat(srcD);
      const stateD = join(dirD, "deferred-graduates.json");
      await writeStateFileAtomic(stateD, {
        version: 1,
        intents: [{
          id: "i-wt", sourcePath: srcD, targetName: "wt", targetPath: dstD,
          expectedIno: srcStatD.ino, expectedDeviceId: srcStatD.dev,
          status: "moving", createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
          blockingReasons: [], pauseReason: null, pauseCode: null,
        }],
        graduatedAliases: [],
        pendingRecoveryOpens: [],
      });
      const schD = new DeferredGraduateScheduler({
        fs: nodeFs, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), fsMoveFenceLocks: new AsyncLockRegistry(),
        statePath: stateD, pollIntervalMs: 60_000, getRuntime: async () => null,
      });
      try {
        await assert.rejects(() => schD.ensureReady(), /git runtime unavailable for startup worktree recovery/);
        assert.equal(schD.mapsRestored, false);
      } finally { schD.close(); }
    }));

  it("Item 3: preserves literal backslashes in POSIX filenames across post-move symlink resolution & vetoes active workspace under DST1/a\\b", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir(`${SRC1}/a\\b`);
      memFs.addSymlink("/r/outside/alias", `${DST1}/a\\b`);

      const f = makeMemFixture({ tempDir: dir, memFs });
      f.host.projects = [makeProject("p1", SRC1)];
      f.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      await f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await f.scheduler.tick();
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "settling");

      // After move SRC1 -> DST1, restored active workspace at /r/outside/alias -> DST1/a\b must trigger post-move veto and roll back!
      f.host.onObservePersistedWorkspacesSync = () => {
        if (memFs.lstatEntrySync(DST1)?.isDirectory) {
          f.host.persistedWorkspaces = [
            { workspaceId: "w-bs", projectId: "p-ext", cwd: "/r/outside/alias", parentWorkspaceId: null, isActive: true },
          ];
        }
      };
      f.clock.nowMs += 1_500;
      await f.scheduler.tick();
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "armed", "post-move backslash path alias must veto & roll back to armed");
      assert.equal(memFs.lstatEntrySync(SRC1)?.isDirectory, true);
      assert.equal(memFs.lstatEntrySync(SRC1)?.isSymlink, false);
      assert.equal(memFs.lstatEntrySync(DST1), null);
      await f.close();
    }));
});

describe("Lens A R2 regressions (items 4-6)", () => {
  it("Item 4: expands persisted ID-only intermediate lineage edge M -> R (no row for M) & C -> M carrying active disjoint workspace in post-move commit gate", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir("/r/disjoint/wc");
      const srcInfo = memFs.lstatEntrySync(SRC1)!;
      const statePath = join(dir, "state-item4.json");
      memFs.moveRaw(SRC1, DST1);
      await writeStateFileAtomic(statePath, {
        version: 1,
        intents: [{
          id: "i-4", sourcePath: SRC1, targetName: "exp1", targetPath: DST1,
          expectedIno: srcInfo.ino ?? null, expectedDeviceId: srcInfo.deviceId ?? null,
          status: "moving", createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
          blockingReasons: [], pauseReason: null, pauseCode: null,
        }],
        graduatedAliases: [],
        pendingRecoveryOpens: [],
        verifiedLineageEdges: { "ag-m": "ag-r", "ag-c": "ag-m" },
        hasVerifiedEdgeProvenance: true,
      });

      const host = new FakeHost();
      host.persistedWorkspaces = [
        { workspaceId: "w-c", projectId: "p-disjoint", cwd: "/r/disjoint/wc", parentWorkspaceId: null, isActive: true },
      ];
      host.archivedLineageRecords = [
        { agentId: "ag-r", workspaceId: null, cwd: DST1, parentAgentId: null, diskParentAgentId: null, hasUnresolvedLocalParent: false, createdAtMs: 100, isArchivedOnDisk: true },
        { agentId: "ag-c", workspaceId: "w-c", cwd: "/r/disjoint/wc", parentAgentId: "ag-m", diskParentAgentId: "ag-m", hasUnresolvedLocalParent: false, createdAtMs: 200, isArchivedOnDisk: false },
      ];
      const f = makeMemFixture({ tempDir: dir, memFs, host, statePath });
      await f.scheduler.reconcileOnStartup();
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "armed", "ID-only intermediate M -> R must connect C -> M -> R and roll back DST1 -> SRC1");
      assert.equal(memFs.lstatEntrySync(SRC1)?.isDirectory, true);
      assert.equal(memFs.lstatEntrySync(SRC1)?.isSymlink, false);
      assert.equal(memFs.lstatEntrySync(DST1), null);
      await f.close();
    }));

  it("Item 5: unrelated live agent CWD does not pollute seedLiveAgentCwds or falsely veto graduation via external 0.15.2 worktree", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir("/unrelated/repo");
      memFs.addDir("/unrelated/wt/sub");

      const f = makeMemFixture({ tempDir: dir, memFs });
      f.host.projects = [makeProject("p1", SRC1)];
      f.host.workspaces = [
        makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "w-unrel-wt", projectId: "p-unrel", cwd: "/unrelated/wt/sub" }),
      ];
      f.host.agents = [
        makeAgent({ agentId: "ag-unrel", workspaceId: null, cwd: "/unrelated/repo", status: "running" }),
      ];
      f.host.persistedWorkspaces = [
        { workspaceId: "w-unrel-wt", projectId: "p-unrel", cwd: "/unrelated/wt/sub", parentWorkspaceId: null, isActive: true },
      ];
      await f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      f.scheduler.onWorktreeCreateBefore({ path: "/unrelated/wt", sourceCheckout: "/unrelated/repo", repoRoot: "/unrelated/repo" });
      f.scheduler.onWorktreeCreateAfter({ worktree: { path: "/unrelated/wt", sourceCheckout: "/unrelated/repo" } });
      await new Promise((r) => setTimeout(r, 15));
      await f.scheduler.tick();
      assert.equal(f.scheduler.getSummary(SRC1)?.status, "settling");
      f.clock.nowMs += 1_500;
      await f.scheduler.tick();
      assert.equal(f.scheduler.getObservedStatus(SRC1), "graduated", "unrelated external live agent + worktree must NOT falsely veto graduation");
      assert.equal(memFs.lstatEntrySync(DST1)?.isDirectory, true);
      await f.close();
    }));

  it("Item 6: rolls back in-memory schedule() intent mutation when writeState fails with EIO so later ticks perform 0 moves", () =>
    withTempDir(async (dir) => {
      let failPersist = true;
      const events: string[] = [];
      const f = makeMemFixture({
        tempDir: dir,
        onEvent: (ev) => { events.push(ev); },
        writeState: async (p, data) => {
          if (failPersist && data.intents.some((i) => i.sourcePath === SRC1)) {
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          }
          await writeStateFileAtomic(p, data);
        },
      });
      f.host.projects = [makeProject("p1", SRC1)];
      f.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      await assert.rejects(() => f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" }), /EIO/);
      assert.equal(f.scheduler.getSummary(SRC1), null, "failed schedule() must roll back in-memory intent to null");
      assert.equal(events.includes("scheduled"), false, "failed schedule() must not emit scheduled event");

      // Recover writeState and run multiple ticks -> 0 moves!
      failPersist = false;
      await f.scheduler.tick();
      f.clock.nowMs += 2_000;
      await f.scheduler.tick();
      assert.equal(f.scheduler.getSummary(SRC1), null);
      assert.equal(f.fs.lstatEntrySync(SRC1)?.isDirectory, true);
      assert.equal(f.fs.lstatEntrySync(DST1), null);
      await f.close();
    }));
});

function atomicJsonWriteSync(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), "utf8");
  renameSync(tmp, filePath);
}

function makeSpaceDiskHost(params: {
  readonly dir: string;
  readonly srcDir: string;
  readonly wsJson: string;
  readonly onArchive: () => void;
  readonly onMidStatBracketRead?: (filePath: string) => void;
}) {
  const done = { hasMore: false, nextCursor: null };
  let liveWs = [{ id: "w1", projectId: "p1", cwd: params.srcDir }];
  const api = {
    projects: { list: async () => ({ projects: [{ projectId: "p1", projectRootPath: params.srcDir, projectDisplayName: "p1", projectKind: "directory" }] }) },
    workspaces: {
      list: async () => ({
        entries: liveWs.map((w) => ({
          id: w.id, projectId: w.projectId, workspaceDirectory: w.cwd, projectRootPath: w.cwd,
          name: w.id, title: w.id, workspaceKind: "directory", status: "done",
          pinnedAt: null, archivingAt: null, scripts: [], background: false,
          activityAt: null, lastUserMessageAt: null, statusEnteredAt: null, createdAt: null,
        })),
        pageInfo: done,
      }),
      archive: async (id: string) => {
        liveWs = liveWs.filter((w) => w.id !== id);
        params.onArchive();
        return { archivedAt: "2026-12-15T00:00:00Z", error: null };
      },
      open: async () => ({ id: "ws-open", projectId: "p1", refresh: async () => null, setTitle: async () => {}, agents: { create: async () => ({ id: "ag" }) } }),
    },
    agents: { list: async () => ({ entries: [], pageInfo: done }) },
    terminals: { list: async () => ({ entries: [] }) },
    hosts: { list: async () => ({ self: { serverId: "srv-r2" } }) },
    config: { get: async () => ({ config: { agentProfiles: [] } }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  } as unknown as PaseoRuntimeApi;
  return new PaseoDaemonHostAdapter(api, {
    paseoHome: params.dir,
    runCli: async () => {},
    ...(params.onMidStatBracketRead ? { onMidStatBracketRead: params.onMidStatBracketRead } : {}),
  });
}

describe("Lens A R3 regression (item 1): trailing whitespace in POSIX paths", () => {
  it("R3 Item 1: preserves trailing whitespace in persisted POSIX paths across startup R2 and live post-move commit gate", () =>
    withTempDir(async (dir) => {
      assert.equal(normalizeDeferredPath("/outside/checkout "), "/outside/checkout ");
      assert.equal(normalizeDeferredPath("/ "), "/ ");
      assert.equal(normalizeDeferredPath("   "), null);

      const triesRoot = join(dir, "tries");
      const codeRoot = join(dir, "code");
      const outsideDir = join(dir, "outside");
      const srcDir = join(triesRoot, "2026-12-15-space");
      const dstDir = join(codeRoot, "space");
      const trailingLink = join(outsideDir, "checkout ");
      const wsJson = join(dir, "projects", "workspaces.json");
      await fs.mkdir(triesRoot, { recursive: true });
      await fs.mkdir(dstDir, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.mkdir(join(dir, "projects"), { recursive: true });
      await fs.mkdir(join(dir, "agents"), { recursive: true });
      await fs.writeFile(join(dir, "server-id"), "srv-r2\n");
      await fs.symlink(dstDir, trailingLink);
      atomicJsonWriteSync(wsJson, [{ id: "w-space", projectId: "p-ext", workspaceDirectory: trailingLink, archivedAt: null }]);

      const mkDiskSched = (stateFile: string, adapter: PaseoDaemonHostAdapter, nodeFs: NodeFsGitAdapter, clock = { nowMs: 10_000 }) => {
        const locks = new AsyncLockRegistry();
        const stowFenceLocks = new AsyncLockRegistry();
        const fsMoveFenceLocks = new AsyncLockRegistry();
        const lifecycle = new LifecycleService(
          { fs: nodeFs, git: nodeFs, host: adapter, locks, stowFenceLocks, fsMoveFenceLocks, now: () => clock.nowMs },
          { triesRoot, codeRoot, extraCodeRoots: [], trashRoot: join(dir, "trash"), autoGitInit: false, leaveSymlinkOnGraduate: false },
        );
        return new DeferredGraduateScheduler({
          fs: nodeFs, host: adapter, locks, stowFenceLocks, fsMoveFenceLocks, statePath: stateFile,
          pollIntervalMs: 60_000, settleMs: 1_000, now: () => clock.nowMs,
          getRuntime: async () => ({ fs: nodeFs, git: nodeFs, host: adapter, lifecycle, triesRoot, codeRoot, trashRoot: join(dir, "trash") }),
        });
      };

      // (a) Startup R2 resolves trailing-space symlink -> dstDir and rolls dstDir -> srcDir back to armed with 0 symlinks
      const dstStat = await fs.lstat(dstDir);
      const stateA = join(dir, "state-space-a.json");
      await writeStateFileAtomic(stateA, {
        version: 1,
        intents: [{
          id: "i-space", sourcePath: srcDir, targetName: "space", targetPath: dstDir,
          expectedIno: dstStat.ino, expectedDeviceId: dstStat.dev,
          status: "moving", createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
          blockingReasons: [], pauseReason: null, pauseCode: null,
        }],
        graduatedAliases: [],
        pendingRecoveryOpens: [],
      });
      const schA = mkDiskSched(stateA, makeSpaceDiskHost({ dir, srcDir, wsJson, onArchive: () => {} }), new NodeFsGitAdapter(dir));
      try {
        await schA.reconcileOnStartup();
        assert.equal(schA.getSummary(srcDir)?.status, "armed");
        assert.equal((await fs.lstat(srcDir)).isDirectory(), true);
        assert.equal((await fs.lstat(srcDir)).isSymbolicLink(), false);
        assert.equal(await fs.lstat(dstDir).catch(() => null), null);
      } finally { schA.close(); await schA.flushPersistence(); }

      // (b) Live post-move verification resolves trailing-space symlink -> dstDir and rolls dstDir -> srcDir back to armed with 0 symlinks
      const archivedRows = [{ id: "w1", projectId: "p1", workspaceDirectory: srcDir, archivedAt: "2026-12-15T00:00:00Z" }];
      atomicJsonWriteSync(wsJson, [{ id: "w1", projectId: "p1", workspaceDirectory: srcDir, archivedAt: null }]);
      const nodeFsB = new NodeFsGitAdapter(dir);
      let injectedLiveSpace = false;
      const adapterB = makeSpaceDiskHost({
        dir, srcDir, wsJson,
        onArchive: () => atomicJsonWriteSync(wsJson, archivedRows),
        onMidStatBracketRead: (fp) => {
          if (!injectedLiveSpace && fp === wsJson && nodeFsB.lstatEntrySync(dstDir)?.isDirectory) {
            injectedLiveSpace = true;
            atomicJsonWriteSync(wsJson, [
              ...archivedRows,
              { id: "w-space", projectId: "p-ext", workspaceDirectory: trailingLink, archivedAt: null },
            ]);
          }
        },
      });
      const clockB = { nowMs: 10_000 };
      const schB = mkDiskSched(join(dir, "state-space-b.json"), adapterB, nodeFsB, clockB);
      try {
        await schB.schedule({ sourcePath: srcDir, targetName: "space" });
        await schB.tick();
        assert.equal(schB.getSummary(srcDir)?.status, "settling");
        clockB.nowMs += 1_500;
        await schB.tick();
        assert.equal(injectedLiveSpace, true);
        assert.equal(schB.getSummary(srcDir)?.status, "armed");
        assert.equal(nodeFsB.lstatEntrySync(srcDir)?.isDirectory, true);
        assert.equal(nodeFsB.lstatEntrySync(srcDir)?.isSymlink, false);
        assert.equal(nodeFsB.lstatEntrySync(dstDir), null);
      } finally { schB.close(); await schB.flushPersistence(); }
    }));
});

describe("Lens A R3 regression (item 2): uncommitted schedule() intent exclusion", () => {
  it("R3 Item 2: uncommitted schedule() intent is excluded from concurrent/background persistence so EIO on explicit persist leaves disk clean on restart", () =>
    withTempDir(async (dir) => {
      let bgWrites = 0;
      let explicitIntentRejects = 0;
      const f = makeMemFixture({
        tempDir: dir,
        writeState: async (p, data) => {
          if (data.intents.some((i) => i.sourcePath === SRC1)) {
            explicitIntentRejects += 1;
            throw Object.assign(new Error("EIO on schedule persist"), { code: "EIO" });
          }
          bgWrites += 1;
          await writeStateFileAtomic(p, data);
        },
      });
      f.host.projects = [makeProject("p1", SRC1)];
      f.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      let triggeredConcurrentPersist = false;
      const origObserve = f.host.observe.bind(f.host);
      f.host.observe = async () => {
        if (!triggeredConcurrentPersist) {
          triggeredConcurrentPersist = true;
          f.scheduler.onWorkspaceDirectoryUpsert({ id: "ws-conc", projectId: "p-conc", workspaceDirectory: "/r/conc" });
          f.scheduler.onActivityHint({ agentId: "ag-conc", cwd: "/r/conc", archived: true });
          await f.scheduler.flushPersistence();
        }
        return origObserve();
      };

      await assert.rejects(() => f.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" }), /EIO/);
      assert.equal(triggeredConcurrentPersist, true);
      assert.ok(bgWrites >= 1, `expected concurrent background write to succeed during schedule(), got ${bgWrites}`);
      assert.equal(explicitIntentRejects, 1);
      assert.equal(f.scheduler.getSummary(SRC1), null);
      const diskAfterFail = await readStateFile(f.statePath);
      assert.equal(diskAfterFail.intents.length, 0, "uncommitted schedule intent must never be persisted early");
      await f.close();

      // Restart fresh scheduler from statePath -> sees null intent and performs 0 moves across ticks
      const fRestart = makeMemFixture({ tempDir: dir, memFs: f.fs, host: f.host, statePath: f.statePath });
      await fRestart.scheduler.reconcileOnStartup();
      assert.equal(fRestart.scheduler.getSummary(SRC1), null);
      await fRestart.scheduler.tick();
      fRestart.clock.nowMs += 2_000;
      await fRestart.scheduler.tick();
      assert.equal(fRestart.scheduler.getSummary(SRC1), null);
      assert.equal(fRestart.fs.lstatEntrySync(SRC1)?.isDirectory, true);
      assert.equal(fRestart.fs.lstatEntrySync(DST1), null);
      await fRestart.close();
    }));
});

describe("Lens A R3 regression (item 3): codeRoot refresh before moving & R2", () => {
  it("R3 Item 3: refreshes intent.targetPath when codeRoot changes after schedule() so durable moving state and startup R2 recovery/rollback target code-new", () =>
    withTempDir(async (dir) => {
      const CODE_OLD = "/r/code-old";
      const CODE_NEW = "/r/code-new";
      const DST_NEW = `${CODE_NEW}/exp1`;
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE_OLD);
      memFs.addDir(CODE_NEW);
      memFs.addDir(SRC1);
      const git = new FakeGit(memFs);
      const host = new FakeHost();
      host.projects = [makeProject("p1", SRC1)];
      host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 })];
      const locks = new AsyncLockRegistry();
      const stowFenceLocks = new AsyncLockRegistry();
      const fsMoveFenceLocks = new AsyncLockRegistry();
      const statePath = join(dir, "state-coderoot.json");
      const clock = { nowMs: 10_000 };
      let currentCodeRoot = CODE_OLD;
      let schedRef!: DeferredGraduateScheduler;
      const makeLc = (cr: string) =>
        new LifecycleService(
          {
            fs: memFs, git, host, locks, stowFenceLocks, fsMoveFenceLocks, now: () => clock.nowMs,
            onGraduatedAlias: (alias) => schedRef.recordGraduatedAlias(alias),
            onProjectStowedUnderFence: (pid) => schedRef.onProjectStowedUnderFence(pid),
            onManualMutationCommitted: (ev) => schedRef.onManualMutationCommitted(ev),
          },
          { triesRoot: TRIES, codeRoot: cr, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false, leaveSymlinkOnGraduate: false },
        );
      let currentLc = makeLc(CODE_OLD);
      const captured: { state: PersistedStateFile | null } = { state: null };
      const origRename = memFs.rename.bind(memFs);
      memFs.rename = async (from: string, to: string) => {
        await origRename(from, to);
        if (from === SRC1 && to === DST_NEW && captured.state === null) {
          captured.state = await readStateFile(statePath);
        }
      };
      const scheduler = new DeferredGraduateScheduler({
        fs: memFs, locks, stowFenceLocks, fsMoveFenceLocks, statePath, pollIntervalMs: 60_000, settleMs: 1_000, now: () => clock.nowMs,
        getRuntime: async () => ({ fs: memFs, git, host, lifecycle: currentLc, triesRoot: TRIES, codeRoot: currentCodeRoot, trashRoot: TRASH }),
      });
      schedRef = scheduler;

      await scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      assert.equal(scheduler.getSummary(SRC1)?.targetPath, `${CODE_OLD}/exp1`);
      await scheduler.tick();
      assert.equal(scheduler.getSummary(SRC1)?.status, "settling");

      // Change runtime codeRoot before claim
      currentCodeRoot = CODE_NEW;
      currentLc = makeLc(CODE_NEW);
      clock.nowMs += 1_500;
      await scheduler.tick();
      await scheduler.flushPersistence();
      scheduler.close();

      assert.ok(captured.state !== null, "must capture moving state right after moveDirectoryPort");
      const capturedState = captured.state;
      assert.equal(capturedState.intents[0]?.status, "moving");
      assert.equal(capturedState.intents[0]?.targetPath, DST_NEW);

      // (a) Fresh restart from captured moving state with DST_NEW present (no active workspace) -> recovers SRC1 -> DST_NEW symlink & pendingRecoveryOpens[DST_NEW]
      const movedMeta = capturedState.intents[0]!;
      const mkCrashFs = () => {
        const crashFs = new MemoryFs();
        crashFs.addDir(TRIES);
        crashFs.addDir(CODE_OLD);
        crashFs.addDir(CODE_NEW);
        crashFs.addDir(DST_NEW);
        const node = crashFs.nodes.get(DST_NEW)!;
        if (movedMeta.expectedIno !== null) node.ino = movedMeta.expectedIno;
        if (movedMeta.expectedDeviceId !== null) node.dev = movedMeta.expectedDeviceId;
        return crashFs;
      };
      const stateA = join(dir, "state-coderoot-a.json");
      await writeStateFileAtomic(stateA, capturedState);
      const fsA = mkCrashFs();
      const hostA = new FakeHost();
      const fA = makeMemFixture({ tempDir: dir, memFs: fsA, host: hostA, statePath: stateA });
      await fA.scheduler.ensureReady();
      assert.equal(fsA.lstatEntrySync(SRC1)?.isSymlink, true);
      assert.equal(await fsA.readlink(SRC1), DST_NEW);
      assert.equal(fA.scheduler.hasPersistedAliasEntry(SRC1), true);
      assert.equal(fA.scheduler.pendingRecoveryOpenCount, 1);
      assert.equal((await readStateFile(stateA)).pendingRecoveryOpens.some((r) => r.targetPath === DST_NEW), true);
      await fA.scheduler.drainPendingRecoveryOpens();
      assert.equal(hostA.calls.filter((c) => c.startsWith(`open ${DST_NEW}`)).length, 1);
      await fA.close();

      // (b) Fresh restart from captured moving state with active workspace at DST_NEW -> rolls DST_NEW -> SRC1 back to armed!
      const stateB = join(dir, "state-coderoot-b.json");
      await writeStateFileAtomic(stateB, capturedState);
      const fsB = mkCrashFs();
      const hostB = new FakeHost();
      hostB.persistedWorkspaces = [{ workspaceId: "w-new", projectId: "p-new", cwd: DST_NEW, parentWorkspaceId: null, isActive: true }];
      const fB = makeMemFixture({ tempDir: dir, memFs: fsB, host: hostB, statePath: stateB });
      await fB.scheduler.reconcileOnStartup();
      assert.equal(fB.scheduler.getSummary(SRC1)?.status, "armed");
      assert.equal(fsB.lstatEntrySync(SRC1)?.isDirectory, true);
      assert.equal(fsB.lstatEntrySync(SRC1)?.isSymlink, false);
      assert.equal(fsB.lstatEntrySync(DST_NEW), null);
      await fB.close();
    }));
});

describe("R4 A1 regression: replacement schedule() concurrent persistence + EIO rollback", () => {
  it("R4 A1 (i & iii): preserves committed original intent on disk across concurrent persist + replacement EIO, then replaces cleanly", () =>
    withTempDir(async (dir) => {
      const committedWrites: string[][] = [];
      let failReplacement = true;
      const first = makeMemFixture({
        tempDir: dir,
        writeState: async (p, data) => {
          const names = data.intents.map((i) => i.targetName);
          if (failReplacement && names.includes("replacement")) {
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          }
          committedWrites.push(names);
          await writeStateFileAtomic(p, data);
        },
      });
      const readNames = async () => (await readStateFile(first.statePath)).intents.map((i) => i.targetName);
      await first.scheduler.schedule({ sourcePath: SRC1, targetName: "original" });
      await first.scheduler.flushPersistence();
      assert.deepEqual(await readNames(), ["original"]);
      committedWrites.length = 0;

      const originalObserve = first.host.observe.bind(first.host);
      let during: string[] | undefined;
      let injectConcurrent = true;
      first.host.observe = async () => {
        if (injectConcurrent) {
          injectConcurrent = false;
          first.scheduler.onWorkspaceDirectoryUpsert({ id: "w-other", projectId: "p-other", workspaceDirectory: "/r/other" });
          first.scheduler.onActivityHint({ agentId: "a-other", cwd: "/r/other", archived: true });
          await first.scheduler.flushPersistence();
          during = await readNames();
        }
        return originalObserve();
      };

      await assert.rejects(() => first.scheduler.schedule({ sourcePath: SRC1, targetName: "replacement" }), /EIO/);
      assert.deepEqual(during, ["original"]);
      assert.ok(committedWrites.length >= 1, "expected at least 1 intermediate write during replacement");
      assert.equal(committedWrites.every((w) => w.length === 1 && w[0] === "original"), true);
      assert.equal(first.scheduler.getSummary(SRC1)?.targetName, "original");
      assert.deepEqual(await readNames(), ["original"]);

      const restartAfterFail = makeMemFixture({ tempDir: dir, memFs: first.fs, statePath: first.statePath });
      await restartAfterFail.scheduler.reconcileOnStartup();
      assert.equal(restartAfterFail.scheduler.getSummary(SRC1)?.targetName, "original");
      await restartAfterFail.close();

      // (iii) Replacement succeeds once disk EIO clears -> only ["replacement"] remains on disk & across restart
      failReplacement = false;
      injectConcurrent = true;
      await first.scheduler.schedule({ sourcePath: SRC1, targetName: "replacement" });
      await first.scheduler.flushPersistence();
      assert.deepEqual(during, ["original"]);
      assert.equal(first.scheduler.getSummary(SRC1)?.targetName, "replacement");
      assert.deepEqual(await readNames(), ["replacement"]);
      await first.close();

      const restartAfterOk = makeMemFixture({ tempDir: dir, memFs: first.fs, statePath: first.statePath });
      await restartAfterOk.scheduler.reconcileOnStartup();
      assert.deepEqual(restartAfterOk.scheduler.listSummaries().map((s) => s.targetName), ["replacement"]);
      await restartAfterOk.close();
    }));

  it("R4 A1 (ii): initial schedule() with concurrent intermediate persist + EIO leaves memory, disk, and restart empty", () =>
    withTempDir(async (dir) => {
      const first = makeMemFixture({
        tempDir: dir,
        writeState: async (p, data) => {
          if (data.intents.some((i) => i.targetName === "initial")) {
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          }
          await writeStateFileAtomic(p, data);
        },
      });
      const readNames = async () => (await readStateFile(first.statePath)).intents.map((i) => i.targetName);
      const originalObserve = first.host.observe.bind(first.host);
      let during: string[] | undefined;
      first.host.observe = async () => {
        first.scheduler.onWorkspaceDirectoryUpsert({ id: "w-other", projectId: "p-other", workspaceDirectory: "/r/other" });
        first.scheduler.onActivityHint({ agentId: "a-other", cwd: "/r/other", archived: true });
        await first.scheduler.flushPersistence();
        during = await readNames();
        return originalObserve();
      };
      await assert.rejects(() => first.scheduler.schedule({ sourcePath: SRC1, targetName: "initial" }), /EIO/);
      assert.deepEqual(during, []);
      assert.equal(first.scheduler.getSummary(SRC1), null);
      assert.deepEqual(await readNames(), []);
      await first.close();

      const restart = makeMemFixture({ tempDir: dir, memFs: first.fs, statePath: first.statePath });
      await restart.scheduler.reconcileOnStartup();
      assert.equal(restart.scheduler.getSummary(SRC1), null);
      await restart.close();
    }));
});

async function runObservedOccupancyCase(params: {
  readonly dir: string;
  readonly phase: "R2" | "live";
  readonly occupantRelToCode: string;
}): Promise<{ readonly status: string; readonly srcIsSymlink: boolean; readonly dstExists: boolean }> {
  const triesRoot = join(params.dir, "tries");
  const codeRoot = join(params.dir, "code");
  const srcDir = join(triesRoot, "2026-12-16-tab");
  const dstDir = join(codeRoot, "tabtarget");
  const occupantDir = join(codeRoot, params.occupantRelToCode);
  const wsJson = join(params.dir, "projects", "workspaces.json");
  await fs.mkdir(triesRoot, { recursive: true });
  await fs.mkdir(dstDir, { recursive: true });
  await fs.mkdir(occupantDir, { recursive: true });
  await fs.mkdir(join(params.dir, "projects"), { recursive: true });
  await fs.mkdir(join(params.dir, "agents"), { recursive: true });
  await fs.writeFile(join(params.dir, "server-id"), "srv-r2\n");

  const mkSched = (stateFile: string, adapter: PaseoDaemonHostAdapter, nodeFs: NodeFsGitAdapter, clock = { nowMs: 10_000 }) => {
    const locks = new AsyncLockRegistry();
    const stowFenceLocks = new AsyncLockRegistry();
    const fsMoveFenceLocks = new AsyncLockRegistry();
    const lifecycle = new LifecycleService(
      { fs: nodeFs, git: nodeFs, host: adapter, locks, stowFenceLocks, fsMoveFenceLocks, now: () => clock.nowMs },
      { triesRoot, codeRoot, extraCodeRoots: [], trashRoot: join(params.dir, "trash"), autoGitInit: false, leaveSymlinkOnGraduate: false },
    );
    return new DeferredGraduateScheduler({
      fs: nodeFs, host: adapter, locks, stowFenceLocks, fsMoveFenceLocks, statePath: stateFile,
      pollIntervalMs: 60_000, settleMs: 1_000, now: () => clock.nowMs,
      getRuntime: async () => ({ fs: nodeFs, git: nodeFs, host: adapter, lifecycle, triesRoot, codeRoot, trashRoot: join(params.dir, "trash") }),
    });
  };

  if (params.phase === "R2") {
    atomicJsonWriteSync(wsJson, [{ id: "w-new", projectId: "p-unlinked", workspaceDirectory: occupantDir, archivedAt: null }]);
    const dstStat = await fs.lstat(dstDir);
    const stateA = join(params.dir, "state-r2.json");
    await writeStateFileAtomic(stateA, {
      version: 1,
      intents: [{
        id: "i-tab", sourcePath: srcDir, targetName: "tabtarget", targetPath: dstDir,
        expectedIno: dstStat.ino, expectedDeviceId: dstStat.dev,
        status: "moving", createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
        blockingReasons: [], pauseReason: null, pauseCode: null,
      }],
      graduatedAliases: [],
      pendingRecoveryOpens: [],
    });
    const sch = mkSched(stateA, makeSpaceDiskHost({ dir: params.dir, srcDir, wsJson, onArchive: () => {} }), new NodeFsGitAdapter(params.dir));
    try {
      await sch.reconcileOnStartup();
      const srcStat = await fs.lstat(srcDir);
      const dstStatAfter = await fs.lstat(dstDir).catch(() => null);
      return { status: sch.getObservedStatus(srcDir), srcIsSymlink: srcStat.isSymbolicLink(), dstExists: dstStatAfter !== null };
    } finally { sch.close(); await sch.flushPersistence(); }
  }

  await fs.rename(dstDir, srcDir);
  const archivedRows = [{ id: "w1", projectId: "p1", workspaceDirectory: srcDir, archivedAt: "2026-12-16T00:00:00Z" }];
  atomicJsonWriteSync(wsJson, [{ id: "w1", projectId: "p1", workspaceDirectory: srcDir, archivedAt: null }]);
  const nodeFs = new NodeFsGitAdapter(params.dir);
  let injected = false;
  const adapter = makeSpaceDiskHost({
    dir: params.dir, srcDir, wsJson,
    onArchive: () => atomicJsonWriteSync(wsJson, archivedRows),
    onMidStatBracketRead: (fp) => {
      if (!injected && fp === wsJson && nodeFs.lstatEntrySync(dstDir)?.isDirectory) {
        injected = true;
        atomicJsonWriteSync(wsJson, [...archivedRows, { id: "w-new", projectId: "p-unlinked", workspaceDirectory: occupantDir, archivedAt: null }]);
      }
    },
  });
  const clock = { nowMs: 10_000 };
  const sch = mkSched(join(params.dir, "state-live.json"), adapter, nodeFs, clock);
  try {
    await sch.schedule({ sourcePath: srcDir, targetName: "tabtarget" });
    await sch.tick();
    assert.equal(sch.getSummary(srcDir)?.status, "settling");
    clock.nowMs += 1_500;
    await sch.tick();
    assert.equal(injected, true);
    return {
      status: sch.getObservedStatus(srcDir),
      srcIsSymlink: nodeFs.lstatEntrySync(srcDir)?.isSymlink === true,
      dstExists: nodeFs.lstatEntrySync(dstDir) !== null,
    };
  } finally { sch.close(); await sch.flushPersistence(); }
}

describe("R4 A2 regression: observed non-NUL control-char POSIX paths vs strict sandbox guards", () => {
  it("R4 A2 (a): detects active unlinked workspace under pkg\\tname and pkgname in both startup R2 and live post-move gates", () =>
    withTempDir(async (root) => {
      let idx = 0;
      for (const caseName of ["pkgname", "pkg\tname"]) {
        for (const phase of ["R2", "live"] as const) {
          const out = await runObservedOccupancyCase({
            dir: join(root, `c-${++idx}`),
            phase,
            occupantRelToCode: join("tabtarget", caseName),
          });
          assert.equal(out.status, "armed", `expected armed rollback for ${phase} ${JSON.stringify(caseName)}`);
          assert.equal(out.srcIsSymlink, false, `must not create symlink for ${phase} ${JSON.stringify(caseName)}`);
          assert.equal(out.dstExists, false, `must roll dstDir back to srcDir for ${phase} ${JSON.stringify(caseName)}`);
        }
      }
    }));

  it("R4 A2 (b): does not false-match adjacent prefix neighbors and keeps sandbox/input control-char validation strict", () =>
    withTempDir(async (root) => {
      let idx = 0;
      for (const neighbor of ["tabtarget\tneighbor", "tabtarget-neighbor"]) {
        for (const phase of ["R2", "live"] as const) {
          const out = await runObservedOccupancyCase({
            dir: join(root, `n-${++idx}`),
            phase,
            occupantRelToCode: neighbor,
          });
          assert.equal(out.status, phase === "R2" ? "none" : "graduated");
          assert.equal(out.srcIsSymlink, true);
          assert.equal(out.dstExists, true);
        }
      }

      assert.equal(isObservedSameOrSubpath("/dst", "/dst/pkg\tname"), true);
      assert.equal(isObservedSameOrSubpath("/", "/dst/pkg\tname"), true);
      assert.equal(isObservedSameOrSubpath("/dst", "/dst\tneighbor"), false);
      assert.equal(isObservedSameOrSubpath("/dst/pkg", "/dst/pkgname"), false);
      assert.equal(isObservedSameOrSubpath("/dst", "/dst/pkg\u0000name"), false);
      assert.equal(isObservedSameOrSubpath("dst", "dst/sub"), false);
      assert.equal(observedPathsOverlap("/dst", "/dst/pkg\tname"), true);
      assert.equal(observedPathsOverlap("/dst/pkg\tname", "/dst"), true);
      assert.equal(observedPathsOverlap("/dst", "/dst2"), false);
      assert.equal(observedPathsOverlap("/", "/dst"), false);
      assert.equal(observedPathsOverlap("/", "/"), true);
      assert.equal(observedPathsOverlap("/dst", "/dst\u0000x"), false);
      assert.equal(pathMatchesAliases("/dst/pkg\tname", ["/dst"]), true);
      assert.equal(pathMatchesAliases("/dst/pkg\tname", ["/"]), false);

      assert.equal(isStrictSubpath("/dst", "/dst/pkg\tname"), false);
      assert.equal(isSameOrSubpath("/dst", "/dst/pkg\tname"), false);
      assert.equal(isValidEntryName("pkg\tname"), false);
      const f = makeMemFixture({ tempDir: join(root, "strict-sched") });
      await assert.rejects(
        () => f.scheduler.schedule({ sourcePath: SRC1, targetName: "pkg\tname" }),
        (err: unknown) => (err as { code?: string }).code === "ERR_INVALID_NAME",
      );
      await f.close();
    }));
});
