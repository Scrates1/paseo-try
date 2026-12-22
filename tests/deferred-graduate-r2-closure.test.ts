/**
 * Post-Review Round 2 closure regression suite (`R2-01`..`R2-07`, `R2-09`),
 * pairing deterministic fault probes with real-disk `NodeFsGitAdapter` tests.
 */

import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import "./setup.ts";

import { DeferredGraduateScheduler } from "../server/deferred-graduate-scheduler.ts";
import { SchedulerStateCore } from "../server/deferred-graduate-state.ts";
import {
  readStateFile,
  readSuppressionJournal,
  suppressionJournalPath,
  writeStateFileAtomic,
} from "../server/deferred-graduate-store.ts";
import { NodeFsGitAdapter } from "../server/node-fs-git-adapter.ts";
import {
  AsyncLockRegistry,
  LifecycleService,
  TryCoreError,
  normalizeNodeIdentity,
} from "../shared/try-core/index.ts";
import { FakeGit, FakeHost, MemoryFs, makeProject, makeWorkspace } from "./fakes.ts";

const TRIES = "/r/tries";
const CODE = "/r/code";
const TRASH = "/r/trash";
const SRC1 = `${TRIES}/2026-12-15-exp1`;
const DST1 = `${CODE}/exp1`;

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-r2-closure-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function createRealDiskFixture(root: string) {
  const triesRoot = join(root, "tries");
  const codeRoot = join(root, "projects");
  const trashRoot = join(root, "trash");
  const srcDir = join(triesRoot, "2026-12-15-exp1");
  await mkdir(srcDir, { recursive: true });
  await mkdir(codeRoot, { recursive: true });
  await mkdir(trashRoot, { recursive: true });
  await writeFile(join(srcDir, "keep.txt"), "hello", "utf8");
  return { triesRoot, codeRoot, trashRoot, srcDir, adapter: new NodeFsGitAdapter() };
}

test("R2-01(a): real-disk parent swap to trash symlink or new directory between precheck and archival blocks move with 0 writes to trash/replacement", () =>
    withTempDir(async (dir) => {
      for (const swapKind of ["trash_symlink", "different_inode_dir"] as const) {
        const sub = join(dir, `gap-a-${swapKind}`);
        const fx = await createRealDiskFixture(sub);
        const host = new FakeHost();
        host.projects.push(makeProject("p-1", fx.srcDir));
        host.workspaces.push(makeWorkspace({ workspaceId: "ws-1", projectId: "p-1", cwd: fx.srcDir }));
        let swapped = false;
        host.onArchiveHook = async () => {
          if (!swapped) {
            swapped = true;
            await rename(fx.codeRoot, `${fx.codeRoot}.orig`);
            if (swapKind === "trash_symlink") {
              await symlink(fx.trashRoot, fx.codeRoot);
            } else {
              await mkdir(fx.codeRoot, { recursive: true });
            }
          }
        };
        const lc = new LifecycleService(
          { fs: fx.adapter, git: fx.adapter, host },
          { triesRoot: fx.triesRoot, codeRoot: fx.codeRoot, extraCodeRoots: [], trashRoot: fx.trashRoot, autoGitInit: false },
        );
        const expectedCode = swapKind === "trash_symlink" ? "ERR_SYMLINK_MUTATION_FORBIDDEN" : "ERR_SOURCE_REPLACED";
        await assert.rejects(
          () => lc.graduate({ sourcePath: fx.srcDir, targetName: "exp1" }),
          (e: unknown) => e instanceof TryCoreError && e.code === expectedCode,
        );
        assert.equal((await lstat(join(fx.srcDir, "keep.txt"))).isFile(), true);
        assert.equal((await fx.adapter.listEntries(fx.trashRoot)).length, 0, "R2-01(a): 0 moves into trash");
        if (swapKind === "different_inode_dir") {
          assert.equal((await fx.adapter.listEntries(fx.codeRoot)).length, 0, "R2-01(a): 0 moves into swapped dir");
        }
      }
    }));

  test("R2-01(b): real-disk parent swap inside beforeManualMutationCommit blocks graduate with 0 moves and rolls back uncommitted suppression", () =>
    withTempDir(async (dir) => {
      for (const swapKind of ["trash_symlink", "different_inode_dir"] as const) {
        const sub = join(dir, `gap-b-${swapKind}`);
        const fx = await createRealDiskFixture(sub);
        const locks = new AsyncLockRegistry(), stow = new AsyncLockRegistry(), move = new AsyncLockRegistry();
        const statePath = join(sub, "state.json");
        const host = new FakeHost();
        const sched = new DeferredGraduateScheduler({
          fs: fx.adapter, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move, statePath, pollIntervalMs: 60_000,
        });
        await sched.reconcileOnStartup();
        const lc = new LifecycleService(
          {
            fs: fx.adapter, git: fx.adapter, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move,
            beforeManualMutationCommit: async (p) => {
              const id = await sched.beforeManualMutationCommit(p);
              await rename(fx.codeRoot, `${fx.codeRoot}.orig`);
              if (swapKind === "trash_symlink") await symlink(fx.trashRoot, fx.codeRoot);
              else await mkdir(fx.codeRoot, { recursive: true });
              return id;
            },
            confirmManualMutationCommit: (id) => sched.confirmManualMutationCommit(id),
            rollbackManualMutationCommit: (id) => sched.rollbackManualMutationCommit(id),
            onManualMutationCommitted: (ev) => sched.onManualMutationCommitted(ev),
          },
          { triesRoot: fx.triesRoot, codeRoot: fx.codeRoot, extraCodeRoots: [], trashRoot: fx.trashRoot, autoGitInit: false },
        );
        const expectedCode = swapKind === "trash_symlink" ? "ERR_SYMLINK_MUTATION_FORBIDDEN" : "ERR_SOURCE_REPLACED";
        await assert.rejects(
          () => lc.graduate({ sourcePath: fx.srcDir, targetName: "exp1" }),
          (e: unknown) => e instanceof TryCoreError && e.code === expectedCode,
        );
        assert.equal((await lstat(join(fx.srcDir, "keep.txt"))).isFile(), true);
        assert.equal((await fx.adapter.listEntries(fx.trashRoot)).length, 0, "R2-01(b): 0 moves into trash");
        assert.equal((await readSuppressionJournal(suppressionJournalPath(statePath))).length, 0);
        sched.close();
      }
    }));

  test("R2-02: MovePathReservationRegistry blocks extraCodeRoots alias cleanup AND cutWorktree from a source repo currently in claiming", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(TRASH);
      memFs.addDir(SRC1);
      memFs.addFile(`${SRC1}/README.md`);
      const aliasRoot = "/r/alias-extra-root";
      memFs.addSymlink(aliasRoot, TRIES);
      const git = new FakeGit(memFs);
      git.layouts.set(SRC1, { kind: "standalone_repo", isRepo: true, isWorktree: false, isDirty: false, mainRepoRoot: SRC1, worktreeCount: 1 });
      const host = new FakeHost();
      const locks = new AsyncLockRegistry(), stow = new AsyncLockRegistry(), move = new AsyncLockRegistry();
      const lc = new LifecycleService(
        { fs: memFs, git, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move },
        { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [aliasRoot], trashRoot: TRASH, autoGitInit: false },
      );

      let clock = 5_000;
      let checkedInClaiming = false;
      const sched = new DeferredGraduateScheduler({
        fs: memFs, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move,
        statePath: join(dir, "r2-02.json"), pollIntervalMs: 60_000, settleMs: 1_000, now: () => clock,
        writeState: async (p, data) => {
          await writeStateFileAtomic(p, data);
          if (!checkedInClaiming && data.intents[0]?.status === "claiming") {
            checkedInClaiming = true;
            const cleanupViaAlias = await lc.cleanupEntries({
              targetPaths: [`${aliasRoot}/2026-12-15-exp1`],
              mode: "hard_delete",
            });
            assert.equal(cleanupViaAlias.processed.length, 0);
            assert.equal(cleanupViaAlias.blocked[0]?.code, "ERR_CONCURRENT_HOST_CHANGE");
            await assert.rejects(
              () => lc.cutWorktree({ sourceRepoPath: SRC1, topic: "wt-child", nowMs: Date.UTC(2026, 11, 15) }),
              (e: unknown) => e instanceof TryCoreError && e.code === "ERR_CONCURRENT_HOST_CHANGE",
            );
          }
        },
        getRuntime: async () => ({
          fs: memFs, git, host, lifecycle: lc, triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [aliasRoot], trashRoot: TRASH,
        }),
      });
      await sched.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
      await sched.tick();
      clock += 1_500;
      await sched.tick();
      assert.equal(checkedInClaiming, true);
      assert.equal(memFs.lstatEntrySync(`${DST1}/README.md`)?.isFile, true, "scheduled graduate must complete cleanly");
      assert.equal(memFs.lstatEntrySync(`${TRIES}/2026-12-15-2026-12-15-exp1-wt-child`), null);
      sched.close();
      await sched.flushPersistence();
    }));

  test("R2-03: clone & cutWorktree failure/success compensation NEVER deletes non-empty cwd even under exact OS inode reuse", () =>
    withTempDir(async (dir) => {
      for (const cloneFails of [true, false]) {
        const memFs = new MemoryFs();
        memFs.addDir(TRIES);
        memFs.addDir(CODE);
        const git = new FakeGit(memFs);
        const reservedCwd = `${TRIES}/2026-12-15-exp1`;
        let stagingObserved = "";
        git.cloneRepository = async ({ targetDir }) => {
          stagingObserved = targetDir;
          const origInfo = memFs.lstatEntrySync(reservedCwd)!;
          memFs.nodes.delete(reservedCwd);
          memFs.addDir(reservedCwd, { dev: origInfo.deviceId ?? 1, ino: origInfo.ino! });
          memFs.addFile(`${reservedCwd}/note.txt`);
          assert.equal(memFs.lstatEntrySync(reservedCwd)?.ino, origInfo.ino, "simulated exact OS inode reuse");
          if (cloneFails) throw new Error("clone timed out");
          await memFs.mkdir(targetDir);
          memFs.addFile(`${targetDir}/cloned.txt`);
          return { branch: "main" };
        };
        const lc = new LifecycleService(
          { fs: memFs, git, host: new FakeHost() },
          { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
        );
        await assert.rejects(
          () => lc.prepareCloneDir({ remoteUrl: "https://github.com/example/repo.git", slug: "exp1", nowMs: Date.UTC(2026, 11, 15) }),
          cloneFails ? /clone timed out/ : /ERR_CONCURRENT_HOST_CHANGE|ERR_SOURCE_REPLACED|modified during clone/,
        );
        assert.equal(memFs.lstatEntrySync(`${reservedCwd}/note.txt`)?.isFile, true, "R2-03: note.txt must survive same-inode reuse");
        assert.equal(memFs.lstatEntrySync(stagingObserved), null, "R2-03: private clone staging dir must be removed");
      }

      // Real Linux filesystem + cutWorktree failure compensation preserves populated cwd/note.txt!
      const fx = await createRealDiskFixture(join(dir, "real-r2-03"));
      let createdWtDir = "";
      const failingGit = new FakeGit(new MemoryFs());
      failingGit.inspectLayout = async () => ({
        kind: "standalone_repo", isRepo: true, isWorktree: false, isDirty: false, mainRepoRoot: fx.srcDir, worktreeCount: 1,
      });
      failingGit.addWorktree = async ({ targetDir }) => {
        createdWtDir = targetDir;
        await rm(targetDir, { recursive: true, force: true });
        await mkdir(targetDir, { recursive: true });
        await writeFile(join(targetDir, "note.txt"), "precious user note", "utf8");
        throw new Error("git worktree add failed");
      };
      const lcReal = new LifecycleService(
        { fs: fx.adapter, git: failingGit, host: new FakeHost() },
        { triesRoot: fx.triesRoot, codeRoot: fx.codeRoot, extraCodeRoots: [], trashRoot: fx.trashRoot, autoGitInit: false },
      );
      await assert.rejects(
        () => lcReal.cutWorktree({ sourceRepoPath: fx.srcDir, topic: "wt1", nowMs: Date.UTC(2026, 11, 15) }),
        /git worktree add failed/,
      );
      assert.equal(await readFile(join(createdWtDir, "note.txt"), "utf8"), "precious user note");
    }));

  test("R2-04: pinning immutable expectedOldTargetRealpath before move prevents unlinking repointed SRC1 -> OTHER when DST1 -> OTHER is recreated", () =>
    withTempDir(async (dir) => {
      const fx = await createRealDiskFixture(dir);
      const dst1 = join(fx.codeRoot, "exp1");
      const dst2 = join(fx.codeRoot, "exp2");
      const otherDir = join(fx.codeRoot, "other-proj");
      await mkdir(otherDir, { recursive: true });
      const locks = new AsyncLockRegistry(), stow = new AsyncLockRegistry(), move = new AsyncLockRegistry();
      const host = new FakeHost();
      const sched = new DeferredGraduateScheduler({
        fs: fx.adapter, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move,
        statePath: join(dir, "r2-04.json"), pollIntervalMs: 60_000,
      });
      await sched.reconcileOnStartup();
      let injectConcurrentRecreate = false;
      const origRename = fx.adapter.rename.bind(fx.adapter);
      fx.adapter.rename = async (from: string, to: string) => {
        await origRename(from, to);
        if (injectConcurrentRecreate && from === dst1 && to === dst2) {
          await symlink(otherDir, dst1);
          await rm(fx.srcDir, { force: true });
          await symlink(otherDir, fx.srcDir);
          sched.recordGraduatedAlias({ sourcePath: fx.srcDir, targetPath: otherDir });
        }
      };
      const lc = new LifecycleService(
        {
          fs: fx.adapter, git: fx.adapter, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move,
          onGraduatedAlias: (ev) => sched.recordGraduatedAlias(ev),
          onManualMutationCommitted: (ev) => sched.onManualMutationCommitted(ev),
        },
        {
          triesRoot: fx.triesRoot, codeRoot: fx.codeRoot, extraCodeRoots: [], trashRoot: fx.trashRoot,
          autoGitInit: false, leaveSymlinkOnGraduate: true,
        },
      );
      await lc.graduate({ sourcePath: fx.srcDir, targetName: "exp1" });
      assert.equal((await lstat(fx.srcDir)).isSymbolicLink(), true);

      injectConcurrentRecreate = true;
      await lc.renameEntry({ targetPath: dst1, newBasename: "exp2" });
      assert.equal((await lstat(fx.srcDir)).isSymbolicLink(), true, "R2-04: repointed SRC1 -> OTHER must NOT be unlinked");
      assert.equal(await readlink(fx.srcDir), otherDir);
      assert.equal(await sched.resolveGraduatedTarget(fx.srcDir), otherDir, "R2-04: new alias SRC1 -> OTHER must survive");
      sched.close();
      await sched.flushPersistence();
    }));

  test("R2-05: slow startup #reconcilePromise waiting on path:SRC1 never deadlocks with concurrent openExisting(SRC1, { spawnAgent })", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(SRC1);
      const srcInfo = memFs.lstatEntrySync(SRC1)!;
      const statePath = join(dir, "r2-05.json");
      await writeStateFileAtomic(statePath, {
        version: 1,
        mutationSeq: 1,
        intents: [{
          id: "boot-intent-1",
          sourcePath: SRC1,
          targetName: "exp1",
          targetPath: DST1,
          expectedIno: srcInfo.ino!,
          expectedDeviceId: srcInfo.deviceId!,
          status: "armed",
          createdAtMs: 1_000,
          updatedAtMs: 1_000,
          quietSinceMs: null,
          pauseReason: null,
          pauseCode: null,
          blockingReasons: [],
        }],
        pendingRecoveryOpens: [],
        graduatedAliases: [],
      });

      let releaseReadState!: () => void;
      const readStateGate = new Promise<void>((r) => { releaseReadState = r; });
      let readStateEntered!: () => void;
      const readStateStarted = new Promise<void>((r) => { readStateEntered = r; });

      const locks = new AsyncLockRegistry(), stow = new AsyncLockRegistry(), move = new AsyncLockRegistry();
      const git = new FakeGit(memFs), host = new FakeHost();
      const sched = new DeferredGraduateScheduler({
        fs: memFs, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move, statePath, pollIntervalMs: 60_000,
        readState: async (p) => {
          readStateEntered();
          await readStateGate;
          return readStateFile(p);
        },
      });
      host.openDirectoryWorkspace = async ({ cwd, spawnAgent }) => {
        assert.equal(locks.isLocked(`path:${SRC1}`), false, "R2-05: openExisting must release path lock before host IPC");
        if (spawnAgent !== undefined) {
          await sched.ensureReady({ fromReentrantHook: true });
          sched.onAgentCreateBefore({ cwd, workspaceId: "ws-open", env: {} });
        }
        return { projectId: "p-open", workspaceId: "ws-open", agentId: "ag-open" };
      };
      const lc = new LifecycleService(
        { fs: memFs, git, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move },
        { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
      );

      const rpc1 = sched.reconcileOnStartup();
      await readStateStarted;
      const openRes = await lc.openExisting({ path: SRC1, spawnAgent: { providerModel: "openai/gpt-5" } });
      assert.equal(openRes.workspaceId, "ws-open");
      releaseReadState();
      await rpc1;
      sched.close();
      await sched.flushPersistence();
    }));

  test("R2-06: liftedSuppressionSeqById persisted in state.json prevents suppression.json EIO from re-lifting old suppressions above new aliases on future boots", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(DST1);
      memFs.addSymlink(SRC1, DST1);
      const stateDir = join(dir, "state-ok");
      await mkdir(stateDir, { recursive: true });
      const statePath = join(stateDir, "r2-06.json");
      await writeStateFileAtomic(statePath, {
        version: 1,
        mutationSeq: 2,
        intents: [],
        pendingRecoveryOpens: [],
        graduatedAliases: [{ sourcePath: SRC1, targetPath: DST1, graduatedAtMs: 1_000, mutationSeq: 2 }],
      });

      const core1 = new SchedulerStateCore({
        fs: memFs, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), statePath,
        readState: async () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); },
      });
      await assert.rejects(() => core1.runStartupReconciliation(memFs), /EIO/);
      const preLink = memFs.lstatEntrySync(SRC1)!;
      const recId = await core1.beforeManualMutationCommit({
        event: { kind: "unlinked", sourcePath: SRC1, entryPath: SRC1, targetPath: DST1, verifiedAliases: [{ aliasPath: SRC1, targetPath: DST1 }] },
        preSourceIdentity: normalizeNodeIdentity(preLink),
        preSourceIsSymlink: true,
        committedOnDisk: true,
      });
      memFs.nodes.delete(SRC1);

      const writableStateMirror = join(dir, "mirror-state.json");
      await writeFile(writableStateMirror, await readFile(statePath, "utf8"), "utf8");
      await chmod(stateDir, 0o555);
      try {
        const sched2 = new DeferredGraduateScheduler({
          fs: memFs, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), statePath, pollIntervalMs: 60_000,
          readState: (p) => readStateFile(p === statePath ? writableStateMirror : p),
          writeState: (_p, data) => writeStateFileAtomic(writableStateMirror, data),
        });
        await sched2.reconcileOnStartup();
        assert.equal(await sched2.resolveGraduatedTarget(SRC1), null, "Boot 2 lifted suppression seq=3 prunes old seq=2 alias");

        memFs.addSymlink(SRC1, DST1);
        sched2.recordGraduatedAlias({ sourcePath: SRC1, targetPath: DST1 });
        await sched2.flushPersistence();
        const savedBoot2 = await readStateFile(writableStateMirror);
        assert.equal(savedBoot2.liftedSuppressionSeqById?.[recId], 3);
        const stillUnprunedJournal = await readSuppressionJournal(suppressionJournalPath(statePath));
        assert.equal(stillUnprunedJournal[0]?.pendingStateSeqLift, true);
        sched2.close();

        const sched3 = new DeferredGraduateScheduler({
          fs: memFs, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), statePath, pollIntervalMs: 60_000,
          readState: (p) => readStateFile(p === statePath ? writableStateMirror : p),
          writeState: (_p, data) => writeStateFileAtomic(writableStateMirror, data),
        });
        await sched3.reconcileOnStartup();
        assert.equal(await sched3.resolveGraduatedTarget(SRC1), DST1, "R2-06: Boot 3 must NOT re-lift old suppression above new alias seq=4");
        sched3.close();
      } finally {
        await chmod(stateDir, 0o755);
      }
    }));

  test("R2-07: restart distinguishes completed hard_delete/trash (retiring intent to null) from partial cleanup (prioritizing ERR_MANUAL_CLEANUP_INCOMPLETE over ERR_TARGET_EXISTS)", () =>
    withTempDir(async (dir) => {
      for (const mode of ["hard_delete", "trash"] as const) {
        const fsDone = new MemoryFs();
        fsDone.addDir(TRIES); fsDone.addDir(CODE); fsDone.addDir(TRASH); fsDone.addDir(SRC1);
        const stateDone = join(dir, `r2-07-done-${mode}.json`);
        let failWriteDone = false;
        const locksA = new AsyncLockRegistry(), stowA = new AsyncLockRegistry(), moveA = new AsyncLockRegistry();
        const gitA = new FakeGit(fsDone), hostA = new FakeHost();
        let lcA1!: LifecycleService;
        const schedA1 = new DeferredGraduateScheduler({
          fs: fsDone, host: hostA, locks: locksA, stowFenceLocks: stowA, fsMoveFenceLocks: moveA,
          statePath: stateDone, pollIntervalMs: 60_000,
          getRuntime: async () => ({ fs: fsDone, git: gitA, host: hostA, lifecycle: lcA1, triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH }),
          writeState: async (p, data) => {
            if (failWriteDone) throw Object.assign(new Error("EIO"), { code: "EIO" });
            await writeStateFileAtomic(p, data);
          },
        });
        lcA1 = new LifecycleService(
          {
            fs: fsDone, git: gitA, host: hostA, locks: locksA, stowFenceLocks: stowA, fsMoveFenceLocks: moveA,
            beforeManualMutationCommit: (p) => schedA1.beforeManualMutationCommit(p),
            confirmManualMutationCommit: (id) => schedA1.confirmManualMutationCommit(id),
            rollbackManualMutationCommit: (id) => schedA1.rollbackManualMutationCommit(id),
            onManualMutationCommitted: (ev) => schedA1.onManualMutationCommitted(ev),
          },
          { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
        );
        await schedA1.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
        failWriteDone = true;
        const cleanRes = await lcA1.cleanupEntries({ targetPaths: [SRC1], mode });
        assert.equal(cleanRes.processed.length, 1);
        await schedA1.flushPersistence();
        schedA1.close();

        const schedA2 = new DeferredGraduateScheduler({
          fs: fsDone, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), fsMoveFenceLocks: moveA,
          statePath: stateDone, pollIntervalMs: 60_000,
        });
        await schedA2.reconcileOnStartup();
        assert.equal(schedA2.getSummary(SRC1), null, `R2-07(a) (${mode}): completed cleanup must retire intent on restart`);
        schedA2.close();

        const fsPart = new MemoryFs();
        fsPart.addDir(TRIES); fsPart.addDir(CODE); fsPart.addDir(TRASH); fsPart.addDir(SRC1);
        const statePart = join(dir, `r2-07-part-${mode}.json`);
        const locksB = new AsyncLockRegistry(), stowB = new AsyncLockRegistry(), moveB = new AsyncLockRegistry();
        const gitB = new FakeGit(fsPart), hostB = new FakeHost();
        let lcB!: LifecycleService;
        const schedB1 = new DeferredGraduateScheduler({
          fs: fsPart, host: hostB, locks: locksB, stowFenceLocks: stowB, fsMoveFenceLocks: moveB,
          statePath: statePart, pollIntervalMs: 60_000,
          getRuntime: async () => ({ fs: fsPart, git: gitB, host: hostB, lifecycle: lcB, triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH }),
        });
        lcB = new LifecycleService(
          { fs: fsPart, git: gitB, host: hostB, locks: locksB, stowFenceLocks: stowB, fsMoveFenceLocks: moveB },
          { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
        );
        const sPart = await schedB1.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
        const preSrc = fsPart.lstatEntrySync(SRC1)!;
        await schedB1.beforeManualMutationCommit({
          event: { kind: mode, sourcePath: SRC1 },
          preSourceIdentity: normalizeNodeIdentity(preSrc),
          preSourceIsSymlink: false,
          committedOnDisk: true,
        });
        fsPart.addDir(DST1);
        schedB1.close();

        const schedB2 = new DeferredGraduateScheduler({
          fs: fsPart, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), statePath: statePart, pollIntervalMs: 60_000,
          writeState: async () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); },
        });
        await schedB2.reconcileOnStartup();
        assert.equal(schedB2.getSummary(SRC1)?.id, sPart.id);
        assert.equal(schedB2.getSummary(SRC1)?.pauseCode, "ERR_MANUAL_CLEANUP_INCOMPLETE");
        assert.equal((await readSuppressionJournal(suppressionJournalPath(statePart))).length, 1);
        schedB2.close();

        const schedB3 = new DeferredGraduateScheduler({
          fs: fsPart, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), statePath: statePart, pollIntervalMs: 60_000,
        });
        await schedB3.reconcileOnStartup();
        assert.equal(schedB3.getSummary(SRC1)?.pauseCode, "ERR_MANUAL_CLEANUP_INCOMPLETE");
        assert.equal((await readSuppressionJournal(suppressionJournalPath(statePart))).length, 0);
        schedB3.close();
      }
    }));

  test("R2-09: concurrent cleanup retiring intent A during replacement async observation rejects replacement with ERR_CONCURRENT_HOST_CHANGE and leaves 0 intents", () =>
    withTempDir(async (dir) => {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES);
      memFs.addDir(CODE);
      memFs.addDir(TRASH);
      memFs.addDir(SRC1);
      const git = new FakeGit(memFs), host = new FakeHost();
      const locks = new AsyncLockRegistry(), stow = new AsyncLockRegistry(), move = new AsyncLockRegistry();
      const statePath = join(dir, "r2-09.json");

      let lc!: LifecycleService;
      const sched = new DeferredGraduateScheduler({
        fs: memFs, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move, statePath, pollIntervalMs: 60_000,
        getRuntime: async () => ({ fs: memFs, git, host, lifecycle: lc, triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH }),
      });
      lc = new LifecycleService(
        {
          fs: memFs, git, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move,
          beforeManualMutationCommit: (p) => sched.beforeManualMutationCommit(p),
          confirmManualMutationCommit: (id) => sched.confirmManualMutationCommit(id),
          rollbackManualMutationCommit: (id) => sched.rollbackManualMutationCommit(id),
          onManualMutationCommitted: (ev) => sched.onManualMutationCommitted(ev),
        },
        { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
      );

      const intentA = await sched.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
      memFs.addDir(DST1);

      let interceptObs = false;
      const origObserve = host.observe.bind(host);
      host.observe = async () => {
        const snap = await origObserve();
        if (interceptObs) {
          interceptObs = false;
          const res = await lc.cleanupEntries({ targetPaths: [DST1], mode: "hard_delete" });
          assert.equal(res.processed.length, 1);
        }
        return snap;
      };

      interceptObs = true;
      await assert.rejects(
        () => sched.schedule({ sourcePath: SRC1, targetName: "exp1-v2", expectedIntentId: intentA.id }),
        (e: unknown) => e instanceof TryCoreError && e.code === "ERR_CONCURRENT_HOST_CHANGE",
      );
      await sched.flushPersistence();
      assert.equal(sched.getSummary(SRC1), null, "R2-09: zero intents must remain in memory");
      assert.equal((await readStateFile(statePath)).intents.length, 0, "R2-09: zero intents must remain on disk");
      sched.close();
    }));
