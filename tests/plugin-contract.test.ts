import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoRuntimeApi } from "../server/paseo-host-adapter.ts";
import { runtimeApp } from "./setup.ts";

const { default: contribute } = await import("../index.server.ts");
const { NodeFsGitAdapter } = await import("../server/node-fs-git-adapter.ts");
const { PaseoDaemonHostAdapter } = await import("../server/paseo-host-adapter.ts");
const { trySettings } = await import("../shared/settings.ts");
const rpc = await import("../shared/contracts.ts");
const modules = join(runtimeApp, "node_modules");
const old = "2000-01-01T00:00:00Z";
const done = { hasMore: false, nextCursor: null };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function fixture(testCase: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(join(tmpdir(), "paseo-try-test-"));
  try { await testCase(root); } finally { await fs.rm(root, { recursive: true, force: true }); }
}
function workspace(cwd: string) {
  return { id: "ws", projectId: "p", projectRootPath: cwd, workspaceDirectory: cwd, name: "ws",
    workspaceKind: "directory" as const, status: "done" as const, archivingAt: null, activityAt: old, statusEnteredAt: old, scripts: [] };
}
type Api = PaseoRuntimeApi;
function harness(root: string, intervalMs?: number, setup = contribute) {
  const triesRoot = join(root, "tries"), codeRoot = join(root, "code"), trashRoot = join(root, "trash");
  const values = trySettings.schema.parse({ triesRoot, codeRoot, trashRoot, extraCodeRoots: [], autoGitInit: false });
  const calls: string[] = [];
  const hooks = new Map<string, (payload: unknown, ctx: { paseo: Api; signal: AbortSignal }) => Promise<void>>();
  const handlers = new Map<string, (value: unknown) => Promise<unknown>>();
  let observations = 0;
  const api: Api = {
    projects: { list: async () => { observations++; return { projects: [] }; } },
    workspaces: { list: async () => ({ entries: [], pageInfo: done }), archive: async id => {
      calls.push("archive " + id); return { archivedAt: old, error: null };
    }, open: async ({ cwd }) => ({ id: "ws", projectId: "p", refresh: async () => null, setTitle: async () => {},
      agents: { create: async ({ config }) => {
        await hook("agent.create.before");
        calls.push("agent " + config.provider + " " + cwd);
        return { id: "agent" };
      } },
    }) },
    agents: { list: async () => ({ entries: [], pageInfo: done }) },
    terminals: { list: async () => ({ entries: [] }) },
    hosts: { list: async () => ({ self: { serverId: "daemon" } }) },
    config: { get: async () => ({ config: { agentProfiles: [{ id: "default", provider: "mock", model: "model" }] } }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  };
  const settingsIds: string[] = [];
  const server: PluginServerContext = {
    registerSettings(def) {
      settingsIds.push(def.id);
      return { read: async () => ({ status: "ready", values: def.schema.parse(values) }) };
    },
    addHook(name, fn) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle(contract, fn) { handlers.set(contract.name, async value => contract.output.parse(await fn(contract.input.parse(value), { paseo: api }))); },
  };
  const close = setup(server, { home: root, paseoHome: root, paseoBin: join(root, "mock-cli"), intervalMs,
    runCli: async (_bin, args) => { calls.push(args.join(" ")); } });
  function hook(name: string, signal = AbortSignal.timeout(1000)) {
    const handler = hooks.get(name);
    assert.ok(handler);
    return handler({}, { paseo: api, signal });
  }
  async function invoke<T>(contract: { name: string; output: { parse(value: unknown): T } }, input: unknown): Promise<T> {
    const handler = handlers.get(contract.name);
    assert.ok(handler);
    return contract.output.parse(await handler(input));
  }
  return { invoke, api, calls, close, hook, hooks, handlers, settingsIds, root, triesRoot, codeRoot, trashRoot, values, observations: () => observations };
}
type Harness = ReturnType<typeof harness>;
async function plugin(testCase: (h: Harness) => Promise<void>, intervalMs?: number) {
  await fixture(async root => {
    const h = harness(root, intervalMs);
    try {
      await Promise.all([fs.mkdir(h.triesRoot), fs.mkdir(h.codeRoot), fs.writeFile(join(root, "server-id"), "daemon\n")]);
      await testCase(h);
    } finally { h.close(); }
  });
}
function git(dir: string, ...args: string[]) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function initRepo(dir: string) {
  git(dir, "init", "-q");
  git(dir, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "seed", "--allow-empty");
}
function registered(h: Harness, path: string) {
  h.api.projects.list = async () => ({ projects: [{ projectId: "p", projectRootPath: path, projectKind: "directory", projectDisplayName: "project" }] });
  h.api.workspaces.list = async () => ({ entries: [workspace(path)], pageInfo: done });
}
test("settings enforce defaults, cleanup choices and integral idle thresholds", () => fixture(async () => {
  assert.deepEqual(trySettings.schema.parse({}), { triesRoot: "~/src/tries", codeRoot: "~/documents/code", extraCodeRoots: [],
    trashRoot: "", autoGitInit: true, leaveSymlinkOnGraduate: true, shiftEnterAgentProfile: "auto",
    autoArchiveEnabled: true, autoArchiveIdleHours: 12, cleanupDefaultMode: "trash" });
  for (const value of [0, 1.5, 721]) assert.throws(() => trySettings.schema.parse({ autoArchiveIdleHours: value }));
  assert.throws(() => trySettings.schema.parse({ cleanupDefaultMode: "hard_delete" }));
  assert.throws(() => rpc.tryExecuteIntentRpc.input.parse({ action: "checkout_pr", remoteUrl: "x", prNumber: -1 }));
}));
test("catalog previews and six registered RPCs round-trip through their actual Zod contracts", () => plugin(async h => {
  const preview = async (query: string) => (await h.invoke(rpc.tryCatalogQueryRpc, { query })).synthesizedAction;
  const create = await preview("demo");
  assert.ok(create?.action === "create");
  await fs.symlink(join(h.root, "absent"), create.targetPath);
  const next = await preview("demo");
  assert.ok(next?.action === "create");
  assert.equal(next.basename, create.basename + "-2");
  const result = await h.invoke(rpc.tryExecuteIntentRpc, next);
  assert.equal(result.cwd, next.targetPath);
  assert.equal(result.createdNew, true);
  const catalog = await h.invoke(rpc.tryCatalogQueryRpc, {});
  assert.equal(catalog.stats.totalTries, 1);
  assert.equal(catalog.entries[0].item.realPath, result.cwd);
  assert.equal(catalog.quarantinedCount, 1);
  assert.equal((await preview("gh:example/project nick"))?.action, "clone");
  const pr = await preview("https://github.com/example/project/pull/42");
  assert.ok(pr?.action === "checkout_pr");
  assert.equal(pr.prNumber, 42);
  assert.ok(pr.targetPath.endsWith("-project-pr-42"));
  assert.equal((await h.invoke(rpc.tryExecuteIntentRpc, { action: "open", targetPath: result.cwd })).createdNew, false);
  const renamed = await h.invoke(rpc.tryRenameRpc, { targetPath: result.cwd, newBasename: "renamed" });
  const graduated = await h.invoke(rpc.tryGraduateRpc, { sourcePath: renamed.newPath, targetName: "final" });
  assert.equal(graduated.movedVia, "rename");
  assert.equal(graduated.symlinkWarning, null);
  const removed = await h.invoke(rpc.tryCleanupRpc, { targetPaths: [renamed.newPath], mode: "unlink_alias" });
  assert.equal(removed.processed[0].outcome, "unlinked");
  assert.ok((await fs.stat(graduated.newPath)).isDirectory());
  await assert.rejects(fs.lstat(renamed.newPath), { code: "ENOENT" });
  const sweep = await h.invoke(rpc.trySweepNowRpc, {});
  assert.deepEqual(sweep, { candidates: [], decisions: [], dryRun: true, observationComplete: true, execution: null });
}));
test("looping and dangling children are quarantined and an occupied graduate target precedes any host detach", () => plugin(async h => {
  const src = join(h.triesRoot, "src");
  const dst = join(h.codeRoot, "taken");
  await fs.mkdir(src);
  await fs.symlink("missing", dst);
  await fs.symlink("loop", join(h.triesRoot, "loop"));
  registered(h, src);
  const fsPort = new NodeFsGitAdapter(h.root);
  assert.equal(await fsPort.exists("~/tries/loop"), false);
  assert.equal(await fsPort.lexists("~/tries/loop"), true);
  assert.ok((await fsPort.lstatEntry("~/tries/loop"))?.isSymlink);
  assert.equal(await fsPort.lexists("~/tries/loop/child"), false);
  assert.equal(await fsPort.lstatEntry("~/tries/loop/child"), null);
  assert.equal(await fsPort.lexists("~/code/taken"), true);
  assert.equal(await fsPort.exists("~/code/taken"), false);
  for (const [root, name] of [[h.triesRoot, "loop"], [h.codeRoot, "taken"]]) {
    const bad = (await fsPort.listEntries(root)).find(row => row.name === name);
    assert.equal(bad?.brokenSymlink, true);
    assert.equal(bad?.realPath, null);
  }
  await assert.rejects(h.invoke(rpc.tryGraduateRpc, { sourcePath: src, targetName: "taken" }), { code: "ERR_TARGET_EXISTS" });
  assert.deepEqual(h.calls, []);
}));
test("Git inspection stops at directory boundaries, blocks unsupported main repos, and graduates a linked worktree", () => plugin(async h => {
  initRepo(h.root);
  const fsPort = new NodeFsGitAdapter();
  assert.equal((await fsPort.inspectLayout(h.triesRoot)).kind, "non_git");
  const main = join(h.triesRoot, "main");
  await fs.mkdir(main);
  initRepo(main);
  await fs.writeFile(join(main, ".gitmodules"), "");
  assert.equal((await fsPort.inspectLayout(main)).kind, "submodule_or_unsupported");
  await assert.rejects(h.invoke(rpc.tryGraduateRpc, { sourcePath: main, targetName: "m" }), { code: "ERR_UNSUPPORTED_GIT_LAYOUT" });
  await fs.unlink(join(main, ".gitmodules"));
  const linked = join(h.triesRoot, "linked");
  await fsPort.addWorktree({ repoDir: main, targetDir: linked, branchName: "topic" });
  assert.equal((await fsPort.inspectLayout(main)).kind, "repo_with_linked_worktrees");
  await assert.rejects(h.invoke(rpc.tryGraduateRpc, { sourcePath: main, targetName: "m" }), { code: "ERR_UNSUPPORTED_GIT_LAYOUT" });
  assert.deepEqual(h.calls, []);
  assert.equal((await fsPort.inspectLayout(linked)).mainRepoRoot, main);
  const moved = await h.invoke(rpc.tryGraduateRpc, { sourcePath: linked, targetName: "promoted" });
  assert.equal(moved.movedVia, "git_worktree_move");
  assert.equal(git(moved.newPath, "branch", "--show-current"), "topic");
  assert.ok(git(main, "worktree", "list", "--porcelain").includes("worktree " + moved.newPath));
}));
test("cut worktree preview selects a formal repo and matches the resulting branch and path", () => plugin(async h => {
  const main = join(h.codeRoot, "fleet");
  await fs.mkdir(main);
  initRepo(main);
  const { synthesizedAction: action } = await h.invoke(rpc.tryCatalogQueryRpc, { query: "wt flt bug" });
  assert.ok(action?.action === "cut_worktree");
  assert.equal(action.sourceRepo, main);
  const result = await h.invoke(rpc.tryExecuteIntentRpc, action);
  assert.equal(result.cwd, action.targetPath);
  assert.equal(git(result.cwd, "branch", "--show-current"), action.branchName);
}));
test("recent shallow child blocks otherwise idle project; background ticks only discover candidates", () => plugin(async h => {
  const dir = join(h.triesRoot, "idle"), src = join(dir, "src"), file = join(src, "file");
  await fs.mkdir(src, { recursive: true });
  await fs.writeFile(file, "edit");
  await fs.utimes(dir, 1, 1);
  await fs.utimes(src, 1, 1);
  await delay(25);
  assert.equal(h.observations(), 0);
  registered(h, dir);
  const blocked = await h.invoke(rpc.trySweepNowRpc, {});
  assert.ok(blocked.decisions[0].reasons.includes("recently_active"));
  await fs.utimes(file, 1, 1);
  let count = 0;
  for (let attempt = 0; !count && attempt < 50; attempt++) {
    await delay(10);
    count = (await h.invoke(rpc.tryCatalogQueryRpc, {})).idleCandidateCount;
  }
  assert.equal(count, 1);
  assert.deepEqual(h.calls, []);
  h.api.workspaces.archive = async id => {
    h.calls.push("archive " + id);
    h.api.workspaces.list = async () => ({ entries: [], pageInfo: done });
    return { archivedAt: old, error: null };
  };
  const explicit = await h.invoke(rpc.trySweepNowRpc, { dryRun: false, projectIds: ["p"] });
  assert.deepEqual(explicit.execution?.stowedProjectIds, ["p"]);
  assert.deepEqual(h.calls, ["archive ws", "project delete p --home " + h.root + " --json"]);
}, 5));
test("SDK pagination includes background rows; partial observations and repeated cursors fail closed", () => plugin(async h => {
  let pages = 0;
  h.api.workspaces.list = async options => {
    assert.equal(options.includeBackground, true);
    const second = options.page?.cursor === "ws-next";
    pages++;
    return { entries: [{ ...workspace(second ? join(h.root, ".paseo/worktrees/x") : h.triesRoot),
      id: second ? "hidden" : "ws", pinnedAt: "invalid-date", archivingAt: "invalid-date", background: second,
      scripts: [{ lifecycle: "running" }], lastUserMessageAt: "2025-02-02" }],
      pageInfo: second ? done : { hasMore: true, nextCursor: "ws-next" } };
  };
  h.api.agents.list = async options => {
    assert.equal(options.includeBackground, true);
    if (options.page?.cursor !== "agent-next") return { entries: [], pageInfo: { hasMore: true, nextCursor: "agent-next" } };
    return { entries: [{ agent: { id: "a", workspaceId: "hidden", cwd: h.triesRoot, status: "idle", createdAt: old,
      updatedAt: old, lastActivityAt: "2023-02-02", requiresAttention: true, pendingPermissions: [{}], attentionReason: "finished" } }], pageInfo: done };
  };
  const adapter = new PaseoDaemonHostAdapter(h.api, { paseoHome: h.root });
  const observed = await adapter.observe();
  assert.equal(pages, 2);
  assert.equal(observed.observationComplete, true);
  const w = observed.workspaces[1], a = observed.agents[0];
  assert.equal(w.pinnedAt, 1);
  assert.equal(w.archivingAt, 1);
  assert.equal(w.activityAtMs, Date.parse("2025-02-02"));
  assert.ok(w.isPaseoManagedWorktree && w.hasRunningScripts && w.isBackground);
  assert.ok(a.requiresAttention && a.isBackground);
  assert.equal(a.pendingPermissionCount, 1);
  assert.equal(a.activityAtMs, Date.parse("2023-02-02"));
  h.api.agents.list = async options => {
    if (options.page?.cursor) throw new Error("page disconnected");
    return { entries: [], pageInfo: { hasMore: true, nextCursor: "agent-next" } };
  };
  h.api.terminals.list = async () => { throw new Error("terminal disconnected"); };
  let partial = await adapter.observe();
  assert.equal(partial.observationComplete, false);
  assert.match(partial.errors.join(" "), /page disconnected/);
  assert.match(partial.errors.join(" "), /terminal disconnected/);
  h.api.workspaces.list = async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "stuck" } });
  partial = await adapter.observe();
  assert.match(partial.errors.join(" "), /pagination cursor/i);
}));
test("CLI bridge pins daemon self before invoking project delete and strips PASEO_HOST", () => plugin(async h => {
  const previous = process.env.PASEO_HOST;
  const calls: string[][] = [];
  const bin = join(h.root, "mock-cli");
  const host = new PaseoDaemonHostAdapter(h.api, { paseoHome: h.root, paseoBin: bin, runCli: async (file, args, env) => {
    assert.equal(file, bin);
    assert.equal("PASEO_HOST" in env, false);
    calls.push(args);
  } });
  try {
    process.env.PASEO_HOST = "other-host";
    for (const id of ["other", "", "   "]) {
      h.api.hosts.list = async () => ({ self: { serverId: id } });
      await assert.rejects(host.unregisterProjectKeepFiles("p"), { code: "ERR_DAEMON_IDENTITY_MISMATCH" });
    }
    h.api.hosts.list = async () => { throw new Error("offline"); };
    await assert.rejects(host.unregisterProjectKeepFiles("p"), { code: "ERR_DAEMON_IDENTITY_MISMATCH" });
    h.api.hosts.list = async () => ({ self: { serverId: "daemon" } });
    await fs.unlink(join(h.root, "server-id"));
    await assert.rejects(host.unregisterProjectKeepFiles("p"), { code: "ERR_DAEMON_IDENTITY_MISMATCH" });
    assert.equal(calls.length, 0);
    await fs.writeFile(join(h.root, "server-id"), "daemon\n");
    await host.unregisterProjectKeepFiles("p");
    assert.deepEqual(calls, [["project", "delete", "p", "--home", h.root, "--json"]]);
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOST;
    else process.env.PASEO_HOST = previous;
  }
}));
test("Shift+Enter can await the agent-create hook while holding lifecycle locks", () => plugin(async h => {
  const result = await h.invoke(rpc.tryExecuteIntentRpc, { action: "create", query: "spawn", spawnAgent: true });
  assert.equal(result.agentId, "agent");
  assert.deepEqual(h.calls, ["agent mock/model " + result.cwd]);
  h.api.config.get = async () => ({ config: {} });
  h.api.providers.snapshot = async () => ({ entries: [{ status: "ready", enabled: true, provider: "auto", models: [{ id: "fallback" }] }] });
  await h.invoke(rpc.tryExecuteIntentRpc, { action: "open", targetPath: result.cwd, spawnAgent: true });
  assert.equal(h.calls[1], "agent auto/fallback " + result.cwd);
}));
test("all waiting hooks honor cancellation while an explicit cleanup owns the stow fence", () => plugin(async h => {
  const dir = join(h.triesRoot, "stow");
  await fs.mkdir(dir);
  registered(h, dir);
  let entered!: () => void, release!: () => void;
  const archiving = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  h.api.workspaces.archive = async () => {
    entered();
    await resume;
    h.api.workspaces.list = async () => ({ entries: [], pageInfo: done });
    return { archivedAt: old, error: null };
  };
  const stow = h.invoke(rpc.tryCleanupRpc, { mode: "stow", targetPaths: [dir] });
  try {
    await Promise.race([archiving, stow.then(() => { throw new Error("Expected archive phase"); })]);
    for (const name of ["agent.open.before", "workspace.create.before", "agent.create.before"]) {
      const abort = new AbortController();
      const waiting = h.hook(name, abort.signal);
      abort.abort();
      await assert.rejects(waiting);
    }
  } finally { release(); }
  assert.equal((await stow).processed[0].outcome, "stowed");
}));
test("real Paseo compiler builds a standalone server bundle without local dependencies", () => fixture(async root => {
  const copy = join(root, "plugin");
  await fs.mkdir(copy);
  for (const path of ["index.server.ts", "shared", "server", "paseo-plugin.json"]) {
    await fs.cp(join(process.cwd(), path), join(copy, path), { recursive: true });
  }
  await assert.rejects(fs.stat(join(copy, "node_modules")), { code: "ENOENT" });
  const { compileDirectoryPlugin } = await import(join(modules, "@getpaseo/server/dist/server/server/plugins/compiler.js"));
  const result = await compileDirectoryPlugin(copy, "0.15.2");
  assert.equal(result.manifest.id, "paseo-try");
  assert.ok(result.serverBundle?.length > 0);
  const { evaluateBundle } = await import(join(modules, "@getpaseo/server/dist/server/server/plugins/bundle-evaluator.js"));
  const { pluginHookRegistry } = await import(join(modules, "@getpaseo/plugin/dist/server/lifecycle.js"));
  const setup = evaluateBundle(result.serverBundle);
  const h = harness(root, 5, setup);
  assert.equal(typeof h.close, "function");
  try {
    assert.deepEqual(h.settingsIds, ["try"]);
    assert.deepEqual([...h.handlers.keys()].sort(), [
      "try.catalog.query", "try.intent.execute", "try.lifecycle.cleanup", "try.lifecycle.graduate",
      "try.lifecycle.rename", "try.sweeper.run",
    ]);
    assert.deepEqual([...h.hooks.keys()].sort(), ["agent.create.before", "agent.open.before", "workspace.create.before"]);
    for (const name of h.hooks.keys()) assert.equal(pluginHookRegistry[name].waits, true);
    await h.hook("agent.open.before");
    for (let i = 0; h.observations() === 0 && i < 50; i++) await delay(10);
    assert.ok(h.observations() > 0);
  } finally { h.close(); }
  assert.equal(h.hooks.size, 0);
  const stoppedAt = h.observations();
  await delay(30);
  assert.equal(h.observations(), stoppedAt);
}));
test("clone and PR checkout execute against an isolated Git remote, then trash preserves the clone", () => plugin(async h => {
  const origin = join(h.root, "origin");
  await fs.mkdir(origin);
  initRepo(origin);
  const base = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "-qb", "contribution");
  await fs.writeFile(join(origin, "pr"), "contribution");
  git(origin, "add", "pr");
  git(origin, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "PR");
  git(origin, "update-ref", "refs/pull/7/head", "HEAD");
  git(origin, "checkout", "-q", "--detach", base);
  const remoteUrl = "https://example.invalid/fixture/origin.git";
  const changes: Record<string, string> = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url." + origin + ".insteadOf",
    GIT_CONFIG_VALUE_0: remoteUrl, GIT_ALLOW_PROTOCOL: "file" };
  const previous = new Map(Object.keys(changes).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, changes);
    const cloned = await h.invoke(rpc.tryExecuteIntentRpc, { action: "clone", remoteUrl });
    assert.equal(git(cloned.cwd, "rev-parse", "HEAD"), base);
    const checked = await h.invoke(rpc.tryExecuteIntentRpc, { action: "checkout_pr", remoteUrl, prNumber: 7 });
    assert.equal(git(checked.cwd, "branch", "--show-current"), "pr-7");
    assert.equal(await fs.readFile(join(checked.cwd, "pr"), "utf8"), "contribution");
    const result = await h.invoke(rpc.tryCleanupRpc, { mode: "trash", targetPaths: [cloned.cwd] });
    assert.equal(result.processed[0].outcome, "trashed");
    const path = result.processed[0].trashedTo;
    assert.ok(path?.startsWith(h.trashRoot + "/"));
    assert.equal(git(path!, "rev-parse", "HEAD"), base);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}));
test("disabled background discovery avoids host reads and plugin cleanup stops future ticks", () => plugin(async h => {
  h.values.autoArchiveEnabled = false;
  await h.hook("workspace.create.before");
  await delay(30);
  assert.equal(h.observations(), 0);
  h.values.autoArchiveEnabled = true;
  for (let i = 0; h.observations() === 0 && i < 30; i++) await delay(10);
  assert.ok(h.observations() > 0);
  h.close();
  const finalCount = h.observations();
  await delay(30);
  assert.equal(h.observations(), finalCount);
  assert.deepEqual(h.calls, []);
}, 5));

test("missing and empty create queries open dated untitled tries", () => plugin(async h => {
  for (const input of [{ action: "create" }, { action: "create", query: "" }]) {
    const result = await h.invoke(rpc.tryExecuteIntentRpc, input);
    assert.match(result.cwd.slice(h.triesRoot.length), /^\/\d{4}-\d{2}-\d{2}-untitled(?:-2)?$/);
    assert.ok(result.createdNew && (await fs.stat(result.cwd)).isDirectory());
  }
}));

test("a missing project listing returns an incomplete sweep decision and skips execution", () => plugin(async h => {
  let attempts = 0;
  h.api.projects.list = async () => { attempts++; throw new Error("project listing unavailable"); };
  h.api.workspaces.list = async () => ({ entries: [workspace(h.triesRoot)], pageInfo: done });
  for (const dryRun of [true, false]) {
    const report = await h.invoke(rpc.trySweepNowRpc, { dryRun });
    assert.equal(report.observationComplete, false);
    assert.deepEqual(report.candidates, []);
    assert.equal(report.decisions[0].projectRootPath, "");
    assert.ok(report.decisions[0].reasons.includes("observation_incomplete"));
    assert.equal(report.execution, null);
  }
  assert.equal(attempts, 2);
  assert.deepEqual(h.calls, []);
}));

test("a probe follows the root alias and blocks stow after the target directory changes", () => plugin(async h => {
  const real = join(h.triesRoot, "real"), alias = join(h.triesRoot, "alias");
  await fs.mkdir(real);
  await fs.symlink(real, alias);
  await fs.lutimes(alias, 1, 1);
  await fs.utimes(real, 1, 1);
  registered(h, alias);
  const adapter = new NodeFsGitAdapter(h.root);
  assert.equal((await h.invoke(rpc.trySweepNowRpc, {})).candidates.length, 1);
  const now = Math.floor(Date.now() / 1000);
  await fs.utimes(real, now, now);
  const probe = await adapter.probeShallowActivity(alias);
  assert.ok(probe.complete);
  assert.equal(probe.maxMtimeMs, now * 1000);
  const sweep = await h.invoke(rpc.trySweepNowRpc, { dryRun: false });
  assert.equal(sweep.candidates.length, 0);
  assert.ok(sweep.decisions[0].reasons.includes("recently_active"));
  assert.deepEqual(h.calls, []);
  await fs.rmdir(real);
  assert.equal((await adapter.probeShallowActivity(alias)).complete, false);
  await fs.symlink(alias, real);
  assert.equal((await adapter.probeShallowActivity(alias)).complete, false);
}));

test("orphaned worktrees and damaged Git markers require forced cleanup and reject moves", () => plugin(async h => {
  const main = join(h.root, "main"), orphan = join(h.triesRoot, "orphan"), damaged = join(h.triesRoot, "damaged");
  await fs.mkdir(main);
  initRepo(main);
  const adapter = new NodeFsGitAdapter(h.root);
  await adapter.addWorktree({ repoDir: main, targetDir: orphan, branchName: "topic" });
  await fs.rm(main, { recursive: true });
  await fs.mkdir(damaged);
  await fs.writeFile(join(damaged, ".git"), "invalid git marker");
  for (const path of [orphan, damaged]) {
    await fs.writeFile(join(path, "uncommitted"), "keep this");
    assert.deepEqual(await adapter.inspectLayout(path), { kind: "submodule_or_unsupported", isRepo: true,
      isWorktree: false, isDirty: null, mainRepoRoot: null, worktreeCount: 0 });
    await assert.rejects(h.invoke(rpc.tryGraduateRpc, { sourcePath: path, targetName: "moved" }), { code: "ERR_UNSUPPORTED_GIT_LAYOUT" });
    await assert.rejects(h.invoke(rpc.tryRenameRpc, { targetPath: path, newBasename: "renamed" }), { code: "ERR_UNSUPPORTED_GIT_LAYOUT" });
    const cleanup = (forceDirty: boolean) => h.invoke(rpc.tryCleanupRpc, { targetPaths: [path], mode: "trash", forceDirty });
    const blocked = await cleanup(false);
    assert.equal(blocked.blocked[0].code, "ERR_DIRTY_WORKTREE");
    assert.deepEqual(blocked.processed, []);
    const forced = await cleanup(true);
    assert.deepEqual(forced.blocked, []);
    const moved = forced.processed[0];
    assert.ok(moved.outcome === "trashed" && moved.trashedTo);
    assert.equal(await fs.readFile(join(moved.trashedTo, "uncommitted"), "utf8"), "keep this");
    assert.equal(await adapter.lexists(path), false);
  }
}));

for (const mode of ["sweep", "cleanup"] as const) {
  test(mode + " refreshes the cached count before returning", () => plugin(async h => {
    const dir = join(h.triesRoot, "idle");
    await fs.mkdir(dir);
    await fs.utimes(dir, 1, 1);
    const remaining = join(h.triesRoot, "other");
    await fs.mkdir(remaining);
    await fs.utimes(remaining, 1, 1);
    registered(h, dir);
    const list = h.api.projects.list;
    const other = { projectId: "other", projectRootPath: remaining, projectKind: "directory" as const, projectDisplayName: "other" };
    let afterUnregister = 0;
    h.api.projects.list = async () => {
      if (h.calls.length === 0) return { projects: [...(await list()).projects, other] };
      afterUnregister++;
      return { projects: [other] };
    };
    h.api.workspaces.archive = async () => {
      h.api.workspaces.list = async () => ({ entries: [], pageInfo: done });
      return { archivedAt: old, error: null };
    };
    if (mode === "sweep") {
      const result = await h.invoke(rpc.trySweepNowRpc, { dryRun: false, projectIds: ["p"] });
      assert.deepEqual(result.execution?.stowedProjectIds, ["p"]);
    } else {
      const result = await h.invoke(rpc.tryCleanupRpc, { mode: "stow", targetPaths: [dir] });
      assert.equal(result.processed[0].outcome, "stowed");
    }
    assert.equal(afterUnregister, 1);
    assert.equal((await h.invoke(rpc.tryCatalogQueryRpc, {})).idleCandidateCount, 1);
  }));
}

test("a refresh requested during a background observation publishes the post-stow count", () => fixture(async root => {
  const { SweeperScheduler } = await import("../server/sweeper-scheduler.ts");
  let scanning!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { scanning = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const plan = { projectId: "p", projectRootPath: root, archiveWorkspaceIds: [], unregisterProjectAfterArchive: true as const };
  let candidates = [plan];
  let reads = 0;
  const scheduler = new SweeperScheduler(async () => ({
    async computeCandidates() {
      const snapshot = candidates;
      if (++reads === 1) { scanning(); await resume; }
      return { candidates: snapshot, decisions: [], observationComplete: true };
    },
  }));
  try {
    const before = scheduler.tick();
    await entered;
    candidates = [];
    const after = scheduler.refresh();
    release();
    await Promise.all([before, after]);
    assert.equal(reads, 2);
    assert.equal(scheduler.idleCandidateCount, 0);
  } finally { release(); scheduler.close(); }
}));

test("a broken index on a main repo preserves linked worktree protection even for forced cleanup", () => plugin(async h => {
  const main = join(h.triesRoot, "main"), linked = join(h.triesRoot, "linked");
  await fs.mkdir(main);
  initRepo(main);
  const adapter = new NodeFsGitAdapter(h.root);
  await adapter.addWorktree({ repoDir: main, targetDir: linked, branchName: "topic" });
  await fs.writeFile(join(main, ".git/index"), "invalid index");
  const layout = await adapter.inspectLayout(main);
  assert.equal(layout.kind, "repo_with_linked_worktrees");
  assert.equal(layout.isDirty, null);
  const result = await h.invoke(rpc.tryCleanupRpc, { mode: "hard_delete", targetPaths: [main], forceDirty: true });
  assert.equal(result.blocked[0].code, "ERR_UNSUPPORTED_GIT_LAYOUT");
  assert.equal(git(linked, "branch", "--show-current"), "topic");
}));
