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
const { TryCoreError } = await import("../shared/try-core/index.ts");
type TryCoreErr = InstanceType<typeof TryCoreError>;
const { NodeFsGitAdapter } = await import("../server/node-fs-git-adapter.ts");
const { PaseoDaemonHostAdapter } = await import("../server/paseo-host-adapter.ts");
const { trySettings } = await import("../shared/settings.ts");
const rpc = await import("../shared/contracts.ts");
const modules = join(runtimeApp, "node_modules");
const { pluginHookRegistry } = await import(join(modules, "@getpaseo/plugin/dist/server/lifecycle.js")) as {
  pluginHookRegistry: Record<string, { waits: boolean }>;
};
const { validateBeforeResult } = await import(join(modules, "@getpaseo/server/dist/server/server/plugins/lifecycle/index.js")) as {
  validateBeforeResult(name: string, input: unknown, output: unknown): Promise<Record<string, unknown>>;
};
const SUPPORTS_V20_HOOKS = Object.hasOwn(pluginHookRegistry, "terminal.create.before");
const old = "2000-01-01T00:00:00Z";
const done = { hasMore: false, nextCursor: null };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function fixture(testCase: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(join(tmpdir(), "paseo-try-test-"));
  try { await testCase(root); } finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 }); }
}
function workspace(cwd: string) {
  return { id: "ws", projectId: "p", projectRootPath: cwd, workspaceDirectory: cwd, name: "ws",
    workspaceKind: "directory" as const, status: "done" as const, archivingAt: null, activityAt: old, statusEnteredAt: old, scripts: [] };
}
type Api = PaseoRuntimeApi;
function harness(root: string, intervalMs?: number, setup = contribute, extraOptions: { deferredPollIntervalMs?: number; deferredSettleMs?: number } = {}) {
  const triesRoot = join(root, "tries"), codeRoot = join(root, "code"), trashRoot = join(root, "trash");
  const values = trySettings.schema.parse({ triesRoot, codeRoot, trashRoot, extraCodeRoots: [], autoGitInit: false });
  const calls: string[] = [];
  const hooks = new Map<string, (payload: unknown, ctx: { paseo: Api; signal: AbortSignal }) => unknown>();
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
  let beforeSettingsRead: (() => void) | undefined;
  const server: PluginServerContext = {
    registerSettings(def) {
      settingsIds.push(def.id);
      return { read: async () => { beforeSettingsRead?.(); return { status: "ready", values: def.schema.parse(values) }; } };
    },
    addHook(name, fn) {
      if (!Object.hasOwn(pluginHookRegistry, name)) throw new Error("Unknown lifecycle hook: " + name);
      hooks.set(name, fn);
      return () => { hooks.delete(name); };
    },
    handle(contract, fn) { handlers.set(contract.name, async value => contract.output.parse(await fn(contract.input.parse(value), { paseo: api }))); },
  };
  const close = setup(server, { home: root, paseoHome: root, paseoBin: join(root, "mock-cli"), intervalMs, ...extraOptions,
    runCli: async (_bin, args) => { calls.push(args.join(" ")); } });
  function hook(name: string, signal = AbortSignal.timeout(1000), payload: unknown = {}) {
    const handler = hooks.get(name);
    assert.ok(handler, `missing hook ${name}`);
    return Promise.resolve(handler(structuredClone(payload), { paseo: api, signal }));
  }
  async function beforeHook<T extends Record<string, unknown>>(name: string, request: T, signal = AbortSignal.timeout(1000)): Promise<T> {
    const handler = hooks.get(name);
    assert.ok(handler, `missing before hook ${name}`);
    const input = structuredClone(request);
    const out = await handler({ request: structuredClone(input) }, { paseo: api, signal });
    if (out === undefined) return input;
    return (await validateBeforeResult(name, input, structuredClone(out))) as T;
  }
  async function invoke<T>(contract: { name: string; output: { parse(value: unknown): T } }, input: unknown): Promise<T> {
    const handler = handlers.get(contract.name);
    assert.ok(handler);
    return contract.output.parse(await handler(input));
  }
  return { invoke, api, calls, close, hook, beforeHook, hooks, handlers, settingsIds, root, triesRoot, codeRoot, trashRoot, values,
    observations: () => observations, setBeforeSettingsRead(fn?: () => void) { beforeSettingsRead = fn; } };
}
type Harness = ReturnType<typeof harness>;
async function plugin(
  testCase: (h: Harness) => Promise<void>,
  intervalMs?: number,
  extraOptions?: { deferredPollIntervalMs?: number; deferredSettleMs?: number },
) {
  await fixture(async root => {
    const h = harness(root, intervalMs, contribute, extraOptions);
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
    autoArchiveEnabled: true, autoArchiveIdleHours: 12, cleanupDefaultMode: "trash", defaultTargetHostId: "" });
  for (const value of [0, 1.5, 721]) assert.throws(() => trySettings.schema.parse({ autoArchiveIdleHours: value }));
  assert.throws(() => trySettings.schema.parse({ cleanupDefaultMode: "hard_delete" }));
  assert.throws(() => rpc.tryExecuteIntentRpc.input.parse({ action: "checkout_pr", remoteUrl: "x", prNumber: -1 }));
}));
test("catalog previews and eight registered RPCs round-trip through their actual Zod contracts", () => plugin(async h => {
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
  const scheduled = await h.invoke(rpc.tryScheduleGraduateRpc, {
    sourcePath: result.cwd, targetName: "scheduled-demo", expectedIntentId: null,
  });
  assert.equal(scheduled.status, "armed");
  assert.equal(scheduled.targetName, "scheduled-demo");
  const catalogWithSchedule = await h.invoke(rpc.tryCatalogQueryRpc, {});
  assert.equal(catalogWithSchedule.entries[0].item.deferredGraduate?.status, "armed");
  const canceled = await h.invoke(rpc.tryCancelGraduateRpc, { sourcePath: result.cwd, expectedIntentId: scheduled.id });
  assert.equal(canceled.canceled, true);
  const catalog = await h.invoke(rpc.tryCatalogQueryRpc, {});
  assert.equal(catalog.stats.totalTries, 1);
  assert.equal(catalog.entries[0].item.realPath, result.cwd);
  assert.equal(catalog.entries[0].item.deferredGraduate ?? null, null);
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
test("STOW_FENCE_KEY blocks ONLY workspace.create.before and worktree.create.before while agent/teardown hooks do not deadlock", () => plugin(async h => {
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
    for (const name of ["workspace.create.before", "worktree.create.before"]) {
      const abort = new AbortController();
      const waiting = h.hook(name, abort.signal);
      abort.abort();
      await assert.rejects(waiting);
    }
    // Agent/terminal/teardown hooks wait on leaf FS_MOVE_FENCE_KEY (or bypass completely), never deadlocking on STOW_FENCE_KEY.
    await h.beforeHook("agent.create.before", { config: { provider: "codex", cwd: dir }, env: {} });
    await h.beforeHook("agent.open.before", {
      agentId: "ag-1", workspaceId: "ws", provider: "codex", cwd: dir,
      reason: "resume", purpose: "history", title: null, labels: {}, tools: [], env: {}, mcpServers: {},
    });
    if (SUPPORTS_V20_HOOKS) {
      await h.beforeHook("command.run.before", {
        workspaceId: "ws", cwd: dir, purpose: "teardown", command: "echo bye", env: {},
      });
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
  const setup = evaluateBundle(result.serverBundle);
  const h = harness(root, 5, setup);
  assert.equal(typeof h.close, "function");
  try {
    assert.deepEqual(h.settingsIds, ["try"]);
    assert.deepEqual([...h.handlers.keys()].sort(), [
      "try.catalog.query", "try.intent.execute", "try.lifecycle.cleanup", "try.lifecycle.graduate",
      "try.lifecycle.graduate.cancel", "try.lifecycle.graduate.schedule", "try.lifecycle.rename", "try.sweeper.run",
    ]);
    const expectedHooks = [
      "agent.archive.after",
      "agent.close.after",
      "agent.create.after",
      "agent.create.before",
      "agent.open.before",
      "agent.permission.after",
      "agent.permission.before",
      "agent.turn.after",
      "agent.turn.before",
      "workspace.archive.after",
      "workspace.create.after",
      "workspace.create.before",
      "worktree.create.after",
      "worktree.create.before",
      ...(SUPPORTS_V20_HOOKS ? ["command.run.before", "terminal.create.before"] : []),
    ].sort();
    assert.deepEqual([...h.hooks.keys()].sort(), expectedHooks);
    assert.equal(h.hooks.size, SUPPORTS_V20_HOOKS ? 16 : 14);
    for (const name of h.hooks.keys()) assert.equal(Object.hasOwn(pluginHookRegistry, name), true);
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

async function catchRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("Expected RPC invocation to reject");
}

function assertFrozenCloneDescriptors(clone: Error): void {
  assert.equal(Object.isFrozen(clone), true);
  const stackDesc = Object.getOwnPropertyDescriptor(clone, "stack");
  assert.ok(stackDesc && "value" in stackDesc);
  assert.equal(typeof stackDesc.value, "string");
  assert.equal(stackDesc.writable, false);
  assert.equal(stackDesc.configurable, false);
  const descriptors = Object.getOwnPropertyDescriptors(clone);
  for (const key of Reflect.ownKeys(descriptors)) {
    const d = Object.getOwnPropertyDescriptor(clone, key);
    assert.ok(d && "value" in d && d.writable === false && d.configurable === false, `${String(key)} must be an immutable data descriptor`);
    const v = d.value;
    const isPrimitive = v === null || (typeof v !== "object" && typeof v !== "function");
    const isFrozenDetails = key === "details" && Array.isArray(v) && Object.isFrozen(v) && v.every(item => typeof item === "string");
    assert.ok(isPrimitive || isFrozenDetails, `${String(key)} must be a primitive or frozen details string array`);
  }
  assert.throws(() => { (clone as unknown as { stack: unknown }).stack = { leak: true }; }, TypeError);
}

test("RPC wire framing preserves TryCoreError identity, frozen descriptors, defensive details, and single-frame rethrow", () => plugin(async h => {
  // Real LifecycleService ERR_TARGET_EXISTS with a misleading path containing both ERR_ACTIVE_SESSION and ERR_TARGET_EXISTS.
  const src = join(h.triesRoot, "src");
  const misleadingName = "ERR_ACTIVE_SESSION-ERR_TARGET_EXISTS";
  await fs.mkdir(src);
  await fs.mkdir(join(h.codeRoot, misleadingName));
  const targetExists = await catchRejection(h.invoke(rpc.tryGraduateRpc, { sourcePath: src, targetName: misleadingName }));
  assert.ok(targetExists instanceof TryCoreError);
  assert.equal(targetExists.code, "ERR_TARGET_EXISTS");
  assert.ok(targetExists.message.startsWith("[paseo-try:ERR_TARGET_EXISTS] "));
  assert.ok(targetExists.message.includes(misleadingName));
  assert.equal(Object.isFrozen(targetExists), true);
  assert.equal(Object.isFrozen(targetExists.details), true);

  // Real LifecycleService ERR_ACTIVE_SESSION when a workspace has an active running agent.
  const activeDir = join(h.triesRoot, "active");
  await fs.mkdir(activeDir);
  registered(h, activeDir);
  h.api.agents.list = async () => ({
    entries: [{ agent: { id: "a1", workspaceId: "ws", cwd: activeDir, status: "running", createdAt: old, updatedAt: old, requiresAttention: false, pendingPermissions: [] } }],
    pageInfo: done,
  });
  const activeErr = await catchRejection(h.invoke(rpc.tryGraduateRpc, { sourcePath: activeDir, targetName: "active-promoted" }));
  assert.ok(activeErr instanceof TryCoreError);
  assert.equal(activeErr.code, "ERR_ACTIVE_SESSION");
  assert.ok(activeErr.message.startsWith("[paseo-try:ERR_ACTIVE_SESSION] "));

  // Fresh TryCoreError whose message already begins with [paseo-try:ERR_TARGET_EXISTS] + mutable details snapshot.
  const sourceDetails = ["detail-1"];
  const prePrefixed = new TryCoreError("ERR_TARGET_EXISTS", "[paseo-try:ERR_TARGET_EXISTS] nested payload", sourceDetails);
  h.setBeforeSettingsRead(() => { throw prePrefixed; });
  const clone1 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {}));
  sourceDetails.push("mutated-after-throw");
  assert.ok(clone1 instanceof TryCoreError);
  assert.notEqual(clone1, prePrefixed);
  assert.equal(clone1.code, "ERR_TARGET_EXISTS");
  assert.equal(clone1.message, "[paseo-try:ERR_TARGET_EXISTS] [paseo-try:ERR_TARGET_EXISTS] nested payload");
  assert.deepEqual(clone1.details, ["detail-1"]);
  assert.equal(Object.isFrozen(clone1), true);
  assert.equal(Object.isFrozen(clone1.details), true);
  for (const prop of ["message", "code", "details", "stack"] as const) {
    const desc = Object.getOwnPropertyDescriptor(clone1, prop);
    assert.ok(desc && "value" in desc, `missing data descriptor for ${prop}`);
    assert.equal(desc.writable, false, `${prop} must be non-writable`);
    assert.equal(desc.configurable, false, `${prop} must be non-configurable`);
  }
  assertFrozenCloneDescriptors(clone1);

  // Rethrowing the already-framed clone returns the exact same reference (===) without double-framing.
  h.setBeforeSettingsRead(() => { throw clone1; });
  const rethrown = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {}));
  assert.equal(rethrown, clone1);
  assert.equal((rethrown as TryCoreErr).message, "[paseo-try:ERR_TARGET_EXISTS] [paseo-try:ERR_TARGET_EXISTS] nested payload");

  // Throwing any caller Error (mutable or frozen) twice produces distinct fresh frozen clones with distinct details.
  const frozenCaller = Object.freeze(new TryCoreError("ERR_INVALID_INPUT", "frozen input", []));
  h.setBeforeSettingsRead(() => { throw frozenCaller; });
  const f1 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as TryCoreErr;
  const f2 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as TryCoreErr;
  assert.notEqual(f1, frozenCaller);
  assert.notEqual(f2, frozenCaller);
  assert.notEqual(f1, f2);
  assert.equal(Object.isFrozen(f1), true);
  assert.equal(Object.isFrozen(f2), true);
  assertFrozenCloneDescriptors(f1);
  assertFrozenCloneDescriptors(f2);
  assert.notEqual(f1.details, f2.details);
  assert.equal(Object.isFrozen(f1.details), true);
  assert.equal(Object.isFrozen(f2.details), true);

  // Dynamically enumerate every registered server.handle RPC so no new or existing RPC can bypass wire framing.
  const sentinel = new TryCoreError("ERR_LOCK_TIMEOUT", "busy");
  h.setBeforeSettingsRead(() => { throw sentinel; });
  const rpcFixtures: Record<string, unknown> = {
    [rpc.tryCatalogQueryRpc.name]: {},
    [rpc.tryExecuteIntentRpc.name]: { action: "create", query: "x" },
    [rpc.tryGraduateRpc.name]: { sourcePath: src, targetName: "t" },
    [rpc.tryScheduleGraduateRpc.name]: { sourcePath: src, targetName: "t", expectedIntentId: null },
    [rpc.tryCancelGraduateRpc.name]: { sourcePath: src, expectedIntentId: "dg-1" },
    [rpc.tryRenameRpc.name]: { targetPath: src, newBasename: "r" },
    [rpc.tryCleanupRpc.name]: { targetPaths: [src], mode: "stow" },
    [rpc.trySweepNowRpc.name]: {},
  };
  const registeredRpcNames = [...h.handlers.keys()].sort();
  assert.deepEqual(registeredRpcNames, Object.keys(rpcFixtures).sort());
  assert.equal(registeredRpcNames.length, 8);
  for (const name of registeredRpcNames) {
    const handler = h.handlers.get(name);
    assert.ok(handler, `missing handler for ${name}`);
    const err = await catchRejection(handler(rpcFixtures[name]));
    assert.ok(err instanceof TryCoreError, `${name} must preserve TryCoreError`);
    assert.equal(err.code, "ERR_LOCK_TIMEOUT", `${name} must preserve error code`);
    assert.equal(err.message, "[paseo-try:ERR_LOCK_TIMEOUT] busy", `${name} must wire-frame error message`);
  }
}));

test("RPC wire framing copies details densely and freshly across empty, getter, sparse, and Array subclass fixtures", () => plugin(async h => {
  // 1. Empty details produces fresh distinct frozen empty arrays across two throws.
  const emptyErr = new TryCoreError("ERR_NOT_FOUND", "missing", []);
  h.setBeforeSettingsRead(() => { throw emptyErr; });
  const e1 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as TryCoreErr;
  const e2 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as TryCoreErr;
  assert.notEqual(e1.details, e2.details);
  assert.deepEqual(e1.details, []);
  assert.equal(Object.isFrozen(e1.details), true);
  assert.equal(Object.isFrozen(e2.details), true);

  // 2. Frozen details array with an indexed getter returning "one" then "two".
  let reads = 0;
  const getterDetails: string[] = [];
  Object.defineProperty(getterDetails, 0, {
    enumerable: true,
    configurable: false,
    get() { return ++reads === 1 ? "one" : "two"; },
  });
  Object.freeze(getterDetails);
  const getterErr = new TryCoreError("ERR_MOVE_FAILED", "moving", getterDetails);
  h.setBeforeSettingsRead(() => { throw getterErr; });
  const g1 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as TryCoreErr;
  const g2 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as TryCoreErr;
  assert.deepEqual(g1.details, ["one"]);
  assert.deepEqual(g2.details, ["two"]);

  // 3. Sparse details array produces dense ["", "b"] with own index 0 as string.
  const sparse = new Array<string>(2);
  sparse[1] = "b";
  const sparseErr = new TryCoreError("ERR_INVALID_NAME", "sparse", sparse);
  h.setBeforeSettingsRead(() => { throw sparseErr; });
  const s1 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as TryCoreErr;
  assert.deepEqual(s1.details, ["", "b"]);
  assert.equal(0 in s1.details, true);
  assert.equal(typeof s1.details[0], "string");

  // 4. Array subclass overriding map() to return this produces a distinct frozen plain Array without freezing subArr.
  class PoisonArray extends Array<string> {
    override map<U>(): U[] { return this as unknown as U[]; }
  }
  const subArr = new PoisonArray("alpha", "beta");
  const subErr = new TryCoreError("ERR_DIRTY_WORKTREE", "sub", subArr);
  h.setBeforeSettingsRead(() => { throw subErr; });
  const subClone = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as TryCoreErr;
  assert.notEqual(subClone.details, subArr);
  assert.equal(Object.getPrototypeOf(subClone.details), Array.prototype);
  assert.equal(Object.isFrozen(subClone.details), true);
  assert.equal(Object.isFrozen(subArr), false);
  assert.deepEqual(subClone.details, ["alpha", "beta"]);
}));

test("RPC wire framing freezes TryCoreError.prototype, normalizes object code, preserves read order, and isolates inherited code", () => plugin(async h => {
  // TryCoreError.prototype is frozen and cannot have its prototype reassigned.
  assert.equal(Object.isFrozen(TryCoreError.prototype), true);
  assert.throws(() => Object.setPrototypeOf(TryCoreError.prototype, {}), TypeError);

  // Mutating a custom Error subclass prototype after throw leaves clone instanceof Error === true.
  class CustomSubError extends Error {}
  const sub = new CustomSubError("sub failure");
  h.setBeforeSettingsRead(() => { throw sub; });
  const subClone = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {}));
  Object.setPrototypeOf(CustomSubError.prototype, {});
  assert.equal(subClone instanceof Error, true);
  assert.equal((subClone as Error).message, "sub failure");

  // Object-valued .code normalizes to own value: undefined and does not tag message.
  const objCodeErr = Object.assign(new Error("plain payload"), { code: { toString: () => "ERR_TARGET_EXISTS" } });
  h.setBeforeSettingsRead(() => { throw objCodeErr; });
  const objCodeClone = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as Error & { code?: unknown };
  const codeDesc = Object.getOwnPropertyDescriptor(objCodeClone, "code");
  assert.ok(codeDesc && "value" in codeDesc);
  assert.equal(codeDesc.value, undefined);
  assert.equal(codeDesc.writable, false);
  assert.equal(codeDesc.configurable, false);
  assert.equal(codeDesc.enumerable, false);
  assert.equal(objCodeClone.code, undefined);
  assert.equal(objCodeClone.message, "plain payload");
  assertFrozenCloneDescriptors(objCodeClone);

  // A custom stack getter on source is never invoked; clone replaces V8's stack accessor with a frozen string data descriptor.
  let stackGetterHits = 0;
  const getterStackErr = new Error("getter-stack");
  Object.defineProperty(getterStackErr, "stack", {
    configurable: true,
    get() {
      stackGetterHits += 1;
      throw new Error("must not invoke source stack getter");
    },
  });
  h.setBeforeSettingsRead(() => { throw getterStackErr; });
  const getterStackClone = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as Error;
  assert.equal(stackGetterHits, 0);
  assertFrozenCloneDescriptors(getterStackClone);

  // A code getter mutating this.message still frames the message captured first.
  const orderErr = new Error("captured-first");
  Object.defineProperty(orderErr, "code", {
    enumerable: true,
    configurable: true,
    get() {
      this.message = "mutated-later";
      return "ERR_ACTIVE_SESSION";
    },
  });
  h.setBeforeSettingsRead(() => { throw orderErr; });
  const orderClone = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as Error & { code?: unknown };
  assert.equal(orderClone.code, "ERR_ACTIVE_SESSION");
  assert.equal(orderClone.message, "[paseo-try:ERR_ACTIVE_SESSION] captured-first");

  // Throwing the same frozen Error lacking own code before and after setting Error.prototype.code.
  const bareFrozen = Object.freeze(new Error("proto test"));
  h.setBeforeSettingsRead(() => { throw bareFrozen; });
  const beforeProto = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as Error & { code?: unknown };
  assert.equal(beforeProto.code, undefined);
  assert.equal(beforeProto.message, "proto test");

  const errorProto = Error.prototype as { code?: string };
  const hadOwn = Object.prototype.hasOwnProperty.call(errorProto, "code");
  const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(errorProto, "code") : undefined;
  try {
    errorProto.code = "ERR_TARGET_EXISTS";
    const afterProto = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as Error & { code?: unknown };
    assert.notEqual(afterProto, beforeProto);
    assert.equal(afterProto.code, "ERR_TARGET_EXISTS");
    assert.equal(afterProto.message, "[paseo-try:ERR_TARGET_EXISTS] proto test");
  } finally {
    if (hadOwn && prevDesc) Object.defineProperty(errorProto, "code", prevDesc);
    else delete errorProto.code;
  }
}));

test("RPC wire framing handles reused mutable Error, ignored message setter, stateful non-Error objects, and RAW escaping", () => plugin(async h => {
  // Reused mutable Error snapshots each throw independently.
  const reusable = Object.assign(new Error("first"), { code: "ERR_NOT_FOUND" });
  h.setBeforeSettingsRead(() => { throw reusable; });
  const snap1 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as Error & { code?: unknown };
  reusable.message = "second";
  reusable.code = "ERR_TARGET_EXISTS";
  const snap2 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as Error & { code?: unknown };
  assert.notEqual(snap1, snap2);
  assert.equal(Object.isFrozen(snap1), true);
  assert.equal(Object.isFrozen(snap2), true);
  assertFrozenCloneDescriptors(snap1);
  assertFrozenCloneDescriptors(snap2);
  assert.equal(snap1.code, "ERR_NOT_FOUND");
  assert.equal(snap1.message, "[paseo-try:ERR_NOT_FOUND] first");
  assert.equal(snap2.code, "ERR_TARGET_EXISTS");
  assert.equal(snap2.message, "[paseo-try:ERR_TARGET_EXISTS] second");

  // Error with an ignored message setter still frames cleanly on the returned clone.
  const stuck = new Error("initial");
  Object.defineProperty(stuck, "message", {
    enumerable: false,
    configurable: true,
    get() { return "stuck-msg"; },
    set() { /* intentionally ignored */ },
  });
  Object.defineProperty(stuck, "code", { value: "ERR_ACTIVE_SESSION", enumerable: true });
  h.setBeforeSettingsRead(() => { throw stuck; });
  const stuckClone = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as Error & { code?: unknown };
  assert.equal(stuckClone.code, "ERR_ACTIVE_SESSION");
  assert.equal(stuckClone.message, "[paseo-try:ERR_ACTIVE_SESSION] stuck-msg");

  // Stateful { toString() } non-Error object is snapshotted into a frozen Error on each throw.
  let hits = 0;
  const stateful = { toString() { return `[paseo-try:ERR_ACTIVE_SESSION] hit ${++hits}`; } };
  h.setBeforeSettingsRead(() => { throw stateful; });
  const nonErr1 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {}));
  const nonErr2 = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {}));
  assert.ok(nonErr1 instanceof Error && nonErr2 instanceof Error);
  assert.equal(Object.isFrozen(nonErr1), true);
  assert.equal(Object.isFrozen(nonErr2), true);
  assertFrozenCloneDescriptors(nonErr1);
  assertFrozenCloneDescriptors(nonErr2);
  assert.equal(nonErr1.message, "[paseo-try:RAW] [paseo-try:ERR_ACTIVE_SESSION] hit 1");
  assert.equal(nonErr2.message, "[paseo-try:RAW] [paseo-try:ERR_ACTIVE_SESSION] hit 2");

  // Untagged [ERR_*], leading-space, "Request failed: [paseo-try:...]", and [paseo-try:RAW] cases.
  const cases: readonly [string, string][] = [
    ["[ERR_ACTIVE_SESSION] notes", "[ERR_ACTIVE_SESSION] notes"],
    ["  \nleading space", "  \nleading space"],
    ["Request failed: [paseo-try:ERR_ACTIVE_SESSION] notes", "Request failed: [paseo-try:ERR_ACTIVE_SESSION] notes"],
    ["[paseo-try:RAW] literal", "[paseo-try:RAW] [paseo-try:RAW] literal"],
    ["[paseo-try:ERR_ACTIVE_SESSION] spoof", "[paseo-try:RAW] [paseo-try:ERR_ACTIVE_SESSION] spoof"],
  ];
  for (const [input, expected] of cases) {
    h.setBeforeSettingsRead(() => { throw new Error(input); });
    const err = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {})) as Error & { code?: unknown };
    assert.equal(err.code, undefined);
    assert.equal(err.message, expected);
  }

  // Primitive string starting with [paseo-try: is escaped inside a frozen Error; plain string passes through.
  h.setBeforeSettingsRead(() => { throw "[paseo-try:ERR_TARGET_EXISTS] raw-str"; });
  const framedStr = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {}));
  assert.ok(framedStr instanceof Error);
  assert.equal(Object.isFrozen(framedStr), true);
  assert.equal(framedStr.message, "[paseo-try:RAW] [paseo-try:ERR_TARGET_EXISTS] raw-str");

  h.setBeforeSettingsRead(() => { throw "plain primitive"; });
  const plainStr = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {}));
  assert.equal(plainStr, "plain primitive");
}));

test("RPC wire framing isolates clones from custom or throwing Error.prepareStackTrace", () => plugin(async h => {
  const errorCtor = Error as ErrorConstructor & {
    prepareStackTrace?: (err: Error, stackTraces: unknown[]) => unknown;
  };
  const hadOwn = Object.prototype.hasOwnProperty.call(errorCtor, "prepareStackTrace");
  const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(errorCtor, "prepareStackTrace") : undefined;
  const restorePrepareStackTrace = () => {
    if (hadOwn && prevDesc) Object.defineProperty(errorCtor, "prepareStackTrace", prevDesc);
    else delete errorCtor.prepareStackTrace;
  };

  let caughtClone: unknown;
  try {
    errorCtor.prepareStackTrace = err => {
      (err as unknown as Record<string, unknown>).injectedByPrepareStack = { mutable: true };
      return "custom-prepared-stack";
    };
    h.setBeforeSettingsRead(() => { throw new TryCoreError("ERR_ACTIVE_SESSION", "busy"); });
    caughtClone = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {}));
  } finally {
    restorePrepareStackTrace();
  }
  assert.ok(caughtClone instanceof TryCoreError);
  assert.equal(caughtClone.code, "ERR_ACTIVE_SESSION");
  assert.equal(caughtClone.message, "[paseo-try:ERR_ACTIVE_SESSION] busy");
  assert.equal("injectedByPrepareStack" in caughtClone, false);
  assert.equal(caughtClone.stack, "custom-prepared-stack");
  assertFrozenCloneDescriptors(caughtClone);

  let throwingClone: unknown;
  try {
    errorCtor.prepareStackTrace = () => {
      throw new Error("prepareStackTrace failure");
    };
    h.setBeforeSettingsRead(() => { throw new TryCoreError("ERR_ACTIVE_SESSION", "busy"); });
    throwingClone = await catchRejection(h.invoke(rpc.tryCatalogQueryRpc, {}));
  } finally {
    restorePrepareStackTrace();
  }
  assert.ok(throwingClone instanceof TryCoreError);
  assert.equal(throwingClone.code, "ERR_ACTIVE_SESSION");
  assert.equal(throwingClone.message, "[paseo-try:ERR_ACTIVE_SESSION] busy");
  assert.equal(throwingClone.stack, "");
  assertFrozenCloneDescriptors(throwingClone);
}));

test("agent tokens (${bootUuid}:${seq}) strip universally, bind 1-to-1, and fail closed on switchAgentProvider reuse or prior-boot tokens", () => plugin(async h => {
  const dir = join(h.triesRoot, "2026-12-14-tok");
  await fs.mkdir(dir);
  registered(h, dir);
  const tokSched = await h.invoke(rpc.tryScheduleGraduateRpc, { sourcePath: dir, targetName: "tok", expectedIntentId: null });

  // 1. agent.create.before mints ${bootUuid}:${seq} token and passes real Paseo validateBeforeResult.
  const created1 = await h.beforeHook("agent.create.before", {
    config: { provider: "codex", cwd: dir },
    env: { EXISTING: "1" },
  });
  const token1 = (created1.env as Record<string, string>).PASEO_TRY_CREATE_SEQ;
  assert.match(token1, /^[0-9a-f-]{36}:1$/i);
  assert.equal((created1.env as Record<string, string>).EXISTING, "1");

  // 2. Universal stripping of PASEO_TRY_CREATE_SEQ across all 4 reasons & both purposes (history first so it doesn't pause).
  for (const reason of ["create", "resume", "refresh", "import"] as const) {
    const out = await h.beforeHook("agent.open.before", {
      agentId: "ag-hist-" + reason, workspaceId: "ws", provider: "codex", cwd: dir,
      reason, purpose: "history", title: null, labels: {}, tools: [],
      env: { KEEP: "yes", PASEO_TRY_CREATE_SEQ: token1 }, mcpServers: {},
    });
    assert.equal("PASEO_TRY_CREATE_SEQ" in (out.env as Record<string, string>), false, `must strip token on history/${reason}`);
    assert.equal((out.env as Record<string, string>).KEEP, "yes");
  }

  // 3. Case A: matching fresh token binds 1-to-1 on interactive/create; intent stays active (not paused!).
  const open1 = await h.beforeHook("agent.open.before", {
    agentId: "ag-1", workspaceId: "ws", provider: "codex", cwd: dir,
    reason: "create", purpose: "interactive", title: null, labels: {}, tools: [],
    env: { PASEO_TRY_CREATE_SEQ: token1 }, mcpServers: {},
  });
  assert.equal("PASEO_TRY_CREATE_SEQ" in (open1.env as Record<string, string>), false);
  let cat = await h.invoke(rpc.tryCatalogQueryRpc, {});
  assert.equal(cat.entries[0].item.deferredGraduate?.status, "armed");

  // 4. Case B (0.20.2 switchAgentProvider): reusing already-bound token pauses active intent fail-closed!
  const openReuse = await h.beforeHook("agent.open.before", {
    agentId: "ag-1-switched", workspaceId: "ws", provider: "claude", cwd: dir,
    reason: "create", purpose: "interactive", title: null, labels: {}, tools: [],
    env: { PASEO_TRY_CREATE_SEQ: token1 }, mcpServers: {},
  });
  assert.equal("PASEO_TRY_CREATE_SEQ" in (openReuse.env as Record<string, string>), false);
  cat = await h.invoke(rpc.tryCatalogQueryRpc, {});
  assert.equal(cat.entries[0].item.deferredGraduate?.status, "paused");
  assert.equal(cat.entries[0].item.deferredGraduate?.pauseCode, "ERR_CONCURRENT_HOST_CHANGE");

  // 5. agent.create.after clears ONLY matching boundAgentId (non-matching agent id leaves entry intact).
  await h.hook("agent.create.after", AbortSignal.timeout(1000), { agent: { id: "ag-unrelated", cwd: dir, workspaceId: "ws" } });
  await h.hook("agent.create.after", AbortSignal.timeout(1000), { agent: { id: "ag-1", cwd: dir, workspaceId: "ws" } });

  // 6. Prior-boot token (different bootUuid after restart) strips token AND pauses re-scheduled intent fail-closed!
  await h.invoke(rpc.tryScheduleGraduateRpc, { sourcePath: dir, targetName: "tok", expectedIntentId: tokSched.id });
  const priorBootOut = await h.beforeHook("agent.open.before", {
    agentId: "ag-prior", workspaceId: "ws", provider: "codex", cwd: dir,
    reason: "create", purpose: "interactive", title: null, labels: {}, tools: [],
    env: { PASEO_TRY_CREATE_SEQ: "00000000-0000-0000-0000-000000000000:1" }, mcpServers: {},
  });
  assert.equal("PASEO_TRY_CREATE_SEQ" in (priorBootOut.env as Record<string, string>), false);
  cat = await h.invoke(rpc.tryCatalogQueryRpc, {});
  assert.equal(cat.entries[0].item.deferredGraduate?.status, "paused");
  assert.equal(cat.entries[0].item.deferredGraduate?.pauseCode, "ERR_CONCURRENT_HOST_CHANGE");
}));

test("agent.create.before + agent.open.before(create) blocks scheduled graduation across quiet window until matching agent.create.after fires", () => plugin(async h => {
  const dir = join(h.triesRoot, "2026-12-14-tok-gate");
  const target = join(h.codeRoot, "tok-gate-final");
  await fs.mkdir(dir);
  let wsArchived = false;
  h.api.projects.list = async () => ({
    projects: wsArchived ? [] : [{ projectId: "p", projectRootPath: dir, projectKind: "directory", projectDisplayName: "project" }],
  });
  h.api.workspaces.list = async () => ({ entries: wsArchived ? [] : [workspace(dir)], pageInfo: done });
  h.api.workspaces.archive = async (id) => {
    h.calls.push("archive " + id);
    wsArchived = true;
    return { archivedAt: old, error: null };
  };

  await h.invoke(rpc.tryScheduleGraduateRpc, { sourcePath: dir, targetName: "tok-gate-final", expectedIntentId: null });
  const created = await h.beforeHook("agent.create.before", {
    config: { provider: "codex", cwd: dir },
    env: {},
  });
  const token = (created.env as Record<string, string>).PASEO_TRY_CREATE_SEQ;
  assert.ok(token);
  await h.beforeHook("agent.open.before", {
    agentId: "ag-bound", workspaceId: "ws", provider: "codex", cwd: dir,
    reason: "create", purpose: "interactive", title: null, labels: {}, tools: [],
    env: { PASEO_TRY_CREATE_SEQ: token }, mcpServers: {},
  });

  // Wait well past quiet window BEFORE agent.create.after fires -> MUST NOT graduate yet!
  await delay(140);
  assert.equal((await fs.lstat(dir)).isDirectory(), true, "dir must still be a real directory before agent.create.after");
  await assert.rejects(fs.lstat(target), { code: "ENOENT" });

  // Non-matching agent.create.after MUST NOT clear boundAgentId reservation -> STILL NOT graduated!
  await h.hook("agent.create.after", AbortSignal.timeout(1000), { agent: { id: "ag-other", cwd: dir, workspaceId: "ws" } });
  await delay(140);
  assert.equal((await fs.lstat(dir)).isDirectory(), true, "non-matching agent.create.after must not release reservation");
  await assert.rejects(fs.lstat(target), { code: "ENOENT" });

  // Matching agent.create.after releases reservation (with created agent closed/archived) -> scheduled graduation completes!
  await h.hook("agent.create.after", AbortSignal.timeout(1000), { agent: { id: "ag-bound", cwd: dir, workspaceId: "ws" } });
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const stat = await fs.lstat(dir).catch(() => null);
    if (stat?.isSymbolicLink()) break;
    await delay(25);
  }
  assert.equal((await fs.lstat(dir)).isSymbolicLink(), true, "scheduled graduate must complete after matching agent.create.after");
  assert.equal((await fs.lstat(target)).isDirectory(), true);
  assert.equal(await fs.realpath(dir), await fs.realpath(target));
}, undefined, { deferredPollIntervalMs: 20, deferredSettleMs: 40 }));

test("unlink_alias and external symlink replacement purge graduated alias so fresh dir at original path gets zero env/prompt injection", () => plugin(async h => {
  const dir = join(h.triesRoot, "2026-12-14-reused");
  await fs.mkdir(dir);
  const grad = await h.invoke(rpc.tryGraduateRpc, { sourcePath: dir, targetName: "reused-final" });
  assert.equal(grad.symlinkPath, dir);

  // Confirm alias works before unlink_alias.
  const before = await h.beforeHook("agent.open.before", {
    agentId: "ag-before", workspaceId: "ws", provider: "codex", cwd: dir,
    reason: "resume", purpose: "interactive", title: null, labels: {}, tools: [],
    env: { BASE: "1" }, mcpServers: {},
  });
  assert.equal((before.env as Record<string, string>).PASEO_TRY_CANONICAL_CWD, grad.newPath);

  // Unlink alias via tryCleanupRpc and recreate a fresh directory at the original path.
  const unlinked = await h.invoke(rpc.tryCleanupRpc, { targetPaths: [dir], mode: "unlink_alias" });
  assert.equal(unlinked.processed.length, 1);
  assert.equal(unlinked.processed[0]!.outcome, "unlinked");
  await fs.mkdir(dir);

  // Neither interactive nor history open may inject PASEO_TRY_CANONICAL_CWD / PASEO_TRY_GRADUATED_FROM or appendSystemPrompt.
  for (const purpose of ["interactive", "history"] as const) {
    const after = await h.beforeHook("agent.open.before", {
      agentId: "ag-fresh-" + purpose, workspaceId: "ws", provider: "codex", cwd: dir,
      reason: "resume", purpose, title: null, labels: {}, tools: [],
      env: { BASE: "1" }, mcpServers: {},
    });
    const env = after.env as Record<string, string>;
    assert.equal("PASEO_TRY_CANONICAL_CWD" in env, false);
    assert.equal("PASEO_TRY_GRADUATED_FROM" in env, false);
    assert.equal("appendSystemPrompt" in after, false);
  }

  // Also test external symlink removal + recreation (bypassing unlink_alias): live lstat/realpath check prunes stale alias.
  const dir2 = join(h.triesRoot, "2026-12-14-reused-ext");
  await fs.mkdir(dir2);
  await h.invoke(rpc.tryGraduateRpc, { sourcePath: dir2, targetName: "reused-ext-final" });
  await fs.unlink(dir2);
  await fs.mkdir(dir2);
  const afterExt = await h.beforeHook("agent.open.before", {
    agentId: "ag-ext", workspaceId: "ws", provider: "codex", cwd: dir2,
    reason: "resume", purpose: "interactive", title: null, labels: {}, tools: [],
    env: { BASE: "1" }, mcpServers: {},
  });
  const envExt = afterExt.env as Record<string, string>;
  assert.equal("PASEO_TRY_CANONICAL_CWD" in envExt, false);
  assert.equal("PASEO_TRY_GRADUATED_FROM" in envExt, false);
  assert.equal("appendSystemPrompt" in afterExt, false);
}));

test("graduated alias continuity injects canonical env on 0.15.2 & 0.20.2 and appendSystemPrompt ONLY on 0.20.2 interactive", () => plugin(async h => {
  const dir = join(h.triesRoot, "2026-12-14-alias");
  await fs.mkdir(dir);
  const grad = await h.invoke(rpc.tryGraduateRpc, { sourcePath: dir, targetName: "alias-final" });
  assert.equal(grad.symlinkPath, dir);

  // Interactive open at old alias path: env injected on BOTH 0.15.2 and 0.20.2; appendSystemPrompt ONLY on 0.20.2.
  const interactive = await h.beforeHook("agent.open.before", {
    agentId: "ag-old", workspaceId: "ws", provider: "codex", cwd: dir,
    reason: "resume", purpose: "interactive", title: null, labels: {}, tools: [],
    env: { BASE: "1" }, mcpServers: {},
  });
  const env = interactive.env as Record<string, string>;
  assert.equal(env.PASEO_TRY_CANONICAL_CWD, grad.newPath);
  assert.equal(env.PASEO_TRY_GRADUATED_FROM, dir);
  assert.equal(env.BASE, "1");
  if (SUPPORTS_V20_HOOKS) {
    const prompts = (interactive as Record<string, unknown>).appendSystemPrompt as string[] | undefined;
    assert.ok(Array.isArray(prompts) && prompts.length === 1 && prompts[0]!.includes(grad.newPath));
  } else {
    assert.equal("appendSystemPrompt" in interactive, false);
  }

  // History open at old alias path: env injected, appendSystemPrompt NEVER added (even on 0.20.2).
  const history = await h.beforeHook("agent.open.before", {
    agentId: "ag-old", workspaceId: "ws", provider: "codex", cwd: dir,
    reason: "resume", purpose: "history", title: null, labels: {}, tools: [],
    env: {}, mcpServers: {},
  });
  assert.equal((history.env as Record<string, string>).PASEO_TRY_CANONICAL_CWD, grad.newPath);
  assert.equal("appendSystemPrompt" in history, false);
}));

test("two-stage worktree hooks and 0.20.2 setup/teardown command hooks enforce W1-W5 and teardown bypass", () => plugin(async h => {
  const dir = join(h.triesRoot, "2026-12-14-wt");
  await fs.mkdir(dir);
  registered(h, dir);
  const wtSched = await h.invoke(rpc.tryScheduleGraduateRpc, { sourcePath: dir, targetName: "wt-final", expectedIntentId: null });

  // 0.20.2 command.run.before(purpose: "teardown") NEVER pauses an active intent; purpose: "setup" pauses fail-closed.
  if (SUPPORTS_V20_HOOKS) {
    await h.beforeHook("command.run.before", {
      workspaceId: "ws", cwd: dir, purpose: "teardown", command: "cleanup", env: {},
    });
    let cat = await h.invoke(rpc.tryCatalogQueryRpc, {});
    assert.equal(cat.entries[0].item.deferredGraduate?.status, "armed");

    await h.beforeHook("command.run.before", {
      workspaceId: "ws", cwd: dir, purpose: "setup", command: "npm run dev", env: {},
    });
    cat = await h.invoke(rpc.tryCatalogQueryRpc, {});
    assert.equal(cat.entries[0].item.deferredGraduate?.status, "paused");
    assert.equal(cat.entries[0].item.deferredGraduate?.pauseCode, "ERR_CONCURRENT_HOST_CHANGE");
    await h.invoke(rpc.tryScheduleGraduateRpc, { sourcePath: dir, targetName: "wt-final", expectedIntentId: wtSched.id });
  }

  // Two-stage worktree gap + Rule W3 nested registration pauses fail-closed through real plugin hooks.
  const wtPath = join(h.root, "wt-a");
  await h.hook("worktree.create.before", AbortSignal.timeout(1000), {
    request: { path: wtPath, sourceCheckout: dir, repoRoot: dir },
  });
  await h.hook("worktree.create.after", AbortSignal.timeout(1000), {
    worktree: { path: wtPath, sourceCheckout: dir, repoRoot: dir },
  });
  let cat = await h.invoke(rpc.tryCatalogQueryRpc, {});
  assert.equal(cat.entries[0].item.deferredGraduate?.status, "armed");

  // Nested registration under wtPath triggers Rule W3 exhaustive else -> pauses!
  await h.hook("workspace.create.after", AbortSignal.timeout(1000), {
    workspace: { id: "ws-nested", cwd: join(wtPath, "sub"), projectId: "p", projectRootPath: dir },
  });
  cat = await h.invoke(rpc.tryCatalogQueryRpc, {});
  assert.equal(cat.entries[0].item.deferredGraduate?.status, "paused");
  assert.equal(cat.entries[0].item.deferredGraduate?.pauseCode, "ERR_CONCURRENT_HOST_CHANGE");
}));

test("agent.open.before strips PASEO_TRY_CREATE_SEQ even when deferred-graduates.json is EISDIR", () => plugin(async h => {
  const statePath = join(h.root, "plugins", "paseo-try", "deferred-graduates.json");
  await fs.mkdir(statePath, { recursive: true });
  const dir = join(h.triesRoot, "2026-12-14-eisdir");
  await fs.mkdir(dir);
  const created = await h.beforeHook("agent.create.before", {
    config: { provider: "codex", cwd: dir },
    env: { KEEP: "ok" },
  });
  const token = (created.env as Record<string, string>).PASEO_TRY_CREATE_SEQ;
  assert.ok(token);
  const opened = await h.beforeHook("agent.open.before", {
    agentId: "ag-eisdir", workspaceId: "ws", provider: "codex", cwd: dir,
    reason: "create", purpose: "interactive", title: null, labels: {}, tools: [],
    env: { KEEP: "ok", PASEO_TRY_CREATE_SEQ: token }, mcpServers: {},
  });
  const env = opened.env as Record<string, string>;
  assert.equal("PASEO_TRY_CREATE_SEQ" in env, false);
  assert.equal(env.KEEP, "ok");
}));

test("LB-08 & LA-12: wire tryScheduleGraduateRpc & tryCancelGraduateRpc reject stale expectedIntentId with ERR_CONCURRENT_HOST_CHANGE before mkdir(codeRoot) or ERR_TARGET_EXISTS", () => plugin(async h => {
  const dir = join(h.triesRoot, "2026-12-15-lb08");
  await fs.mkdir(dir);
  const s1 = await h.invoke(rpc.tryScheduleGraduateRpc, { sourcePath: dir, targetName: "t1", expectedIntentId: null });
  const s2 = await h.invoke(rpc.tryScheduleGraduateRpc, { sourcePath: dir, targetName: "t2", expectedIntentId: s1.id });
  assert.notEqual(s2.id, s1.id);

  // Remove codeRoot completely: stale expectedIntentId MUST throw ERR_CONCURRENT_HOST_CHANGE with zero codeRoot creation!
  await fs.rm(h.codeRoot, { recursive: true, force: true });
  await assert.rejects(
    () => h.invoke(rpc.tryScheduleGraduateRpc, { sourcePath: dir, targetName: "t3", expectedIntentId: s1.id }),
    /\[paseo-try:ERR_CONCURRENT_HOST_CHANGE\]/,
  );
  const codeStatAfterStale = await fs.stat(h.codeRoot).then(() => true, () => false);
  assert.equal(codeStatAfterStale, false, "LA-12: stale expectedIntentId must NOT mkdir(codeRoot)");

  // Recreate codeRoot with occupied target: stale expectedIntentId MUST still throw ERR_CONCURRENT_HOST_CHANGE, never ERR_TARGET_EXISTS!
  await fs.mkdir(join(h.codeRoot, "occupied"), { recursive: true });
  await assert.rejects(
    () => h.invoke(rpc.tryScheduleGraduateRpc, { sourcePath: dir, targetName: "occupied", expectedIntentId: s1.id }),
    /\[paseo-try:ERR_CONCURRENT_HOST_CHANGE\]/,
  );
  await assert.rejects(
    () => h.invoke(rpc.tryCancelGraduateRpc, { sourcePath: dir, expectedIntentId: s1.id }),
    /\[paseo-try:ERR_CONCURRENT_HOST_CHANGE\]/,
  );

  const cat = await h.invoke(rpc.tryCatalogQueryRpc, {});
  const cur = cat.entries.find(e => e.item.realPath === dir)?.item.deferredGraduate;
  assert.equal(cur?.id, s2.id);
  assert.equal(cur?.targetName, "t2");
}));

test("LA-06: openExisting with spawnAgent never deadlocks when initial startup readState failed and agent.create.before re-runs ensureReady while path:SRC is held", () => plugin(async h => {
  const statePath = join(h.root, "plugins", "paseo-try", "deferred-graduates.json");
  await fs.mkdir(statePath, { recursive: true }); // Causes BOTH initial bindRuntime AND top-level tryExecuteIntentRpc ensureReady to fail with EISDIR!
  const dir = join(h.triesRoot, "2026-12-15-la06");
  await fs.mkdir(dir);
  const dirStat = await fs.lstat(dir);

  // Repair statePath INSIDE workspaces.open (while openExisting ALREADY holds path:dir!) right before agents.create fires agent.create.before!
  const origOpen = h.api.workspaces.open.bind(h.api.workspaces);
  h.api.workspaces.open = async (input: { cwd: string }) => {
    await fs.rm(statePath, { recursive: true, force: true });
    await fs.mkdir(join(h.root, "plugins", "paseo-try"), { recursive: true });
    await fs.writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        intents: [{
          id: "la06-intent", sourcePath: dir, targetName: "la06-out", targetPath: join(h.codeRoot, "la06-out"),
          expectedIno: dirStat.ino, expectedDeviceId: dirStat.dev, status: "armed",
          createdAtMs: 1_000, updatedAtMs: 2_000, quietSinceMs: null, blockingReasons: [], pauseReason: null, pauseCode: null,
        }],
        pendingRecoveryOpens: [],
        graduatedAliases: [],
      }),
      "utf8",
    );
    return origOpen(input);
  };

  const openPromise = h.invoke(rpc.tryExecuteIntentRpc, { action: "open", targetPath: dir, spawnAgent: true });
  const res = await Promise.race([
    openPromise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("LA-06 deadlock timeout")), 2_000)),
  ]);
  assert.ok(res.workspaceId);
  assert.ok(res.agentId);
  const cat = await h.invoke(rpc.tryCatalogQueryRpc, {});
  assert.equal(cat.entries.find(e => e.item.realPath === dir)?.item.deferredGraduate?.id, "la06-intent");
}));
