import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncLockRegistry, LifecycleService, formatDatePrefix, prepareCloneDirectory, dirnamePosix } from "../shared/try-core/index.ts";
import { NodeFsGitAdapter } from "../server/node-fs-git-adapter.ts";
import { FakeGit, FakeHost, MemoryFs } from "./fakes.ts";

const input = { remoteUrl: "https://github.com/example/demo.git", slug: "test" };
const defaults = { autoGitInit: false, now: () => 43200000, assertUnprotected: async () => {} };

async function onDisk(run: (fs: NodeFsGitAdapter, root: string, locks: AsyncLockRegistry) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "clone-test-"));
  const fs = new NodeFsGitAdapter();
  try {
    await run(fs, await fs.realpath(dir), new AsyncLockRegistry());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

for (const failure of ["false", "throw", "swap", "sentinel"]) {
  test("F03 partial initialization retains foreign entries on " + failure, () =>
    onDisk(async (fs, triesRoot, locks) => {
      const create = fs.mkdirExclusive.bind(fs);
      let foreign = "";
      fs.mkdirExclusive = async (...args) => {
        const [path] = args;
        if (failure === "sentinel" ? !path.includes("/.owner-") : !path.endsWith("/repo")) return create(...args);
        foreign = path;
        if (failure === "swap") {
          await create(...args);
          await fs.rename(path, path + "-moved");
        }
        await mkdir(path);
        await writeFile(path + "/note", "foreign");
        if (failure === "throw") throw new Error("EIO");
        return failure === "swap";
      };
      fs.cloneRepository = async () => { throw new Error("unsafe clone"); };
      await assert.rejects(prepareCloneDirectory({ ...defaults, fs, git: fs, locks, triesRoot }, input),
        (err: Error) => err.message !== "unsafe clone");
      assert.ok(foreign);
      assert.equal(await fs.lexists(foreign + "/note"), true);
      assert.equal(locks.reservations.hasConflictingReservation(dirnamePosix(foreign)), false);
    }));
}

for (const phase of ["timeout", "success", "placeholder"]) {
  test("F03 inner same-inode swap before " + phase, async () => {
    const fs = new MemoryFs();
    const git = new FakeGit(fs);
    let repo = "";
    function swap() {
      const ino = fs.lstatEntrySync(repo)!.ino!;
      fs.addDir(repo, { ino });
      fs.addFile(repo + "/foreign");
    }
    git.cloneRepository = async ({targetDir}) => {
      repo = targetDir;
      if (phase !== "placeholder") swap();
      if (phase === "timeout") throw new Error("timeout");
      return { branch: "main" };
    };
    const remove = fs.rmdirEmpty.bind(fs);
    fs.rmdirEmpty = async path => {
      await remove(path);
      if (phase === "placeholder" && !path.includes(".paseo-try-clone-")) swap();
    };
    const locks = new AsyncLockRegistry();
    await assert.rejects(prepareCloneDirectory({ ...defaults, fs, git, locks, triesRoot: "/tries" }, input),
      phase === "timeout" ? /timeout/ : { code: "ERR_SOURCE_REPLACED" });
    assert.ok(fs.nodes.has(repo + "/foreign"));
    assert.equal(locks.reservations.hasConflictingReservation(dirnamePosix(repo)), false);
  });
}

test("F03 reserves canonical and raw staging box and preserves unrelated sibling", () =>
  onDisk(async (fs, root, locks) => {
    const triesRoot = root + "/alias";
    await mkdir(root + "/real");
    await symlink(root + "/real", triesRoot, "junction");
    const competitor = new LifecycleService({ fs, git: fs, locks, host: new FakeHost() }, {
      triesRoot: root + "/real", codeRoot: root + "/code", trashRoot: root + "/trash",
    });
    let box = "";
    fs.cloneRepository = async ({ targetDir }) => {
      assert.deepEqual(await fs.listEntries(targetDir), []);
      box = await fs.realpath(dirnamePosix(targetDir));
      await assert.rejects(competitor.renameEntry({ targetPath: box, newBasename: "taken" }),
        { code: "ERR_CONCURRENT_HOST_CHANGE" });
      assert.equal(locks.reservations.tryReserve([box], "competitor"), null);
      assert.ok(locks.reservations.hasConflictingReservation(box.replace("/real/", "/alias/")));
      await writeFile(box + "/foreign", "note");
      await writeFile(targetDir + "/ok", "ok");
      return { branch: "main" };
    };
    const result = await prepareCloneDirectory({ ...defaults, fs, git: fs, locks, triesRoot }, input);
    assert.ok(await fs.lexists(result.cwd + "/ok"));
    assert.ok(await fs.lexists(box + "/foreign"));
    assert.equal(locks.reservations.hasConflictingReservation(box), false);
  }));

test("F03 no exclusive create capability leaves a foreign placeholder untouched", async () => {
  const fs = new MemoryFs();
  const git = new FakeGit(fs);
  const mkdir = fs.mkdir.bind(fs);
  let attempted = false;
  Object.assign(fs, { mkdirExclusive: undefined });
  fs.mkdir = async path => {
    if (path !== "/tries") attempted = true;
    return mkdir(path);
  };
  await assert.rejects(prepareCloneDirectory({ ...defaults, fs, git, locks: new AsyncLockRegistry(), triesRoot: "/tries" }, input));
  assert.equal(attempted, false);
});

test("F03 a missing pin cannot authorize cleanup or publication", () =>
  onDisk(async (fs, triesRoot, locks) => {
    const create = fs.mkdirExclusive.bind(fs);
    let unproven = "";
    fs.mkdirExclusive = (...args) => {
      if (!args[0].endsWith("/repo")) return create(...args);
      unproven = args[0];
      return create(unproven);
    };
    fs.cloneRepository = async () => { throw new Error("must not clone"); };
    await assert.rejects(prepareCloneDirectory({ ...defaults, fs, git: fs, locks, triesRoot }, input), { code: "ERR_SOURCE_REPLACED" });
    assert.ok(unproven && await fs.lexists(unproven));
    assert.equal(locks.reservations.hasConflictingReservation(unproven), false);
  }));

test("F03 replaced empty clone target survives exact inode reuse", async () => {
  const fs = new MemoryFs();
  const git = new FakeGit(fs);
  const target = "/tries/" + formatDatePrefix(defaults.now()) + "-test";
  git.cloneRepository = async () => {
    fs.addDir(target, { ino: fs.lstatEntrySync(target)!.ino! });
    throw new Error("timeout");
  };
  await assert.rejects(prepareCloneDirectory({ ...defaults, fs, git, locks: new AsyncLockRegistry(), triesRoot: "/tries" }, input), /timeout/);
  assert.ok(fs.nodes.has(target));
});
