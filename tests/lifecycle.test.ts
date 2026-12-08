import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CatalogService, findCatalogItemByPath } from "../shared/try-core/catalog-service.ts";
import { isTryCoreError } from "../shared/try-core/guards.ts";
import type { TryErrorCode } from "../shared/try-core/guards.ts";
import { parseOmniIntent } from "../shared/try-core/intent-parser.ts";
import { LifecycleService } from "../shared/try-core/lifecycle-service.ts";
import { FakeGit, FakeHost, MemoryFs, layout, makeAgent, makeProject, makeWorkspace } from "./fakes.ts";

const TRIES = "/w/tries";
const CODE = "/w/code";
const EXTRA = "/w/extra";
const TRASH = "/w/trash";
const NOW = new Date(2026, 11, 8, 12, 0, 0).getTime();

function setup(options: { autoGitInit?: boolean; leaveSymlinkOnGraduate?: boolean } = {}) {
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
    { fs, git, host, now: () => NOW },
    {
      triesRoot: TRIES,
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
