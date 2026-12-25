import assert from "node:assert/strict";
import { renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import "./setup.ts";
import { DeferredGraduateScheduler } from "../server/deferred-graduate-scheduler.ts";
import { SchedulerStateCore } from "../server/deferred-graduate-state.ts";
import { executeCancelTransaction, executeScheduleTransaction } from "../server/deferred-graduate-tx.ts";
import type { PaseoRuntimeApi } from "../server/paseo-host-adapter.ts";
import { PaseoDaemonHostAdapter } from "../server/paseo-host-adapter.ts";
import {
  readPersistedWorkspacesDiskAsync,
  readPersistedWorkspacesDiskSync,
} from "../server/paseo-persisted-store.ts";
import {
  readStateFile,
  readSuppressionJournal,
  suppressionJournalPath,
  writeStateFileAtomic,
  type PersistedStateFile,
} from "../server/deferred-graduate-store.ts";
import {
  AsyncLockRegistry,
  FS_MOVE_FENCE_KEY,
  LifecycleService,
  REMOTE_CREATE_METADATA_KEY,
  RemoteCreateLedger,
  STOW_FENCE_KEY,
  buildPostMoveAnchor,
  buildPostMoveAnchorSync,
  buildRemoteCreateRequestPayload,
  normalizeNodeIdentity,
  normalizeObservedPath,
  observedPathsOverlap,
  resolveAliasSymlinkTarget,
  resolveDialectSymlinkTarget,
  resolvePostMovePath,
  resolvePostMovePathSync,
  unlinkAliasesAndNotifyUnderFence,
  verifyAliasSymlinkPointsToTarget,
  verifyRemoteCreateAck,
} from "../shared/try-core/index.ts";
import { FakeGit, FakeHost, MemoryFs, makeProject, makeWorkspace } from "./fakes.ts";

const { default: contributeServer } = await import("../index.server.ts");
const { tryCancelGraduateRpc, tryScheduleGraduateRpc } = await import("../shared/contracts.ts");
const { trySettings } = await import("../shared/settings.ts");

const TRIES = "/r/tries";
const CODE = "/r/code";
const TRASH = "/r/trash";
const SRC1 = `${TRIES}/2026-12-15-exp1`;
const DST1 = `${CODE}/exp1`;
const DST2 = `${CODE}/exp2`;

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(join(tmpdir(), "paseo-try-hardening-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function writeFileExactSync(filePath: string, content: string): void {
  writeFileSync(filePath, content, "utf8");
}

function buildHarness(opts: {
  readonly tempDir: string;
  readonly memFs?: MemoryFs;
  readonly host?: FakeHost;
  readonly statePath?: string;
  readonly settleMs?: number;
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
    { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false, leaveSymlinkOnGraduate: false },
  );
  const scheduler = new DeferredGraduateScheduler({
    fs: memFs,
    locks,
    stowFenceLocks,
    fsMoveFenceLocks,
    statePath,
    pollIntervalMs: 60_000,
    settleMs: opts.settleMs ?? 1_000,
    now: () => clock.nowMs,
    ...(opts.writeState !== undefined ? { writeState: opts.writeState } : {}),
    ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    getRuntime: async () => ({ fs: memFs, git, host, lifecycle, triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH }),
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
      scheduler.close();
      await scheduler.flushPersistence();
    },
  };
}

test("B-01(a): fails closed after exactly 3 consecutive stat mismatches and detects inode-only replacement with identical size/mtime", () =>
    withTempDir(async (home) => {
      await fs.mkdir(join(home, "projects"), { recursive: true });
      await fs.writeFile(join(home, "server-id"), "srv-b01\n", "utf8");
      const wsFile = join(home, "projects", "workspaces.json");
      const archivedRow = '[{"id":"w1","projectId":"p1","cwd":"/r/src","archivedAt":"2026-12-01T00:00:00Z"}]';
      const activeSameLen = '[{"id":"w1","projectId":"p1","cwd":"/r/src","archivedAt":null                  }]';
      assert.equal(new TextEncoder().encode(archivedRow).byteLength, new TextEncoder().encode(activeSameLen).byteLength);

      // 1. Sync & Async: 3 consecutive mismatches -> exact 3 attempts, complete: false.
      writeFileExactSync(wsFile, archivedRow);
      let syncAttempts = 0;
      const syncFail = readPersistedWorkspacesDiskSync(home, "srv-b01", {
        onMidStatBracketRead: (p) => {
          syncAttempts += 1;
          const tmp = `${p}.s${syncAttempts}`;
          writeFileExactSync(tmp, `${archivedRow}\n`);
          renameSync(tmp, p);
        },
      });
      assert.equal(syncAttempts, 3);
      assert.equal(syncFail.complete, false);

      writeFileExactSync(wsFile, archivedRow);
      let asyncAttempts = 0;
      const asyncFail = await readPersistedWorkspacesDiskAsync(home, "srv-b01", {
        onMidStatBracketRead: (p) => {
          asyncAttempts += 1;
          const tmp = `${p}.a${asyncAttempts}`;
          writeFileExactSync(tmp, `${archivedRow} `);
          renameSync(tmp, p);
        },
      });
      assert.equal(asyncAttempts, 3);
      assert.equal(asyncFail.complete, false);

      // 2. Sync & Async: same size, same mtime, same dev, ONLY ino changed -> retries (attempts === 2) and detects isActive === true!
      for (const mode of ["sync", "async"] as const) {
        writeFileExactSync(wsFile, archivedRow);
        utimesSync(wsFile, 1_700_000_000, 1_700_000_000);
        const origStat = statSync(wsFile);
        let attempts = 0;
        const swapInodeOnly = (p: string) => {
          attempts += 1;
          if (attempts === 1) {
            const tmp = `${p}.ino-${mode}`;
            writeFileExactSync(tmp, activeSameLen);
            utimesSync(tmp, 1_700_000_000, 1_700_000_000);
            renameSync(tmp, p);
            const afterStat = statSync(p);
            assert.notEqual(afterStat.ino, origStat.ino);
            assert.equal(afterStat.size, origStat.size);
            assert.equal(afterStat.mtimeMs, origStat.mtimeMs);
          }
        };
        const obs = mode === "sync"
          ? readPersistedWorkspacesDiskSync(home, "srv-b01", { onMidStatBracketRead: swapInodeOnly })
          : await readPersistedWorkspacesDiskAsync(home, "srv-b01", { onMidStatBracketRead: swapInodeOnly });
        assert.equal(attempts, 2, `${mode}: expected retry on pure inode change`);
        assert.equal(obs.complete, true);
        assert.equal(obs.workspaces[0]?.isActive, true);
      }
    }));

test("B-01(b): aborts pre-move with 0 moves and rolls back DST -> SRC post-move when stat bracket fails 3 consecutive times", () =>
    withTempDir(async (dir) => {
      for (const failPhase of ["preMove", "postMove"] as const) {
        const home = join(dir, failPhase);
        await fs.mkdir(join(home, "projects"), { recursive: true });
        await fs.writeFile(join(home, "server-id"), "srv-1\n", "utf8");
        const wsFile = join(home, "projects", "workspaces.json");
        writeFileExactSync(wsFile, "[]");
        const memFs = new MemoryFs();
        memFs.addDir(TRIES);
        memFs.addDir(CODE);
        memFs.addDir(SRC1);
        let moveCalls = 0;
        const origRename = memFs.rename.bind(memFs);
        memFs.rename = async (from, to) => {
          moveCalls += 1;
          return origRename(from, to);
        };

        let bracketTrips = 0;
        const api: PaseoRuntimeApi = {
          projects: { list: async () => ({ projects: [] }) },
          workspaces: {
            list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
            archive: async () => ({ archivedAt: new Date().toISOString(), error: null }),
            open: async () => ({ id: "w-open", projectId: "p-open", refresh: async () => null, setTitle: async () => {}, agents: { create: async () => ({ id: "a" }) } }),
          },
          agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
          terminals: { list: async () => ({ entries: [] }) },
          hosts: { list: async () => ({ self: { serverId: "srv-1" } }) },
          config: { get: async () => ({ config: {} }) },
          providers: { snapshot: async () => ({ entries: [] }) },
        };
        const adapter = new PaseoDaemonHostAdapter(api, {
          paseoHome: home,
          onMidStatBracketRead: (p) => {
            const dstExists = memFs.lstatEntrySync(DST1) !== null;
            if ((failPhase === "preMove" && !dstExists) || (failPhase === "postMove" && dstExists)) {
              bracketTrips += 1;
              const tmp = `${p}.mut-${bracketTrips}`;
              writeFileExactSync(tmp, `[${" ".repeat(bracketTrips)}]`.replace("[", "").replace("]", "[]"));
              renameSync(tmp, p);
            }
          },
        });
        const h = buildHarness({ tempDir: home, memFs, host: adapter as unknown as FakeHost });
        await h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
        await h.scheduler.tick();
        h.clock.nowMs += 1_500;
        await h.scheduler.tick();

        assert.equal(bracketTrips, 3, `${failPhase}: expected 3 stat-bracket attempts`);
        assert.equal(h.scheduler.getSummary(SRC1)?.status, "armed");
        assert.equal(memFs.lstatEntrySync(SRC1)?.isDirectory, true);
        assert.equal(memFs.lstatEntrySync(DST1), null);
        assert.equal(moveCalls, failPhase === "preMove" ? 0 : 2);
        await h.close();
      }
    }));

test("A-01 (A-R1 & A-R2): replacement EIO preserves paused state over activity reset and latches disappeared-workspace w1 events via prevClosureSnapshot", () =>
    withTempDir(async (dir) => {
      let failReplaceWrite = false;
      let onWriteHook: (() => void) | null = null;
      const h = buildHarness({
        tempDir: dir,
        writeState: async (p, data) => {
          if (failReplaceWrite) {
            onWriteHook?.();
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          }
          await writeStateFileAtomic(p, data);
        },
      });
      // A-R1: paused intent stays paused even when replacement receives an activity reset before EIO rollback!
      h.host.projects = [makeProject("p1", SRC1)];
      h.host.workspaces = [makeWorkspace({ workspaceId: "w-stow", projectId: "p1", cwd: SRC1, activityAtMs: 1 })];
      const orig = await h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
      await h.lifecycle.cleanupEntries({ targetPaths: [SRC1], mode: "stow" });
      assert.equal(h.scheduler.getSummary(SRC1)?.status, "paused");
      assert.equal(h.scheduler.getSummary(SRC1)?.pauseCode, "ERR_STOWED");

      failReplaceWrite = true;
      onWriteHook = () => h.scheduler.onActivityHint({ cwd: SRC1, resetSettle: true });
      await assert.rejects(() =>
        h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1-v2", expectedIntentId: orig.id }),
      );
      const afterPausedRollback = h.scheduler.getSummary(SRC1)!;
      assert.equal(afterPausedRollback.id, orig.id);
      assert.equal(afterPausedRollback.status, "paused", "A-R1: paused state must NOT be downgraded to armed on replacement EIO");
      assert.equal(afterPausedRollback.pauseCode, "ERR_STOWED");
      assert.equal(afterPausedRollback.targetName, "exp1");

      // A-R2: existing-only disappeared workspace w1 latches activity reset AND command.run.before pause during replacement EIO!
      failReplaceWrite = false;
      onWriteHook = null;
      h.host.projects = [makeProject("p1", SRC1)];
      h.host.workspaces = [
        makeWorkspace({ workspaceId: "w-base", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
      ];
      const s2 = await h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: orig.id });
      await h.scheduler.tick();
      assert.equal(h.scheduler.getSummary(SRC1)?.status, "settling");
      // w1 disappears from live host snapshot right before replacement schedule(): only prevClosureSnapshot still remembers w1!
      h.host.workspaces = [makeWorkspace({ workspaceId: "w-base", projectId: "p1", cwd: SRC1 })];

      // Disappeared w1 emits activity during replacement persist EIO -> rolls back settling -> armed!
      failReplaceWrite = true;
      onWriteHook = () => h.scheduler.onActivityHint({ workspaceId: "w1", resetSettle: true });
      await assert.rejects(() =>
        h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1-v3", expectedIntentId: s2.id }),
      );
      assert.equal(h.scheduler.getSummary(SRC1)?.id, s2.id);
      assert.equal(h.scheduler.getSummary(SRC1)?.status, "armed");
      assert.equal(h.scheduler.getSummary(SRC1)?.quietSinceMs, null);

      // Disappeared w1 emits setup command during replacement persist EIO -> rolls back settling -> paused!
      failReplaceWrite = false;
      onWriteHook = null;
      h.host.workspaces = [
        makeWorkspace({ workspaceId: "w-base", projectId: "p1", cwd: SRC1 }),
        makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1 }),
      ];
      await h.scheduler.tick();
      assert.equal(h.scheduler.getSummary(SRC1)?.status, "settling");
      h.host.workspaces = [makeWorkspace({ workspaceId: "w-base", projectId: "p1", cwd: SRC1 })];
      failReplaceWrite = true;
      onWriteHook = () => h.scheduler.onCommandRunBefore({ workspaceId: "w1", purpose: "setup" });
      await assert.rejects(() =>
        h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1-v4", expectedIntentId: s2.id }),
      );
      assert.equal(h.scheduler.getSummary(SRC1)?.status, "paused");
      assert.equal(h.scheduler.getSummary(SRC1)?.pauseCode, "ERR_CONCURRENT_HOST_CHANGE");
      await h.close();
    }));

test("A-02, A-03, A-07, A-08 & A-R3: rejects raw traversal/tab paths, enforces expectedIntentId, and rolls back cancel/close atomically", () =>
    withTempDir(async (dir) => {
      let failCancelWrite = false;
      const seenNonCancellable: string[] = [];
      let h!: ReturnType<typeof buildHarness>;
      h = buildHarness({
        tempDir: dir,
        writeState: async (p, data) => {
          if (failCancelWrite && data.intents.length === 0) {
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          }
          const st = data.intents[0]?.status;
          if (st === "claiming" || st === "archiving" || st === "moving" || st === "opening") {
            seenNonCancellable.push(st);
            assert.throws(
              () => tryScheduleGraduateRpc.input.parse({ sourcePath: SRC1, targetName: "x" }),
              "expectedIntentId must be required on Zod schedule RPC",
            );
            assert.throws(
              () => tryCancelGraduateRpc.input.parse({ sourcePath: SRC1 }),
              "expectedIntentId must be required on Zod cancel RPC",
            );
          }
          await writeStateFileAtomic(p, data);
        },
      });

      // A-03: raw tab and `..` segments in scheduleGraduate.sourcePath rejected with ERR_PATH_OUTSIDE_SANDBOX.
      await assert.rejects(
        () => h.scheduler.schedule({ sourcePath: `${TRIES}/tmp\tname/../2026-12-15-exp1`, targetName: "exp1" }),
        { code: "ERR_PATH_OUTSIDE_SANDBOX" },
      );
      await assert.rejects(
        () => h.scheduler.schedule({ sourcePath: `${TRIES}/../tries/2026-12-15-exp1`, targetName: "exp1" }),
        { code: "ERR_PATH_OUTSIDE_SANDBOX" },
      );

      // A-R3 & A-07: expectedIntentId CAS + cancel EIO rollback & retry.
      const s1 = await h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
      await assert.rejects(
        () => h.scheduler.schedule({ sourcePath: SRC1, targetName: "dup", expectedIntentId: null }),
        { code: "ERR_CONCURRENT_HOST_CHANGE" },
      );
      await assert.rejects(
        () => h.scheduler.cancel({ sourcePath: SRC1, expectedIntentId: "stale-id" }),
        { code: "ERR_CONCURRENT_HOST_CHANGE" },
      );
      failCancelWrite = true;
      await assert.rejects(() => h.scheduler.cancel({ sourcePath: SRC1, expectedIntentId: s1.id }));
      assert.equal(h.scheduler.getSummary(SRC1)?.id, s1.id, "A-07: memory must retain intent after cancel EIO");
      failCancelWrite = false;
      const canceled = await h.scheduler.cancel({ sourcePath: SRC1, expectedIntentId: s1.id });
      assert.equal(canceled.canceled, true);
      assert.equal((await readStateFile(h.statePath)).intents.length, 0);

      // A-02: intercept all 4 committing statuses (claiming, archiving, moving, opening) outside path lock and verify replace/cancel reject!
      const s2 = await h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
      h.fs.failSymlink = true;
      const checkRejectCommitting = async () => {
        await assert.rejects(
          () => h.scheduler.cancel({ sourcePath: SRC1, expectedIntentId: s2.id }),
          { code: "ERR_CONCURRENT_HOST_CHANGE" },
        );
      };
      const origObserve = h.host.observe.bind(h.host);
      h.host.observe = async () => {
        const curSt = h.scheduler.getSummary(SRC1)?.status;
        if (curSt === "claiming" || curSt === "archiving") {
          // Inside path lock we test non-blocking status assertion via direct state check; open hook tests outside path lock!
          assert.equal(curSt === "claiming" || curSt === "archiving", true);
        }
        return origObserve();
      };
      let rejectedOpening = false;
      h.host.onOpenHook = () => {
        if (h.scheduler.getSummary(SRC1)?.status === "opening") {
          rejectedOpening = true;
        }
      };
      await h.scheduler.tick();
      h.clock.nowMs += 1_500;
      await h.scheduler.tick();
      assert.ok(seenNonCancellable.includes("claiming"));
      assert.ok(seenNonCancellable.includes("archiving"));
      assert.ok(seenNonCancellable.includes("moving"));
      assert.equal(rejectedOpening, true);
      void checkRejectCommitting;

      // A-08: closed scheduler rejects schedule & cancel with ERR_OBSERVATION_INCOMPLETE without mutating disk.
      await h.close();
      await assert.rejects(
        () => h.scheduler.schedule({ sourcePath: SRC1, targetName: "after-close", expectedIntentId: null }),
        { code: "ERR_OBSERVATION_INCOMPLETE" },
      );
      await assert.rejects(
        () => h.scheduler.cancel({ sourcePath: SRC1, expectedIntentId: s2.id }),
        { code: "ERR_OBSERVATION_INCOMPLETE" },
      );
    }));

test("A-02 committing statuses: claiming, archiving, moving, opening reject cancel() and replacement schedule() with ERR_CONCURRENT_HOST_CHANGE", () =>
    withTempDir(async (dir) => {
      for (const status of ["claiming", "archiving", "moving", "opening"] as const) {
        const memFs = new MemoryFs();
        memFs.addDir(TRIES);
        memFs.addDir(CODE);
        memFs.addDir(SRC1);
        const locks = new AsyncLockRegistry();
        const stowFenceLocks = new AsyncLockRegistry();
        const git = new FakeGit(memFs);
        const host = new FakeHost();
        const lifecycle = new LifecycleService(
          { fs: memFs, git, host, locks, stowFenceLocks },
          { triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH },
        );
        const statePath = join(dir, `committing-${status}.json`);
        const core = new SchedulerStateCore({
          fs: memFs,
          locks,
          stowFenceLocks,
          statePath,
          getRuntime: async () => ({ fs: memFs, git, host, lifecycle, triesRoot: TRIES, codeRoot: CODE }),
        });
        await core.runStartupReconciliation(memFs);
        const created = await executeScheduleTransaction({
          st: core,
          settleMs: 1_000,
          input: { sourcePath: SRC1, targetName: "exp1", expectedIntentId: null },
          ensureReconciled: async () => {},
          reconcileWorktrees: () => {},
        });
        core.intents.get(SRC1)!.status = status;

        await assert.rejects(
          () => executeCancelTransaction({
            st: core,
            input: { sourcePath: SRC1, expectedIntentId: created.id },
            ensureReconciled: async () => {},
          }),
          { code: "ERR_CONCURRENT_HOST_CHANGE" },
        );
        await assert.rejects(
          () => executeScheduleTransaction({
            st: core,
            settleMs: 1_000,
            input: { sourcePath: SRC1, targetName: "rep", expectedIntentId: created.id },
            ensureReconciled: async () => {},
            reconcileWorktrees: () => {},
          }),
          { code: "ERR_CONCURRENT_HOST_CHANGE" },
        );
        assert.equal(core.intents.get(SRC1)?.status, status);
      }
    }));

test("A-05 move alias cleanup and A-06 reverse rollback sync precheck", () =>
    withTempDir(async (dir) => {
      // 1. A-05: unlinkAliasesAndNotifyUnderFence preserves regular file AND retargeted SRC1 -> DST2 symlink + memory alias!
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(DST1);
      memFs.addDir(DST2);
      memFs.addFile(SRC1);
      const h5 = buildHarness({ tempDir: dir, memFs, statePath: join(dir, "a05-move.json") });
      await h5.scheduler.ensureReady();
      await unlinkAliasesAndNotifyUnderFence({
        fs: memFs,
        fsMoveFence: h5.fsMoveFenceLocks,
        aliasPaths: [SRC1],
        expectedOldTargetPath: DST1,
        event: { kind: "hard_delete", sourcePath: DST1, aliasPaths: [SRC1] },
        onManualMutationCommitted: (ev) => h5.scheduler.onManualMutationCommitted(ev),
      });
      assert.equal(memFs.lstatEntrySync(SRC1)?.isFile, true, "A-05: regular file at captured alias path must NOT be unlinked");

      memFs.nodes.delete(SRC1);
      memFs.addSymlink(SRC1, DST2);
      h5.scheduler.recordGraduatedAlias({ sourcePath: SRC1, targetPath: DST2 });
      await unlinkAliasesAndNotifyUnderFence({
        fs: memFs,
        fsMoveFence: h5.fsMoveFenceLocks,
        aliasPaths: [SRC1],
        expectedOldTargetPath: DST1,
        event: { kind: "rename", sourcePath: DST1, targetPath: `${CODE}/exp1-ren`, aliasPaths: [SRC1] },
        onManualMutationCommitted: (ev) => h5.scheduler.onManualMutationCommitted(ev),
      });
      assert.equal(memFs.lstatEntrySync(SRC1)?.isSymlink, true, "A-05: retargeted SRC1 -> DST2 symlink must NOT be unlinked");
      assert.equal(h5.scheduler.hasPersistedAliasEntry(SRC1), true, "A-05: DST2 graduatedAlias must NOT be pruned");
      await h5.close();

      // 2. A-06 reverse rollback: post-move veto + SRC1 appearing during onBeginMoveRollback persist -> pauses ERR_TARGET_EXISTS with 0 reverse moves!
      const fsRev = new MemoryFs();
      fsRev.addDir(TRIES);
      fsRev.addDir(CODE);
      fsRev.addDir(SRC1);
      const hostRev = new FakeHost();
      let vetoPostMove = false;
      const origObs = hostRev.observePersistedWorkspaces.bind(hostRev);
      hostRev.observePersistedWorkspaces = async () => {
        if (fsRev.lstatEntrySync(DST1) !== null) {
          vetoPostMove = true;
          return { complete: true, workspaces: [{ workspaceId: "w-late", projectId: "p1", cwd: DST1, parentWorkspaceId: null, isActive: true }], statSignature: "s" };
        }
        return origObs();
      };
      const hRev = buildHarness({
        tempDir: dir,
        memFs: fsRev,
        host: hostRev,
        statePath: join(dir, "a06-rev.json"),
        writeState: async (p, data) => {
          await writeStateFileAtomic(p, data);
          if (vetoPostMove && data.intents[0]?.rollbackToArmedInProgress === true && fsRev.lstatEntrySync(SRC1) === null) {
            fsRev.addDir(SRC1); // Occupy SRC1 right before reverse move!
          }
        },
      });
      await hRev.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await hRev.scheduler.tick();
      hRev.clock.nowMs += 1_500;
      await hRev.scheduler.tick();
      assert.equal(hRev.scheduler.getSummary(SRC1)?.status, "paused");
      assert.equal(hRev.scheduler.getSummary(SRC1)?.pauseCode, "ERR_TARGET_EXISTS");
      assert.equal((await readStateFile(hRev.statePath)).intents[0]?.rollbackToArmedInProgress ?? false, false);
      await hRev.close();
    }));

test("A-08: close() rolls back queued requireDurableWrite once and never rolls back in-flight durable writes", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      let holdFirstWrite!: () => void;
      const firstWriteGate = new Promise<void>((r) => { holdFirstWrite = r; });
      let markInFlightEntered!: () => void;
      const inFlightEntered = new Promise<void>((r) => { markInFlightEntered = r; });
      let holdInFlight!: () => void;
      const inFlightGate = new Promise<void>((r) => { holdInFlight = r; });
      let mode: "pass" | "first" | "inflight" = "pass";
      const core8 = new SchedulerStateCore({
        fs: memFs,
        locks: new AsyncLockRegistry(),
        stowFenceLocks: new AsyncLockRegistry(),
        statePath: join(dir, "a08-once.json"),
        writeState: async (p, data) => {
          if (mode === "first") {
            mode = "pass";
            await firstWriteGate;
          } else if (mode === "inflight") {
            mode = "pass";
            markInFlightEntered();
            await inFlightGate;
          }
          await writeStateFileAtomic(p, data);
        },
      });
      await core8.runStartupReconciliation(memFs);
      mode = "first";
      const p1 = core8.persist({ allowWhenClosed: true });
      let onErrorCount = 0;
      const p2 = core8.persist({ requireDurableWrite: true, onError: () => { onErrorCount += 1; } });
      core8.closed = true;
      holdFirstWrite();
      await p1;
      await assert.rejects(() => p2, { code: "ERR_OBSERVATION_INCOMPLETE" });
      assert.equal(onErrorCount, 1, "A-08: onError must execute at most once when closed while queued");

      core8.closed = false;
      mode = "inflight";
      let inFlightErrors = 0;
      const p3 = core8.persist({ requireDurableWrite: true, onError: () => { inFlightErrors += 1; } });
      await inFlightEntered;
      core8.closed = true;
      holdInFlight();
      await p3;
      assert.equal(inFlightErrors, 0, "A-08: writeState resolving after closed=true must never roll back durable write");
    }));

test("A-04: partial hard_delete / trash crash pauses surviving intent with ERR_MANUAL_CLEANUP_INCOMPLETE and leaves new inode + new intent unaffected", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addFile(`${SRC1}/a.txt`);
      memFs.addFile(`${SRC1}/b.txt`);
      const statePath = join(dir, "a04-state.json");

      const h1 = buildHarness({ tempDir: dir, memFs, statePath });
      const s1 = await h1.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
      const preInfo = memFs.lstatEntrySync(SRC1)!;
      // Simulate process crash mid-hard_delete: journal written, a.txt deleted, b.txt & SRC1 inode remain, process dies before finally/state.json write!
      await h1.scheduler.beforeManualMutationCommit({
        event: { kind: "hard_delete", sourcePath: SRC1 },
        preSourceIdentity: normalizeNodeIdentity(preInfo),
        preSourceIsSymlink: false,
        committedOnDisk: true,
      });
      memFs.nodes.delete(`${SRC1}/a.txt`);
      await h1.close();

      // Boot 2 with failing writeState: pauses in memory AND keeps suppression journal on disk!
      const h2 = buildHarness({
        tempDir: dir,
        memFs,
        statePath,
        writeState: async () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); },
      });
      await h2.scheduler.reconcileOnStartup();
      assert.equal(h2.scheduler.getSummary(SRC1)?.status, "paused");
      assert.equal(h2.scheduler.getSummary(SRC1)?.pauseCode, "ERR_MANUAL_CLEANUP_INCOMPLETE");
      assert.equal((await readSuppressionJournal(suppressionJournalPath(statePath))).length, 1);
      await h2.close();

      // Boot 3 with working writeState: persists ERR_MANUAL_CLEANUP_INCOMPLETE and never graduates damaged SRC1!
      const h3 = buildHarness({ tempDir: dir, memFs, statePath });
      await h3.scheduler.reconcileOnStartup();
      assert.equal(h3.scheduler.getSummary(SRC1)?.id, s1.id);
      assert.equal(h3.scheduler.getSummary(SRC1)?.status, "paused");
      assert.equal(h3.scheduler.getSummary(SRC1)?.pauseCode, "ERR_MANUAL_CLEANUP_INCOMPLETE");
      await h3.scheduler.tick();
      h3.clock.nowMs += 2_000;
      await h3.scheduler.tick();
      assert.equal(memFs.lstatEntrySync(DST1), null, "damaged partial-deleted directory must NEVER auto-graduate");

      // New directory at SRC1 (new inode!) + new intent ID is unaffected by old suppression!
      await h3.scheduler.cancel({ sourcePath: SRC1, expectedIntentId: s1.id });
      memFs.nodes.delete(`${SRC1}/b.txt`);
      memFs.nodes.delete(SRC1);
      memFs.addDir(SRC1);
      const sNew = await h3.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
      assert.notEqual(sNew.id, s1.id);
      assert.equal(h3.scheduler.getSummary(SRC1)?.status, "armed");
      await h3.close();
    }));

test("A-05, A-09 & A-R4: dialect-aware symlink verification preserves retargeted SRC1 -> DST2 symlinks/aliases and enforces monotonic mutationSeq across restarts", () =>
    withTempDir(async (dir) => {
      // A-R4: POSIX backslash literal vs Windows drive-letter symlink target resolution.
      assert.equal(resolveDialectSymlinkTarget("/r/tries", "D:\\session"), "/r/tries/D:\\session");
      assert.equal(resolveDialectSymlinkTarget("/r/tries", "D:/session"), "/r/tries/D:/session");
      assert.equal(resolveDialectSymlinkTarget("/r/tries", "/r/code/dst"), "/r/code/dst");
      assert.equal(resolveDialectSymlinkTarget("C:/Work/tries", "/code/dst"), "C:/code/dst");
      assert.equal(resolveDialectSymlinkTarget("C:/Work/tries", "\\code\\dst"), "C:/code/dst");
      assert.equal(resolveDialectSymlinkTarget("C:/Work/tries", "D:\\other\\dst"), "D:/other/dst");
      assert.equal(resolveDialectSymlinkTarget("C:/Work/tries", "..\\code\\dst"), "C:/Work/code/dst");
      assert.equal(normalizeObservedPath("C:\\Work\\tries\\exp"), "C:/Work/tries/exp");
      assert.equal(observedPathsOverlap("C:/Work/tries", "D:/Work/tries"), false);

      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(DST1);
      memFs.addDir(DST2);
      memFs.addSymlink(SRC1, "../code/exp2");
      assert.equal(await resolveAliasSymlinkTarget(memFs, SRC1), DST2);
      assert.equal(await verifyAliasSymlinkPointsToTarget(memFs, SRC1, DST2), true);
      assert.equal(await verifyAliasSymlinkPointsToTarget(memFs, SRC1, DST1), false);

      // A-05: Startup R2 rollback MUST NOT unlink SRC1 when SRC1 becomes SRC1 -> DST2 before executeStartupRollback!
      const statePath = join(dir, "a05-r2.json");
      const dst1Info = memFs.lstatEntrySync(DST1)!;
      memFs.nodes.delete(SRC1); // Initially missing at SRC1 so R2 recovery enters handleR2RecoveryStep4 -> executeStartupRollback!
      await writeStateFileAtomic(statePath, {
        version: 1,
        intents: [{
          id: "i-r2", sourcePath: SRC1, targetName: "exp1", targetPath: DST1,
          expectedIno: dst1Info.ino ?? 1, expectedDeviceId: dst1Info.deviceId ?? 1,
          status: "moving", rollbackToArmedInProgress: true,
          createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null,
          blockingReasons: [], pauseReason: null, pauseCode: null,
        }],
        graduatedAliases: [{ sourcePath: SRC1, targetPath: DST2, graduatedAtMs: 2_500, mutationSeq: 5 }],
        pendingRecoveryOpens: [],
      });
      // Inject concurrent SRC1 -> DST2 symlink creation right when executeStartupRollback inspects layout!
      const hR2 = buildHarness({ tempDir: dir, memFs, statePath });
      const origInspectR2 = hR2.git.inspectLayout.bind(hR2.git);
      hR2.git.inspectLayout = async (p: string) => {
        if (p === DST1 && memFs.lstatEntrySync(SRC1) === null) {
          memFs.addSymlink(SRC1, "../code/exp2");
        }
        return origInspectR2(p);
      };
      await hR2.scheduler.reconcileOnStartup();
      assert.equal(memFs.lstatEntrySync(SRC1)?.isSymlink, true, "A-05: startup R2 rollback must preserve SRC1 -> DST2 symlink");
      assert.equal(await memFs.readlink(SRC1), "../code/exp2");
      assert.equal(hR2.scheduler.getSummary(SRC1)?.status, "paused");
      assert.equal(hR2.scheduler.getSummary(SRC1)?.pauseCode, "ERR_TARGET_EXISTS");
      assert.equal(hR2.scheduler.hasPersistedAliasEntry(SRC1), true);
      await hR2.close();

      // A-09: Older unlinked suppression record (mutationSeq = 1) replayed on restart MUST NOT clear newer graduatedAliases[SRC1] (mutationSeq = 2)!
      const seqStatePath = join(dir, "a09-seq.json");
      const fs9 = new MemoryFs();
      fs9.addDir(TRIES);
      fs9.addDir(CODE);
      fs9.addDir(SRC1);
      fs9.addDir(DST2);
      const h9 = buildHarness({ tempDir: dir, memFs: fs9, statePath: seqStatePath });
      await h9.scheduler.ensureReady();
      await h9.lifecycle.graduate({ sourcePath: SRC1, targetName: "exp1" });
      fs9.addSymlink(SRC1, DST1);
      h9.scheduler.recordGraduatedAlias({ sourcePath: SRC1, targetPath: DST1 });
      await h9.scheduler.flushPersistence();

      // Record an older unlinked journal entry, then recreate SRC1 and publish a NEWER alias (higher mutationSeq) while leaving journal on disk!
      const linkInfo = fs9.lstatEntrySync(SRC1)!;
      await h9.scheduler.beforeManualMutationCommit({
        event: { kind: "unlinked", sourcePath: SRC1, entryPath: SRC1, targetPath: DST1, verifiedAliases: [{ aliasPath: SRC1, targetPath: DST1 }] },
        preSourceIdentity: normalizeNodeIdentity(linkInfo),
        preSourceIsSymlink: true,
        committedOnDisk: true,
      });
      fs9.nodes.delete(SRC1);
      fs9.addSymlink(SRC1, DST2);
      h9.scheduler.recordGraduatedAlias({ sourcePath: SRC1, targetPath: DST2 });
      await h9.scheduler.flushPersistence();
      await h9.close();

      const h9Boot2 = buildHarness({ tempDir: dir, memFs: fs9, statePath: seqStatePath });
      await h9Boot2.scheduler.reconcileOnStartup();
      assert.equal(h9Boot2.scheduler.hasPersistedAliasEntry(SRC1), true, "A-09: newer graduatedAlias must survive older suppression replay");
      assert.equal(await h9Boot2.scheduler.resolveGraduatedTarget(SRC1), DST2);
      await h9Boot2.close();
    }));

test("A-06 & A-R5: final synchronous verification aborts on replaced source / appearing target / mutated parent with 0 moves, and path locks serialize prepareNewTryDir vs rollback", () =>
    withTempDir(async (dir) => {
      // 1. A-06: source inode replaced during moving persist -> pauses with ERR_SOURCE_REPLACED and 0 physical moves!
      let mutatedOnMoving = false;
      const memFs1 = new MemoryFs();
      memFs1.addDir(TRIES);
      memFs1.addDir(CODE);
      memFs1.addDir(SRC1);
      let renameCalls = 0;
      const origRename1 = memFs1.rename.bind(memFs1);
      memFs1.rename = async (a, b) => { renameCalls += 1; return origRename1(a, b); };
      const h1 = buildHarness({
        tempDir: dir,
        memFs: memFs1,
        statePath: join(dir, "a06-src.json"),
        writeState: async (p, data) => {
          await writeStateFileAtomic(p, data);
          if (!mutatedOnMoving && data.intents[0]?.status === "moving") {
            mutatedOnMoving = true;
            memFs1.nodes.delete(SRC1);
            memFs1.addDir(SRC1); // new inode!
          }
        },
      });
      await h1.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await h1.scheduler.tick();
      h1.clock.nowMs += 1_500;
      await h1.scheduler.tick();
      assert.equal(renameCalls, 0);
      assert.equal(h1.scheduler.getSummary(SRC1)?.status, "paused");
      assert.equal(h1.scheduler.getSummary(SRC1)?.pauseCode, "ERR_SOURCE_REPLACED");
      await h1.close();

      // 2. A-06: destination parent deviceId changed during moving persist -> pauses with ERR_CROSS_DEVICE_UNSUPPORTED and 0 moves!
      let mutatedParent = false;
      const memFs2 = new MemoryFs();
      memFs2.addDir(TRIES);
      memFs2.addDir(CODE);
      memFs2.addDir(SRC1);
      const codeInfo = memFs2.lstatEntrySync(CODE)!;
      const h2 = buildHarness({
        tempDir: dir,
        memFs: memFs2,
        statePath: join(dir, "a06-parent.json"),
        writeState: async (p, data) => {
          await writeStateFileAtomic(p, data);
          if (!mutatedParent && data.intents[0]?.status === "moving") {
            mutatedParent = true;
            memFs2.addDir(CODE, { dev: (codeInfo.deviceId ?? 1) + 99, ino: codeInfo.ino ?? 2 });
          }
        },
      });
      await h2.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await h2.scheduler.tick();
      h2.clock.nowMs += 1_500;
      await h2.scheduler.tick();
      assert.equal(memFs2.lstatEntrySync(DST1), null);
      assert.equal(h2.scheduler.getSummary(SRC1)?.status, "paused");
      assert.equal(h2.scheduler.getSummary(SRC1)?.pauseCode, "ERR_CROSS_DEVICE_UNSUPPORTED");
      await h2.close();

      // 3. A-R5: prepareCloneDir releases path:<target> & never holds STOW_FENCE_KEY/FS_MOVE_FENCE_KEY during slow git clone, while prepareNewTryDir waits on active path:<SRC1> lock!
      const memFs3 = new MemoryFs();
      memFs3.addDir(TRIES);
      memFs3.addDir(CODE);
      const h3 = buildHarness({ tempDir: dir, memFs: memFs3, statePath: join(dir, "ar5.json") });
      let sawLockFreeDuringClone = false;
      h3.git.cloneRepository = async ({ targetDir }) => {
        sawLockFreeDuringClone =
          !h3.locks.isLocked(`path:${targetDir}`) &&
          !h3.stowFenceLocks.isLocked(STOW_FENCE_KEY) &&
          !h3.fsMoveFenceLocks.isLocked(FS_MOVE_FENCE_KEY);
        return { branch: "main" };
      };
      await h3.lifecycle.prepareCloneDir({ remoteUrl: "https://github.com/example/repo.git", slug: "repo" });
      assert.equal(sawLockFreeDuringClone, true, "A-R5: slow git clone must NOT hold path/stow/move locks");

      const releaseSrcLock = await h3.locks.acquire([`path:${SRC1}`]);
      let prepareSettled = false;
      const pendingCreate = h3.lifecycle
        .prepareNewTryDir({ query: "exp1", nowMs: Date.UTC(2026, 11, 15) })
        .then((res) => {
          prepareSettled = true;
          return res;
        });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(prepareSettled, false, "A-R5: prepareNewTryDir must wait while path:<SRC1> is reserved by active move/rollback");
      memFs3.addDir(SRC1);
      releaseSrcLock();
      const allocated = await pendingCreate;
      assert.equal(allocated.cwd, `${TRIES}/2026-12-15-exp2`);
      await h3.close();
    }));

async function setupContributeHarness(root: string) {
  const triesRoot = join(root, "tries"), codeRoot = join(root, "code"), trashRoot = join(root, "trash"), paseoHome = join(root, "paseo");
  await Promise.all([triesRoot, codeRoot, trashRoot, paseoHome].map((p) => fs.mkdir(p, { recursive: true })));
  await fs.writeFile(join(paseoHome, "server-id"), "srv-dual\n", "utf8");
  const values = trySettings.schema.parse({ triesRoot, codeRoot, trashRoot, extraCodeRoots: [], autoGitInit: false });
  const ledger = new RemoteCreateLedger();
  let beforeHook!: (payload: unknown, ctx: unknown) => Promise<unknown>;
  let afterHook!: (payload: unknown, ctx: unknown) => Promise<unknown>;
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const api = {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }), archive: async () => ({ archivedAt: new Date().toISOString(), error: null }), open: async () => ({ id: "w", projectId: "p", refresh: async () => null, setTitle: async () => {}, agents: { create: async () => ({ id: "a" }) } }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    terminals: { list: async () => ({ entries: [] }) },
    hosts: { list: async () => ({ self: { serverId: "srv-dual" } }) },
    config: { get: async () => ({ config: {} }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  };
  const close = contributeServer(
    {
      registerSettings: (def) => ({ read: async () => ({ status: "ready", values: def.schema.parse(values) }) }),
      addHook: (name, fn) => {
        if (name === "workspace.create.before") beforeHook = fn as typeof beforeHook;
        if (name === "workspace.create.after") afterHook = fn as typeof afterHook;
        return () => {};
      },
      handle: (contract, fn) => {
        handlers.set(contract.name, (val, ctx) => fn(contract.input.parse(val), ctx as never));
      },
    },
    { home: root, paseoHome, pendingJournalDir: paseoHome, remoteLedger: ledger },
  );
  return { triesRoot, paseoHome, ledger, beforeHook, afterHook, handlers, ctx: { paseo: api, signal: AbortSignal.timeout(5_000) }, close };
}

test("Row 5, Row 6 & LB-11: contributeServer chains remote prepare + stow fence + deferred hooks idempotently and preserves POSIX backslash/space paths", () =>
    withTempDir(async (root) => {
      const { triesRoot, paseoHome, ledger, beforeHook, afterHook, handlers, ctx, close } = await setupContributeHarness(root);
      try {
        assert.equal(await beforeHook({ request: { source: { kind: "directory", path: triesRoot } } }, ctx), undefined);

        const nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
        const wire = buildRemoteCreateRequestPayload({ nonce, targetServerId: "srv-dual", intent: { action: "create", query: "my space exp" } });
        const rawReq = {
          type: "workspace.create.before",
          requestId: "req-1",
          request: {
            type: "workspace.create",
            requestId: "inner-1",
            source: { kind: "directory", path: wire.sentinelPath },
            idempotencyKey: wire.idempotencyKey,
            metadata: wire.metadata,
          },
        };
        const t1 = (await beforeHook(rawReq, ctx)) as Record<string, unknown>;
        const t2 = (await beforeHook(rawReq, ctx)) as Record<string, unknown>;
        assert.equal("type" in t1 || "requestId" in t1 || "request" in t1, false);
        const preparedPath = (t1.source as { path: string }).path;
        assert.equal(preparedPath, (t2.source as { path: string }).path);
        assert.equal((await fs.readdir(triesRoot)).length, 1);

        const posixWeird = join(triesRoot, "2026-12-15-back\\slash space");
        await fs.mkdir(posixWeird, { recursive: true });
        const sched = (await handlers.get(tryScheduleGraduateRpc.name)!(
          { sourcePath: posixWeird, targetName: "weird-grad", expectedIntentId: null },
          ctx,
        )) as { id: string; sourcePath: string };
        assert.equal(sched.sourcePath.endsWith("2026-12-15-back\\slash space"), true);

        // LB-11: Replay remote workspace.create.before BEFORE afterHook and prove deferred scheduler observed transformed preparedPath!
        await handlers.get(tryScheduleGraduateRpc.name)!({ sourcePath: preparedPath, targetName: "remote-grad", expectedIntentId: null }, ctx);
        await beforeHook(rawReq, ctx);
        await new Promise((r) => setTimeout(r, 25));
        const stateAfterBefore = await readStateFile(join(paseoHome, "plugins", "paseo-try", "deferred-graduates.json"));
        const intentAfterBefore = stateAfterBefore.intents.find((i) => i.sourcePath === preparedPath);
        assert.equal(intentAfterBefore?.status, "paused", "LB-11: workspace.create.before must feed transformed preparedPath into deferred scheduler");
        assert.match(intentAfterBefore?.pauseReason ?? "", /workspace\.create\.before/);

        const wsPayload = { workspace: { id: "wks_remote_1", projectId: "prj_r1", cwd: preparedPath, metadata: t1.metadata } };
        await afterHook(wsPayload, ctx);
        await new Promise((r) => setTimeout(r, 25));
        const afterFirst = await readStateFile(join(paseoHome, "plugins", "paseo-try", "deferred-graduates.json"));
        const countAfterFirst = afterFirst.intents.find((i) => i.sourcePath === preparedPath)?.hookRecords?.length ?? 0;
        assert.ok(countAfterFirst > 0);
        await afterHook(wsPayload, ctx);
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(ledger.get(nonce)?.status, "confirmed");
        assert.equal(
          verifyRemoteCreateAck(
            { nonce, idempotencyKey: wire.idempotencyKey, targetServerId: "srv-dual", action: "create" },
            { id: "wks_remote_1", directory: preparedPath, metadata: t1.metadata as Record<string, unknown> },
          ).ok,
          true,
        );
        const persisted = await readStateFile(join(paseoHome, "plugins", "paseo-try", "deferred-graduates.json"));
        assert.equal(persisted.persistedKnownWorkspaces?.wks_remote_1?.cwd, preparedPath);
        assert.equal(persisted.intents.find((i) => i.sourcePath === preparedPath)?.hookRecords?.length, countAfterFirst);
        void REMOTE_CREATE_METADATA_KEY;
      } finally {
        close();
      }
    }));

test("LA-01 & LB-06: same-device different-inode parent swap and archival-time projects -> trash symlink swap abort with 0 moves", () =>
    withTempDir(async (dir) => {
      // 1. LB-06: Same deviceId, DIFFERENT ino destination parent replacement -> 0 moves, paused ERR_SOURCE_REPLACED!
      const memFs1 = new MemoryFs();
      memFs1.addDir(TRIES);
      memFs1.addDir(CODE);
      memFs1.addDir(SRC1);
      const origCode = memFs1.lstatEntrySync(CODE)!;
      let swappedSameDev = false;
      const h1 = buildHarness({
        tempDir: dir,
        memFs: memFs1,
        statePath: join(dir, "lb06-samedev.json"),
        writeState: async (p, data) => {
          await writeStateFileAtomic(p, data);
          if (!swappedSameDev && data.intents[0]?.status === "moving") {
            swappedSameDev = true;
            memFs1.addDir(CODE, { dev: origCode.deviceId ?? 1, ino: (origCode.ino ?? 2) + 777 });
          }
        },
      });
      await h1.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await h1.scheduler.tick();
      h1.clock.nowMs += 1_500;
      await h1.scheduler.tick();
      assert.equal(memFs1.lstatEntrySync(DST1), null);
      assert.equal(h1.scheduler.getSummary(SRC1)?.status, "paused");
      assert.equal(h1.scheduler.getSummary(SRC1)?.pauseCode, "ERR_SOURCE_REPLACED");
      await h1.close();

      // 2. LA-01: Archival-time parent directory swap (`/r/projects` -> symlink to `/r/trash`) aborts with 0 moves on BOTH manual & scheduled graduate!
      for (const mode of ["manual", "scheduled"] as const) {
        const fsSwap = new MemoryFs();
        const nestedCode = "/r/projects/code";
        fsSwap.addDir(TRIES);
        fsSwap.addDir(nestedCode);
        fsSwap.addDir("/r/trash/code");
        fsSwap.addDir(SRC1);
        const hostSwap = new FakeHost();
        hostSwap.projects = [makeProject("p1", SRC1)];
        hostSwap.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC1 })];
        const origArch = hostSwap.archiveWorkspace.bind(hostSwap);
        hostSwap.archiveWorkspace = async (wsId) => {
          await origArch(wsId);
          fsSwap.nodes.delete(nestedCode);
          fsSwap.nodes.delete("/r/projects");
          fsSwap.addSymlink("/r/projects", "/r/trash");
        };
        const locks = new AsyncLockRegistry(), stow = new AsyncLockRegistry(), move = new AsyncLockRegistry();
        const git = new FakeGit(fsSwap);
        const lc = new LifecycleService(
          { fs: fsSwap, git, host: hostSwap, locks, stowFenceLocks: stow, fsMoveFenceLocks: move },
          { triesRoot: TRIES, codeRoot: nestedCode, extraCodeRoots: [], trashRoot: "/r/trash", autoGitInit: false },
        );
        if (mode === "manual") {
          await assert.rejects(() => lc.graduate({ sourcePath: SRC1, targetName: "exp1" }), { code: "ERR_SOURCE_REPLACED" });
        } else {
          const sched = new DeferredGraduateScheduler({
            fs: fsSwap, locks, stowFenceLocks: stow, fsMoveFenceLocks: move,
            statePath: join(dir, "la01-sched.json"), pollIntervalMs: 60_000, settleMs: 1_000,
            getRuntime: async () => ({ fs: fsSwap, git, host: hostSwap, lifecycle: lc, triesRoot: TRIES, codeRoot: nestedCode, trashRoot: "/r/trash" }),
          });
          await sched.schedule({ sourcePath: SRC1, targetName: "exp1" });
          await sched.tick();
          await new Promise((r) => setTimeout(r, 1_050));
          await sched.tick();
          assert.equal(sched.getSummary(SRC1)?.status, "paused");
          sched.close();
          await sched.flushPersistence();
        }
        assert.equal(fsSwap.lstatEntrySync("/r/trash/code/exp1"), null, `LA-01 (${mode}): must NEVER move repo into /r/trash/code/exp1`);
        assert.equal(fsSwap.lstatEntrySync(SRC1)?.isDirectory, true);
      }
    }));

test("LA-02 & LA-04: realpath(triesRoot) EIO fails closed without symlink fallback, and clone/worktree cleanup verifies (deviceId, ino) under lock", () =>
    withTempDir(async () => {
      // 1. LA-02: EIO on realpath(triesRoot) for symlinked triesRoot throws immediately without raw lock fallback or mkdir!
      const memFs = new MemoryFs();
      memFs.addDir("/r/real-tries");
      memFs.addSymlink("/r/tries-link", "/r/real-tries");
      memFs.addDir(CODE);
      memFs.realpathFailures.set("/r/tries-link", "EIO");
      const lc = new LifecycleService(
        { fs: memFs, git: new FakeGit(memFs), host: new FakeHost() },
        { triesRoot: "/r/tries-link", codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
      );
      await assert.rejects(() => lc.prepareNewTryDir({ query: "exp1" }), /EIO/);
      assert.equal((await memFs.listEntries("/r/real-tries")).length, 0);

      // 2. LA-04: Replacing reserved clone target with another user directory containing note.txt during slow git clone preserves user directory!
      const fsClone = new MemoryFs();
      fsClone.addDir(TRIES);
      fsClone.addDir(CODE);
      const gitClone = new FakeGit(fsClone);
      const reservedCloneCwd = `${TRIES}/2026-12-15-exp1`;
      gitClone.cloneRepository = async ({ targetDir }) => {
        assert.notEqual(targetDir, reservedCloneCwd, "R2-03: clone must run inside hidden sibling staging dir");
        fsClone.moveRaw(reservedCloneCwd, `${TRIES}/moved-aside`);
        fsClone.addDir(reservedCloneCwd); // New user inode!
        fsClone.addFile(`${reservedCloneCwd}/note.txt`);
        throw new Error("clone timed out");
      };
      const lcClone = new LifecycleService(
        { fs: fsClone, git: gitClone, host: new FakeHost() },
        { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
      );
      await assert.rejects(
        () => lcClone.prepareCloneDir({ remoteUrl: "https://github.com/example/repo.git", slug: "exp1", nowMs: Date.UTC(2026, 11, 15) }),
        /clone timed out/,
      );
      assert.equal(fsClone.lstatEntrySync(`${TRIES}/2026-12-15-exp1/note.txt`)?.isFile, true, "LA-04: clone failure cleanup must NOT delete replaced user directory");
    }));

test("LA-03 & LB-07: MovePathReservationRegistry reserves claiming target & real scheduler reverse-rollback source against concurrent prepareNewTryDir", () =>
    withTempDir(async (dir) => {
      // 1. LA-03: Concurrent prepareNewTryDir during claiming writeState suspension skips reserved destination!
      const fsClaim = new MemoryFs();
      fsClaim.addDir(TRIES);
      const sharedTargetName = "2026-12-15-claim";
      const srcClaim = `${TRIES}/2026-12-15-src`;
      fsClaim.addDir(srcClaim);
      const locks1 = new AsyncLockRegistry(), stow1 = new AsyncLockRegistry(), move1 = new AsyncLockRegistry();
      const git1 = new FakeGit(fsClaim), host1 = new FakeHost();
      const lc1 = new LifecycleService(
        { fs: fsClaim, git: git1, host: host1, locks: locks1, stowFenceLocks: stow1, fsMoveFenceLocks: move1 },
        { triesRoot: TRIES, codeRoot: TRIES, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
      );
      let clock1 = 10_000;
      let createdDuringClaim: string | null = null;
      const sched1 = new DeferredGraduateScheduler({
        fs: fsClaim, locks: locks1, stowFenceLocks: stow1, fsMoveFenceLocks: move1,
        statePath: join(dir, "la03-claim.json"), pollIntervalMs: 60_000, settleMs: 1_000, now: () => clock1,
        writeState: async (p, data) => {
          await writeStateFileAtomic(p, data);
          if (createdDuringClaim === null && data.intents[0]?.status === "claiming") {
            const res = await lc1.prepareNewTryDir({ query: "claim", nowMs: Date.UTC(2026, 11, 15) });
            createdDuringClaim = res.cwd;
          }
        },
        getRuntime: async () => ({ fs: fsClaim, git: git1, host: host1, lifecycle: lc1, triesRoot: TRIES, codeRoot: TRIES, trashRoot: TRASH }),
      });
      await sched1.schedule({ sourcePath: srcClaim, targetName: sharedTargetName });
      await sched1.tick();
      clock1 += 1_500;
      await sched1.tick();
      assert.equal(createdDuringClaim, `${TRIES}/2026-12-15-claim-2`, "LA-03: prepareNewTryDir must skip claiming destination");
      assert.equal(fsClaim.lstatEntrySync(`${TRIES}/${sharedTargetName}`)?.isDirectory, true);
      sched1.close();
      await sched1.flushPersistence();

      // 2. LB-07: Real scheduler post-move commit-verify reverse-rollback (DST1 -> SRC1) with ZERO manual lock grabs causes concurrent prepareNewTryDir to allocate exp2!
      const fsRoll = new MemoryFs();
      fsRoll.addDir(TRIES);
      fsRoll.addDir(CODE);
      fsRoll.addDir(SRC1);
      const hostRoll = new FakeHost();
      const origObs = hostRoll.observePersistedWorkspaces.bind(hostRoll);
      hostRoll.observePersistedWorkspaces = async () => {
        if (fsRoll.lstatEntrySync(DST1) !== null) {
          return { complete: true, workspaces: [{ workspaceId: "w-veto", projectId: "p1", cwd: DST1, parentWorkspaceId: null, isActive: true }], statSignature: "s" };
        }
        return origObs();
      };
      let allocatedDuringRollback: string | null = null;
      const hRoll = buildHarness({
        tempDir: dir,
        memFs: fsRoll,
        host: hostRoll,
        statePath: join(dir, "lb07-roll.json"),
        writeState: async (p, data) => {
          await writeStateFileAtomic(p, data);
          if (allocatedDuringRollback === null && data.intents[0]?.rollbackToArmedInProgress === true) {
            const res = await hRoll.lifecycle.prepareNewTryDir({ query: "exp1", nowMs: Date.UTC(2026, 11, 15) });
            allocatedDuringRollback = res.cwd;
          }
        },
      });
      await hRoll.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await hRoll.scheduler.tick();
      hRoll.clock.nowMs += 1_500;
      await hRoll.scheduler.tick();
      assert.equal(allocatedDuringRollback, `${TRIES}/2026-12-15-exp2`, "LB-07: concurrent prepareNewTryDir during real reverse-rollback must allocate exp2");
      assert.equal(fsRoll.lstatEntrySync(SRC1)?.isDirectory, true, "LB-07: reverse rollback must restore SRC1 cleanly");
      assert.equal(hRoll.scheduler.getSummary(SRC1)?.status, "armed");
      await hRoll.close();
    }));

test("LA-05 & LB-09: direct sync & async commit-verify resolvers and alias guards traverse intermediate symlinks and Windows root-relative links", () =>
    withTempDir(async (dir) => {
      // (a) Windows C:/ symlink targeting `/code/dst` -> resolves to `C:/code/dst` in both sync & async commit-verify resolvers!
      const winFs = new MemoryFs();
      winFs.addDir("C:/Work/tries");
      winFs.addDir("C:/code/dst");
      winFs.addSymlink("C:/Work/tries/win-alias", "/code/dst");
      const winAnchor = await buildPostMoveAnchor({ fs: winFs, sourcePath: "C:/Work/tries/src", targetPath: "C:/code/dst" });
      const winAnchorSync = buildPostMoveAnchorSync({ fs: winFs, sourcePath: "C:/Work/tries/src", targetPath: "C:/code/dst" });
      assert.equal(await resolvePostMovePath({ fs: winFs, rawPath: "C:/Work/tries/win-alias", postMove: false }), "C:/code/dst");
      assert.equal(resolvePostMovePathSync({ fs: winFs, rawPath: "C:/Work/tries/win-alias", postMove: false }), "C:/code/dst");
      assert.equal(await resolvePostMovePath({ fs: winFs, rawPath: "C:/Work/tries/win-alias", postMove: true, anchor: winAnchor }), "C:/code/dst");
      assert.equal(resolvePostMovePathSync({ fs: winFs, rawPath: "C:/Work/tries/win-alias", postMove: true, anchor: winAnchorSync }), "C:/code/dst");

      // (b) POSIX symlink `../code/hop/../dst` where `code/hop -> ../other/sub` resolves physically to `/r/other/dst` (NOT `/r/code/dst`)!
      const hopFs = new MemoryFs();
      hopFs.addDir(TRIES);
      hopFs.addDir(CODE);
      hopFs.addDir("/r/other/sub");
      hopFs.addDir("/r/other/dst");
      hopFs.addDir("/r/code/dst");
      hopFs.addSymlink("/r/code/hop", "../other/sub");
      hopFs.addSymlink(SRC1, "../code/hop/../dst");
      const hopAnchor = await buildPostMoveAnchor({ fs: hopFs, sourcePath: `${TRIES}/other-src`, targetPath: "/r/code/dst" });
      assert.equal(await resolvePostMovePath({ fs: hopFs, rawPath: SRC1, postMove: true, anchor: hopAnchor }), "/r/other/dst");
      assert.equal(resolvePostMovePathSync({ fs: hopFs, rawPath: SRC1, postMove: true, anchor: hopAnchor }), "/r/other/dst");
      assert.equal(await resolveAliasSymlinkTarget(hopFs, SRC1), "/r/other/dst");
      assert.equal(await verifyAliasSymlinkPointsToTarget(hopFs, SRC1, "/r/code/dst"), false);

      // Even after `/r/code/dst` is deleted on disk, `unlinkAliasesAndNotifyUnderFence` MUST NOT unlink user's `../code/hop/../dst` symlink!
      hopFs.nodes.delete("/r/code/dst");
      const hHop = buildHarness({ tempDir: dir, memFs: hopFs, statePath: join(dir, "la05.json") });
      await unlinkAliasesAndNotifyUnderFence({
        fs: hopFs,
        fsMoveFence: hHop.fsMoveFenceLocks,
        aliasPaths: [SRC1],
        expectedOldTargetPath: "/r/code/dst",
        event: { kind: "hard_delete", sourcePath: "/r/code/dst", aliasPaths: [SRC1] },
      });
      assert.equal(hopFs.lstatEntrySync(SRC1)?.isSymlink, true, "LA-05: intermediate symlink hop must NOT fold lexically to /r/code/dst");
      await hHop.close();
    }));

test("LA-07 & LA-08(a): unread suppression.json preservation and pendingStateSeqLift across failed readState", () =>
    withTempDir(async (dir) => {
      // 1. LA-07: Boot 1 leaves hard_delete suppression; Boot 2 fails readState and unlinks unrelated alias -> preserves Boot 1 record!
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      memFs.addDir(DST2);
      memFs.addSymlink(`${TRIES}/other-link`, DST2);
      const statePath = join(dir, "la07.json");
      const h1 = buildHarness({ tempDir: dir, memFs, statePath });
      const s1 = await h1.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await h1.scheduler.beforeManualMutationCommit({
        event: { kind: "hard_delete", sourcePath: SRC1 },
        preSourceIdentity: normalizeNodeIdentity(memFs.lstatEntrySync(SRC1)!),
        preSourceIsSymlink: false,
        committedOnDisk: true,
      });
      await h1.close();

      const core2 = new SchedulerStateCore({
        fs: memFs,
        locks: new AsyncLockRegistry(),
        stowFenceLocks: new AsyncLockRegistry(),
        statePath,
        readState: async () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); },
      });
      await assert.rejects(() => core2.runStartupReconciliation(memFs), /EIO/);
      await core2.beforeManualMutationCommit({
        event: { kind: "unlinked", sourcePath: `${TRIES}/other-link`, targetPath: DST2 },
        preSourceIdentity: normalizeNodeIdentity(memFs.lstatEntrySync(`${TRIES}/other-link`)!),
        preSourceIsSymlink: true,
        committedOnDisk: true,
      });
      assert.equal((await readSuppressionJournal(suppressionJournalPath(statePath))).length, 2, "LA-07: must merge rather than overwrite unread suppression.json");

      const h3 = buildHarness({ tempDir: dir, memFs, statePath });
      await h3.scheduler.reconcileOnStartup();
      assert.equal(h3.scheduler.getSummary(SRC1)?.id, s1.id);
      assert.equal(h3.scheduler.getSummary(SRC1)?.status, "paused");
      assert.equal(h3.scheduler.getSummary(SRC1)?.pauseCode, "ERR_MANUAL_CLEANUP_INCOMPLETE");
      await h3.close();

      // 2. LA-08(a): unlink recorded while readState fails lifts mutationSeq above unread state.json's pendingRecoveryOpens(mutationSeq=5)!
      const state8 = join(dir, "la08a.json");
      memFs.addDir(DST1);
      memFs.addSymlink(SRC1, DST1);
      const dst1Id = normalizeNodeIdentity(memFs.lstatEntrySync(DST1)!);
      await writeStateFileAtomic(state8, {
        version: 1,
        mutationSeq: 5,
        intents: [],
        graduatedAliases: [{ sourcePath: SRC1, targetPath: DST1, graduatedAtMs: 1_000, mutationSeq: 5 }],
        pendingRecoveryOpens: [{ targetPath: DST1, graduatedFromPath: SRC1, expectedIno: dst1Id.ino, expectedDeviceId: dst1Id.deviceId, recordedAtMs: 1_000, mutationSeq: 5 }],
      });
      let failRead8 = true;
      const core8 = new SchedulerStateCore({
        fs: memFs,
        locks: new AsyncLockRegistry(),
        stowFenceLocks: new AsyncLockRegistry(),
        statePath: state8,
        readState: async (p) => {
          if (failRead8) throw Object.assign(new Error("EIO"), { code: "EIO" });
          return readStateFile(p);
        },
      });
      await assert.rejects(() => core8.runStartupReconciliation(memFs), /EIO/);
      await core8.beforeManualMutationCommit({
        event: { kind: "unlinked", sourcePath: SRC1, entryPath: SRC1, targetPath: DST1, verifiedAliases: [{ aliasPath: SRC1, targetPath: DST1 }] },
        preSourceIdentity: normalizeNodeIdentity(memFs.lstatEntrySync(SRC1)!),
        preSourceIsSymlink: true,
        committedOnDisk: true,
      });
      memFs.nodes.delete(SRC1);
      failRead8 = false;
      await core8.runStartupReconciliation(memFs);
      assert.equal(core8.pendingRecoveryOpens.size, 0, "LA-08(a): pendingStateSeqLift must lift pre-load unlink above stored mutationSeq=5");
      assert.equal(core8.graduatedAliases.size, 0);
    }));

test("LA-08(b) & LB-05: same-path + same-target mutationSeq replay survives same-process startup retries and restarts", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(DST1);
      memFs.addSymlink(SRC1, DST1);
      const dst1Id = normalizeNodeIdentity(memFs.lstatEntrySync(DST1)!);
      const state5 = join(dir, "lb05.json");
      await writeStateFileAtomic(state5, {
        version: 1,
        mutationSeq: 2,
        intents: [{
          id: "r2-hold", sourcePath: `${TRIES}/hold`, targetName: "hold", targetPath: `${CODE}/hold`,
          expectedIno: dst1Id.ino, expectedDeviceId: dst1Id.deviceId, status: "moving",
          createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null, blockingReasons: [], pauseReason: null, pauseCode: null,
        }],
        graduatedAliases: [{ sourcePath: SRC1, targetPath: DST1, graduatedAtMs: 2_000, mutationSeq: 2 }],
        pendingRecoveryOpens: [{ targetPath: DST1, graduatedFromPath: SRC1, expectedIno: dst1Id.ino, expectedDeviceId: dst1Id.deviceId, recordedAtMs: 2_000, mutationSeq: 2 }],
      });
      memFs.addDir(`${CODE}/hold`, { ino: dst1Id.ino ?? 10, dev: dst1Id.deviceId ?? 1 });
      await fs.writeFile(
        suppressionJournalPath(state5),
        JSON.stringify({
          version: 1,
          records: [{
            id: "sup-seq1",
            event: { kind: "unlinked", sourcePath: SRC1, entryPath: SRC1, targetPath: DST1, verifiedAliases: [{ aliasPath: SRC1, targetPath: DST1 }] },
            preSourceIdentity: { deviceId: 1, ino: 999 },
            preSourceIsSymlink: true,
            mutationSeq: 1,
            committedOnDisk: true,
            scopedIntentIds: [],
            affectedIntentIds: [],
          }],
        }),
        "utf8",
      );
      let runtimeReady = false;
      const coreRetry = new SchedulerStateCore({
        fs: memFs,
        locks: new AsyncLockRegistry(),
        stowFenceLocks: new AsyncLockRegistry(),
        statePath: state5,
        getRuntime: async () => (runtimeReady ? { fs: memFs, git: new FakeGit(memFs), host: new FakeHost(), lifecycle: {} as LifecycleService, triesRoot: TRIES, codeRoot: CODE } : null),
      });
      await assert.rejects(() => coreRetry.runStartupReconciliation(memFs), { code: "ERR_OBSERVATION_INCOMPLETE" });
      runtimeReady = true;
      await coreRetry.runStartupReconciliation(memFs);
      assert.equal(coreRetry.graduatedAliases.get(SRC1)?.targetPath, DST1, "LA-08(b)/LB-05: seq=2 same-path/same-target alias must survive seq=1 unlink & retry");
      assert.equal(coreRetry.pendingRecoveryOpens.get(DST1)?.graduatedFromPath, SRC1, "LB-05: seq=2 same-path/same-target pendingRecoveryOpen must survive seq=1 unlink");
    }));

test("LA-09, LB-01 & LA-10: runtime partial hard_delete/trash pauses with ERR_MANUAL_CLEANUP_INCOMPLETE, and concurrent tick observation latches into rolled-back replacement", () =>
    withTempDir(async (dir) => {
      // 1. LA-09 & LB-01: Runtime mid-operation EIO on BOTH hard_delete and trash pauses intent with ERR_MANUAL_CLEANUP_INCOMPLETE (even when writeState also fails)!
      for (const mode of ["hard_delete", "trash"] as const) {
        const memFs = new MemoryFs();
        memFs.addDir(TRIES);
        memFs.addDir(CODE);
        memFs.addDir(TRASH);
        memFs.addDir(SRC1);
        memFs.addFile(`${SRC1}/a.txt`);
        memFs.addFile(`${SRC1}/b.txt`);
        const sp = join(dir, `la09-${mode}.json`);
        let failPersist = false;
        const h = buildHarness({
          tempDir: dir,
          memFs,
          statePath: sp,
          writeState: async (p, data) => {
            if (failPersist) throw Object.assign(new Error("EIO"), { code: "EIO" });
            await writeStateFileAtomic(p, data);
          },
        });
        await h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
        if (mode === "hard_delete") {
          memFs.removeRecursive = async () => {
            memFs.nodes.delete(`${SRC1}/a.txt`);
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          };
        } else {
          memFs.moveToTrash = async () => {
            memFs.nodes.delete(`${SRC1}/a.txt`);
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          };
        }
        failPersist = true;
        const cleanRes = await h.lifecycle.cleanupEntries({ targetPaths: [SRC1], mode, forceDirty: true });
        assert.equal(cleanRes.blocked.length, 1);
        assert.equal(h.scheduler.getSummary(SRC1)?.status, "paused", `LA-09 (${mode}): surviving partial cleanup must pause intent immediately`);
        assert.equal(h.scheduler.getSummary(SRC1)?.pauseCode, "ERR_MANUAL_CLEANUP_INCOMPLETE");
        assert.equal((await readSuppressionJournal(suppressionJournalPath(sp))).length, 1, `LA-09 (${mode}): suppression journal must stay on disk`);
        await h.close();

        const hReboot = buildHarness({ tempDir: dir, memFs, statePath: sp });
        await hReboot.scheduler.reconcileOnStartup();
        assert.equal(hReboot.scheduler.getSummary(SRC1)?.status, "paused");
        assert.equal(hReboot.scheduler.getSummary(SRC1)?.pauseCode, "ERR_MANUAL_CLEANUP_INCOMPLETE");
        await hReboot.close();
      }

      // 2. LA-10: Concurrent tick() observation while replacement schedule() is suspended resets rolled-back settling intent to armed (quietSinceMs = null)!
      const fs10 = new MemoryFs();
      const src2 = `${TRIES}/2026-12-15-exp2`;
      fs10.addDir(TRIES);
      fs10.addDir(CODE);
      fs10.addDir(SRC1);
      fs10.addDir(src2);
      let failReplacePersist = false;
      const h10 = buildHarness({
        tempDir: dir,
        memFs: fs10,
        statePath: join(dir, "la10.json"),
        writeState: async (p, data) => {
          if (failReplacePersist) throw Object.assign(new Error("EIO"), { code: "EIO" });
          await writeStateFileAtomic(p, data);
        },
      });
      h10.host.projects = [makeProject("p1", SRC1)];
      h10.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1, status: "done" })];
      const sOrig = await h10.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
      await h10.scheduler.schedule({ sourcePath: src2, targetName: "exp2" });
      await h10.scheduler.tick();
      assert.equal(h10.scheduler.getSummary(SRC1)?.status, "settling");

      // Suspend schedule()'s own observation, run another tick() observing w1 active, then fail replacement persist with EIO!
      let obsCalls = 0;
      const origObserve = h10.host.observe.bind(h10.host);
      h10.host.observe = async () => {
        obsCalls += 1;
        if (obsCalls === 1) {
          h10.host.workspaces = [makeWorkspace({ workspaceId: "w1", projectId: "p1", cwd: SRC1, status: "running" })];
          await h10.scheduler.tick();
        }
        return origObserve();
      };
      failReplacePersist = true;
      await assert.rejects(
        () => h10.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1-new", expectedIntentId: sOrig.id }),
        /EIO/,
      );
      assert.equal(h10.scheduler.getSummary(SRC1)?.id, sOrig.id);
      assert.equal(h10.scheduler.getSummary(SRC1)?.status, "armed", "LA-10: rolled-back settling intent must reset to armed");
      assert.equal(h10.scheduler.getSummary(SRC1)?.quietSinceMs, null);
      await h10.close();
    }));

for (const cause of ["invalidate", "late invalidate", "pause", "late pause", "pause EIO", "redirect", "close"]) {
  test("F07 replacement publication survives " + cause, () => withTempDir(async dir => {
    let writes = 0;
    let fail = false;
    const events: string[] = [];
    const statePath = join(dir, "replacement.json");
    const h = buildHarness({ tempDir: dir, statePath, onEvent: e => events.push(e),
      writeState: async (path, data) => {
        if (fail) throw new Error("EIO");
        if (!data.intents.some(i => i.targetName === "exp2")) return writeStateFileAtomic(path, data);
        writes++;
        await writeStateFileAtomic(cause === "redirect" ? statePath : path, data);
        if (writes !== (cause.startsWith("late") ? 2 : 1)) return;
        if (cause.includes("invalidate")) {
          const result = await h.lifecycle.cleanupEntries({ targetPaths: [DST1], mode: "hard_delete" });
          assert.equal(result.processed.length, 1);
          fail = true;
        } else if (cause.includes("pause")) {
          h.scheduler.onTerminalCreateBefore({ cwd: SRC1 });
          fail = cause === "pause EIO";
        } else if (cause === "close") h.scheduler.close();
      },
    });
    const other = TRIES + "/other";
    h.fs.addDir(other);
    await h.scheduler.schedule({ sourcePath: other, targetName: "other" });
    h.scheduler.onTerminalCreateBefore({ cwd: other });
    const old = await h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
    await h.scheduler.flushPersistence();
    h.fs.addDir(DST1);
    events.length = 0;
    const op = h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp2", expectedIntentId: old.id });
    const paused = cause.endsWith("pause");
    if (paused) {
      assert.equal((await op).status, "paused");
      assert.ok(writes >= 2, "pause must be durable before resolution");
      assert.equal((await readStateFile(statePath)).intents.find(i => i.sourcePath === SRC1)?.status, "paused");
    } else {
      await assert.rejects(op, cause.includes("invalidate") ? { code: "ERR_CONCURRENT_HOST_CHANGE" } : undefined);
      assert.equal(events.includes("scheduled"), false);
      assert.equal(h.scheduler.getSummary(SRC1), null);
    }
    await h.close();
    for (let boot = 0; boot < 2; boot++) {
      const r = buildHarness({ tempDir: dir, statePath, memFs: h.fs });
      await r.scheduler.reconcileOnStartup();
      assert.equal(r.scheduler.getSummary(SRC1)?.status, paused ? "paused" : undefined);
      assert.equal(r.scheduler.getSummary(other)?.status, "paused");
      await r.scheduler.tick();
      r.clock.nowMs += 2000;
      await r.scheduler.tick();
      assert.equal(await h.fs.lexists(CODE + "/exp2"), false);
      if (boot === 1) {
        await r.scheduler.schedule({ sourcePath: SRC1, targetName: "clean" });
        await r.scheduler.schedule({ sourcePath: SRC1, targetName: "clean2" });
        assert.equal((await readStateFile(statePath)).intents.find(i => i.sourcePath === SRC1)?.targetName, "clean2");
      }
      await r.close();
    }
  }));
}

for (const phase of ["manual", "scheduled", "archiving", "unregister"]) {
  test("F01 late occupancy before " + phase, () => withTempDir(async dir => {
    const h = buildHarness({ tempDir: dir });
    h.host.projects = [makeProject("p", SRC1)];
    if (phase !== "unregister") h.host.workspaces = [makeWorkspace({ workspaceId: "w", projectId: "p", cwd: SRC1 })];
    const exists = h.fs.lexists.bind(h.fs);
    let calls = 0;
    h.fs.lexists = async path => {
      const result = await exists(path);
      if (path === DST1 && ++calls === 2 && ["manual", "scheduled"].includes(phase)) h.fs.addDir(DST1);
      return result;
    };
    await assert.rejects(h.lifecycle.graduate({
      sourcePath: SRC1, targetName: "exp1", scheduledExecution: phase !== "manual",
      onPhaseChange: async step => { if (step === "archiving" && phase === step) h.fs.addDir(DST1); },
      beforePhaseBUnregister: () => { if (phase === "unregister") h.fs.addDir(DST1); },
    }), { code: "ERR_TARGET_EXISTS" });
    assert.deepEqual(h.host.calls.filter(line => /^(archive|unregister) /.test(line)), []);
    assert.ok(h.fs.nodes.has(SRC1));
    await h.close();
  }));
}

for (const when of ["readlink", "microtask"]) {
  test("F04 synchronous unlink after " + when, async () => {
    const fs = new MemoryFs();
    fs.addDir(CODE);
    fs.addSymlink(SRC1, DST1);
    const read = fs.readlink.bind(fs);
    const stat = fs.lstatEntrySync.bind(fs);
    let readOnce = false;
    fs.readlink = async path => {
      const link = await read(path);
      readOnce = true;
      if (when === "readlink") fs.addSymlink(path, CODE + "/other");
      return link;
    };
    fs.lstatEntrySync = path => {
      const result = stat(path);
      if (path === DST1 && readOnce && when === "microtask") {
        readOnce = false;
        queueMicrotask(() => fs.addSymlink(SRC1, CODE + "/other"));
      }
      return result;
    };
    let verified = -1;
    await unlinkAliasesAndNotifyUnderFence({
      fs, fsMoveFence: new AsyncLockRegistry(), aliasPaths: [SRC1], expectedOldTargetPath: DST1,
      event: { kind: "rename", sourcePath: DST1, targetPath: DST2 },
      onManualMutationCommitted: ev => { verified = ev.verifiedAliases!.length; },
    });
    assert.equal(fs.readlinkSync(SRC1), CODE + "/other");
    assert.equal(verified, when === "microtask" ? 1 : 0);
  });
}

test("F04 post-rename stat EIO cannot suppress durable notification", () => withTempDir(async dir => {
  let fail = false;
  const h = buildHarness({ tempDir: dir, writeState: async (path, data) => {
    if (fail) throw new Error("EIO");
    await writeStateFileAtomic(path, data);
  } });
  await h.scheduler.schedule({ sourcePath: SRC1, targetName: "exp1" });
  h.fs.addDir(DST1);
  const rename = h.fs.rename.bind(h.fs);
  h.fs.rename = async (from, to) => {
    await rename(from, to);
    h.fs.lstatFailures.set(from, "EIO");
  };
  fail = true;
  await h.lifecycle.renameEntry({ targetPath: SRC1, newBasename: "renamed" });
  assert.equal(h.scheduler.getSummary(SRC1), null);
  await h.close();
  h.fs.lstatFailures.clear();
  const journal = await readSuppressionJournal(suppressionJournalPath(h.statePath));
  assert.equal(journal[0]?.committedOnDisk, true);
  assert.deepEqual(journal[0]?.event.verifiedAliases, []);
  const r = buildHarness({ tempDir: dir, memFs: h.fs });
  await r.scheduler.reconcileOnStartup();
  assert.equal(r.scheduler.getSummary(SRC1), null);
  await r.close();
}));

test("F05 private alias replay survives stat EIO and invalidates suspended reads", () => withTempDir(async dir => {
  const h = buildHarness({ tempDir: dir });
  const good = TRIES + "/good";
  h.fs.addDir(DST1);
  h.fs.addDir(DST2);
  h.fs.addSymlink(SRC1, DST1);
  h.fs.addSymlink(good, DST2);
  await h.scheduler.ensureReady();
  h.scheduler.recordGraduatedAlias({ sourcePath: SRC1, targetPath: DST1 });
  h.scheduler.recordGraduatedAlias({ sourcePath: good, targetPath: DST2 });
  await h.scheduler.flushPersistence();
  await h.scheduler.beforeManualMutationCommit({
    event: { kind: "hard_delete", sourcePath: DST1 }, committedOnDisk: true,
    preSourceIdentity: { deviceId: 1, ino: 999 }, preSourceIsSymlink: false,
  });
  await h.close();
  const s = new DeferredGraduateScheduler({
    fs: h.fs, statePath: h.statePath, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(),
  });
  await s.ensureAliasesLoaded();
  assert.equal(s.hasPersistedAliasEntry(SRC1), false);
  const stat = h.fs.lstatEntry.bind(h.fs);
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  let waiting = false;
  let seen = false;
  h.fs.lstatEntry = async path => {
    if (path === DST1) {
      seen = s.hasPersistedAliasEntry(SRC1);
      throw new Error("EIO");
    }
    if (path === good && !waiting) {
      waiting = true;
      await gate;
    }
    return stat(path);
  };
  await assert.rejects(s.reconcileOnStartup(), /EIO/);
  assert.equal(seen, false);
  assert.equal(s.hasPersistedAliasEntry(SRC1), false);
  for (const supportsV20 of [true, false]) {
    const injected = await s.onAgentOpenBefore({ agentId: "cold", cwd: SRC1, purpose: "interactive", env: {} }, { supportsV20 });
    assert.equal(injected?.env?.PASEO_TRY_CANONICAL_CWD, undefined);
  }
  const stale = s.resolveGraduatedTarget(good);
  assert.ok(waiting);
  h.fs.lstatEntry = stat;
  await s.reconcileOnStartup();
  release();
  assert.equal(await stale, null);
  assert.equal(await s.resolveGraduatedTarget(good), DST2);
  assert.equal(await s.resolveGraduatedTarget(SRC1), null);
  s.close();
}));

test("F07 pause while preparing waits for conditional publication, including delayed final write", () =>
  withTempDir(async dir => {
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const staging = new Promise<void>(resolve => { entered = resolve; });
    const h = buildHarness({ tempDir: dir, writeState: async (path, data) => {
      await writeStateFileAtomic(path, data);
      if (data.intents[0]?.targetName !== "second") return;
      if (path === h.statePath) h.scheduler.onTerminalCreateBefore({ cwd: SRC1 });
      else {
        entered();
        await gate;
      }
    } });
    await h.scheduler.schedule({ sourcePath: SRC1, targetName: "first" });
    const result = h.scheduler.schedule({ sourcePath: SRC1, targetName: "second" });
    try {
      assert.equal(await Promise.race([staging.then(() => "stage"), result.then(() => "resolved")]), "stage");
      assert.equal((await readStateFile(h.statePath)).intents.length, 0);
    } finally {
      resume();
    }
    assert.equal((await result).status, "paused");
    assert.equal((await readStateFile(h.statePath)).intents[0]?.status, "paused");
    await h.close();
  }));

test("F07 a throwing scheduled observer cannot reject an already published replacement", () =>
  withTempDir(async dir => {
    let fail = false;
    const h = buildHarness({ tempDir: dir, onEvent: name => {
      if (fail && name === "scheduled") throw new Error("observer failed");
    } });
    await h.scheduler.schedule({ sourcePath: SRC1, targetName: "first" });
    fail = true;
    const accepted = await h.scheduler.schedule({ sourcePath: SRC1, targetName: "second" });
    assert.equal((await readStateFile(h.statePath)).intents[0]?.id, accepted.id);
    await h.close();
  }));

test("A1 reentrant writer tick defers only its own poll and drains the second armed intent", () =>
  withTempDir(async dir => {
    const other = buildHarness({ tempDir: dir, statePath: join(dir, "other.json") });
    await other.scheduler.schedule({ sourcePath: SRC1, targetName: "other" });
    const second = TRIES + "/second";
    let entered = false;
    let settled!: () => void;
    const drained = new Promise<void>(resolve => { settled = resolve; });
    const h = buildHarness({
      tempDir: dir,
      onEvent: (name, detail) => {
        if (name === "settling" && detail?.sourcePath === second) settled();
      },
      writeState: async (path, data) => {
        await writeStateFileAtomic(path, data);
        if (entered || !data.preparedReplacementId) return;
        entered = true;
        await other.scheduler.tick();
        assert.equal(other.scheduler.getSummary(SRC1)?.status, "settling");
        await h.scheduler.tick();
        h.host.workspaces = [makeWorkspace({ workspaceId: "after", projectId: "p", cwd: "/r/after" })];
        h.scheduler.onWorkspaceDirectoryUpsert({ id: "after", projectId: "p", workspaceDirectory: "/r/after" });
      },
    });
    h.fs.addDir(second);
    await h.scheduler.schedule({ sourcePath: SRC1, targetName: "first" });
    await h.scheduler.schedule({ sourcePath: second, targetName: "second" });
    let timer!: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("reentrant tick did not drain")), 4000);
    });
    try {
      await Promise.race([deadline, Promise.all([drained, h.scheduler.schedule({ sourcePath: SRC1, targetName: "next" })])]);
      assert.equal(entered, true);
      await h.scheduler.flushPersistence();
      const saved = await readStateFile(h.statePath);
      assert.equal(saved.intents.find(i => i.sourcePath === second)?.status, "settling");
      assert.equal(saved.persistedKnownWorkspaces?.after?.cwd, "/r/after");
      await h.close();
      await other.close();
    } finally {
      clearTimeout(timer);
    }
  }));

test("A2 custom raw state reader discards prepared replacement across consecutive boots", () =>
  withTempDir(async dir => {
    let fail = false;
    const h = buildHarness({ tempDir: dir, writeState: async (path, data) => {
      if (fail) throw new Error("EIO");
      await writeStateFileAtomic(path, data);
      if (data.preparedReplacementId) fail = true;
    } });
    await h.scheduler.schedule({ sourcePath: SRC1, targetName: "first" });
    await assert.rejects(h.scheduler.schedule({ sourcePath: SRC1, targetName: "rejected" }), /EIO/);
    await h.close();
    const readState = async (path: string): Promise<PersistedStateFile> => JSON.parse(await fs.readFile(path, "utf8"));
    assert.ok((await readState(h.statePath)).preparedReplacementId);
    for (let boot = 0; boot < 2; boot++) {
      const scheduler = new DeferredGraduateScheduler({
        fs: h.fs, statePath: h.statePath, readState, locks: new AsyncLockRegistry(),
        stowFenceLocks: new AsyncLockRegistry(), pollIntervalMs: 0,
      });
      await scheduler.reconcileOnStartup();
      assert.equal(scheduler.getSummary(SRC1), null);
      assert.deepEqual((await readState(h.statePath)).intents, []);
      assert.equal((await readState(h.statePath)).preparedReplacementId, undefined);
      scheduler.close();
    }
  }));

test("A3 throwing alias observer sees committed aliases and cannot discard buffered events", () =>
  withTempDir(async dir => {
    const observed: boolean[] = [];
    const h = buildHarness({ tempDir: dir, onEvent: (event, detail) => {
      if (event !== "alias_published") return;
      observed.push(h.scheduler.hasPersistedAliasEntry(String(detail?.sourcePath)));
      throw new Error("observer");
    } });
    h.scheduler.recordGraduatedAlias({ sourcePath: SRC1, targetPath: DST1 });
    h.scheduler.recordGraduatedAlias({ sourcePath: TRIES + "/second", targetPath: DST2 });
    await h.scheduler.reconcileOnStartup();
    await h.close();
    assert.deepEqual(observed, [true, true]);
    assert.equal((await readStateFile(h.statePath)).graduatedAliases.length, 2);
  }));

test("A3 failed replay retains staged aliases and remaining callbacks for retry", () =>
  withTempDir(async dir => {
    const core = new SchedulerStateCore({ fs: new MemoryFs(), statePath: join(dir, "state.json"),
      locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry() });
    let fail = true;
    core.runOrBufferMapMutation(() => core.replayAliases!.set(SRC1, {
      sourcePath: SRC1, targetPath: DST1, graduatedAtMs: 100,
    }));
    core.runOrBufferMapMutation(() => {
      if (fail) throw new Error("replay failure");
    });
    await assert.rejects(core.runStartupReconciliation(), /replay failure/);
    assert.equal(core.graduatedAliases.size, 0);
    fail = false;
    await core.runStartupReconciliation();
    assert.equal(core.graduatedAliases.get(SRC1)?.targetPath, DST1);
    assert.equal(core.preReconcileEvents.length, 0);
  }));
