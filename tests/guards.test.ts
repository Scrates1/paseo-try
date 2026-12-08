import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AsyncLockRegistry,
  assertInsideRoots,
  assertLeafIsSymlink,
  assertLeafNotSymlink,
  describeActivityBlockers,
  isTryCoreError,
} from "../shared/try-core/guards.ts";
import {
  basenamePosix,
  dirnamePosix,
  isStrictSubpath,
  isValidEntryName,
  joinPosix,
  normalizePosix,
} from "../shared/try-core/posix-path.ts";
import { collectSessionClosure } from "../shared/try-core/session-graph.ts";
import { MemoryFs, makeAgent, makeProject, makeWorkspace } from "./fakes.ts";

describe("posix-path", () => {
  it("normalizes, joins and splits", () => {
    assert.equal(normalizePosix("/a//b/./c/../d/"), "/a/b/d");
    assert.equal(normalizePosix("/../.."), "/");
    assert.equal(normalizePosix("a/../../b"), "../b");
    assert.equal(normalizePosix(""), ".");
    assert.equal(joinPosix("/a", "b", "../c"), "/a/c");
    assert.equal(basenamePosix("/a/b/"), "b");
    assert.equal(basenamePosix("/"), "");
    assert.equal(dirnamePosix("/a/b"), "/a");
    assert.equal(dirnamePosix("/a"), "/");
    assert.equal(dirnamePosix("a"), ".");
  });

  it("isStrictSubpath rejects roots, /, .., NUL and control characters", () => {
    assert.equal(isStrictSubpath("/w/tries", "/w/tries/x"), true);
    assert.equal(isStrictSubpath("/w/tries", "/w/tries/x/y"), true);
    assert.equal(isStrictSubpath("/w/tries", "/w/tries"), false);
    assert.equal(isStrictSubpath("/w/tries", "/w/tries/"), false);
    assert.equal(isStrictSubpath("/w/tries", "/w/triesX"), false);
    assert.equal(isStrictSubpath("/w/tries", "/"), false);
    assert.equal(isStrictSubpath("/", "/etc"), false);
    assert.equal(isStrictSubpath("/w/tries", "/w/tries/../code"), false);
    assert.equal(isStrictSubpath("/w/tries", "/w/tries/a/../b"), false);
    assert.equal(isStrictSubpath("/w/tries", "/w/tries/a\u0000b"), false);
    assert.equal(isStrictSubpath("/w/tries", "/w/tries/a\nb"), false);
    assert.equal(isStrictSubpath("/w/tries", "w/tries/a"), false);
    assert.equal(isStrictSubpath("", "/a"), false);
  });

  it("validates entry names", () => {
    assert.equal(isValidEntryName("2026-12-08-x"), true);
    for (const bad of ["", ".", "..", "a/b", "a\\b", "a\u0001", "x".repeat(256)]) {
      assert.equal(isValidEntryName(bad), false, JSON.stringify(bad));
    }
  });

  it("assertInsideRoots enforces the sandbox", () => {
    assert.equal(assertInsideRoots("/w/tries//x/", ["/w/tries"]), "/w/tries/x");
    assert.throws(() => assertInsideRoots("/w/tries", ["/w/tries"]), (e: unknown) => isTryCoreError(e, "ERR_PATH_OUTSIDE_SANDBOX"));
    assert.throws(() => assertInsideRoots("/etc/passwd", ["/w/tries"]), (e: unknown) => isTryCoreError(e, "ERR_PATH_OUTSIDE_SANDBOX"));
  });
});

describe("guards: leaf symlink and session protection", () => {
  it("leaf symlink guards distinguish aliases from directories", async () => {
    const fs = new MemoryFs();
    fs.addDir("/w/code/foo");
    fs.addSymlink("/w/tries/link", "/w/code/foo");
    fs.addSymlink("/w/tries/dangling", "/nowhere");
    await assert.rejects(assertLeafNotSymlink(fs, "/w/tries/link", "trash"), (e: unknown) =>
      isTryCoreError(e, "ERR_SYMLINK_MUTATION_FORBIDDEN"),
    );
    await assert.rejects(assertLeafNotSymlink(fs, "/w/tries/dangling", "trash"), (e: unknown) =>
      isTryCoreError(e, "ERR_SYMLINK_MUTATION_FORBIDDEN"),
    );
    await assert.rejects(assertLeafNotSymlink(fs, "/w/tries/none", "trash"), (e: unknown) => isTryCoreError(e, "ERR_NOT_FOUND"));
    assert.equal((await assertLeafNotSymlink(fs, "/w/code/foo", "trash")).isDirectory, true);
    assert.equal((await assertLeafIsSymlink(fs, "/w/tries/dangling")).isSymlink, true);
    await assert.rejects(assertLeafIsSymlink(fs, "/w/code/foo"), (e: unknown) => isTryCoreError(e, "ERR_NOT_A_SYMLINK"));
    assert.equal(await fs.exists("/w/tries/dangling"), false);
    assert.equal(await fs.lexists("/w/tries/dangling"), true);
  });

  it("collects sessions across every alias path and lists independent blockers", () => {
    const snapshot = {
      observationComplete: true,
      observedAtMs: 0,
      errors: [],
      projects: [makeProject("p1", "/w/tries/link"), makeProject("p2", "/w/other")],
      workspaces: [
        makeWorkspace({ workspaceId: "w1", cwd: "/w/code/foo/sub", pinnedAt: 1 }),
        makeWorkspace({ workspaceId: "w2", cwd: "/w/code/foobar" }),
      ],
      agents: [
        makeAgent({ agentId: "a1", cwd: "/w/tries/link", status: "idle", requiresAttention: true }),
        makeAgent({ agentId: "a2", cwd: "/x", workspaceId: "w1", pendingPermissionCount: 2 }),
      ],
    };
    const sessions = collectSessionClosure(snapshot, ["/w/tries/link", "/w/code/foo"]);
    assert.deepEqual(sessions.workspaces.map((w) => w.workspaceId), ["w1"]);
    assert.deepEqual(sessions.agents.map((a) => a.agentId), ["a1", "a2"]);
    assert.deepEqual(sessions.projects.map((p) => p.projectId), ["p1"]);
    const reasons = describeActivityBlockers(sessions.workspaces, sessions.agents).map((b) => b.reason);
    assert.deepEqual(reasons, ["pinned", "agent_requires_attention", "agent_pending_permission"]);
  });
});

describe("guards: AsyncLockRegistry", () => {
  it("serializes holders of the same key in FIFO order", async () => {
    const locks = new AsyncLockRegistry();
    const order: string[] = [];
    const release1 = await locks.acquire(["a"]);
    const second = locks.runExclusive(["a"], async () => {
      order.push("second");
    });
    const third = locks.runExclusive(["a"], async () => {
      order.push("third");
    });
    assert.equal(locks.pendingCount("a"), 2);
    order.push("first");
    release1();
    await Promise.all([second, third]);
    assert.deepEqual(order, ["first", "second", "third"]);
    assert.equal(locks.isLocked("a"), false);
  });

  it("acquires multiple keys in sorted order (no lock-order deadlock)", async () => {
    const locks = new AsyncLockRegistry();
    const results = await Promise.all([
      locks.runExclusive(["b", "a"], async () => "ab"),
      locks.runExclusive(["a", "b"], async () => "ba"),
      locks.runExclusive(["b", "b", "a"], async () => "dup"),
    ]);
    assert.deepEqual(results, ["ab", "ba", "dup"]);
    assert.equal(locks.isLocked("a"), false);
    assert.equal(locks.isLocked("b"), false);
  });

  it("times out / aborts and releases partially acquired keys", async () => {
    const locks = new AsyncLockRegistry();
    const releaseB = await locks.acquire(["b"]);
    await assert.rejects(locks.acquire(["a", "b"], { timeoutMs: 10 }), (e: unknown) => isTryCoreError(e, "ERR_LOCK_TIMEOUT"));
    assert.equal(locks.isLocked("a"), false, "partially acquired key released");
    assert.equal(locks.pendingCount("b"), 0);
    const controller = new AbortController();
    const pending = locks.acquire(["b"], { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (e: unknown) => isTryCoreError(e, "ERR_LOCK_ABORTED"));
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(locks.acquire(["c"], { signal: pre.signal }), (e: unknown) => isTryCoreError(e, "ERR_LOCK_ABORTED"));
    releaseB();
    const release = await locks.acquire(["a", "b"], { timeoutMs: 50 });
    release();
    release();
    assert.equal(locks.isLocked("b"), false);
  });
});
