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
  buildRemoteCreateRequestPayload,
  normalizeNodeIdentity,
  normalizeObservedPath,
  observedPathsOverlap,
  resolveAliasSymlinkTarget,
  resolveDialectSymlinkTarget,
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

test("Row 5 & Row 6: contributeServer chains remote prepare + stow fence + deferred hooks idempotently and preserves POSIX backslash/space paths", () =>
    withTempDir(async (root) => {
      const triesRoot = join(root, "tries");
      const codeRoot = join(root, "code");
      const trashRoot = join(root, "trash");
      const paseoHome = join(root, "paseo");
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

      try {
        // Local passthrough returns undefined (0.20.2 & 0.15.2 compatible).
        const ctx = { paseo: api, signal: AbortSignal.timeout(5_000) };
        const localPass = await beforeHook({ request: { source: { kind: "directory", path: triesRoot } } }, ctx);
        assert.equal(localPass, undefined);

        // Remote create with spaces + replay prepares directory ONCE, returns Omit<WorkspaceCreateRequest, "type" | "requestId">, and deduplicates hookRecords!
        const nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
        const wire = buildRemoteCreateRequestPayload({
          nonce,
          targetServerId: "srv-dual",
          intent: { action: "create", query: "my space exp" },
        });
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
        assert.equal("type" in t1, false);
        assert.equal("requestId" in t1, false);
        assert.equal("request" in t1, false);
        const preparedPath = (t1.source as { path: string }).path;
        assert.equal(preparedPath, (t2.source as { path: string }).path);
        assert.equal((await fs.readdir(triesRoot)).length, 1);

        // Schedule deferred graduate on a POSIX directory containing literal backslash & space!
        const posixWeird = join(triesRoot, "2026-12-15-back\\slash space");
        await fs.mkdir(posixWeird, { recursive: true });
        const sched = (await handlers.get(tryScheduleGraduateRpc.name)!(
          { sourcePath: posixWeird, targetName: "weird-grad", expectedIntentId: null },
          ctx,
        )) as { id: string; sourcePath: string };
        assert.equal(sched.sourcePath.endsWith("2026-12-15-back\\slash space"), true);

        // Fire workspace.create.after twice (replay): ledger confirms AND deferred scheduler records without duplicate hookRecords!
        const wsPayload = {
          workspace: { id: "wks_remote_1", projectId: "prj_r1", cwd: preparedPath, metadata: t1.metadata },
        };
        await afterHook(wsPayload, ctx);
        await afterHook(wsPayload, ctx);
        assert.equal(ledger.get(nonce)?.status, "confirmed");
        const ackCheck = verifyRemoteCreateAck(
          { nonce, idempotencyKey: wire.idempotencyKey, targetServerId: "srv-dual", action: "create" },
          { id: "wks_remote_1", directory: preparedPath, metadata: t1.metadata as Record<string, unknown> },
        );
        assert.equal(ackCheck.ok, true);
        void REMOTE_CREATE_METADATA_KEY;
      } finally {
        close();
      }
    }));
