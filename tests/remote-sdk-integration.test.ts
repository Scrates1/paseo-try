import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoRuntimeApi } from "../server/paseo-host-adapter.ts";
import { runtimeApp } from "./setup.ts";

const { default: contributeServer } = await import("../index.server.ts");
const { executeRemoteIntent, fetchRemoteHostSnapshot, buildRemoteCatalogView } = await import("../client/remote-host.ts");
const { trySettings } = await import("../shared/settings.ts");
const { tryExecuteIntentRpc } = await import("../shared/contracts.ts");
const {
  RemoteCreateLedger,
  buildRemoteCreateRequestPayload,
  parseRemoteCreateRequest,
} = await import("../shared/try-core/index.ts");

const lifecyclePath = join(runtimeApp, "node_modules/@getpaseo/server/dist/server/server/plugins/lifecycle/index.js");
const messagesPath = join(runtimeApp, "node_modules/@getpaseo/protocol/dist/messages.js");
const hasRealSdk = existsSync(lifecyclePath) && existsSync(messagesPath);
const protocolMod = hasRealSdk ? await import(messagesPath) : null;
const lifecycleMod = hasRealSdk ? await import(lifecyclePath) : null;
const is020Sdk = Boolean(protocolMod?.WorkspaceCreateRequestSchema?.shape?.metadata);

interface RegisteredWs {
  id: string;
  projectId: string;
  projectRootPath: string;
  workspaceDirectory: string;
  name: string;
  title: string | null;
  workspaceKind: "directory" | "worktree";
  status: "done";
  archivingAt: null;
  activityAt: string;
  statusEnteredAt: string;
  scripts: [];
  metadata?: Record<string, unknown>;
}

interface IsolatedHost {
  readonly serverId: string;
  readonly root: string;
  readonly triesRoot: string;
  readonly codeRoot: string;
  readonly trashRoot: string;
  readonly registry: RegisteredWs[];
  readonly projects: { projectId: string; projectRootPath: string; projectDisplayName: string; projectKind: "git" | "directory" }[];
  readonly spawnedAgents: { workspaceId: string; cwd: string; provider: string }[];
  readonly createCalls: Record<string, unknown>[];
  readonly ledger: InstanceType<typeof RemoteCreateLedger>;
  readonly api: PaseoRuntimeApi;
  readonly close: () => void;
  addBeforeHook(fn: (payload: { request: Record<string, unknown> }) => Promise<unknown>): void;
  invokeRpc<T>(contract: { name: string; output: { parse(v: unknown): T } }, input: unknown): Promise<T>;
}

interface HostRuntimeState {
  readonly serverId: string;
  readonly paseoHome: string;
  readonly legacy015Mode: boolean;
  readonly registry: RegisteredWs[];
  readonly projects: IsolatedHost["projects"];
  readonly spawnedAgents: IsolatedHost["spawnedAgents"];
  readonly createCalls: Record<string, unknown>[];
  readonly afterHooks: ((payload: unknown, ctx: { paseo: PaseoRuntimeApi; signal: AbortSignal }) => unknown)[];
  readonly extraBeforeHooks: ((payload: { request: Record<string, unknown> }) => Promise<unknown>)[];
  readonly fallbackBeforeHooks: ((payload: unknown, ctx: { paseo: PaseoRuntimeApi; signal: AbortSignal }) => unknown)[];
  readonly realHookHandlers: {
    addHook(name: string, fn: unknown): () => void;
    invoke(id: string, name: string, req: unknown, api: unknown): Promise<unknown>;
  } | null;
}

function makeWorkspaceHandle(
  rec: RegisteredWs,
  serverId: string,
  spawnedAgents: IsolatedHost["spawnedAgents"],
  nextAgentId: () => string,
) {
  return {
    id: rec.id,
    projectId: rec.projectId,
    directory: rec.workspaceDirectory,
    name: rec.name,
    metadata: rec.metadata ?? null,
    refresh: async () => rec,
    setTitle: async (title: string) => { rec.title = title; },
    agents: {
      create: async ({ config }: { config: { provider: string } }) => {
        const id = nextAgentId();
        spawnedAgents.push({ workspaceId: rec.id, cwd: rec.workspaceDirectory, provider: config.provider });
        return { id };
      },
    },
  };
}

async function resolveMockCreateSource(
  source: { kind: string; path?: string; cwd?: string; projectId?: string; worktreeSlug?: string },
  paseoHome: string,
  allocSeq: () => number,
): Promise<{ readonly cwd: string; readonly kind: "directory" | "worktree" }> {
  if (source.kind === "directory") {
    const cwd = source.path ?? "";
    if (!(await fs.stat(cwd).catch(() => null))?.isDirectory()) {
      throw Object.assign(new Error(`Directory not found: ${cwd}`), { code: "directory_not_found" });
    }
    return { cwd, kind: "directory" };
  }
  if (source.kind === "worktree") {
    const srcDir = source.cwd ?? "";
    if (!(await fs.stat(srcDir).catch(() => null))?.isDirectory()) throw new Error(`Source repo not found: ${srcDir}`);
    const cwd = join(paseoHome, "worktrees", source.worktreeSlug ?? `wt-${allocSeq()}`);
    await fs.mkdir(cwd, { recursive: true });
    return { cwd, kind: "worktree" };
  }
  throw new Error("Unsupported workspace source");
}

function buildIsolatedHostApi(state: HostRuntimeState): PaseoRuntimeApi {
  let wsSeq = 0;
  let projSeq = 0;
  let agentSeq = 0;
  const nextAgentId = () => `agt_${state.serverId}_${++agentSeq}`;
  const done = { hasMore: false, nextCursor: null };

  const api: PaseoRuntimeApi = {
    projects: { list: async () => ({ projects: state.projects }) },
    workspaces: {
      list: async () => ({ entries: state.registry, pageInfo: done }),
      archive: async () => ({ archivedAt: new Date().toISOString(), error: null }),
      open: async ({ cwd }) => {
        const stat = await fs.stat(cwd).catch(() => null);
        if (!stat?.isDirectory()) {
          throw Object.assign(new Error(`Directory not found: ${cwd}`), { code: "directory_not_found" });
        }
        let existing = state.registry.find(w => w.workspaceDirectory === cwd);
        if (!existing) {
          const projectId = `prj_${state.serverId}_${++projSeq}`;
          const wsId = `wks_${state.serverId}_${++wsSeq}`;
          state.projects.push({ projectId, projectRootPath: cwd, projectDisplayName: cwd.split("/").pop() ?? "proj", projectKind: "directory" });
          existing = {
            id: wsId, projectId, projectRootPath: cwd, workspaceDirectory: cwd,
            name: cwd.split("/").pop() ?? "ws", title: null, workspaceKind: "directory",
            status: "done", archivingAt: null, activityAt: new Date().toISOString(),
            statusEnteredAt: new Date().toISOString(), scripts: [],
          };
          state.registry.push(existing);
        }
        return makeWorkspaceHandle(existing, state.serverId, state.spawnedAgents, nextAgentId);
      },
      create: async input => {
        state.createCalls.push({ ...(input as Record<string, unknown>) });
        if (state.legacy015Mode && "metadata" in input && input.metadata !== undefined) {
          throw new Error("Unrecognized key(s) in object: 'metadata'");
        }
        let req: Record<string, unknown> = structuredClone(input) as Record<string, unknown>;
        if (!state.legacy015Mode && is020Sdk && state.realHookHandlers) {
          req = (await state.realHookHandlers.invoke(`req_${Date.now()}`, "workspace.create.before", req, api)) as Record<string, unknown>;
        } else {
          for (const fn of state.fallbackBeforeHooks) {
            const next = await fn({ request: structuredClone(req) }, { paseo: api, signal: AbortSignal.timeout(5000) });
            if (next !== undefined) req = next as Record<string, unknown>;
          }
        }
        for (const extra of state.extraBeforeHooks) {
          const next = await extra({ request: structuredClone(req) });
          if (next !== undefined) req = next as Record<string, unknown>;
        }
        const source = req.source as { kind: string; path?: string; cwd?: string; projectId?: string; worktreeSlug?: string };
        const { cwd, kind } = await resolveMockCreateSource(source, state.paseoHome, () => ++wsSeq);
        const projectId = source.projectId ?? `prj_${state.serverId}_${++projSeq}`;
        if (!state.projects.some(p => p.projectId === projectId)) {
          state.projects.push({ projectId, projectRootPath: cwd, projectDisplayName: cwd.split("/").pop() ?? "proj", projectKind: "directory" });
        }
        const metadata = (req.metadata ?? undefined) as Record<string, unknown> | undefined;
        const title = typeof req.title === "string" ? req.title : null;
        const name = title || cwd.split("/").pop() || "ws";
        const rec: RegisteredWs = {
          id: `wks_${state.serverId}_${++wsSeq}`, projectId, projectRootPath: cwd, workspaceDirectory: cwd,
          name, title, workspaceKind: kind, status: "done", archivingAt: null,
          activityAt: new Date().toISOString(), statusEnteredAt: new Date().toISOString(), scripts: [],
          ...(metadata ? { metadata } : {}),
        };
        state.registry.push(rec);
        for (const after of state.afterHooks) {
          await after(
            { workspace: { id: rec.id, projectId: rec.projectId, cwd: rec.workspaceDirectory, name: rec.title, archivedAt: null, untrusted: false, metadata: rec.metadata ?? {} } },
            { paseo: api, signal: AbortSignal.timeout(5000) },
          );
        }
        return makeWorkspaceHandle(rec, state.serverId, state.spawnedAgents, nextAgentId);
      },
    },
    agents: { list: async () => ({ entries: [], pageInfo: done }) },
    terminals: { list: async () => ({ entries: [] }) },
    hosts: { list: async () => ({ self: { serverId: state.serverId } }) },
    config: { get: async () => ({ config: { agentProfiles: [{ id: "default", provider: "mock", model: `${state.serverId}-model` }] } }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  };
  return api;
}

async function createIsolatedHost(options: {
  root: string;
  serverId: string;
  installTry: boolean;
  legacy015Mode?: boolean;
  remoteCloneTimeoutMs?: number;
  autoGitInit?: boolean;
}): Promise<IsolatedHost> {
  const triesRoot = join(options.root, "tries");
  const codeRoot = join(options.root, "code");
  const trashRoot = join(options.root, "trash");
  const paseoHome = join(options.root, "paseo-home");
  await Promise.all([
    fs.mkdir(triesRoot, { recursive: true }),
    fs.mkdir(codeRoot, { recursive: true }),
    fs.mkdir(trashRoot, { recursive: true }),
    fs.mkdir(paseoHome, { recursive: true }),
  ]);
  await fs.writeFile(join(paseoHome, "server-id"), `${options.serverId}\n`, "utf8");

  const values = trySettings.schema.parse({
    triesRoot, codeRoot, trashRoot, extraCodeRoots: [], autoGitInit: options.autoGitInit ?? false,
  });
  const ledger = new RemoteCreateLedger();
  const handlers = new Map<string, (value: unknown) => Promise<unknown>>();
  const state: HostRuntimeState = {
    serverId: options.serverId,
    paseoHome,
    legacy015Mode: options.legacy015Mode === true,
    registry: [],
    projects: [],
    spawnedAgents: [],
    createCalls: [],
    afterHooks: [],
    extraBeforeHooks: [],
    fallbackBeforeHooks: [],
    realHookHandlers: lifecycleMod ? new lifecycleMod.PluginHookHandlers(() => {}, () => []) : null,
  };
  const api = buildIsolatedHostApi(state);

  let close = () => {};
  if (options.installTry) {
    const server: PluginServerContext = {
      registerSettings(def) {
        return { read: async () => ({ status: "ready", values: def.schema.parse(values) }) };
      },
      addHook(name, fn) {
        if (name === "workspace.create.before") {
          if (!state.legacy015Mode && is020Sdk && state.realHookHandlers) {
            return state.realHookHandlers.addHook("workspace.create.before", fn);
          }
          state.fallbackBeforeHooks.push(fn);
          return () => {};
        }
        if (name === "workspace.create.after") {
          state.afterHooks.push(fn);
          return () => {};
        }
        return () => {};
      },
      handle(contract, fn) {
        handlers.set(contract.name, async value => contract.output.parse(await fn(contract.input.parse(value), { paseo: api })));
      },
    };
    close = contributeServer(server, {
      home: options.root,
      paseoHome,
      pendingJournalDir: paseoHome,
      remoteLedger: ledger,
      remoteCloneTimeoutMs: options.remoteCloneTimeoutMs,
    });
  }

  return {
    serverId: options.serverId,
    root: options.root,
    triesRoot,
    codeRoot,
    trashRoot,
    registry: state.registry,
    projects: state.projects,
    spawnedAgents: state.spawnedAgents,
    createCalls: state.createCalls,
    ledger,
    api,
    close,
    addBeforeHook(fn) { state.extraBeforeHooks.push(fn); },
    async invokeRpc(contract, input) {
      const h = handlers.get(contract.name);
      assert.ok(h, `missing RPC handler ${contract.name}`);
      return contract.output.parse(await h(input));
    },
  };
}

async function withTwoHosts(
  fn: (a: IsolatedHost, b: IsolatedHost, base: string) => Promise<void>,
  bOpts: { installTry?: boolean; legacy015Mode?: boolean; remoteCloneTimeoutMs?: number } = {},
) {
  const base = await fs.mkdtemp(join(tmpdir(), "paseo-try-dual-host-"));
  const hostA = await createIsolatedHost({ root: join(base, "host-a"), serverId: "server-a", installTry: true });
  const hostB = await createIsolatedHost({
    root: join(base, "host-b"),
    serverId: "server-b",
    installTry: bOpts.installTry ?? true,
    legacy015Mode: bOpts.legacy015Mode,
    remoteCloneTimeoutMs: bOpts.remoteCloneTimeoutMs,
  });
  try {
    await fn(hostA, hostB, base);
  } finally {
    hostA.close();
    hostB.close();
    await fs.rm(base, { recursive: true, force: true });
  }
}

describe("multi-host remote create protocol & isolated real SDK bridge", () => {
  it("creates once on target host via real SDK workspace.create.before, verifies ack, spawns agent separately, and leaves local host untouched", async () => {
    await withTwoHosts(async (hostA, hostB) => {
      const result = await executeRemoteIntent({
        api: hostB.api as never,
        targetServerId: hostB.serverId,
        intent: { action: "create", query: "neon experiment" },
        spawnAgent: true,
        isCurrent: () => true,
      });

      assert.equal(result.cancelled, false);
      assert.equal(result.hostId, "server-b");
      assert.ok(result.cwd.startsWith(hostB.triesRoot + "/"));
      assert.ok(result.agentId);

      // Revision B: workspaces.create must NEVER include `agent`.
      assert.equal(hostB.createCalls.length, 1);
      assert.equal("agent" in hostB.createCalls[0]!, false);

      // Host A stays 100% untouched; Host B has exactly 1 directory, 1 workspace, 1 agent.
      assert.deepEqual(await fs.readdir(hostA.triesRoot), []);
      assert.equal(hostA.registry.length, 0);
      assert.equal((await fs.readdir(hostB.triesRoot)).length, 1);
      assert.equal(hostB.registry.length, 1);
      assert.equal(hostB.spawnedAgents.length, 1);
      assert.equal(hostB.spawnedAgents[0]!.provider, "mock/server-b-model");
      assert.equal(hostB.ledger.listPendingOrphans().length, 0);
    });
  });

  it("produces zero side effects when target host has no paseo-try installed", async () => {
    await withTwoHosts(async (hostA, hostB) => {
      const unsupported: string[] = [];
      await assert.rejects(
        () =>
          executeRemoteIntent({
            api: hostB.api as never,
            targetServerId: hostB.serverId,
            intent: { action: "create", query: "no-plugin" },
            spawnAgent: true,
            isCurrent: () => true,
            onUnsupported: id => unsupported.push(id),
          }),
        { code: "ERR_REMOTE_TRY_UNSUPPORTED" },
      );
      assert.deepEqual(unsupported, ["server-b"]);
      assert.deepEqual(await fs.readdir(hostA.triesRoot), []);
      assert.deepEqual(await fs.readdir(hostB.triesRoot), []);
      assert.equal(hostB.registry.length, 0);
      assert.equal(hostB.spawnedAgents.length, 0);
    }, { installTry: false });
  });

  it("produces zero side effects on legacy 0.15.2 target without metadata support", async () => {
    await withTwoHosts(async (hostA, hostB) => {
      const unsupported: string[] = [];
      await assert.rejects(
        () =>
          executeRemoteIntent({
            api: hostB.api as never,
            targetServerId: hostB.serverId,
            intent: { action: "create", query: "legacy-015" },
            spawnAgent: true,
            isCurrent: () => true,
            onUnsupported: id => unsupported.push(id),
          }),
        { code: "ERR_REMOTE_TRY_UNSUPPORTED" },
      );
      assert.deepEqual(unsupported, ["server-b"]);
      assert.deepEqual(await fs.readdir(hostA.triesRoot), []);
      assert.deepEqual(await fs.readdir(hostB.triesRoot), []);
      assert.equal(hostB.registry.length, 0);
      assert.equal(hostB.spawnedAgents.length, 0);
    }, { installTry: true, legacy015Mode: true });
  });
});

describe("multi-host remote create tampering, stale ack & conflict guards", () => {
  it("blocks navigation, agent spawn, retry, and deletion when a downstream hook tampers with path or ack metadata", async () => {
    await withTwoHosts(async (_hostA, hostB, base) => {
      const hijacked = join(base, "hijacked-dir");
      await fs.mkdir(hijacked, { recursive: true });
      hostB.addBeforeHook(async ({ request }) => ({
        ...request,
        source: { kind: "directory", path: hijacked },
      }));

      await assert.rejects(
        () =>
          executeRemoteIntent({
            api: hostB.api as never,
            targetServerId: hostB.serverId,
            intent: { action: "create", query: "tamper-path" },
            spawnAgent: true,
            isCurrent: () => true,
          }),
        { code: "ERR_REMOTE_ACK_INVALID" },
      );

      // Zero retry, zero agent spawn, prepared directory preserved & tracked as unconfirmed orphan on target.
      assert.equal(hostB.createCalls.length, 1);
      assert.equal(hostB.spawnedAgents.length, 0);
      const dirs = await fs.readdir(hostB.triesRoot);
      assert.equal(dirs.length, 1);
      assert.equal(hostB.ledger.listPendingOrphans().length, 1);
    });
  });

  it("drops late ack after host switch without spawning agent or navigating", async () => {
    await withTwoHosts(async (_hostA, hostB) => {
      let current = true;
      hostB.addBeforeHook(async ({ request }) => {
        // Simulate user switching away from Host B while create is in flight.
        current = false;
        return request;
      });
      const result = await executeRemoteIntent({
        api: hostB.api as never,
        targetServerId: hostB.serverId,
        intent: { action: "create", query: "late-ack" },
        spawnAgent: true,
        isCurrent: () => current,
      });
      assert.equal(result.cancelled, true);
      assert.equal(hostB.createCalls.length, 1);
      assert.equal(hostB.spawnedAgents.length, 0);
    });
  });
});

describe("multi-host remote create protocol validation & concurrency", () => {
  it("rejects mismatched targetServerId, arbitrary paths, attached agent, and nonce/key conflicts", async () => {
    await withTwoHosts(async (_hostA, hostB) => {
      // 1. Target server mismatch rejected before creating any directory.
      await assert.rejects(
        () =>
          executeRemoteIntent({
            api: hostB.api as never,
            targetServerId: "wrong-server",
            intent: { action: "create", query: "bad-target" },
            spawnAgent: false,
            isCurrent: () => true,
          }),
        { code: "ERR_REMOTE_TARGET_MISMATCH" },
      );
      assert.deepEqual(await fs.readdir(hostB.triesRoot), []);

      // 2. Same nonce + different key rejected by strict protocol parser & ledger.
      const nonce = "abcdef0123456789abcdef0123456789";
      const wire = buildRemoteCreateRequestPayload({
        nonce,
        targetServerId: hostB.serverId,
        intent: { action: "create", query: "first" },
      });
      assert.throws(
        () =>
          parseRemoteCreateRequest({
            source: { kind: "directory", path: wire.sentinelPath },
            idempotencyKey: "different-key",
            metadata: wire.metadata,
          }),
        { code: "ERR_REMOTE_NONCE_CONFLICT" },
      );
      assert.throws(
        () =>
          parseRemoteCreateRequest({
            source: { kind: "directory", path: "/tmp/arbitrary-path" },
            idempotencyKey: wire.idempotencyKey,
            metadata: wire.metadata,
          }),
        { code: "ERR_REMOTE_PROTOCOL_INVALID" },
      );
      assert.throws(
        () =>
          parseRemoteCreateRequest({
            source: { kind: "directory", path: wire.sentinelPath },
            idempotencyKey: wire.idempotencyKey,
            metadata: wire.metadata,
            agent: { config: { provider: "mock/model", cwd: wire.sentinelPath } },
          }),
        { code: "ERR_REMOTE_AGENT_FORBIDDEN" },
      );

      // 3. Replaying same nonce with different intent on target rejects with ERR_REMOTE_NONCE_CONFLICT.
      const res1 = await executeRemoteIntent({
        api: hostB.api as never,
        targetServerId: hostB.serverId,
        intent: { action: "create", query: "first" },
        spawnAgent: false,
        nonce,
        isCurrent: () => true,
      });
      assert.equal(res1.cancelled, false);
      await assert.rejects(
        () =>
          executeRemoteIntent({
            api: hostB.api as never,
            targetServerId: hostB.serverId,
            intent: { action: "create", query: "second-different" },
            spawnAgent: false,
            nonce,
            isCurrent: () => true,
          }),
        { code: "ERR_REMOTE_NONCE_CONFLICT" },
      );
      assert.equal((await fs.readdir(hostB.triesRoot)).length, 1);
    });
  });

  it("serializes concurrent local RPC create and remote hook create on the shared create:<root> lock", async () => {
    await withTwoHosts(async (_hostA, hostB) => {
      const [localRes, remoteRes] = await Promise.all([
        hostB.invokeRpc(tryExecuteIntentRpc, { action: "create", query: "race" }),
        executeRemoteIntent({
          api: hostB.api as never,
          targetServerId: hostB.serverId,
          intent: { action: "create", query: "race" },
          spawnAgent: false,
          isCurrent: () => true,
        }),
      ]);
      assert.equal(remoteRes.cancelled, false);
      assert.notEqual(localRes.cwd, remoteRes.cwd);
      const dirs = (await fs.readdir(hostB.triesRoot)).sort();
      assert.equal(dirs.length, 2);
      assert.ok(dirs[1]!.endsWith("-2"));
    });
  });
});

describe("multi-host remote reconciliation, worktree & clone safety", () => {
  it("runs read-only nonce reconciliation on timeout without retrying or deleting files", async () => {
    await withTwoHosts(async (_hostA, hostB) => {
      const realCreate = hostB.api.workspaces.create!;
      let calls = 0;
      hostB.api.workspaces.create = async input => {
        calls += 1;
        // Target actually succeeds on disk and registers workspace, then transport times out before reply reaches client.
        await realCreate(input);
        throw new Error("Request timed out");
      };

      await assert.rejects(
        () =>
          executeRemoteIntent({
            api: hostB.api as never,
            targetServerId: hostB.serverId,
            intent: { action: "create", query: "timeout-reconcile" },
            spawnAgent: true,
            nonce: "fedcba9876543210fedcba9876543210",
            isCurrent: () => true,
          }),
        (err: { code?: string; message?: string }) =>
          err.code === "ERR_REMOTE_TIMEOUT" && Boolean(err.message?.includes("Reconciled workspace")),
      );
      assert.equal(calls, 1);
      assert.equal(hostB.spawnedAgents.length, 0);
      assert.equal((await fs.readdir(hostB.triesRoot)).length, 1);
    });
  });

  it("supports remote registered-only catalog search and native remote worktree creation without shell commands", async () => {
    await withTwoHosts(async (_hostA, hostB) => {
      const repoDir = join(hostB.codeRoot, "fleet");
      await fs.mkdir(repoDir, { recursive: true });
      execFileSync("git", ["-C", repoDir, "init", "-q"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      hostB.projects.push({ projectId: "prj_fleet", projectRootPath: repoDir, projectDisplayName: "fleet", projectKind: "git" });

      const snapshot = await fetchRemoteHostSnapshot(hostB.serverId, hostB.api as never);
      assert.equal(snapshot.observationComplete, true);
      const view = buildRemoteCatalogView(snapshot, "wt fleet fix-auth", "all", 20);
      assert.equal(view.worktreeProjectId, "prj_fleet");
      assert.equal(view.catalog.synthesizedAction?.action, "cut_worktree");

      const wtRes = await executeRemoteIntent({
        api: hostB.api as never,
        targetServerId: hostB.serverId,
        intent: { action: "cut_worktree", sourceRepoPath: repoDir, topic: "fix-auth" },
        spawnAgent: true,
        sourceProjectId: view.worktreeProjectId,
        isCurrent: () => true,
      });
      assert.equal(wtRes.cancelled, false);
      assert.equal(wtRes.hostId, "server-b");
      assert.ok(wtRes.agentId);
      assert.equal("agent" in hostB.createCalls[0]!, false);
      assert.equal((hostB.createCalls[0]!.source as { kind: string }).kind, "worktree");
    });
  });

  it("rejects malicious remote clone URLs and enforces remote metadata protocol strictly", async () => {
    await withTwoHosts(async (_hostA, hostB) => {
      await assert.rejects(
        () =>
          executeRemoteIntent({
            api: hostB.api as never,
            targetServerId: hostB.serverId,
            intent: { action: "clone", remoteUrl: "--upload-pack=evil" },
            spawnAgent: false,
            isCurrent: () => true,
          }),
        { code: "ERR_INVALID_INPUT" },
      );
      assert.equal(hostB.createCalls.length, 0);
      assert.deepEqual(await fs.readdir(hostB.triesRoot), []);
    });
  });
});

describe("multi-host remote clone timeout & Windows path dialect verification", () => {
  it("enforces bounded timeout and AbortSignal on remote clone and PR preparation without external network", async () => {
    const { AsyncLockRegistry, LifecycleService, prepareCloneDirectory } = await import("../shared/try-core/index.ts");
    const { MemoryFs, FakeGit, FakeHost } = await import("./fakes.ts");
    const mfs = new MemoryFs();
    await mfs.mkdir("/remote/tries");
    await mfs.mkdir("/remote/code");
    await mfs.mkdir("/remote/trash");
    const calls: { remoteUrl: string; targetDir: string; prNumber?: number; timeoutMs?: number; aborted?: boolean }[] = [];
    const git = new FakeGit(mfs);
    git.cloneRepository = async (input: { remoteUrl: string; targetDir: string; prNumber?: number; timeoutMs?: number; signal?: AbortSignal }) => {
      calls.push({
        remoteUrl: input.remoteUrl,
        targetDir: input.targetDir,
        prNumber: input.prNumber,
        timeoutMs: input.timeoutMs,
        aborted: input.signal?.aborted,
      });
      if (input.signal?.aborted) throw new Error("aborted");
      await mfs.mkdir(input.targetDir);
      return { branch: input.prNumber ? `pr-${input.prNumber}` : "main" };
    };
    const locks = new AsyncLockRegistry();
    const svc = new LifecycleService(
      { fs: mfs, git, host: new FakeHost(), locks, stowFenceLocks: new AsyncLockRegistry() },
      { triesRoot: "/remote/tries", codeRoot: "/remote/code", trashRoot: "/remote/trash" },
    );

    const cloned = await svc.prepareCloneDir({
      remoteUrl: "https://github.com/example/demo.git",
      slug: "demo-pr-7",
      prNumber: 7,
      timeoutMs: 15_000,
    });
    assert.ok(cloned.cwd.startsWith("/remote/tries/"));
    assert.equal(calls[0]?.prNumber, 7);
    assert.equal(calls[0]?.timeoutMs, 15_000);

    const abortedController = new AbortController();
    abortedController.abort();
    await assert.rejects(
      () =>
        prepareCloneDirectory(
          {
            fs: mfs,
            git,
            locks,
            triesRoot: "/remote/tries",
            autoGitInit: false,
            now: () => Date.now(),
            assertUnprotected: async () => {},
          },
          {
            remoteUrl: "https://github.com/example/demo.git",
            slug: "aborted",
            timeoutMs: 5_000,
            signal: abortedController.signal,
          },
        ),
      { code: "ERR_LOCK_ABORTED" },
    );
  });
});

describe("multi-host Windows drive-letter dialect & numeric ERR_* propagation", () => {
  it("handles Windows drive-letter & backslash paths for target preparation and ack verification while rejecting cross-drive, traversal, and drive-root paths", async () => {
    const {
      AsyncLockRegistry,
      LifecycleService,
      REMOTE_CREATE_METADATA_KEY,
      basenamePosix,
      buildRemoteCreateAck,
      buildRemoteIdempotencyKey,
      dirnamePosix,
      isAbsolutePosix,
      isStrictSubpath,
      normalizePosix,
      normalizeRoot,
      verifyRemoteCreateAck,
    } = await import("../shared/try-core/index.ts");
    const { MemoryFs, FakeGit, FakeHost } = await import("./fakes.ts");

    // 1. Windows drive path helpers: backslash & drive-case normalization, strict containment, cross-drive & traversal rejection.
    assert.equal(isAbsolutePosix("C:\\Work\\tries"), true);
    assert.equal(isAbsolutePosix("c:/Work/tries"), true);
    assert.equal(isAbsolutePosix("C:relative\\dir"), false);
    assert.equal(normalizePosix("c:\\Work\\src\\tries\\2026-12-14-win\\"), "C:/Work/src/tries/2026-12-14-win");
    assert.equal(basenamePosix("C:\\Work\\tries\\demo"), "demo");
    assert.equal(basenamePosix("C:\\"), "");
    assert.equal(dirnamePosix("C:\\Work"), "C:/");
    assert.equal(dirnamePosix("C:\\"), "C:/");
    assert.equal(isStrictSubpath("C:\\Work\\tries", "c:/Work/tries/2026-12-14-win"), true);
    assert.equal(isStrictSubpath("C:\\Work\\tries", "D:\\Work\\tries\\2026-12-14-win"), false);
    assert.equal(isStrictSubpath("C:\\Work\\tries", "C:\\Work\\tries\\..\\evil"), false);
    assert.equal(isStrictSubpath("C:\\", "C:\\Work"), false);
    assert.throws(() => normalizeRoot("C:\\", "triesRoot"), { code: "ERR_INVALID_INPUT" });
    assert.throws(() => normalizeRoot("C:relative", "triesRoot"), { code: "ERR_INVALID_INPUT" });
    assert.throws(() => normalizeRoot("C:\\Work\\..\\tries", "triesRoot"), { code: "ERR_INVALID_INPUT" });

    // 2. Target directory preparation on a Windows-style triesRoot via LifecycleService.prepareNewTryDir.
    const winFs = new MemoryFs();
    await winFs.mkdir("C:/Work/tries");
    await winFs.mkdir("C:/Work/code");
    await winFs.mkdir("C:/Work/trash");
    const winSvc = new LifecycleService(
      { fs: winFs, git: new FakeGit(winFs), host: new FakeHost(), locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry() },
      { triesRoot: "C:\\Work\\tries", codeRoot: "C:\\Work\\code", trashRoot: "C:\\Work\\trash", autoGitInit: false },
    );
    const prepared = await winSvc.prepareNewTryDir({ query: "st0000331 win", nowMs: Date.UTC(2026, 11, 14) });
    assert.equal(prepared.cwd, "C:/Work/tries/2026-12-14-st0000331-win");

    // 3. Ack verification: daemon returns backslash Windows directory while Try ack has forward slashes.
    const nonce = "1234567890abcdef1234567890abcdef";
    const idempotencyKey = buildRemoteIdempotencyKey(nonce);
    const expected = { nonce, idempotencyKey, targetServerId: "ST0000331", action: "create" as const };
    const ack = buildRemoteCreateAck({
      nonce,
      idempotencyKey,
      targetServerId: "ST0000331",
      targetPath: prepared.cwd,
      basename: prepared.basename,
      action: "create",
      warning: null,
    });
    const ok = verifyRemoteCreateAck(expected, {
      id: "wks_win_1",
      directory: "c:\\Work\\tries\\2026-12-14-st0000331-win",
      metadata: { [REMOTE_CREATE_METADATA_KEY]: ack },
    });
    assert.equal(ok.ok, true);

    // 4. Ack verification rejects cross-drive, `..` traversal, wrong path, and drive root.
    for (const badDir of [
      "D:\\Work\\tries\\2026-12-14-st0000331-win",
      "C:\\Work\\tries\\..\\tries\\2026-12-14-st0000331-win",
      "C:\\Work\\tries\\wrong-dir",
      "C:\\",
      "C:Work\\tries\\2026-12-14-st0000331-win",
    ]) {
      const bad = verifyRemoteCreateAck(expected, {
        id: "wks_win_bad",
        directory: badDir,
        metadata: { [REMOTE_CREATE_METADATA_KEY]: ack },
      });
      assert.equal(bad.ok, false, `expected ack rejection for directory: ${badDir}`);
    }

    // 5. Unsupported remote worktree source paths fail BEFORE calling workspaces.create.
    let createCalled = 0;
    await assert.rejects(
      () =>
        executeRemoteIntent({
          api: {
            projects: { list: async () => ({ projects: [] }) },
            workspaces: {
              list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
              open: async () => { throw new Error("unexpected"); },
              create: async () => { createCalled += 1; throw new Error("unexpected"); },
            },
            config: { get: async () => ({ config: {} }) },
            providers: { snapshot: async () => ({ entries: [] }) },
          },
          targetServerId: "ST0000331",
          intent: { action: "cut_worktree", sourceRepoPath: "C:\\Work\\..\\repo", topic: "t" },
          spawnAgent: false,
          isCurrent: () => true,
        }),
      { code: "ERR_REMOTE_WORKTREE_UNSUPPORTED" },
    );
    assert.equal(createCalled, 0);
  });
});

describe("multi-host numeric ERR_* propagation", () => {
  it("preserves numeric ERR_* codes extracted from remote create errors", async () => {
    await assert.rejects(
      () =>
        executeRemoteIntent({
          api: {
            projects: { list: async () => ({ projects: [] }) },
            workspaces: {
              list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
              open: async () => { throw new Error("unexpected"); },
              create: async () => { throw new Error("remote failed: [paseo-try:ERR_V2_LIMIT_429] rate limited"); },
            },
            config: { get: async () => ({ config: {} }) },
            providers: { snapshot: async () => ({ entries: [] }) },
          },
          targetServerId: "host-num",
          intent: { action: "create", query: "num-code" },
          spawnAgent: false,
          isCurrent: () => true,
        }),
      { code: "ERR_V2_LIMIT_429" },
    );
  });
});
