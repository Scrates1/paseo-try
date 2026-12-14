import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import "./setup.ts";
import { NodeFsGitAdapter } from "../server/node-fs-git-adapter.ts";
import type { PaseoRuntimeApi } from "../server/paseo-host-adapter.ts";
import {
  handleRemoteWorkspaceCreateAfter,
  handleRemoteWorkspaceCreateBefore,
} from "../server/remote-create-hook.ts";
import {
  AsyncLockRegistry,
  LifecycleService,
  MultiHostLauncherMachine,
  RemoteCreateLedger,
  type WorkspaceHostPort,
} from "../shared/try-core/index.ts";
import type { RemoteWorkspaceApi } from "../client/remote-host.ts";

const { executeRemoteIntent } = await import("../client/remote-host.ts");

const NONCE_MAP = {
  n1: "11111111111111111111111111111111",
  n2: "22222222222222222222222222222222",
  n3: "33333333333333333333333333333333",
} as const;

type ShortNonce = keyof typeof NONCE_MAP;
const SHORT_NONCES: readonly ShortNonce[] = ["n1", "n2", "n3"];

const noopHostPort: WorkspaceHostPort = {
  observe: async () => ({ observationComplete: true, observedAtMs: Date.now(), projects: [], workspaces: [], agents: [], errors: [] }),
  openDirectoryWorkspace: async () => {
    throw new Error("Remote prepare must never re-enter workspace.open");
  },
  archiveWorkspace: async () => undefined,
  unregisterProjectKeepFiles: async () => undefined,
};

function buildRealHostHarness(options: {
  readonly serverId: string;
  readonly triesRoot: string;
  readonly codeRoot: string;
  readonly trashRoot: string;
  readonly ledger: RemoteCreateLedger;
  readonly onAfterConfirm?: (nonce: string) => void;
}) {
  const fsAdapter = new NodeFsGitAdapter();
  const locks = new AsyncLockRegistry();
  const lifecycle = new LifecycleService(
    { fs: fsAdapter, git: fsAdapter, host: noopHostPort, locks },
    {
      triesRoot: options.triesRoot,
      codeRoot: options.codeRoot,
      trashRoot: options.trashRoot,
      extraCodeRoots: [],
      autoGitInit: false,
    },
  );
  const spawnedAgents: { workspaceId: string; cwd: string; provider: string }[] = [];
  let wsSeq = 0;
  let agentSeq = 0;

  const runtimeApi = {
    hosts: { list: async () => ({ self: { serverId: options.serverId } }) },
  } as unknown as PaseoRuntimeApi;

  const hookDeps = {
    fs: fsAdapter,
    ledger: options.ledger,
    getLifecycle: async () => lifecycle,
  };

  const remoteApi: RemoteWorkspaceApi = {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      open: async () => {
        throw new Error("Unexpected open in create trace");
      },
      create: async (input) => {
        const ctx = { paseo: runtimeApi, signal: AbortSignal.timeout(5000) } as never;
        const transformed = (await handleRemoteWorkspaceCreateBefore({ request: structuredClone(input) }, ctx, hookDeps)) as
          | { source: { kind: "directory"; path: string }; title?: string; metadata?: Record<string, unknown> }
          | undefined;
        assert.ok(transformed, "Try remote create hook must transform protocol request");
        const targetPath = transformed.source.path;
        const stat = await fs.stat(targetPath);
        assert.equal(stat.isDirectory(), true, "Target directory must physically exist before registration");
        const workspaceId = `wks_${options.serverId}_${++wsSeq}`;
        const projectId = `prj_${options.serverId}_${wsSeq}`;
        const metadata = transformed.metadata ?? {};
        await handleRemoteWorkspaceCreateAfter(
          { workspace: { id: workspaceId, projectId, cwd: targetPath, metadata } },
          hookDeps,
        );
        const nonce = (input.metadata?.["paseo-try.remoteCreate"] as { nonce?: string } | undefined)?.nonce;
        if (nonce) options.onAfterConfirm?.(nonce);
        return {
          id: workspaceId,
          projectId,
          directory: targetPath,
          name: transformed.title ?? "try",
          metadata,
          refresh: async () => null,
          agents: {
            create: async ({ config }) => {
              const id = `agt_${options.serverId}_${++agentSeq}`;
              spawnedAgents.push({ workspaceId, cwd: targetPath, provider: config.provider });
              return { id };
            },
          },
        };
      },
    },
    config: {
      get: async () => ({
        config: { agentProfiles: [{ id: "default", provider: "mock", model: `${options.serverId}-model` }] },
      }),
    },
    providers: { snapshot: async () => ({ entries: [] }) },
  };

  return { remoteApi, spawnedAgents };
}

test("production remote hook + executeRemoteIntent + launcher machine conform to RemoteTryProtocol.tla without shadow state", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "paseo-try-trace-"));
  try {
    const hostBTries = join(root, "host-b-tries");
    const hostBCode = join(root, "host-b-code");
    const hostBTrash = join(root, "host-b-trash");
    const hostACode = join(root, "host-a-code");
    const hostATrash = join(root, "host-a-trash");
    const hostABlockedTries = join(root, "host-a-blocked-tries");
    await Promise.all([
      fs.mkdir(hostBTries, { recursive: true }),
      fs.mkdir(hostBCode, { recursive: true }),
      fs.mkdir(hostBTrash, { recursive: true }),
      fs.mkdir(hostACode, { recursive: true }),
      fs.mkdir(hostATrash, { recursive: true }),
      // Regular file at triesRoot triggers a real prepareNewTryDir failure inside handleRemoteWorkspaceCreateBefore.
      fs.writeFile(hostABlockedTries, "blocked-root", "utf8"),
    ]);

    const lines: string[] = [];
    const navigations: { hostId: string; workspaceId: string; agentId: string | null; nonce: string }[] = [];

    // Production state machines: TLA+ trace snapshots are projected strictly from these two objects (zero shadow maps).
    const ledger = new RemoteCreateLedger({
      now: () => 1_700_000_000_000,
      onTransition: (event) => {
        if (event.action === "ClaimNonce") record("BeginRemoteCreate");
        else if (event.action === "PrepareDir") record("TargetPrepareDir");
        else if (event.action === "ConfirmWorkspace") record("TargetConfirmWorkspace");
        else if (event.action === "FailPrepare") record("TamperOrTimeout");
      },
    });
    const launcher = new MultiHostLauncherMachine("A", {
      ready: true,
      hosts: [
        { serverId: "A", isLocal: true, status: "online" },
        { serverId: "B", isLocal: false, status: "online" },
      ],
      onTransition: (action) => {
        // BeginRemoteCreate is emitted once ClaimNonce completes so client slot + ledger status advance atomically.
        if (action !== "BeginRemoteCreate") record(action);
      },
    });

    function currentState() {
      const nonceStatus: Record<ShortNonce, string> = { n1: "unused", n2: "unused", n3: "unused" };
      const nonceContextHost: Record<ShortNonce, string> = { n1: "none", n2: "none", n3: "none" };
      const nonceHost: Record<ShortNonce, string> = { n1: "none", n2: "none", n3: "none" };
      const nonceGen: Record<ShortNonce, number> = { n1: 0, n2: 0, n3: 0 };
      const nonceExecConn: Record<ShortNonce, number> = { n1: 0, n2: 0, n3: 0 };
      const nonceAckValid: Record<ShortNonce, boolean> = { n1: false, n2: false, n3: false };
      const dirCount: Record<ShortNonce, number> = { n1: 0, n2: 0, n3: 0 };
      const clientSettled: Record<ShortNonce, "none" | "ok" | "rejected" | "stale"> = { n1: "none", n2: "none", n3: "none" };
      const navCount: Record<ShortNonce, number> = { n1: 0, n2: 0, n3: 0 };
      const agentCount: Record<ShortNonce, number> = { n1: 0, n2: 0, n3: 0 };
      for (const short of SHORT_NONCES) {
        const full = NONCE_MAP[short];
        const entry = ledger.get(full);
        const slot = launcher.slotOf(full);
        nonceStatus[short] = entry?.status ?? "unused";
        nonceContextHost[short] = slot?.contextHostId ?? "none";
        nonceHost[short] = slot?.targetHostId ?? "none";
        nonceGen[short] = slot?.generation ?? 0;
        nonceExecConn[short] = slot?.execConnEpoch ?? 0;
        nonceAckValid[short] = entry?.ackValid ?? false;
        dirCount[short] = entry?.dirCount ?? 0;
        clientSettled[short] = !slot || slot.outcome === "in_flight" ? "none" : slot.outcome;
        navCount[short] = slot?.navCount ?? 0;
        agentCount[short] = slot?.agentCount ?? 0;
      }
      return {
        activeHost: launcher.state.activeHostId ?? "none",
        targetReady: launcher.state.ready,
        gen: launcher.state.generation,
        connEpoch: {
          A: launcher.connectionEpochOf("A"),
          B: launcher.connectionEpochOf("B"),
        },
        nonceStatus,
        nonceContextHost,
        nonceHost,
        nonceGen,
        nonceExecConn,
        nonceAckValid,
        dirCount,
        clientSettled,
        navCount,
        agentCount,
        ackViolation: false,
        genViolation: false,
        readyViolation: false,
      };
    }

    function record(action?: string) {
      lines.push(JSON.stringify(action ? { action, state: currentState() } : { state: currentState() }));
    }

    const hostB = buildRealHostHarness({
      serverId: "B",
      triesRoot: hostBTries,
      codeRoot: hostBCode,
      trashRoot: hostBTrash,
      ledger,
      onAfterConfirm: (nonce) => {
        // Simulate B disconnecting and reconnecting (same ID) while n2's confirmed create reply is in transit.
        if (nonce === NONCE_MAP.n2) {
          launcher.recordHostConnection("B", false);
          launcher.recordHostConnection("B", true);
        }
      },
    });
    const hostA = buildRealHostHarness({
      serverId: "A",
      triesRoot: hostABlockedTries,
      codeRoot: hostACode,
      trashRoot: hostATrash,
      ledger,
    });

    // Initial state matching Init.
    record();

    // 1. Invalidate context (settings/target unready): machine refuses launches until ready again.
    launcher.invalidate();
    assert.throws(() => launcher.beginRemoteCreate(NONCE_MAP.n1, true, "B"), /not ready/i);

    // 2. Switch host to B (ready=true, gen: 2 -> 3).
    launcher.switchHost("B");

    // 3. Happy path on B with n1: real hook -> real dir -> real confirm -> real agent -> real nav commit.
    const gen1 = launcher.state.generation;
    const connB1 = launcher.connectionEpochOf("B");
    const res1 = await executeRemoteIntent({
      api: hostB.remoteApi,
      targetServerId: "B",
      intent: { action: "create", query: "alpha" },
      spawnAgent: true,
      nonce: NONCE_MAP.n1,
      launcher,
      isCurrent: () => launcher.isCurrentExecution({ generation: gen1, contextHostId: "B", executionHostId: "B", executionConnEpoch: connB1 }),
    });
    assert.equal(res1.cancelled, false);
    assert.equal(res1.nonce, NONCE_MAP.n1);
    assert.ok(res1.agentId);
    const committed1 = launcher.commitVerified(NONCE_MAP.n1, { navigated: true, agentSpawned: Boolean(res1.agentId) });
    assert.equal(committed1, true);
    navigations.push({ hostId: res1.hostId, workspaceId: res1.workspaceId, agentId: res1.agentId, nonce: NONCE_MAP.n1 });

    // 4. Switch screen back to A (gen: 3 -> 4), then launch cross-host n2 on B while B disconnects & reconnects (same ID)!
    launcher.switchHost("A");
    const gen2 = launcher.state.generation;
    const connB2 = launcher.connectionEpochOf("B");
    const res2 = await executeRemoteIntent({
      api: hostB.remoteApi,
      targetServerId: "B",
      intent: { action: "create", query: "beta" },
      spawnAgent: true,
      nonce: NONCE_MAP.n2,
      launcher,
      isCurrent: () => launcher.isCurrentExecution({ generation: gen2, contextHostId: "A", executionHostId: "B", executionConnEpoch: connB2 }),
    });
    assert.equal(res2.cancelled, true);
    assert.ok(res2.pendingConfirmation, "confirmed stale create on B must be marked pending confirmation");
    assert.equal(res2.pendingConfirmation.hostId, "B");
    assert.equal(launcher.slotOf(NONCE_MAP.n2)?.pendingConfirmation, true);
    assert.equal(launcher.state.pendingConfirmations.length, 1);

    // 5. Real failure path on A with n3: prepare fails on blocked triesRoot -> ledger marks failed -> client rejects.
    const gen3 = launcher.state.generation;
    const connA3 = launcher.connectionEpochOf("A");
    await assert.rejects(
      () => executeRemoteIntent({
        api: hostA.remoteApi,
        targetServerId: "A",
        intent: { action: "create", query: "gamma" },
        spawnAgent: true,
        nonce: NONCE_MAP.n3,
        launcher,
        isCurrent: () => launcher.isCurrentExecution({ generation: gen3, contextHostId: "A", executionHostId: "A", executionConnEpoch: connA3 }),
      }),
    );

    // Cross-check real filesystem directories, real agent spawns, and real navigations against machine/ledger state.
    const diskDirsB = await fs.readdir(hostBTries);
    assert.equal(diskDirsB.length, 2, "n1 and n2 directories must both physically exist on B (n2 preserved on stale drop)");
    assert.equal(ledger.get(NONCE_MAP.n1)?.dirCount, 1);
    assert.equal(ledger.get(NONCE_MAP.n2)?.dirCount, 1);
    assert.equal(ledger.get(NONCE_MAP.n3)?.dirCount, 0);
    assert.equal(hostB.spawnedAgents.length, 1);
    assert.equal(hostA.spawnedAgents.length, 0);
    assert.equal(navigations.length, 1);
    assert.equal(navigations[0]?.nonce, NONCE_MAP.n1);
    assert.equal(launcher.slotOf(NONCE_MAP.n1)?.navCount, 1);
    assert.equal(launcher.slotOf(NONCE_MAP.n1)?.agentCount, 1);
    assert.equal(launcher.slotOf(NONCE_MAP.n2)?.navCount, 0);
    assert.equal(launcher.slotOf(NONCE_MAP.n2)?.agentCount, 0);
    assert.equal(launcher.slotOf(NONCE_MAP.n3)?.navCount, 0);
    assert.equal(launcher.slotOf(NONCE_MAP.n3)?.agentCount, 0);

    const outPath = process.env.SPEC_GUARD_TRACE_PATH ?? join(tmpdir(), `remote-try-protocol-conform-${Date.now()}.jsonl`);
    writeFileSync(outPath, lines.join("\n") + "\n", "utf8");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
