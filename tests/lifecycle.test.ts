import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AutoStowService } from "../shared/try-core/auto-stow.ts";
import { CatalogService, findCatalogItemByPath } from "../shared/try-core/catalog-service.ts";
import { AsyncLockRegistry, STOW_FENCE_KEY, isTryCoreError } from "../shared/try-core/guards.ts";
import type { TryErrorCode } from "../shared/try-core/guards.ts";
import { parseOmniIntent } from "../shared/try-core/intent-parser.ts";
import { LifecycleService } from "../shared/try-core/lifecycle-service.ts";
import { FakeGit, FakeHost, MemoryFs, layout, makeAgent, makeProject, makeWorkspace } from "./fakes.ts";

const TRIES = "/w/tries";
const CODE = "/w/code";
const EXTRA = "/w/extra";
const TRASH = "/w/trash";
const NOW = new Date(2026, 11, 8, 12, 0, 0).getTime();

function setup(
  options: { autoGitInit?: boolean; leaveSymlinkOnGraduate?: boolean; stowFenceLocks?: AsyncLockRegistry; triesRoot?: string } = {},
) {
  const fs = new MemoryFs();
  fs.addDir(TRIES);
  fs.addDir(CODE);
  const git = new FakeGit(fs);
  const host = new FakeHost();
  const events: string[] = [];
  fs.events = events;
  git.events = events;
  host.events = events;
  const svc = new LifecycleService(
    { fs, git, host, now: () => NOW, ...(options.stowFenceLocks ? { stowFenceLocks: options.stowFenceLocks } : {}) },
    {
      triesRoot: options.triesRoot ?? TRIES,
      codeRoot: CODE,
      extraCodeRoots: [EXTRA],
      trashRoot: TRASH,
      ...(options.autoGitInit !== undefined ? { autoGitInit: options.autoGitInit } : {}),
      ...(options.leaveSymlinkOnGraduate !== undefined ? { leaveSymlinkOnGraduate: options.leaveSymlinkOnGraduate } : {}),
    },
  );
  return { fs, git, host, svc, events };
}

async function expectCode(promise: Promise<unknown>, code: TryErrorCode): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(isTryCoreError(error), `expected TryCoreError, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
}

function hostMutations(host: FakeHost): string[] {
  return host.calls.filter((c) => c.startsWith("archive") || c.startsWith("unregister") || c.startsWith("open"));
}

describe("catalog: multi-root scan, quarantine, folding and alias union", () => {
  it("isolates broken/looping symlinks, folds graduated links and unions alias activity", async () => {
    const { fs, host } = setup();
    fs.addDir(`${TRIES}/2026-12-01-alpha`, { mtimeMs: 100 });
    fs.addSymlink(`${TRIES}/broken`, "/nowhere/at/all");
    fs.addSymlink(`${TRIES}/loop-a`, `${TRIES}/loop-b`);
    fs.addSymlink(`${TRIES}/loop-b`, `${TRIES}/loop-a`);
    fs.addDir(`${CODE}/foo`, { mtimeMs: 200 });
    fs.addFile(`${CODE}/foo/src.ts`, { mtimeMs: 5_000 });
    fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
    fs.addFile(`${TRIES}/notes.txt`);
    fs.addDir(`${TRIES}/.hidden`);
    fs.addDir(`${EXTRA}/bar`, { mtimeMs: 50 });
    host.workspaces = [
      makeWorkspace({ workspaceId: "ws-legacy", cwd: `${TRIES}/2026-11-01-foo`, projectId: "p-legacy", activityAtMs: 9_000 }),
    ];
    host.agents = [makeAgent({ agentId: "a1", cwd: `${TRIES}/2026-11-01-foo`, status: "running", activityAtMs: 12_000 })];

    const catalog = new CatalogService({ fs, host }, { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [EXTRA] });
    const snapshot = await catalog.scan();

    assert.deepEqual(snapshot.quarantined.map((q) => q.name).sort(), ["broken", "loop-a", "loop-b"]);
    assert.ok(snapshot.quarantined.every((q) => q.brokenSymlink && q.realPath === null));
    const names = snapshot.items.map((i) => i.basename).sort();
    assert.deepEqual(names, ["2026-12-01-alpha", "bar", "foo"]);

    const foo = snapshot.items.find((i) => i.basename === "foo");
    assert.ok(foo !== undefined);
    assert.equal(foo.tier, "code");
    assert.equal(foo.realPath, `${CODE}/foo`);
    assert.equal(foo.graduatedFromTryName, "2026-11-01-foo");
    assert.equal(foo.entryPath, `${TRIES}/2026-11-01-foo`);
    assert.ok(foo.aliasPaths.includes(`${TRIES}/2026-11-01-foo`));
    assert.ok(foo.aliasPaths.includes(`${CODE}/foo`));
    assert.equal(foo.aggregateState, "running", "agent on the legacy alias path is unioned");
    assert.deepEqual(foo.projectIds, ["p-legacy"]);
    assert.equal(foo.diskActivityMs, 5_000, "C6 shallow child mtime counts");
    assert.equal(foo.effectiveActivityMs, 12_000, "host agent activity counts");
    assert.equal(findCatalogItemByPath(snapshot.items, `${TRIES}/2026-11-01-foo`)?.id, foo.id);

    const bar = snapshot.items.find((i) => i.basename === "bar");
    assert.equal(bar?.tier, "code");
    const alpha = snapshot.items.find((i) => i.basename === "2026-12-01-alpha");
    assert.equal(alpha?.tier, "try");
    assert.equal(alpha?.datePrefix, "2026-12-01");
    assert.equal(alpha?.displayName, "alpha");
    assert.equal(alpha?.aggregateState, "unregistered");
  });

  it("handles nested roots (triesRoot inside codeRoot) without mis-tiering", async () => {
    const fs = new MemoryFs();
    fs.addDir("/n/src/tries/2026-12-01-a");
    fs.addDir("/n/src/proj");
    const catalog = new CatalogService({ fs, host: new FakeHost() }, { triesRoot: "/n/src/tries", codeRoot: "/n/src" });
    const snapshot = await catalog.scan();
    const tiers = Object.fromEntries(snapshot.items.map((i) => [i.basename, i.tier]));
    assert.deepEqual(tiers, { "2026-12-01-a": "try", proj: "code" });
  });

  it("keeps scanning when one root fails and when the host is unreachable", async () => {
    const { fs, host } = setup();
    fs.addDir(`${TRIES}/2026-12-01-alpha`);
    fs.listFailures.add(CODE);
    host.failObserve = true;
    const catalog = new CatalogService({ fs, host }, { triesRoot: TRIES, codeRoot: CODE });
    const snapshot = await catalog.scan();
    assert.equal(snapshot.items.length, 1);
    assert.equal(snapshot.rootErrors.length, 1);
    assert.equal(snapshot.rootErrors[0]?.rootPath, CODE);
    assert.equal(snapshot.observationComplete, false);
  });
});

describe("lifecycle: open / create / clone / worktree", () => {
  it("opens existing entries through the canonical realPath and touches it", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(`${CODE}/foo`);
    fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
    const result = await svc.openExisting({ path: `${TRIES}/2026-11-01-foo` });
    assert.equal(result.cwd, `${CODE}/foo`);
    assert.equal(result.createdNew, false);
    assert.deepEqual(hostMutations(host), [`open ${CODE}/foo`]);
    assert.ok(fs.log.includes(`touch ${CODE}/foo`));
  });

  it("rejects broken symlinks, sandbox escapes and roots themselves", async () => {
    const { fs, svc, host } = setup();
    fs.addSymlink(`${TRIES}/broken`, "/nowhere");
    fs.addDir("/etc/secret");
    fs.addSymlink(`${TRIES}/escape`, "/etc/secret");
    await expectCode(svc.openExisting({ path: `${TRIES}/broken` }), "ERR_BROKEN_SYMLINK");
    await expectCode(svc.openExisting({ path: `${TRIES}/escape` }), "ERR_PATH_OUTSIDE_SANDBOX");
    await expectCode(svc.openExisting({ path: "/etc/secret" }), "ERR_PATH_OUTSIDE_SANDBOX");
    await expectCode(svc.openExisting({ path: TRIES }), "ERR_PATH_OUTSIDE_SANDBOX");
    await expectCode(svc.openExisting({ path: `${TRIES}/../code` }), "ERR_PATH_OUTSIDE_SANDBOX");
    await expectCode(svc.openExisting({ path: `${TRIES}/missing` }), "ERR_NOT_FOUND");
    assert.deepEqual(hostMutations(host), []);
  });

  it("creates dated tries with git init and collision increments (lexists sees dangling links)", async () => {
    const { fs, git, svc } = setup();
    const first = await svc.createNewTry({ query: "kv cache" });
    assert.equal(first.cwd, `${TRIES}/2026-12-08-kv-cache`);
    assert.equal(first.createdNew, true);
    assert.ok(git.calls.includes(`init ${TRIES}/2026-12-08-kv-cache`));
    const second = await svc.createNewTry({ query: "kv cache" });
    assert.equal(second.cwd, `${TRIES}/2026-12-08-kv-cache-2`);

    fs.addSymlink(`${TRIES}/2026-12-08-demo1`, "/nowhere");
    const demo = await svc.createNewTry({ query: "demo1", spawnAgent: { providerModel: "claude/opus" } });
    assert.equal(demo.cwd, `${TRIES}/2026-12-08-demo2`);
    assert.ok(demo.agentId !== null);
  });

  it("reports git init failures as warnings without losing the new directory", async () => {
    const { fs, git, svc } = setup();
    git.failInit = true;
    const result = await svc.createNewTry({ query: "x" });
    assert.match(result.warning ?? "", /git init failed/);
    assert.equal(await fs.lexists(result.cwd), true);
    const noGit = setup({ autoGitInit: false });
    await noGit.svc.createNewTry({ query: "y" });
    assert.equal(noGit.git.calls.filter((c) => c.startsWith("init")).length, 0);
  });

  it("clones repositories and checks out pull requests", async () => {
    const { git, svc } = setup();
    const clone = parseOmniIntent("gh:owner/repo");
    assert.equal(clone.kind, "clone_repo");
    if (clone.kind !== "clone_repo") return;
    const cloned = await svc.cloneRepo({ remoteUrl: clone.remoteUrl, slug: clone.slug });
    assert.equal(cloned.cwd, `${TRIES}/2026-12-08-owner-repo`);
    const pr = parseOmniIntent("https://github.com/owner/repo/pull/42");
    assert.equal(pr.kind, "checkout_pr");
    if (pr.kind !== "checkout_pr") return;
    const checkedOut = await svc.checkoutPr(pr);
    assert.equal(checkedOut.cwd, `${TRIES}/2026-12-08-repo-pr-42`);
    assert.ok(git.calls.some((c) => c.endsWith("pr=42")));
    await expectCode(svc.cloneRepo({ remoteUrl: "--upload-pack=evil", slug: "x" }), "ERR_INVALID_INPUT");
    await expectCode(svc.cloneRepo({ remoteUrl: "file:///etc", slug: "x" }), "ERR_INVALID_INPUT");
  });

  it("cuts worktrees from code repositories", async () => {
    const { fs, git, svc } = setup();
    fs.addDir(`${CODE}/paseo-fleet`);
    git.layouts.set(`${CODE}/paseo-fleet`, layout({ kind: "standalone_repo" }));
    const result = await svc.cutWorktree({ sourceRepoPath: `${CODE}/paseo-fleet`, topic: "fix-lease" });
    assert.equal(result.cwd, `${TRIES}/2026-12-08-paseo-fleet-fix-lease`);
    assert.ok(
      git.calls.includes(
        `worktree-add ${CODE}/paseo-fleet ${TRIES}/2026-12-08-paseo-fleet-fix-lease try/2026-12-08-fix-lease`,
      ),
    );
    const again = await svc.cutWorktree({ sourceRepoPath: `${CODE}/paseo-fleet`, topic: "fix-lease" });
    assert.equal(again.cwd, `${TRIES}/2026-12-08-paseo-fleet-fix-lease-2`);
    assert.ok(git.calls.some((c) => c.endsWith("try/2026-12-08-fix-lease-2")));
    fs.addDir(`${CODE}/plain`);
    await expectCode(svc.cutWorktree({ sourceRepoPath: `${CODE}/plain` }), "ERR_NOT_A_GIT_REPO");
  });
});

describe("lifecycle: graduate", () => {
  const SRC = `${TRIES}/2026-12-01-proj`;

  it("archives + unregisters before moving, leaves a symlink and reopens the new path", async () => {
    const { fs, host, svc, events } = setup();
    fs.addDir(SRC);
    fs.addFile(`${SRC}/main.py`);
    host.projects = [makeProject("p1", SRC)];
    host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: SRC, projectId: "p1" })];
    const result = await svc.graduate({ sourcePath: SRC, targetName: "proj" });
    assert.equal(result.newPath, `${CODE}/proj`);
    assert.equal(result.symlinkPath, SRC);
    assert.equal(result.symlinkWarning, null);
    assert.equal(result.movedVia, "rename");
    assert.ok(result.workspaceId !== null);
    assert.equal((await fs.lstatEntry(SRC))?.isSymlink, true);
    assert.equal(await fs.realpath(SRC), `${CODE}/proj`);
    assert.equal(await fs.exists(`${CODE}/proj/main.py`), true);
    const archiveAt = events.indexOf("host.archive ws1");
    const unregisterAt = events.indexOf("host.unregister p1");
    const renameAt = events.findIndex((e) => e.startsWith("fs.rename"));
    assert.ok(archiveAt !== -1 && unregisterAt !== -1 && renameAt > archiveAt && renameAt > unregisterAt);
    assert.ok(host.calls.includes(`open ${CODE}/proj`));
  });

  it("rejects a symlink source (leaf guard) with zero host mutations", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(`${CODE}/foo`);
    fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
    await expectCode(svc.graduate({ sourcePath: `${TRIES}/2026-11-01-foo`, targetName: "foo2" }), "ERR_SYMLINK_MUTATION_FORBIDDEN");
    assert.deepEqual(hostMutations(host), []);
  });

  it("rejects a dangling symlink occupying the target before unregistering anything", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(SRC);
    fs.addSymlink(`${CODE}/proj`, "/nowhere");
    host.projects = [makeProject("p1", SRC)];
    host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: SRC, projectId: "p1" })];
    await expectCode(svc.graduate({ sourcePath: SRC, targetName: "proj" }), "ERR_TARGET_EXISTS");
    assert.deepEqual(hostMutations(host), []);
    assert.equal((await fs.lstatEntry(SRC))?.isDirectory, true);
  });

  it("rejects cross-device moves in preflight before unregistering anything", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(SRC, { dev: 2 });
    host.projects = [makeProject("p1", SRC)];
    host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: SRC, projectId: "p1" })];
    await expectCode(svc.graduate({ sourcePath: SRC, targetName: "proj" }), "ERR_CROSS_DEVICE_UNSUPPORTED");
    assert.deepEqual(hostMutations(host), []);
    assert.ok(!fs.log.some((l) => l.startsWith("rename")));
  });

  it("rejects repositories owning linked worktrees and submodules", async () => {
    for (const kind of ["repo_with_linked_worktrees", "submodule_or_unsupported"] as const) {
      const { fs, git, host, svc } = setup();
      fs.addDir(SRC);
      host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: SRC })];
      git.layouts.set(SRC, layout({ kind, worktreeCount: 3 }));
      await expectCode(svc.graduate({ sourcePath: SRC, targetName: "proj" }), "ERR_UNSUPPORTED_GIT_LAYOUT");
      assert.deepEqual(hostMutations(host), []);
    }
  });

  it("moves linked worktrees via git worktree move (never rename/copy)", async () => {
    const { fs, git, svc } = setup();
    fs.addDir(SRC);
    fs.addFile(`${SRC}/.git`);
    git.layouts.set(SRC, layout({ kind: "linked_worktree", isWorktree: true, mainRepoRoot: `${CODE}/main-repo` }));
    const result = await svc.graduate({ sourcePath: SRC, targetName: "proj" });
    assert.equal(result.movedVia, "git_worktree_move");
    assert.ok(git.calls.includes(`worktree-move ${CODE}/main-repo ${SRC} ${CODE}/proj`));
    assert.ok(!fs.log.some((l) => l.startsWith("rename")));
    assert.equal(await fs.exists(`${CODE}/proj/.git`), true);
  });

  it("reports symlink failures as symlinkWarning without masking the new path", async () => {
    const { fs, svc } = setup();
    fs.addDir(SRC);
    fs.failSymlink = true;
    const result = await svc.graduate({ sourcePath: SRC, targetName: "proj" });
    assert.equal(result.newPath, `${CODE}/proj`);
    assert.equal(result.symlinkPath, null);
    assert.match(result.symlinkWarning ?? "", /EPERM/);
    assert.equal(await fs.exists(`${CODE}/proj`), true);
    const noLink = setup({ leaveSymlinkOnGraduate: false });
    noLink.fs.addDir(SRC);
    const r2 = await noLink.svc.graduate({ sourcePath: SRC, targetName: "proj" });
    assert.equal(r2.symlinkPath, null);
    assert.equal(r2.symlinkWarning, null);
    assert.equal(await noLink.fs.lexists(SRC), false);
  });
});

describe("lifecycle: graduate session & observation guards", () => {
  const SRC = `${TRIES}/2026-12-01-proj`;

  it("blocks active sessions on any alias path, idle attention agents and managed worktrees", async () => {
    {
      const { fs, host, svc } = setup();
      fs.addDir(SRC);
      fs.addSymlink(`${TRIES}/alias-link`, SRC);
      host.agents = [makeAgent({ agentId: "a1", cwd: `${TRIES}/alias-link`, status: "running" })];
      await expectCode(svc.graduate({ sourcePath: SRC, targetName: "proj" }), "ERR_ACTIVE_SESSION");
      assert.deepEqual(hostMutations(host), []);
    }
    {
      const { fs, host, svc } = setup();
      fs.addDir(SRC);
      host.agents = [makeAgent({ agentId: "a1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
      await expectCode(svc.graduate({ sourcePath: SRC, targetName: "proj" }), "ERR_ACTIVE_SESSION");
    }
    {
      const { fs, host, svc } = setup();
      fs.addDir(SRC);
      host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: SRC, isPaseoManagedWorktree: true })];
      await expectCode(svc.graduate({ sourcePath: SRC, targetName: "proj" }), "ERR_MANAGED_WORKTREE");
    }
    {
      const { fs, host, svc } = setup();
      fs.addDir(SRC);
      host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: SRC, activeTerminalCount: 1 })];
      await expectCode(svc.graduate({ sourcePath: SRC, targetName: "proj" }), "ERR_ACTIVE_SESSION");
    }
  });

  it("fails closed on incomplete or failed host observation", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(SRC);
    host.observationComplete = false;
    await expectCode(svc.graduate({ sourcePath: SRC, targetName: "proj" }), "ERR_OBSERVATION_INCOMPLETE");
    host.observationComplete = true;
    host.failObserve = true;
    await expectCode(svc.graduate({ sourcePath: SRC, targetName: "proj" }), "ERR_OBSERVATION_INCOMPLETE");
    assert.deepEqual(hostMutations(host), []);
  });

  it("validates source sandbox and target names", async () => {
    const { fs, svc } = setup();
    fs.addDir(`${CODE}/already`);
    await expectCode(svc.graduate({ sourcePath: `${CODE}/already`, targetName: "x" }), "ERR_PATH_OUTSIDE_SANDBOX");
    fs.addDir(SRC);
    await expectCode(svc.graduate({ sourcePath: SRC, targetName: "../escape" }), "ERR_INVALID_NAME");
    await expectCode(svc.graduate({ sourcePath: SRC, targetName: ".hidden" }), "ERR_INVALID_NAME");
  });

  it("surfaces move failures after a best-effort reopen", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(SRC);
    host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: SRC })];
    fs.failRename = true;
    await expectCode(svc.graduate({ sourcePath: SRC, targetName: "proj" }), "ERR_MOVE_FAILED");
    assert.ok(host.calls.includes(`open ${SRC}`));
    assert.equal((await fs.lstatEntry(SRC))?.isDirectory, true);
  });
});

describe("lifecycle: rename", () => {
  it("renames directories and reopens previously open workspaces", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(`${TRIES}/2026-12-01-a`);
    host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: `${TRIES}/2026-12-01-a` })];
    const result = await svc.renameEntry({ targetPath: `${TRIES}/2026-12-01-a`, newBasename: "2026-12-01-b" });
    assert.equal(result.newPath, `${TRIES}/2026-12-01-b`);
    assert.ok(result.workspaceId !== null);
    assert.equal(await fs.exists(`${TRIES}/2026-12-01-b`), true);
    assert.equal(await fs.lexists(`${TRIES}/2026-12-01-a`), false);
  });

  it("rejects symlinks, occupied (dangling) targets and invalid names", async () => {
    const { fs, svc } = setup();
    fs.addDir(`${CODE}/foo`);
    fs.addSymlink(`${TRIES}/link`, `${CODE}/foo`);
    await expectCode(svc.renameEntry({ targetPath: `${TRIES}/link`, newBasename: "x" }), "ERR_SYMLINK_MUTATION_FORBIDDEN");
    fs.addDir(`${TRIES}/a`);
    fs.addSymlink(`${TRIES}/taken`, "/nowhere");
    await expectCode(svc.renameEntry({ targetPath: `${TRIES}/a`, newBasename: "taken" }), "ERR_TARGET_EXISTS");
    await expectCode(svc.renameEntry({ targetPath: `${TRIES}/a`, newBasename: "x/y" }), "ERR_INVALID_NAME");
  });
});

describe("lifecycle: cleanup modes", () => {
  it("unlink_alias removes only the symlink and never touches the code target", async () => {
    const { fs, svc } = setup();
    fs.addDir(`${CODE}/foo`);
    fs.addFile(`${CODE}/foo/keep.txt`);
    fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
    const result = await svc.cleanupEntries({ targetPaths: [`${TRIES}/2026-11-01-foo`], mode: "unlink_alias" });
    assert.deepEqual(result.processed, [{ path: `${TRIES}/2026-11-01-foo`, outcome: "unlinked" }]);
    assert.equal(await fs.lexists(`${TRIES}/2026-11-01-foo`), false);
    assert.equal(await fs.exists(`${CODE}/foo/keep.txt`), true);
  });

  it("unlink_alias refuses real directories", async () => {
    const { fs, svc } = setup();
    fs.addDir(`${TRIES}/real`);
    const result = await svc.cleanupEntries({ targetPaths: [`${TRIES}/real`], mode: "unlink_alias" });
    assert.equal(result.blocked[0]?.code, "ERR_NOT_A_SYMLINK");
    assert.equal(await fs.exists(`${TRIES}/real`), true);
  });

  it("trash and hard_delete refuse symlinks and keep the target intact", async () => {
    for (const mode of ["trash", "hard_delete"] as const) {
      const { fs, svc } = setup();
      fs.addDir(`${CODE}/foo`);
      fs.addFile(`${CODE}/foo/keep.txt`);
      fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
      fs.addSymlink(`${TRIES}/dangling`, "/nowhere");
      const result = await svc.cleanupEntries({ targetPaths: [`${TRIES}/2026-11-01-foo`, `${TRIES}/dangling`], mode });
      assert.deepEqual(
        result.blocked.map((b) => b.code),
        ["ERR_SYMLINK_MUTATION_FORBIDDEN", "ERR_SYMLINK_MUTATION_FORBIDDEN"],
      );
      assert.equal(result.processed.length, 0);
      assert.equal(await fs.exists(`${CODE}/foo/keep.txt`), true);
      assert.equal((await fs.lstatEntry(`${TRIES}/2026-11-01-foo`))?.isSymlink, true);
    }
  });

  it("trash blocks uncommitted git changes unless forceDirty", async () => {
    const { fs, git, svc } = setup();
    const dir = `${TRIES}/2026-12-01-dirty`;
    fs.addDir(dir);
    git.layouts.set(dir, layout({ isDirty: true }));
    const blocked = await svc.cleanupEntries({ targetPaths: [dir], mode: "trash" });
    assert.equal(blocked.blocked[0]?.code, "ERR_DIRTY_WORKTREE");
    assert.equal(await fs.exists(dir), true);
    git.layouts.set(dir, layout({ isDirty: null }));
    const unknown = await svc.cleanupEntries({ targetPaths: [dir], mode: "hard_delete" });
    assert.equal(unknown.blocked[0]?.code, "ERR_DIRTY_WORKTREE", "unknown dirty state fails closed");
    git.layouts.set(dir, layout({ isDirty: true }));
    const forced = await svc.cleanupEntries({ targetPaths: [dir], mode: "trash", forceDirty: true });
    assert.equal(forced.processed[0]?.outcome, "trashed");
    assert.ok((forced.processed[0]?.trashedTo ?? "").startsWith(`${TRASH}/`));
    assert.equal(await fs.lexists(dir), false);
  });

  it("trash / hard_delete clean directories, archiving idle workspaces first", async () => {
    const { fs, host, svc, events } = setup();
    fs.addDir(`${TRIES}/a`);
    fs.addDir(`${TRIES}/b`);
    host.projects = [makeProject("pa", `${TRIES}/a`)];
    host.workspaces = [makeWorkspace({ workspaceId: "wa", cwd: `${TRIES}/a`, projectId: "pa" })];
    const trashed = await svc.cleanupEntries({ targetPaths: [`${TRIES}/a`], mode: "trash" });
    assert.equal(trashed.processed[0]?.outcome, "trashed");
    assert.ok(events.indexOf("host.archive wa") < events.findIndex((e) => e.startsWith("fs.trash")));
    const deleted = await svc.cleanupEntries({ targetPaths: [`${TRIES}/b`], mode: "hard_delete" });
    assert.equal(deleted.processed[0]?.outcome, "deleted");
    assert.equal(await fs.lexists(`${TRIES}/b`), false);
  });

  it("trash refuses repositories owning linked worktrees", async () => {
    const { fs, git, svc } = setup();
    fs.addDir(`${CODE}/main`);
    git.layouts.set(`${CODE}/main`, layout({ kind: "repo_with_linked_worktrees", worktreeCount: 2 }));
    const result = await svc.cleanupEntries({ targetPaths: [`${CODE}/main`], mode: "trash" });
    assert.equal(result.blocked[0]?.code, "ERR_UNSUPPORTED_GIT_LAYOUT");
  });
});

describe("lifecycle: cleanup stow & sandbox guards", () => {
  it("blocks trash of a code project when an agent runs on its legacy tries alias path", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(`${CODE}/foo`);
    fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
    host.agents = [makeAgent({ agentId: "a1", cwd: `${TRIES}/2026-11-01-foo`, status: "running" })];
    const result = await svc.cleanupEntries({ targetPaths: [`${CODE}/foo`], mode: "trash" });
    assert.equal(result.blocked[0]?.code, "ERR_ACTIVE_SESSION");
    assert.equal(await fs.exists(`${CODE}/foo`), true);
    assert.deepEqual(hostMutations(host), []);
  });

  it("stow archives idle workspaces and unregisters projects while keeping files", async () => {
    const { fs, host, svc } = setup();
    const dir = `${TRIES}/2026-12-01-s`;
    fs.addDir(dir);
    host.projects = [makeProject("ps", dir)];
    host.workspaces = [makeWorkspace({ workspaceId: "ws", cwd: dir, projectId: "ps" })];
    const result = await svc.cleanupEntries({ targetPaths: [dir], mode: "stow" });
    assert.equal(result.processed[0]?.outcome, "stowed");
    assert.ok(host.calls.includes("archive ws"));
    assert.ok(host.calls.includes("unregister ps"));
    assert.equal(await fs.exists(dir), true);
  });

  it("stow is blocked by terminals / running agents", async () => {
    const { fs, host, svc } = setup();
    const dir = `${TRIES}/2026-12-01-s`;
    fs.addDir(dir);
    host.workspaces = [makeWorkspace({ workspaceId: "ws", cwd: dir, activeTerminalCount: 2 })];
    const result = await svc.cleanupEntries({ targetPaths: [dir], mode: "stow" });
    assert.equal(result.blocked[0]?.code, "ERR_ACTIVE_SESSION");
    assert.deepEqual(hostMutations(host), []);
  });

  it("rejects sandbox escapes, roots and unknown modes", async () => {
    const { svc } = setup();
    const result = await svc.cleanupEntries({ targetPaths: [TRIES, "/etc", `${TRIES}/../code`], mode: "trash" });
    assert.deepEqual(
      result.blocked.map((b) => b.code),
      ["ERR_PATH_OUTSIDE_SANDBOX", "ERR_PATH_OUTSIDE_SANDBOX", "ERR_PATH_OUTSIDE_SANDBOX"],
    );
    await expectCode(
      svc.cleanupEntries({ targetPaths: [], mode: "nuke" as unknown as "trash" }),
      "ERR_INVALID_INPUT",
    );
  });
});

// ---------------------------------------------------------------------------
// Cross-model review regressions (BLOCKER 1 & 2)
// ---------------------------------------------------------------------------

describe("regression B1: intermediate symlink escapes and sub-directory mutations", () => {
  function jumpSetup() {
    const ctx = setup();
    ctx.fs.addDir("/etc/secret");
    ctx.fs.addFile("/etc/secret/passwd");
    ctx.fs.addSymlink("/etc/sys-link", "/etc/secret");
    ctx.fs.addSymlink(`${TRIES}/jump`, "/etc");
    return ctx;
  }

  it("hard_delete / trash / stow through tries/jump -> /etc never touch /etc/secret", async () => {
    for (const mode of ["hard_delete", "trash", "stow"] as const) {
      const { fs, host, svc } = jumpSetup();
      const result = await svc.cleanupEntries({ targetPaths: [`${TRIES}/jump/secret`], mode, forceDirty: true });
      assert.equal(result.processed.length, 0, mode);
      assert.equal(result.blocked[0]?.code, "ERR_PATH_OUTSIDE_SANDBOX", mode);
      assert.equal(await fs.exists("/etc/secret/passwd"), true, mode);
      assert.ok(!fs.log.some((l) => l.startsWith("rm") || l.startsWith("trash")), mode);
      assert.deepEqual(hostMutations(host), [], mode);
    }
  });

  it("graduate / rename through tries/jump -> /etc are rejected before any mutation", async () => {
    const { fs, host, svc } = jumpSetup();
    await expectCode(svc.graduate({ sourcePath: `${TRIES}/jump/secret`, targetName: "stolen" }), "ERR_PATH_OUTSIDE_SANDBOX");
    await expectCode(svc.renameEntry({ targetPath: `${TRIES}/jump/secret`, newBasename: "moved" }), "ERR_PATH_OUTSIDE_SANDBOX");
    assert.equal(await fs.exists("/etc/secret/passwd"), true);
    assert.equal(await fs.lexists(`${CODE}/stolen`), false);
    assert.equal(await fs.lexists("/etc/moved"), false);
    assert.ok(!fs.log.some((l) => l.startsWith("rename")));
    assert.deepEqual(hostMutations(host), []);
  });

  it("unlink_alias through tries/jump -> /etc never deletes /etc/sys-link", async () => {
    const { fs, svc } = jumpSetup();
    const result = await svc.cleanupEntries({ targetPaths: [`${TRIES}/jump/sys-link`], mode: "unlink_alias" });
    assert.equal(result.blocked[0]?.code, "ERR_PATH_OUTSIDE_SANDBOX");
    assert.equal((await fs.lstatEntry("/etc/sys-link"))?.isSymlink, true);
    assert.ok(!fs.log.some((l) => l.startsWith("unlink")));
  });

  it("unlink_alias only accepts direct children of the canonical triesRoot", async () => {
    const { fs, svc } = setup();
    fs.addDir(`${CODE}/foo`);
    fs.addSymlink(`${CODE}/alias`, `${CODE}/foo`);
    const result = await svc.cleanupEntries({ targetPaths: [`${CODE}/alias`], mode: "unlink_alias" });
    assert.equal(result.blocked[0]?.code, "ERR_PATH_OUTSIDE_SANDBOX");
    assert.equal(await fs.lexists(`${CODE}/alias`), true);
  });

  it("rejects project sub-directories reached through a graduated alias or nesting", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(`${CODE}/foo/packages`);
    fs.addFile(`${CODE}/foo/packages/keep.ts`);
    fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
    fs.addDir(`${TRIES}/2026-12-01-a/b`);
    for (const path of [`${TRIES}/2026-11-01-foo/packages`, `${TRIES}/2026-12-01-a/b`]) {
      for (const mode of ["trash", "hard_delete", "stow"] as const) {
        const result = await svc.cleanupEntries({ targetPaths: [path], mode, forceDirty: true });
        assert.equal(result.blocked[0]?.code, "ERR_PATH_OUTSIDE_SANDBOX", `${mode} ${path}`);
      }
      await expectCode(svc.graduate({ sourcePath: path, targetName: "pkg" }), "ERR_PATH_OUTSIDE_SANDBOX");
      await expectCode(svc.renameEntry({ targetPath: path, newBasename: "pkg2" }), "ERR_PATH_OUTSIDE_SANDBOX");
    }
    assert.equal(await fs.exists(`${CODE}/foo/packages/keep.ts`), true);
    assert.equal(await fs.exists(`${TRIES}/2026-12-01-a/b`), true);
    assert.deepEqual(hostMutations(host), []);
  });

  it("still works when triesRoot itself is a symlink (canonical root resolution)", async () => {
    const { fs, svc } = setup({ triesRoot: "/w/tries-link" });
    fs.addDir("/w/real-tries/2026-12-01-x");
    fs.addDir("/w/real-tries/2026-12-01-y");
    fs.addDir(`${CODE}/bar`);
    fs.addSymlink("/w/real-tries/2026-11-01-bar", `${CODE}/bar`);
    fs.addSymlink("/w/tries-link", "/w/real-tries");
    const trashed = await svc.cleanupEntries({ targetPaths: ["/w/tries-link/2026-12-01-x"], mode: "trash" });
    assert.equal(trashed.processed[0]?.outcome, "trashed");
    assert.equal(await fs.lexists("/w/real-tries/2026-12-01-x"), false);
    const unlinked = await svc.cleanupEntries({ targetPaths: ["/w/tries-link/2026-11-01-bar"], mode: "unlink_alias" });
    assert.equal(unlinked.processed[0]?.outcome, "unlinked");
    assert.equal(await fs.exists(`${CODE}/bar`), true);
    const graduated = await svc.graduate({ sourcePath: "/w/tries-link/2026-12-01-y", targetName: "y" });
    assert.equal(graduated.newPath, `${CODE}/y`);
    assert.equal(await fs.realpath("/w/real-tries/2026-12-01-y"), `${CODE}/y`);
  });
});

describe("regression B2: whole-projectId sibling closure", () => {
  const EXP = `${TRIES}/2026-12-01-exp`;
  const MANAGED_WT = "/h/.paseo/worktrees/0cx/feat-a";

  function exampleA() {
    const ctx = setup();
    ctx.fs.addDir(EXP);
    ctx.host.projects = [makeProject("p1", EXP)];
    ctx.host.workspaces = [
      makeWorkspace({ workspaceId: "ws-main", cwd: EXP, projectId: "p1", pinnedAt: 1 }),
      makeWorkspace({
        workspaceId: "ws-wt",
        cwd: MANAGED_WT,
        projectId: "p1",
        kind: "worktree",
        isPaseoManagedWorktree: true,
        status: "running",
      }),
    ];
    ctx.host.agents = [makeAgent({ agentId: "ag-wt", cwd: MANAGED_WT, workspaceId: "ws-wt", status: "running" })];
    return ctx;
  }

  it("graduate / rename / trash / hard_delete refuse a project with an external managed worktree", async () => {
    {
      const { host, svc } = exampleA();
      await expectCode(svc.graduate({ sourcePath: EXP, targetName: "exp" }), "ERR_MANAGED_WORKTREE");
      await expectCode(svc.renameEntry({ targetPath: EXP, newBasename: "2026-12-01-exp2" }), "ERR_MANAGED_WORKTREE");
      assert.deepEqual(hostMutations(host), []);
    }
    for (const mode of ["trash", "hard_delete"] as const) {
      const { fs, host, svc } = exampleA();
      const result = await svc.cleanupEntries({ targetPaths: [EXP], mode });
      assert.equal(result.blocked[0]?.code, "ERR_MANAGED_WORKTREE", mode);
      assert.equal(await fs.exists(EXP), true);
      assert.deepEqual(hostMutations(host), [], mode);
    }
  });

  it("manual stow refuses the whole project (pinned + managed + running) without archiving anything", async () => {
    const { host, svc } = exampleA();
    const result = await svc.cleanupEntries({ targetPaths: [EXP], mode: "stow" });
    assert.equal(result.blocked[0]?.code, "ERR_MANAGED_WORKTREE");
    assert.match(result.blocked[0]?.reason ?? "", /pinned/);
    assert.match(result.blocked[0]?.reason ?? "", /outside_tries_root/);
    assert.deepEqual(hostMutations(host), []);
  });

  it("refuses mutations when a sibling workspace of the project lives elsewhere (shared project)", async () => {
    for (const op of ["graduate", "trash", "hard_delete", "rename"] as const) {
      const { fs, host, svc } = setup();
      fs.addDir(EXP);
      fs.addDir(`${CODE}/other`);
      host.projects = [makeProject("p1", EXP)];
      host.workspaces = [
        makeWorkspace({ workspaceId: "ws-main", cwd: EXP, projectId: "p1" }),
        makeWorkspace({ workspaceId: "ws-code", cwd: `${CODE}/other`, projectId: "p1" }),
      ];
      if (op === "graduate") {
        await expectCode(svc.graduate({ sourcePath: EXP, targetName: "exp" }), "ERR_SHARED_PROJECT");
      } else if (op === "rename") {
        await expectCode(svc.renameEntry({ targetPath: EXP, newBasename: "2026-12-01-z" }), "ERR_SHARED_PROJECT");
      } else {
        const result = await svc.cleanupEntries({ targetPaths: [EXP], mode: op });
        assert.equal(result.blocked[0]?.code, "ERR_SHARED_PROJECT", op);
      }
      assert.deepEqual(hostMutations(host), [], op);
      assert.equal(await fs.exists(EXP), true, op);
    }
  });

  it("aborts graduate before moving when a workspace appears between archive and confirm", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(EXP);
    host.projects = [makeProject("p1", EXP)];
    host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: EXP, projectId: "p1" })];
    const archive = host.archiveWorkspace.bind(host);
    host.archiveWorkspace = async (id: string) => {
      await archive(id);
      host.workspaces = [...host.workspaces, makeWorkspace({ workspaceId: "ws-late", cwd: EXP, projectId: "p1" })];
    };
    await expectCode(svc.graduate({ sourcePath: EXP, targetName: "exp" }), "ERR_CONCURRENT_HOST_CHANGE");
    assert.ok(!host.calls.some((c) => c.startsWith("unregister")));
    assert.ok(!fs.log.some((l) => l.startsWith("rename")));
    assert.equal((await fs.lstatEntry(EXP))?.isDirectory, true);
  });
});

describe("regression B2: manual stow, unlink_alias & catalog sibling closure", () => {
  const EXP = `${TRIES}/2026-12-01-exp`;

  it("manual stow: archive -> re-observe -> unregister, phase B abort, pins and fence", async () => {
    {
      const { fs, host, svc } = setup();
      fs.addDir(EXP);
      host.projects = [makeProject("p1", EXP)];
      host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: EXP, projectId: "p1" })];
      const archive = host.archiveWorkspace.bind(host);
      host.archiveWorkspace = async (id: string) => {
        await archive(id);
        host.workspaces = [...host.workspaces, makeWorkspace({ workspaceId: "ws-late", cwd: EXP, projectId: "p1" })];
      };
      const result = await svc.cleanupEntries({ targetPaths: [EXP], mode: "stow" });
      assert.equal(result.blocked[0]?.code, "ERR_CONCURRENT_HOST_CHANGE");
      assert.ok(host.calls.includes("archive ws1"));
      assert.ok(!host.calls.some((c) => c.startsWith("unregister")), "phase B must not unregister");
    }
    {
      const { fs, host, svc } = setup();
      fs.addDir(EXP);
      host.projects = [makeProject("p1", EXP)];
      host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: EXP, projectId: "p1", pinnedAt: 5 })];
      const result = await svc.cleanupEntries({ targetPaths: [EXP], mode: "stow" });
      assert.equal(result.blocked[0]?.code, "ERR_ACTIVE_SESSION");
      assert.match(result.blocked[0]?.reason ?? "", /pinned/);
      assert.deepEqual(hostMutations(host), []);
    }
    {
      const fence = new AsyncLockRegistry();
      const { fs, host, svc } = setup({ stowFenceLocks: fence });
      fs.addDir(EXP);
      host.projects = [makeProject("p1", EXP)];
      host.workspaces = [makeWorkspace({ workspaceId: "ws1", cwd: EXP, projectId: "p1" })];
      const release = await fence.acquire([STOW_FENCE_KEY]);
      const pending = svc.cleanupEntries({ targetPaths: [EXP], mode: "stow" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(host.calls.length, 0, "stow waits on the shared stow fence");
      release();
      const result = await pending;
      assert.equal(result.processed[0]?.outcome, "stowed");
      const mutations = host.calls.filter((c) => c !== "observe");
      assert.deepEqual(mutations, ["archive ws1", "unregister p1"]);
      assert.ok(host.calls.lastIndexOf("observe") > host.calls.indexOf("archive ws1"), "re-observed before unregister");
    }
  });
});

describe("regression B2: unlink_alias & catalog sibling closure", () => {
  const EXP = `${TRIES}/2026-12-01-exp`;
  const MANAGED_WT = "/h/.paseo/worktrees/0cx/feat-a";

  it("unlink_alias never unregisters a legacy projectId that still owns codeRoot sessions", async () => {
    const { fs, host, svc } = setup();
    fs.addDir(`${CODE}/foo`);
    fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
    host.projects = [makeProject("p1", `${TRIES}/2026-11-01-foo`)];
    host.workspaces = [makeWorkspace({ workspaceId: "ws-code", cwd: `${CODE}/foo`, projectId: "p1", status: "running" })];
    host.agents = [makeAgent({ agentId: "ag-code", cwd: `${CODE}/foo`, workspaceId: "ws-code", status: "running" })];
    const result = await svc.cleanupEntries({ targetPaths: [`${TRIES}/2026-11-01-foo`], mode: "unlink_alias" });
    assert.equal(result.processed[0]?.outcome, "unlinked");
    assert.equal(await fs.lexists(`${TRIES}/2026-11-01-foo`), false);
    assert.equal(await fs.exists(`${CODE}/foo`), true);
    assert.deepEqual(hostMutations(host), [], "no archive / unregister of the shared project");
  });

  it("unlink_alias cleans an empty legacy shell project and refuses aliases in active use", async () => {
    {
      const { fs, host, svc } = setup();
      fs.addDir(`${CODE}/foo`);
      fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
      host.projects = [makeProject("p-old", `${TRIES}/2026-11-01-foo`), makeProject("p-code", `${CODE}/foo`)];
      host.workspaces = [makeWorkspace({ workspaceId: "ws-code", cwd: `${CODE}/foo`, projectId: "p-code" })];
      const result = await svc.cleanupEntries({ targetPaths: [`${TRIES}/2026-11-01-foo`], mode: "unlink_alias" });
      assert.equal(result.processed[0]?.outcome, "unlinked");
      assert.deepEqual(hostMutations(host), ["unregister p-old"]);
    }
    {
      const { fs, host, svc } = setup();
      fs.addDir(`${CODE}/foo`);
      fs.addSymlink(`${TRIES}/2026-11-01-foo`, `${CODE}/foo`);
      host.agents = [
        makeAgent({ agentId: "a", cwd: `${TRIES}/2026-11-01-foo`, status: "idle", requiresAttention: true }),
      ];
      const result = await svc.cleanupEntries({ targetPaths: [`${TRIES}/2026-11-01-foo`], mode: "unlink_alias" });
      assert.equal(result.blocked[0]?.code, "ERR_ACTIVE_SESSION");
      assert.equal((await fs.lstatEntry(`${TRIES}/2026-11-01-foo`))?.isSymlink, true);
    }
  });

  it("catalog unions sibling workspaces of matched projects (managed worktree activity)", async () => {
    const { fs, host } = setup();
    fs.addDir(EXP);
    host.projects = [makeProject("p1", EXP)];
    host.workspaces = [
      makeWorkspace({ workspaceId: "ws-main", cwd: EXP, projectId: "p1", pinnedAt: 1 }),
      makeWorkspace({
        workspaceId: "ws-wt",
        cwd: MANAGED_WT,
        projectId: "p1",
        kind: "worktree",
        isPaseoManagedWorktree: true,
        status: "running",
      }),
    ];
    host.agents = [makeAgent({ agentId: "ag-wt", cwd: MANAGED_WT, workspaceId: "ws-wt", status: "running" })];
    const catalog = new CatalogService({ fs, host }, { triesRoot: TRIES, codeRoot: CODE });
    const snapshot = await catalog.scan();
    const item = snapshot.items.find((i) => i.realPath === EXP);
    assert.ok(item !== undefined);
    assert.deepEqual(item.workspaces.map((w) => w.workspaceId).sort(), ["ws-main", "ws-wt"]);
    assert.deepEqual(item.agents.map((a) => a.agentId), ["ag-wt"]);
    assert.equal(item.aggregateState, "running");
  });
});

describe("cross-registry lock order", () => {
  it("allows an open hook to acquire the stow fence after openExisting releases path lock post-touch", async () => {
    const { fs, host, svc } = setup();
    const path = `${TRIES}/experiment`;
    fs.addDir(path);
    const origTouch = fs.touch.bind(fs);
    const open = host.openDirectoryWorkspace.bind(host);
    let cleanup: ReturnType<typeof svc.cleanupEntries> | undefined;
    fs.touch = async (target, timeMs) => {
      cleanup = svc.cleanupEntries({ targetPaths: [path], mode: "stow" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(svc.locks.isLocked(`path:${path}`), true);
      assert.equal(svc.locks.pendingCount(`path:${path}`), 1);
      await origTouch(target, timeMs);
    };
    host.openDirectoryWorkspace = async (input) => {
      assert.equal(svc.locks.pendingCount(`path:${path}`), 0, "R2-05: openExisting already handed off path lock before host IPC");
      return svc.stowFenceLocks.runExclusive([STOW_FENCE_KEY], () => open(input));
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          assert.equal((await svc.openExisting({ path })).cwd, path);
          assert.ok(cleanup);
          assert.equal((await cleanup).processed[0]?.outcome, "stowed");
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("open and stow deadlocked")), 500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  });
});

describe("nested protected roots", () => {
  it("refuses every lifecycle mutation of a nested code root and still catalogs its projects", async () => {
    const { fs, git, host } = setup();
    const codeRoot = `${TRIES}/code`;
    const app = `${codeRoot}/my-app`;
    fs.addFile(`${app}/README.md`);
    const config = { triesRoot: TRIES, codeRoot, trashRoot: TRASH };
    const svc = new LifecycleService({ fs, git, host }, config);
    for (const mode of ["hard_delete", "trash", "stow", "unlink_alias"] as const) {
      const result = await svc.cleanupEntries({ targetPaths: [codeRoot], mode });
      assert.equal(result.blocked[0]?.code, "ERR_PATH_OUTSIDE_SANDBOX", mode);
      assert.deepEqual(result.processed, []);
    }
    await expectCode(svc.graduate({ sourcePath: codeRoot, targetName: "moved" }), "ERR_PATH_OUTSIDE_SANDBOX");
    await expectCode(svc.renameEntry({ targetPath: codeRoot, newBasename: "moved" }), "ERR_PATH_OUTSIDE_SANDBOX");
    assert.deepEqual(hostMutations(host), []);
    assert.ok(await fs.exists(`${app}/README.md`));
    const catalog = await new CatalogService({ fs }, config).scan();
    assert.deepEqual(catalog.items.map((item) => [item.realPath, item.tier]), [[app, "code"]]);
  });

  it("rejects new destinations reserved for missing roots through a symlinked parent", async () => {
    const { fs, git, host } = setup();
    const alias = "/w/tries-alias";
    fs.addSymlink(alias, TRIES);
    fs.addDir(`${TRIES}/source`);
    git.layouts.set(`${TRIES}/source`, layout({}));
    const name = "2026-12-08-source-wt";
    const svc = new LifecycleService({ fs, git, host, now: () => NOW }, {
      triesRoot: TRIES,
      codeRoot: CODE,
      extraCodeRoots: [`${alias}/${name}/subdir`],
      trashRoot: `${CODE}/reserved`,
    });
    const code = "ERR_PATH_OUTSIDE_SANDBOX";
    await expectCode(svc.createNewTry({ query: "source-wt" }), code);
    await expectCode(svc.cloneRepo({ remoteUrl: "https://github.com/owner/repo", slug: "source-wt" }), code);
    await expectCode(svc.cutWorktree({ sourceRepoPath: `${TRIES}/source` }), code);
    await expectCode(svc.graduate({ sourcePath: `${TRIES}/source`, targetName: "reserved" }), code);
    assert.ok(await fs.exists(`${TRIES}/source`));
    assert.equal(await fs.lexists(`${TRIES}/${name}`), false);
    assert.equal(await fs.lexists(`${CODE}/reserved`), false);
    assert.deepEqual(hostMutations(host), []);
  });

  it("protects ancestors, aliases and future destinations for extra code and trash roots", async () => {
    const { fs, git, host } = setup();
    fs.addDir(`${TRIES}/container/deep`);
    fs.addSymlink(EXTRA, `${TRIES}/container/deep`);
    fs.addSymlink(`${TRIES}/alias`, `${TRIES}/container`);
    fs.addDir(`${TRIES}/safe`);
    const config = { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [EXTRA], trashRoot: `${TRIES}/future/trash` };
    const svc = new LifecycleService({ fs, git, host }, config);
    for (const path of [`${TRIES}/container`, `${TRIES}/alias`]) {
      const result = await svc.cleanupEntries({ targetPaths: [path], mode: "unlink_alias" });
      assert.equal(result.blocked[0]?.code, "ERR_PATH_OUTSIDE_SANDBOX");
      await expectCode(svc.openExisting({ path }), "ERR_PATH_OUTSIDE_SANDBOX");
    }
    await expectCode(svc.renameEntry({ targetPath: `${TRIES}/safe`, newBasename: "future" }), "ERR_PATH_OUTSIDE_SANDBOX");
    const catalog = await new CatalogService({ fs }, config).scan();
    assert.deepEqual(catalog.items.map((item) => item.realPath), [`${TRIES}/safe`]);
    host.projects = [makeProject("protected", `${TRIES}/alias`), makeProject("safe", `${TRIES}/safe`)];
    const auto = new AutoStowService({ fs, host, now: () => NOW }, { ...config, idleThresholdMs: 1 });
    assert.deepEqual((await auto.computeCandidates()).candidates.map((plan) => plan.projectId), ["safe"]);
    assert.deepEqual((await auto.stowProjects(["protected"])).stowedProjectIds, []);
    assert.deepEqual(hostMutations(host), []);
  });
});

describe("configured root ownership and protected path prefixes", () => {
  it("blocks manual stow of nested code, extra code, trash, graduated aliases and mixed projects", async () => {
    const { fs, git, host } = setup();
    const code = `${TRIES}/code`;
    const extra = `${TRIES}/extra`;
    const trash = `${TRIES}/trash`;
    const alias = `${TRIES}/2026-11-01-my-app`;
    const experiment = `${TRIES}/experiment`;
    const paths = [`${code}/my-app`, `${extra}/my-app`, `${trash}/my-app`];
    for (const path of [...paths, experiment]) fs.addDir(path);
    fs.addSymlink(alias, paths[0]);
    const svc = new LifecycleService({ fs, git, host }, {
      triesRoot: TRIES, codeRoot: code, extraCodeRoots: [extra], trashRoot: trash,
    });
    for (const path of [...paths, alias]) {
      const result = await svc.cleanupEntries({ targetPaths: [path], mode: "stow" });
      assert.equal(result.blocked[0]?.code, "ERR_PATH_OUTSIDE_SANDBOX", path);
    }
    host.projects = [makeProject("mixed", experiment)];
    host.workspaces = [makeWorkspace({ projectId: "mixed", workspaceId: "sibling", cwd: alias, pinnedAt: NOW })];
    const mixed = await svc.cleanupEntries({ targetPaths: [experiment], mode: "stow" });
    assert.equal(mixed.blocked[0]?.code, "ERR_PATH_OUTSIDE_SANDBOX");
    assert.deepEqual(hostMutations(host), []);
  });

  it("excludes trashed directories and their aliases while permitting projects under a deeper code root", async () => {
    const { fs, git, host } = setup();
    const trashRoot = `${TRIES}/future/trash`;
    const codeRoot = `${trashRoot}/code`;
    const config = { triesRoot: TRIES, codeRoot, trashRoot };
    const svc = new LifecycleService({ fs, git, host }, config);
    const victim = `${TRIES}/victim`;
    fs.addDir(victim);
    fs.addDir(`${codeRoot}/live`);
    const result = await svc.cleanupEntries({ targetPaths: [victim], mode: "trash" });
    const trashed = result.processed[0]?.trashedTo;
    assert.ok(trashed);
    const ghost = `${TRIES}/ghost`;
    fs.addSymlink(ghost, trashed);
    const outgoing = `${trashRoot}/outgoing`;
    fs.addSymlink(outgoing, `${codeRoot}/live`);
    for (const path of [trashed, ghost, outgoing]) {
      await expectCode(svc.openExisting({ path }), "ERR_PATH_OUTSIDE_SANDBOX");
      await expectCode(svc.cutWorktree({ sourceRepoPath: path }), "ERR_PATH_OUTSIDE_SANDBOX");
    }
    const catalog = await new CatalogService({ fs }, config).scan();
    assert.deepEqual(catalog.items.map((item) => item.realPath), [`${codeRoot}/live`]);
    assert.equal((await svc.openExisting({ path: `${codeRoot}/live` })).cwd, `${codeRoot}/live`);
  });

  it("gives trash priority when code and trash roots resolve to the same directory", async () => {
    const { fs, git, host } = setup();
    fs.addSymlink(TRASH, CODE);
    const live = `${TRIES}/live`;
    const victim = `${CODE}/victim`;
    fs.addDir(live);
    fs.addDir(victim);
    fs.addSymlink(`${TRIES}/ghost`, victim);
    fs.addSymlink(`${CODE}/outgoing`, live);
    const config = { triesRoot: TRIES, codeRoot: CODE, trashRoot: TRASH };
    const svc = new LifecycleService({ fs, git, host }, config);
    for (const path of [victim, `${TRIES}/ghost`, `${CODE}/outgoing`]) {
      await expectCode(svc.openExisting({ path }), "ERR_PATH_OUTSIDE_SANDBOX");
    }
    const { items } = await new CatalogService({ fs }, config).scan();
    assert.deepEqual(items.map((item) => item.aliasPaths), [[live]]);
  });

  it("protects the physical carrier of an intermediate symlink in a configured root", async () => {
    const { fs, git, host } = setup();
    const physical = "/private/tmp/tries";
    const box = `${physical}/box`;
    const external = "/private/tmp/external";
    fs.addDir(box);
    fs.addDir(`${external}/code`);
    fs.addSymlink("/tmp", "/private/tmp");
    fs.addSymlink(`${box}/jump`, external);
    const extra = "/tmp/tries/box/jump/code";
    const config = { triesRoot: "/tmp/tries", codeRoot: CODE, extraCodeRoots: [extra], trashRoot: TRASH };
    const svc = new LifecycleService({ fs, git, host }, config);
    for (const mode of ["hard_delete", "trash", "stow", "unlink_alias"] as const) {
      const result = await svc.cleanupEntries({ targetPaths: [box], mode });
      assert.equal(result.blocked[0]?.code, "ERR_PATH_OUTSIDE_SANDBOX", mode);
      assert.deepEqual(result.processed, []);
    }
    await expectCode(svc.renameEntry({ targetPath: box, newBasename: "moved" }), "ERR_PATH_OUTSIDE_SANDBOX");
    await expectCode(svc.graduate({ sourcePath: box, targetName: "moved" }), "ERR_PATH_OUTSIDE_SANDBOX");
    assert.equal(await fs.realpath(extra), `${external}/code`);
    assert.deepEqual(hostMutations(host), []);
    fs.addDir(`${physical}/safe`);
    const { items } = await new CatalogService({ fs }, config).scan();
    assert.deepEqual(items.map((item) => item.realPath), [`${physical}/safe`]);
  });
});

describe("configured root alias classification & shorthand clone", () => {
  it("classifies graduated aliases by their deepest physical root even when the code scan fails", async () => {
    for (const codeRoot of [`${TRIES}/code`, "/w/code-link"]) {
      const { fs } = setup();
      const real = codeRoot === "/w/code-link" ? "/w/real-code" : codeRoot;
      fs.addDir(`${real}/org/app`);
      fs.addDir(`${real}/app`);
      if (real !== codeRoot) fs.addSymlink(codeRoot, real);
      fs.listFailures.add(codeRoot);
      const aliases = ["2026-11-01-sub", "2026-11-01-app"];
      const targets = [`${real}/org/app`, `${real}/app`];
      aliases.forEach((name, i) => fs.addSymlink(`${TRIES}/${name}`, targets[i]));
      const catalog = await new CatalogService({ fs }, { triesRoot: TRIES, codeRoot }).scan();
      assert.deepEqual(catalog.rootErrors.map((error) => error.rootPath), [codeRoot]);
      aliases.forEach((name, i) => {
        const item = findCatalogItemByPath(catalog.items, targets[i]);
        assert.equal(item?.tier, "code");
        assert.equal(item?.graduatedFromTryName, name);
      });
    }
  });

  it("matches alias-bound agents and legacy projects through a symlinked tries root", async () => {
    const triesRoot = "/w/tries-link";
    const real = "/w/real-tries";
    const { fs, host, svc } = setup({ triesRoot });
    fs.addDir(real);
    fs.addSymlink(triesRoot, real);
    fs.addDir(`${CODE}/foo`);
    const name = "2026-11-01-foo";
    const raw = `${triesRoot}/${name}`;
    const link = `${real}/${name}`;
    fs.addSymlink(link, `${CODE}/foo`);
    host.projects = [makeProject("legacy", raw), makeProject("formal", `${CODE}/foo`)];
    host.agents = [makeAgent({ agentId: "busy", cwd: raw, workspaceId: null, status: "running" })];
    const input = { targetPaths: [link], mode: "unlink_alias" } as const;
    assert.equal((await svc.cleanupEntries(input)).blocked[0]?.code, "ERR_ACTIVE_SESSION");
    assert.ok(await fs.lexists(link));
    assert.deepEqual(hostMutations(host), []);
    host.agents = [];
    assert.equal((await svc.cleanupEntries(input)).processed[0]?.outcome, "unlinked");
    assert.deepEqual(hostMutations(host), ["unregister legacy"]);
    assert.ok(await fs.exists(`${CODE}/foo`));
  });

  it("passes a normalized GitHub shorthand URL to the git port", async () => {
    const { fs, git, svc } = setup();
    const { cwd } = await svc.cloneRepo({ remoteUrl: "gh:owner/repo", slug: "repo" });
    assert.ok(git.calls.some((c) => c.startsWith(`clone https://github.com/owner/repo.git ${TRIES}/.paseo-try-clone-`)));
    assert.equal(await fs.exists(`${cwd}/.git`), true);
  });

  it("validates each optional root before catalog or stow service construction completes", () => {
    const { fs, host } = setup();
    for (const invalid of [{ codeRoot: "relative" }, { extraCodeRoots: ["/"] }, { trashRoot: "relative" }]) {
      const config = { triesRoot: TRIES, codeRoot: CODE, ...invalid };
      const invalidRoot = (error: unknown) => isTryCoreError(error, "ERR_INVALID_INPUT");
      assert.throws(() => new CatalogService({ fs }, config), invalidRoot);
      assert.throws(() => new AutoStowService({ fs, host }, { ...config, idleThresholdMs: 1 }), invalidRoot);
    }
  });
});
