/**
 * Post-Review Round 3 surgical closure suite (`F-01` .. `F-07`).
 */

import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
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
  dirnamePosix,
  normalizeNodeIdentity,
} from "../shared/try-core/index.ts";
import type { FilesystemPort } from "../shared/try-core/index.ts";
import { FakeGit, FakeHost, MemoryFs, makeProject, makeWorkspace } from "./fakes.ts";

const { default: contributeServer } = await import("../index.server.ts");
const { trySettings } = await import("../shared/settings.ts");

const TRIES = "/r/tries";
const CODE = "/r/code";
const TRASH = "/r/trash";
const SRC1 = `${TRIES}/2026-12-15-exp1`;
const DST1 = `${CODE}/exp1`;

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-r3-closure-"));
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

test("F-01(a) & (b): lock-entry witness catches codeRoot swap inside prepareGraduateTargetPath's final lexists AND manual source swap during archival", () =>
  withTempDir(async (dir) => {
    // (a) Swap codeRoot to same-device different-inode directory inside prepareGraduateTargetPath's final lexists hook!
    const fxA = await createRealDiskFixture(join(dir, "f01-a"));
    const dstExpected = join(fxA.codeRoot, "exp1");
    let lexistsTargetCalls = 0;
    const origLexists = fxA.adapter.lexists.bind(fxA.adapter);
    fxA.adapter.lexists = async (p: string) => {
      const exists = await origLexists(p);
      if (p === dstExpected) {
        lexistsTargetCalls += 1;
        // Second lexists(dstExpected) is prepareGraduateTargetPath's final lexists!
        if (lexistsTargetCalls === 2) {
          await rename(fxA.codeRoot, `${fxA.codeRoot}.orig`);
          await mkdir(fxA.codeRoot, { recursive: true });
        }
      }
      return exists;
    };
    const lcA = new LifecycleService(
      { fs: fxA.adapter, git: fxA.adapter, host: new FakeHost() },
      { triesRoot: fxA.triesRoot, codeRoot: fxA.codeRoot, extraCodeRoots: [], trashRoot: fxA.trashRoot, autoGitInit: false },
    );
    await assert.rejects(
      () => lcA.graduate({ sourcePath: fxA.srcDir, targetName: "exp1" }),
      (e: unknown) => e instanceof TryCoreError && e.code === "ERR_SOURCE_REPLACED",
    );
    assert.equal((await lstat(join(fxA.srcDir, "keep.txt"))).isFile(), true);
    assert.equal((await fxA.adapter.listEntries(fxA.codeRoot)).length, 0, "F-01(a): 0 moves into swapped codeRoot");

    // (b) Swap manual graduate's source directory during archival -> ERR_SOURCE_REPLACED, replacement NOT moved!
    const fxB = await createRealDiskFixture(join(dir, "f01-b"));
    const hostB = new FakeHost();
    hostB.projects.push(makeProject("p-1", fxB.srcDir));
    hostB.workspaces.push(makeWorkspace({ workspaceId: "ws-1", projectId: "p-1", cwd: fxB.srcDir }));
    hostB.onArchiveHook = async () => {
      await rename(fxB.srcDir, `${fxB.srcDir}.orig`);
      await mkdir(fxB.srcDir, { recursive: true });
      await writeFile(join(fxB.srcDir, "stranger.txt"), "do not move", "utf8");
    };
    const lcB = new LifecycleService(
      { fs: fxB.adapter, git: fxB.adapter, host: hostB },
      { triesRoot: fxB.triesRoot, codeRoot: fxB.codeRoot, extraCodeRoots: [], trashRoot: fxB.trashRoot, autoGitInit: false },
    );
    await assert.rejects(
      () => lcB.graduate({ sourcePath: fxB.srcDir, targetName: "exp1" }),
      (e: unknown) => e instanceof TryCoreError && e.code === "ERR_SOURCE_REPLACED",
    );
    assert.equal((await lstat(join(fxB.srcDir, "stranger.txt"))).isFile(), true, "F-01(b): replacement dir untouched");
    assert.equal((await fxB.adapter.listEntries(fxB.codeRoot)).length, 0, "F-01(b): 0 moves into codeRoot");
  }));

test("F-01(c) (B3-02): failed precheckSync in renameEntry rolls back suppression without invoking reconcileManualMutationFailure or wiping unrelated scheduled intent", () =>
  withTempDir(async (dir) => {
    const fx = await createRealDiskFixture(dir);
    const otherCodeDir = join(fx.codeRoot, "other");
    await mkdir(otherCodeDir, { recursive: true });
    const locks = new AsyncLockRegistry(), stow = new AsyncLockRegistry(), move = new AsyncLockRegistry();
    const statePath = join(dir, "f01c-state.json");
    const host = new FakeHost();
    let lc!: LifecycleService;
    const sched = new DeferredGraduateScheduler({
      fs: fx.adapter, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move, statePath, pollIntervalMs: 60_000,
      getRuntime: async () => ({
        fs: fx.adapter, git: fx.adapter, host, lifecycle: lc, triesRoot: fx.triesRoot, codeRoot: fx.codeRoot, trashRoot: fx.trashRoot,
      }),
    });
    lc = new LifecycleService(
      {
        fs: fx.adapter, git: fx.adapter, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move,
        beforeManualMutationCommit: async (p) => {
          const id = await sched.beforeManualMutationCommit(p);
          // Replace code/other's inode right inside beforeManualMutationCommit!
          await rename(otherCodeDir, `${otherCodeDir}.orig`);
          await mkdir(otherCodeDir, { recursive: true });
          return id;
        },
        confirmManualMutationCommit: (id, ev) => sched.confirmManualMutationCommit(id, ev),
        rollbackManualMutationCommit: (id) => sched.rollbackManualMutationCommit(id),
        onManualMutationCommitted: (ev) => sched.onManualMutationCommitted(ev),
      },
      { triesRoot: fx.triesRoot, codeRoot: fx.codeRoot, extraCodeRoots: [], trashRoot: fx.trashRoot, autoGitInit: false },
    );

    const scheduled = await sched.schedule({ sourcePath: fx.srcDir, targetName: "exp1", expectedIntentId: null });
    assert.equal(sched.getSummary(fx.srcDir)?.status, "armed");

    await assert.rejects(
      () => lc.renameEntry({ targetPath: otherCodeDir, newBasename: "exp1" }),
      (e: unknown) => e instanceof TryCoreError && e.code === "ERR_SOURCE_REPLACED",
    );
    await sched.flushPersistence();
    assert.equal((await readSuppressionJournal(suppressionJournalPath(statePath))).length, 0, "F-01(c): suppression rolled back");
    assert.equal(sched.getSummary(fx.srcDir)?.id, scheduled.id, "F-01(c): unrelated scheduled intent must remain armed in memory");
    assert.equal(sched.getSummary(fx.srcDir)?.status, "armed");
    assert.equal((await readStateFile(statePath)).intents[0]?.id, scheduled.id, "F-01(c): scheduled intent preserved on disk");
    sched.close();
  }));

test("F-02: renameEntry re-verifies unchanged canonical paths and reservations after lock acquisition when extraCodeRoots symlink flips", async () => {
  const memFs = new MemoryFs();
  const d1Parent = "/r/dummy-parent";
  const d1Child = `${d1Parent}/shared-name`;
  const claimingChild = `${TRIES}/shared-name`;
  const dynRoot = "/r/dyn-extra-root";
  memFs.addDir(TRIES);
  memFs.addDir(CODE);
  memFs.addDir(TRASH);
  memFs.addDir(d1Child);
  memFs.addDir(claimingChild);
  memFs.addSymlink(dynRoot, d1Parent);

  const locks = new AsyncLockRegistry();
  const lc = new LifecycleService(
    { fs: memFs, git: new FakeGit(memFs), host: new FakeHost(), locks },
    { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [dynRoot], trashRoot: TRASH, autoGitInit: false },
  );

  // Hold D1's lock so renameEntry resolves located.location=d1Child before waiting on locks!
  const releaseD1 = await locks.acquire([`path:${d1Child}`]);
  const renamePromise = lc.renameEntry({ targetPath: `${dynRoot}/shared-name`, newBasename: "renamed-out" });
  await new Promise((r) => setTimeout(r, 10));

  // Meanwhile claimingChild enters claiming with reservation, and dynRoot symlink flips from d1Parent -> TRIES!
  const releaseClaimResv = locks.reservations.tryReserve([claimingChild], "claim:shared-name");
  assert.ok(releaseClaimResv);
  memFs.nodes.delete(dynRoot);
  memFs.addSymlink(dynRoot, TRIES);
  releaseD1();

  try {
    await assert.rejects(
      () => renamePromise,
      (e: unknown) => e instanceof TryCoreError && (e.code === "ERR_SOURCE_REPLACED" || e.code === "ERR_CONCURRENT_HOST_CHANGE"),
    );
    assert.equal(memFs.lstatEntrySync(claimingChild)?.isDirectory, true, "F-02: claimingChild must remain untouched");
    assert.equal(memFs.lstatEntrySync(`${TRIES}/renamed-out`), null);
  } finally {
    releaseClaimResv();
  }
});

test("F-03: prepareCloneDir tracks ownedStagingIdentity so pre-existing or replaced stagingDir containing note.txt is NEVER deleted", async () => {
  // (a) Pre-existing stagingDir containing note.txt when mkdirExclusive returns false / throws -> note.txt preserved!
  const fsPre = new MemoryFs() as MemoryFs & { mkdirExclusive?: FilesystemPort["mkdirExclusive"] };
  fsPre.addDir(TRIES);
  fsPre.addDir(CODE);
  let forcedCandidate = "";
  const origLexists = fsPre.lexists.bind(fsPre);
  fsPre.lexists = async (p: string) => {
    if (p.includes(".paseo-try-clone-") && forcedCandidate === "") {
      forcedCandidate = p;
      return false; // Simulate TOCTOU: created right between lexists and mkdirExclusive!
    }
    return origLexists(p);
  };
  fsPre.mkdirExclusive = async (p: string) => {
    if (p === forcedCandidate) {
      fsPre.addDir(p);
      fsPre.addFile(`${p}/note.txt`);
      throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    }
    fsPre.addDir(p);
    return true;
  };
  const lcPre = new LifecycleService(
    { fs: fsPre, git: new FakeGit(fsPre), host: new FakeHost() },
    { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
  );
  await assert.rejects(() => lcPre.prepareCloneDir({ remoteUrl: "https://github.com/example/repo.git", slug: "exp1" }), /EEXIST/);
  assert.equal(fsPre.lstatEntrySync(`${forcedCandidate}/note.txt`)?.isFile, true, "F-03(a): pre-existing stagingDir note.txt preserved");

  // (b) stagingDir created, then replaced by a different directory containing note.txt before clone timeout -> preserved!
  const fsRep = new MemoryFs();
  fsRep.addDir(TRIES);
  fsRep.addDir(CODE);
  const gitRep = new FakeGit(fsRep);
  let stagePath = "";
  gitRep.cloneRepository = async ({ targetDir }) => {
    const boxDir = dirnamePosix(targetDir);
    stagePath = boxDir;
    fsRep.moveRaw(boxDir, `${TRIES}/moved-stage`);
    fsRep.addDir(boxDir); // Different inode!
    fsRep.addFile(`${boxDir}/note.txt`);
    throw new Error("clone timed out");
  };
  const lcRep = new LifecycleService(
    { fs: fsRep, git: gitRep, host: new FakeHost() },
    { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
  );
  await assert.rejects(() => lcRep.prepareCloneDir({ remoteUrl: "https://github.com/example/repo.git", slug: "exp1" }), /clone timed out/);
  assert.equal(fsRep.lstatEntrySync(`${stagePath}/note.txt`)?.isFile, true, "F-03(b): replaced stagingDir note.txt preserved");

  // (c) Two-layer stagingBox sentinel: deleting stagingBox and recreating it with the EXACT SAME inode + note.txt during clone timeout preserves note.txt!
  const fsIno = new MemoryFs();
  fsIno.addDir(TRIES);
  fsIno.addDir(CODE);
  const gitIno = new FakeGit(fsIno);
  let stagingBoxObserved = "";
  gitIno.cloneRepository = async ({ targetDir }) => {
    const boxPath = dirnamePosix(targetDir);
    stagingBoxObserved = boxPath;
    const origBoxInfo = fsIno.lstatEntrySync(boxPath)!;
    await fsIno.removeRecursive(boxPath);
    fsIno.addDir(boxPath, { dev: origBoxInfo.deviceId ?? 1, ino: origBoxInfo.ino! });
    fsIno.addFile(`${boxPath}/note.txt`);
    assert.equal(fsIno.lstatEntrySync(boxPath)?.ino, origBoxInfo.ino, "simulated exact OS inode reuse on stagingBox");
    throw new Error("clone timed out after stagingBox inode reuse");
  };
  const lcIno = new LifecycleService(
    { fs: fsIno, git: gitIno, host: new FakeHost() },
    { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
  );
  await assert.rejects(
    () => lcIno.prepareCloneDir({ remoteUrl: "https://github.com/example/repo.git", slug: "exp1" }),
    /clone timed out after stagingBox inode reuse/,
  );
  assert.equal(
    fsIno.lstatEntrySync(`${stagingBoxObserved}/note.txt`)?.isFile,
    true,
    "F-03(c): missing secret sentinelDir must prevent removeRecursive even under exact stagingBox inode reuse",
  );
});

test("F-04: per-alias old-target occupancy check aborts mid-loop unlink AND suppression journal persists only post-move actualVerifiedAliases across restart", () =>
  withTempDir(async (dir) => {
    const fx = await createRealDiskFixture(dir);
    const dst1 = join(fx.codeRoot, "exp1");
    const dst2 = join(fx.codeRoot, "exp2");
    const otherDir = join(fx.codeRoot, "other");
    await mkdir(otherDir, { recursive: true });
    const statePath = join(dir, "f04-state.json");
    const locks = new AsyncLockRegistry(), stow = new AsyncLockRegistry(), move = new AsyncLockRegistry();
    const host = new FakeHost();
    let failStatePersist = false;
    const sched = new DeferredGraduateScheduler({
      fs: fx.adapter, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move, statePath, pollIntervalMs: 60_000,
      writeState: async (p, data) => {
        if (failStatePersist) throw Object.assign(new Error("EIO"), { code: "EIO" });
        await writeStateFileAtomic(p, data);
      },
    });
    await sched.reconcileOnStartup();
    const lc = new LifecycleService(
      {
        fs: fx.adapter, git: fx.adapter, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move,
        beforeManualMutationCommit: (p) => sched.beforeManualMutationCommit(p),
        confirmManualMutationCommit: (id, ev) => sched.confirmManualMutationCommit(id, ev),
        rollbackManualMutationCommit: (id) => sched.rollbackManualMutationCommit(id),
        onGraduatedAlias: (ev) => sched.recordGraduatedAlias(ev),
        onManualMutationCommitted: (ev) => sched.onManualMutationCommitted(ev),
      },
      {
        triesRoot: fx.triesRoot, codeRoot: fx.codeRoot, extraCodeRoots: [], trashRoot: fx.trashRoot,
        autoGitInit: false, leaveSymlinkOnGraduate: true,
      },
    );
    await lc.graduate({ sourcePath: fx.srcDir, targetName: "exp1" });
    await sched.flushPersistence();

    // Re-create dst1 -> otherDir MID-VERIFICATION (inside readlink of fx.srcDir, AFTER initial oldTargetStat was null!)
    // AND fail state.json write so restart replays suppression.json!
    let injectedMidLoop = false;
    const origReadlink = fx.adapter.readlink.bind(fx.adapter);
    fx.adapter.readlink = async (p: string) => {
      const target = await origReadlink(p);
      if (!injectedMidLoop && p === fx.srcDir && (await fx.adapter.lexists(dst2))) {
        injectedMidLoop = true;
        await symlink(otherDir, dst1);
      }
      return target;
    };
    failStatePersist = true;
    await lc.renameEntry({ targetPath: dst1, newBasename: "exp2" });
    await sched.flushPersistence();
    assert.equal(injectedMidLoop, true);
    assert.equal((await lstat(fx.srcDir)).isSymbolicLink(), true, "F-04(a): mid-verification occupancy must abort unlink");
    assert.equal(await readlink(fx.srcDir), dst1);
    const journal = await readSuppressionJournal(suppressionJournalPath(statePath));
    const renameRec = journal.find((r) => r.event.kind === "rename");
    assert.ok(renameRec, "expected committed rename suppression record");
    assert.deepEqual(renameRec.event.verifiedAliases, [], "F-04(b): journal must NOT contain unverified aliases");
    assert.equal(renameRec.event.oldTargetOccupied, true);
    sched.close();

    // Restart: replaying suppression.json must preserve SRC1 alias!
    const sched2 = new DeferredGraduateScheduler({
      fs: fx.adapter, host, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), fsMoveFenceLocks: move,
      statePath, pollIntervalMs: 60_000,
    });
    await sched2.reconcileOnStartup();
    assert.equal((await lstat(fx.srcDir)).isSymbolicLink(), true);
    assert.equal(await sched2.resolveGraduatedTarget(fx.srcDir), dst1, "F-04(b): restart preserves SRC1 alias resolution");
    sched2.close();
  }));

test("F-05: cold-start first agent.open.before injects graduated env vars on 0.20.2 & 0.15.2 even while concurrent startup reconciliation waits on path locks", () =>
  withTempDir(async (dir) => {
    for (const hostVersion of ["0.20.2", "0.15.2"] as const) {
      const sub = join(dir, `v-${hostVersion}`);
      const fx = await createRealDiskFixture(sub);
      const otherSrc = join(fx.triesRoot, "2026-12-15-locked");
      const dst1 = join(fx.codeRoot, "exp1");
      await mkdir(otherSrc, { recursive: true });
      await rename(fx.srcDir, dst1);
      await symlink(dst1, fx.srcDir);
      const otherInfo = await fx.adapter.lstatEntry(otherSrc);
      const statePath = join(sub, "plugins", "paseo-try", "deferred-graduates.json");
      await writeStateFileAtomic(statePath, {
        version: 1,
        mutationSeq: 2,
        intents: [{
          id: "locked-intent",
          sourcePath: otherSrc,
          targetName: "locked",
          targetPath: join(fx.codeRoot, "locked"),
          expectedIno: otherInfo!.ino!,
          expectedDeviceId: otherInfo!.deviceId!,
          status: "armed",
          createdAtMs: 1_000,
          updatedAtMs: 1_000,
          quietSinceMs: null,
          pauseReason: null,
          pauseCode: null,
          blockingReasons: [],
        }],
        pendingRecoveryOpens: [],
        graduatedAliases: [{ sourcePath: fx.srcDir, targetPath: dst1, graduatedAtMs: 1_000, mutationSeq: 2 }],
      });

      const hooks = new Map<string, (ev: unknown, ctx: unknown) => Promise<unknown>>();
      const values = trySettings.schema.parse({
        triesRoot: fx.triesRoot, codeRoot: fx.codeRoot, trashRoot: fx.trashRoot, extraCodeRoots: [], autoGitInit: false,
      });
      const api = {
        projects: { list: async () => ({ projects: [] }) },
        workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
        terminals: { list: async () => ({ entries: [] }) },
        hosts: { list: async () => ({ self: { serverId: "srv-f05" } }) },
        config: { get: async () => ({ config: {} }) },
        providers: { snapshot: async () => ({ entries: [] }) },
      };
      const closeServer = contributeServer(
        {
          registerSettings: (def) => ({ read: async () => ({ status: "ready", values: def.schema.parse(values) }) }),
          addHook: (name, fn) => {
            if (hostVersion === "0.15.2" && (name === "command.run.before" || name === "terminal.create.before")) {
              throw new Error(`Unknown lifecycle hook: ${name}`);
            }
            hooks.set(name, fn as (ev: unknown, ctx: unknown) => Promise<unknown>);
            return () => {};
          },
          handle: () => {},
        },
        { home: sub, paseoHome: sub, intervalMs: 0 },
      );

      // 1. Cold-start very first agent.open.before via real contributeServer on 0.20.2 & 0.15.2!
      const ctx = { paseo: api, signal: AbortSignal.timeout(5_000) };
      const patched = (await hooks.get("agent.open.before")!(
        { request: { agentId: "ag-cold", cwd: fx.srcDir, purpose: "interactive", env: { KEEP: "1" } } },
        ctx,
      )) as { env?: Record<string, string>; appendSystemPrompt?: readonly string[] } | undefined;

      assert.equal(patched?.env?.PASEO_TRY_CANONICAL_CWD, dst1, `F-05 (${hostVersion}): cold-start first open must inject CANONICAL_CWD`);
      assert.equal(patched?.env?.PASEO_TRY_GRADUATED_FROM, fx.srcDir);
      if (hostVersion === "0.20.2") {
        assert.equal((patched?.appendSystemPrompt ?? []).length > 0, true, "F-05 (0.20.2): cold-start first open must inject appendSystemPrompt");
      } else {
        assert.equal(patched?.appendSystemPrompt, undefined, "F-05 (0.15.2): 0.15.2 omits appendSystemPrompt");
      }
      closeServer();

      // 2. Concurrent slow startup reconciliation holding path:otherSrc + cold-start onAgentOpenBefore -> zero deadlock & injects env!
      const locks2 = new AsyncLockRegistry(), stow2 = new AsyncLockRegistry(), move2 = new AsyncLockRegistry();
      const sched2 = new DeferredGraduateScheduler({
        fs: fx.adapter, host: new FakeHost(), locks: locks2, stowFenceLocks: stow2, fsMoveFenceLocks: move2, statePath, pollIntervalMs: 0,
      });
      const releaseOther = await locks2.acquire([`path:${otherSrc}`]);
      const bgReconcile = sched2.reconcileOnStartup();
      await new Promise((r) => setTimeout(r, 15));
      await sched2.ensureAliasesLoaded();
      const patched2 = await sched2.onAgentOpenBefore(
        { agentId: "ag-cold-2", cwd: fx.srcDir, purpose: "interactive", env: {} },
        { supportsV20: hostVersion === "0.20.2" },
      );
      assert.equal(patched2?.env?.PASEO_TRY_CANONICAL_CWD, dst1);
      assert.equal(patched2?.env?.PASEO_TRY_GRADUATED_FROM, fx.srcDir);
      releaseOther();
      await bgReconcile;
      sched2.close();
    }
  }));

test("F-05(b): preloadAliasesLockFree lifts pendingStateSeqLift suppressions read-only so cold-start first agent.open.before never injects unlinked stale aliases", () =>
  withTempDir(async (dir) => {
    const fx = await createRealDiskFixture(dir);
    const otherSrc = join(fx.triesRoot, "2026-12-15-locked-b");
    const dst1 = join(fx.codeRoot, "exp1");
    await mkdir(otherSrc, { recursive: true });
    await rename(fx.srcDir, dst1);
    await symlink(dst1, fx.srcDir);
    const otherInfo = await fx.adapter.lstatEntry(otherSrc);
    const statePath = join(dir, "f05b-state.json");
    await writeStateFileAtomic(statePath, {
      version: 1,
      mutationSeq: 2,
      intents: [{
        id: "locked-b",
        sourcePath: otherSrc,
        targetName: "locked-b",
        targetPath: join(fx.codeRoot, "locked-b"),
        expectedIno: otherInfo!.ino!,
        expectedDeviceId: otherInfo!.deviceId!,
        status: "armed",
        createdAtMs: 1_000,
        updatedAtMs: 1_000,
        quietSinceMs: null,
        pauseReason: null,
        pauseCode: null,
        blockingReasons: [],
      }],
      pendingRecoveryOpens: [],
      graduatedAliases: [{ sourcePath: fx.srcDir, targetPath: dst1, graduatedAtMs: 1_000, mutationSeq: 2 }],
    });

    // Boot 1: state.json read fails with EIO while unlink_alias runs -> writes pendingStateSeqLift=true (mutationSeq=1 < 2)!
    const core1 = new SchedulerStateCore({
      fs: fx.adapter, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), statePath,
      readState: async () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); },
    });
    await assert.rejects(() => core1.runStartupReconciliation(fx.adapter), /EIO/);
    const lc1 = new LifecycleService(
      {
        fs: fx.adapter, git: fx.adapter, host: new FakeHost(),
        beforeManualMutationCommit: (p) => core1.beforeManualMutationCommit(p),
        confirmManualMutationCommit: (id, ev) => core1.confirmManualMutationCommit(id, ev),
        rollbackManualMutationCommit: (id) => core1.rollbackManualMutationCommit(id),
      },
      { triesRoot: fx.triesRoot, codeRoot: fx.codeRoot, extraCodeRoots: [], trashRoot: fx.trashRoot, autoGitInit: false },
    );
    const unlinkRes = await lc1.cleanupEntries({ targetPaths: [fx.srcDir], mode: "unlink_alias" });
    assert.equal(unlinkRes.processed[0]?.outcome, "unlinked");
    // Even if user manually recreates a symlink fx.srcDir -> dst1 on disk, the old graduatedAlias (seq=2) WAS unlinked!
    await symlink(dst1, fx.srcDir);

    // Boot 2: Phase 2 startup reconciliation is held on path:otherSrc while cold-start first agent.open.before fires!
    const locks2 = new AsyncLockRegistry(), stow2 = new AsyncLockRegistry(), move2 = new AsyncLockRegistry();
    const sched2 = new DeferredGraduateScheduler({
      fs: fx.adapter, host: new FakeHost(), locks: locks2, stowFenceLocks: stow2, fsMoveFenceLocks: move2, statePath, pollIntervalMs: 0,
    });
    const releaseOther = await locks2.acquire([`path:${otherSrc}`]);
    const bgReconcile = sched2.reconcileOnStartup();
    await new Promise((r) => setTimeout(r, 15));

    await sched2.ensureAliasesLoaded();
    const patchedCold = await sched2.onAgentOpenBefore(
      { agentId: "ag-unlinked", cwd: fx.srcDir, purpose: "interactive", env: { KEEP: "1" } },
      { supportsV20: true },
    );
    assert.equal(patchedCold, undefined, "F-05(b): cold-start first open must NOT inject stale unlinked alias before Phase 2 finishes");

    // And when Phase 2 completes, reconcileLoadedMutationSeqAndScope still lifts and persists cleanly!
    releaseOther();
    await bgReconcile;
    assert.equal(await sched2.resolveGraduatedTarget(fx.srcDir), null);
    sched2.close();
  }));

test("F-06 & F-07: ERR_MANUAL_CLEANUP_INCOMPLETE survives multiple restarts after journal prune with DST present, and schedule() rejects cleanup inside writeState", () =>
  withTempDir(async (dir) => {
    // 1. F-06: Partial hard_delete & trash + DST present -> restart #1 (prunes journal) -> restart #2 -> still ERR_MANUAL_CLEANUP_INCOMPLETE!
    for (const mode of ["hard_delete", "trash"] as const) {
      const memFs = new MemoryFs();
      memFs.addDir(TRIES); memFs.addDir(CODE); memFs.addDir(TRASH); memFs.addDir(SRC1);
      const statePath = join(dir, `f06-${mode}.json`);
      const locks = new AsyncLockRegistry(), stow = new AsyncLockRegistry(), move = new AsyncLockRegistry();
      const git = new FakeGit(memFs), host = new FakeHost();
      let lc!: LifecycleService;
      const s0 = new DeferredGraduateScheduler({
        fs: memFs, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move, statePath, pollIntervalMs: 60_000,
        getRuntime: async () => ({ fs: memFs, git, host, lifecycle: lc, triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH }),
      });
      lc = new LifecycleService({ fs: memFs, git, host, locks, stowFenceLocks: stow, fsMoveFenceLocks: move }, { triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH });
      await s0.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
      await s0.beforeManualMutationCommit({
        event: { kind: mode, sourcePath: SRC1 },
        preSourceIdentity: normalizeNodeIdentity(memFs.lstatEntrySync(SRC1)!),
        preSourceIsSymlink: false,
        committedOnDisk: true,
      });
      memFs.addDir(DST1);
      s0.close();

      // Restart #1: persists ERR_MANUAL_CLEANUP_INCOMPLETE & prunes suppression.json!
      const s1 = new DeferredGraduateScheduler({
        fs: memFs, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), statePath, pollIntervalMs: 60_000,
      });
      await s1.reconcileOnStartup();
      assert.equal(s1.getSummary(SRC1)?.pauseCode, "ERR_MANUAL_CLEANUP_INCOMPLETE");
      assert.equal((await readSuppressionJournal(suppressionJournalPath(statePath))).length, 0);
      s1.close();

      // Restart #2 (suppression.json empty, DST1 still exists!): pauseCode MUST stay ERR_MANUAL_CLEANUP_INCOMPLETE!
      const s2 = new DeferredGraduateScheduler({
        fs: memFs, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(), statePath, pollIntervalMs: 60_000,
      });
      await s2.reconcileOnStartup();
      assert.equal(s2.getSummary(SRC1)?.pauseCode, "ERR_MANUAL_CLEANUP_INCOMPLETE", `F-06 (${mode}): restart #2 must NOT overwrite with ERR_TARGET_EXISTS`);
      s2.close();
    }

    // 2. F-07: Manual cleanup of old target DST1 inside writeState of replacement schedule() rejects with ERR_CONCURRENT_HOST_CHANGE!
    const fs7 = new MemoryFs();
    fs7.addDir(TRIES); fs7.addDir(CODE); fs7.addDir(TRASH); fs7.addDir(SRC1);
    const state7 = join(dir, "f07.json");
    const locks7 = new AsyncLockRegistry(), stow7 = new AsyncLockRegistry(), move7 = new AsyncLockRegistry();
    const git7 = new FakeGit(fs7), host7 = new FakeHost();
    let lc7!: LifecycleService;
    let triggerCleanupInWrite = false;
    const events7: string[] = [];
    const sched7 = new DeferredGraduateScheduler({
      fs: fs7, host: host7, locks: locks7, stowFenceLocks: stow7, fsMoveFenceLocks: move7, statePath: state7, pollIntervalMs: 60_000,
      onEvent: (ev) => events7.push(ev),
      getRuntime: async () => ({ fs: fs7, git: git7, host: host7, lifecycle: lc7, triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH }),
      writeState: async (p, data) => {
        if (triggerCleanupInWrite && data.intents[0]?.targetName === "exp1-v2") {
          triggerCleanupInWrite = false;
          const cleanRes = await lc7.cleanupEntries({ targetPaths: [DST1], mode: "hard_delete" });
          assert.equal(cleanRes.processed.length, 1);
        }
        await writeStateFileAtomic(p, data);
      },
    });
    lc7 = new LifecycleService(
      {
        fs: fs7, git: git7, host: host7, locks: locks7, stowFenceLocks: stow7, fsMoveFenceLocks: move7,
        beforeManualMutationCommit: (p) => sched7.beforeManualMutationCommit(p),
        confirmManualMutationCommit: (id, ev) => sched7.confirmManualMutationCommit(id, ev),
        rollbackManualMutationCommit: (id) => sched7.rollbackManualMutationCommit(id),
        onManualMutationCommitted: (ev) => sched7.onManualMutationCommitted(ev),
      },
      { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false },
    );

    const intentA = await sched7.schedule({ sourcePath: SRC1, targetName: "exp1", expectedIntentId: null });
    fs7.addDir(DST1);
    events7.length = 0;
    triggerCleanupInWrite = true;
    await assert.rejects(
      () => sched7.schedule({ sourcePath: SRC1, targetName: "exp1-v2", expectedIntentId: intentA.id }),
      (e: unknown) => e instanceof TryCoreError && e.code === "ERR_CONCURRENT_HOST_CHANGE",
    );
    await sched7.flushPersistence();
    assert.equal(events7.includes("scheduled"), false, "F-07: invalidated replacement must NOT emit scheduled");
    assert.equal(sched7.getSummary(SRC1), null, "F-07: memory must be null");
    assert.equal((await readStateFile(state7)).intents.length, 0, "F-07: disk intents must be []");
    sched7.close();
  }));
