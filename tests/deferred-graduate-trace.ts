/**
 * Runtime trace producer for formal-spec-guard (`specs/DeferredGraduate.tla`).
 *
 * Intentionally imports ZERO `@getpaseo/**` packages so plain Node 22 can execute
 * it on both Ubuntu and Windows (`hygiene-windows` & `runtime-ubuntu`).
 */

import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AsyncLockRegistry,
  FS_MOVE_FENCE_KEY,
  LifecycleService,
  STOW_FENCE_KEY,
} from "../shared/try-core/index.ts";
import type { DeferredGraduateSummary, LiveAgentSummary } from "../shared/try-core/index.ts";
import { DeferredGraduateScheduler, type TraceWitnessCounts } from "../server/deferred-graduate-scheduler.ts";
import { writeStateFileAtomic, type PersistedStateFile } from "../server/deferred-graduate-store.ts";
import { FakeGit, FakeHost, MemoryFs, makeAgent, makeProject, makeWorkspace } from "./fakes.ts";

type ParentMode = "idle" | "running" | "finished_attention" | "closed" | "error";
type ChildMode = "none" | "running" | "closed" | "error";
type StowOwner = "none" | "graduate" | "external";
type ObservedLifecycle =
  | "none"
  | "armed"
  | "settling"
  | "claiming"
  | "archiving"
  | "moving"
  | "opening"
  | "paused"
  | "graduated"
  | "canceled";

export interface SpecState {
  readonly parentState: ParentMode;
  readonly childState: ChildMode;
  readonly childDetached: boolean;
  readonly childWorktreeOpen: boolean;
  readonly pendingNotif: boolean;
  readonly admSlot1: boolean;
  readonly admSlot2: boolean;
  readonly claimDirty: boolean;
  readonly schedState: ObservedLifecycle;
  readonly stowFenceHeld: StowOwner;
  readonly fsMoveFenceHeld: boolean;
  readonly symlinkFailed: boolean;
  readonly symlinkPreserved: boolean;
  readonly aliasPublished: boolean;
  readonly committedWhileBusy: boolean;
  readonly committedOnError: boolean;
  readonly activityBudget: number;
}

export interface TraceEntry {
  readonly action?: string;
  readonly state: SpecState;
}

export interface TraceScenarioResult {
  readonly scenario: string;
  readonly rows: readonly TraceEntry[];
  readonly rawLines: readonly string[];
  readonly traceSha256: string;
  readonly stepChainSha256: string;
  readonly transitionCount: number;
  readonly witnessCounts: TraceWitnessCounts;
  readonly finalObservedStatus: ObservedLifecycle;
  readonly finalSummary: DeferredGraduateSummary | null;
  readonly targetExists: boolean;
  readonly sourceIsSymlink: boolean;
}

export const TRACE_SOURCE_PATH = "/r/tries/2026-12-14-demo";
export const TRACE_TARGET_PATH = "/r/code/demo";

const TRIES_ROOT = "/r/tries";
const CODE_ROOT = "/r/code";
const SOURCE_PATH = TRACE_SOURCE_PATH;
const TARGET_NAME = "demo";
const TARGET_PATH = TRACE_TARGET_PATH;
const CHILD_WT_PATH = "/r/wt/child";
const SETTLE_MS = 1_000;
const STALL_MS = 5_000;

function projectParentMode(host: FakeHost): ParentMode {
  const parent = host.agents.find((a) => a.agentId === "ag-parent");
  if (!parent || parent.status === "closed") return "closed";
  if (parent.status === "error") return "error";
  if (parent.status === "running" || parent.status === "initializing") return "running";
  if (parent.requiresAttention && parent.attentionReason === "finished") return "finished_attention";
  return "idle";
}

function projectChildMode(host: FakeHost): ChildMode {
  const child = host.agents.find((a) => a.agentId === "ag-child");
  if (!child) return "none";
  if (child.status === "error") return "error";
  return child.status === "closed" ? "closed" : "running";
}

interface TraceHarness {
  readonly scenario: string;
  readonly nonce: string;
  readonly fs: MemoryFs;
  readonly git: FakeGit;
  readonly host: FakeHost;
  readonly locks: AsyncLockRegistry;
  readonly stowFenceLocks: AsyncLockRegistry;
  readonly fsMoveLocks: AsyncLockRegistry;
  readonly lifecycle: LifecycleService;
  readonly scheduler: DeferredGraduateScheduler;
  readonly rows: TraceEntry[];
  readonly rawLines: string[];
  stepChainAcc: string;
  readonly clock: { nowMs: number };
  remainingBudget: number;
  isChildDetached: boolean;
  slot1Token: string | null;
  slot2Token: string | null;
  stowFenceOwner: StowOwner;
  graduateHoldsFsMoveFence: boolean;
  externalStowHandoffInFlight: boolean;
  externalFsMoveWaitersActive: number;
  prevObservedPhase: ObservedLifecycle;
  didSymlinkFail: boolean;
  didCommitWhileBusy: boolean;
  didCommitOnError: boolean;
  emittedArchivePrecheck: boolean;
  onClaimHook: (() => void) | null;
  onClaimPersistHook: (() => Promise<void>) | null;
  onMovingPersistHook: (() => Promise<void>) | null;
  emit(action?: string): void;
  cleanup(): Promise<void>;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function observeCommitFlags(h: TraceHarness, host: FakeHost): void {
  const pMode = projectParentMode(host);
  const cMode = projectChildMode(host);
  const childWtOpen = host.workspaces.some((w) => w.workspaceId === "ws-child");
  const hasQueued = (host.agentQueueCounts.get("ag-parent") ?? 0) > 0;
  const activeAdm =
    h.scheduler.pendingAgentCreateCount > 0 ||
    h.scheduler.worktreeReservations.some((r) => r.state === "checkout" || r.state === "provisioning_workspace");
  if (pMode === "running" || cMode === "running" || childWtOpen || hasQueued || activeAdm) {
    h.didCommitWhileBusy = true;
  }
  if (pMode === "error" || cMode === "error") {
    h.didCommitOnError = true;
  }
}

function verifyFenceOwnership(h: TraceHarness): void {
  if (h.graduateHoldsFsMoveFence && !h.fsMoveLocks.isLocked(FS_MOVE_FENCE_KEY)) {
    throw new Error("Expected FS_MOVE_FENCE_KEY to be locked while graduateHoldsFsMoveFence is true");
  }
  if (!h.graduateHoldsFsMoveFence && h.externalFsMoveWaitersActive === 0 && h.fsMoveLocks.isLocked(FS_MOVE_FENCE_KEY)) {
    throw new Error("Unexpected FS_MOVE_FENCE_KEY lock while graduateHoldsFsMoveFence is false");
  }
  if (h.stowFenceOwner !== "none" && !h.stowFenceLocks.isLocked(STOW_FENCE_KEY)) {
    throw new Error(`Expected STOW_FENCE_KEY to be locked for ${h.stowFenceOwner}`);
  }
  if (h.stowFenceOwner === "none" && !h.externalStowHandoffInFlight && h.stowFenceLocks.isLocked(STOW_FENCE_KEY)) {
    throw new Error("Unexpected STOW_FENCE_KEY lock while stowFenceOwner is none");
  }
}

function buildSnapshot(h: TraceHarness): SpecState {
  verifyFenceOwnership(h);
  const slot1Active = h.slot1Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot1Token);
  const slot2Active = h.slot2Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot2Token);
  if (Number(slot1Active) + Number(slot2Active) !== h.scheduler.pendingAgentCreateCount) {
    throw new Error(
      `Admission slot mismatch: slots=${Number(slot1Active) + Number(slot2Active)} ledger=${h.scheduler.pendingAgentCreateCount}`,
    );
  }
  return Object.freeze({
    parentState: projectParentMode(h.host),
    childState: projectChildMode(h.host),
    childDetached: h.isChildDetached,
    childWorktreeOpen: h.host.workspaces.some((w) => w.workspaceId === "ws-child"),
    pendingNotif: (h.host.agentQueueCounts.get("ag-parent") ?? 0) > 0,
    admSlot1: h.slot1Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot1Token),
    admSlot2: h.slot2Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot2Token),
    claimDirty: h.scheduler.isActiveClaimDirty(SOURCE_PATH),
    schedState: h.scheduler.getObservedStatus(SOURCE_PATH),
    stowFenceHeld: h.stowFenceOwner,
    fsMoveFenceHeld: h.graduateHoldsFsMoveFence,
    symlinkFailed: h.didSymlinkFail,
    symlinkPreserved: h.fs.lstatEntrySync(SOURCE_PATH)?.isSymlink === true,
    aliasPublished: h.scheduler.hasPersistedAliasEntry(SOURCE_PATH),
    committedWhileBusy: h.didCommitWhileBusy,
    committedOnError: h.didCommitOnError,
    activityBudget: h.remainingBudget,
  });
}

function assertSerializedRowMatchesLive(h: TraceHarness, row: SpecState, parsedState: SpecState): void {
  if (!Object.isFrozen(row)) throw new Error("Snapshot row must be frozen");
  const keys = Object.keys(parsedState) as (keyof SpecState)[];
  if (keys.length !== 17) throw new Error(`Expected 17 state keys, got ${keys.length}`);
  for (const k of keys) {
    if (parsedState[k] !== row[k]) throw new Error(`Serialized mismatch for key ${String(k)}`);
  }
  if (parsedState.stowFenceHeld !== h.stowFenceOwner) throw new Error("stow fence mismatch");
  if (parsedState.fsMoveFenceHeld !== h.graduateHoldsFsMoveFence) throw new Error("fsMove fence mismatch");
  if (parsedState.schedState !== h.scheduler.getObservedStatus(SOURCE_PATH)) throw new Error("lifecycle status mismatch");
  const liveS1 = h.slot1Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot1Token);
  const liveS2 = h.slot2Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot2Token);
  if (parsedState.admSlot1 !== liveS1 || parsedState.admSlot2 !== liveS2) throw new Error("admission slot mismatch");
  if (parsedState.claimDirty !== h.scheduler.isActiveClaimDirty(SOURCE_PATH)) throw new Error("dirty flag mismatch");
  if (parsedState.aliasPublished !== h.scheduler.hasPersistedAliasEntry(SOURCE_PATH)) throw new Error("alias flag mismatch");
  if (parsedState.symlinkPreserved !== (h.fs.lstatEntrySync(SOURCE_PATH)?.isSymlink === true)) {
    throw new Error("symlink flag mismatch");
  }
}

function recordStep(h: TraceHarness, action?: string): void {
  const row = buildSnapshot(h);
  const entry: TraceEntry = action !== undefined ? { action, state: row } : { state: row };
  if (Object.hasOwn(row, "toJSON") || Object.hasOwn(entry, "toJSON")) {
    throw new Error("Unexpected custom serializer on trace entry");
  }
  const rawLine = JSON.stringify(entry);
  const parsed = JSON.parse(rawLine) as TraceEntry;
  assertSerializedRowMatchesLive(h, row, parsed.state);
  const idx = h.rawLines.length;
  h.stepChainAcc = sha256Hex(`${h.stepChainAcc}:${h.nonce}:${h.scenario}:${idx}:${rawLine}`);
  h.rows.push(entry);
  h.rawLines.push(rawLine);
}

function isQuietBeforeAbort(h: TraceHarness): boolean {
  const prevRow = h.rows[h.rows.length - 1]?.state;
  if (prevRow === undefined) return false;
  const busy =
    prevRow.parentState === "running" ||
    prevRow.childState === "running" ||
    prevRow.childWorktreeOpen ||
    prevRow.pendingNotif ||
    prevRow.admSlot1 ||
    prevRow.admSlot2;
  return !busy && !prevRow.claimDirty;
}

function handleAbortedOrPausedEvent(
  h: TraceHarness,
  event: "aborted_to_armed" | "paused",
  detail: Record<string, unknown> | undefined,
): void {
  const prev = h.prevObservedPhase;
  h.prevObservedPhase = event === "aborted_to_armed" ? "armed" : "paused";
  if (event === "aborted_to_armed") {
    h.stowFenceOwner = "none";
    if (isQuietBeforeAbort(h)) h.remainingBudget -= 1;
    h.emit(prev === "claiming" ? "AbortClaimOnActivity" : "AbortPhaseBReleaseStowFence");
    return;
  }
  if (prev === "moving") {
    h.stowFenceOwner = "none";
    h.emit("FailMoveReleaseFences");
    return;
  }
  const reason = String(detail?.reason ?? "");
  const hadSlot = h.slot1Token !== null || h.slot2Token !== null;
  if (hadSlot && reason.includes("stalled")) {
    h.slot1Token = null;
    h.slot2Token = null;
    h.emit("StallAdmissionPause");
    return;
  }
  h.emit("PauseOnErrorOrConflict");
}

function handleSchedulerEvent(
  h: TraceHarness,
  host: FakeHost,
  event: string,
  detail: Record<string, unknown> | undefined,
): void {
  if (event === "scheduled") { h.prevObservedPhase = "armed"; return; }
  if (event === "settling") { h.prevObservedPhase = "settling"; h.emit("EnterQuietSettle"); return; }
  if (event === "claiming") {
    h.prevObservedPhase = "claiming";
    h.emit("ExpireSettleClaim");
    h.onClaimHook?.();
    return;
  }
  if (event === "archiving") {
    h.prevObservedPhase = "archiving";
    h.stowFenceOwner = "graduate";
    h.emittedArchivePrecheck = false;
    if (host.workspaces.length === 0) {
      h.emittedArchivePrecheck = true;
      h.emit("AcquireStowFencePrecheck");
    }
    return;
  }
  if (event === "moving") { h.prevObservedPhase = "moving"; h.emit("AcquireFsMoveFence"); return; }
  if (event === "move_committed") { h.didSymlinkFail = (detail?.symlinkPath ?? null) === null; return; }
  if (event === "opening") {
    h.prevObservedPhase = "opening";
    h.stowFenceOwner = "none";
    h.emit("CommitMoveReleaseFences");
    return;
  }
  if (event === "graduated") { h.prevObservedPhase = "graduated"; h.emit("CompleteOpenRetire"); return; }
  if (event === "aborted_to_armed" || event === "paused") {
    handleAbortedOrPausedEvent(h, event, detail);
    return;
  }
  if (event === "canceled") { h.prevObservedPhase = "canceled"; h.emit("CancelIntent"); }
}

function replaceAgent(
  host: FakeHost,
  agentId: string,
  patch: {
    readonly status?: LiveAgentSummary["status"];
    readonly requiresAttention?: boolean;
    readonly attentionReason?: LiveAgentSummary["attentionReason"];
    readonly parentAgentId?: string | null;
  },
): void {
  const idx = host.agents.findIndex((a) => a.agentId === agentId);
  if (idx < 0) throw new Error(`missing ${agentId}`);
  const prev = host.agents[idx]!;
  host.agents.splice(idx, 1, makeAgent({
    agentId: prev.agentId,
    workspaceId: prev.workspaceId,
    cwd: prev.cwd,
    status: patch.status !== undefined ? patch.status : prev.status,
    requiresAttention: patch.requiresAttention !== undefined ? patch.requiresAttention : prev.requiresAttention,
    attentionReason: patch.attentionReason !== undefined ? patch.attentionReason : prev.attentionReason,
    pendingPermissionCount: prev.pendingPermissionCount,
    isBackground: prev.isBackground,
    activityAtMs: prev.activityAtMs,
    createdAtMs: prev.createdAtMs,
    parentAgentId: patch.parentAgentId !== undefined ? patch.parentAgentId : prev.parentAgentId,
  }));
}

function instrumentFencesAndMoves(params: {
  readonly fs: MemoryFs;
  readonly git: FakeGit;
  readonly host: FakeHost;
  readonly fsMoveLocks: AsyncLockRegistry;
  readonly getHarness: () => TraceHarness;
}): void {
  const { fs, git, host, fsMoveLocks, getHarness } = params;
  const origRename = fs.rename.bind(fs);
  fs.rename = async (oldPath: string, newPath: string) => {
    observeCommitFlags(getHarness(), host);
    return origRename(oldPath, newPath);
  };
  const origMoveWorktree = git.moveWorktree.bind(git);
  git.moveWorktree = async (input) => {
    observeCommitFlags(getHarness(), host);
    return origMoveWorktree(input);
  };
  const origFsMoveRun = fsMoveLocks.runExclusive.bind(fsMoveLocks);
  fsMoveLocks.runExclusive = async (keys, fn, options) => {
    const holdsMove = keys.includes(FS_MOVE_FENCE_KEY);
    return origFsMoveRun(
      keys,
      async () => {
        if (holdsMove) getHarness().graduateHoldsFsMoveFence = true;
        try {
          return await fn();
        } finally {
          if (holdsMove) getHarness().graduateHoldsFsMoveFence = false;
        }
      },
      options,
    );
  };
}

function createTraceStateDirsAndHost(): { readonly fs: MemoryFs; readonly git: FakeGit; readonly host: FakeHost } {
  const fs = new MemoryFs();
  fs.addDir(TRIES_ROOT);
  fs.addDir(CODE_ROOT);
  fs.addDir(SOURCE_PATH);
  const git = new FakeGit(fs);
  const host = new FakeHost();
  host.projects = [makeProject("proj-1", SOURCE_PATH)];
  host.workspaces = [makeWorkspace({ workspaceId: "ws-parent", projectId: "proj-1", cwd: SOURCE_PATH })];
  host.agents = [makeAgent({ agentId: "ag-parent", workspaceId: "ws-parent", cwd: SOURCE_PATH, status: "running", createdAtMs: 500 })];
  return { fs, git, host };
}

async function createHarness(scenario: string, nonce: string): Promise<TraceHarness> {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-try-trace-"));
  const statePath = join(tempDir, "deferred-graduates.json");
  const { fs, git, host } = createTraceStateDirsAndHost();
  const locks = new AsyncLockRegistry();
  const stowFenceLocks = new AsyncLockRegistry();
  const fsMoveLocks = new AsyncLockRegistry();
  const rows: TraceEntry[] = [];
  const rawLines: string[] = [];
  let schedulerRef!: DeferredGraduateScheduler;
  let harness!: TraceHarness;
  const observerErrors: unknown[] = [];
  const clock = { nowMs: 1_000 };

  instrumentFencesAndMoves({ fs, git, host, fsMoveLocks, getHarness: () => harness });

  const lifecycle = new LifecycleService(
    {
      fs, git, host, locks, stowFenceLocks, fsMoveFenceLocks: fsMoveLocks,
      now: () => clock.nowMs,
      onGraduatedAlias: (alias) => { schedulerRef.recordGraduatedAlias(alias); },
      onProjectStowedUnderFence: (projectId) => schedulerRef.onProjectStowedUnderFence(projectId),
      onManualMutationCommitted: (ev) => schedulerRef.onManualMutationCommitted(ev),
    },
    { triesRoot: TRIES_ROOT, codeRoot: CODE_ROOT, extraCodeRoots: [], trashRoot: "/r/trash", autoGitInit: false, leaveSymlinkOnGraduate: false },
  );

  const scheduler = new DeferredGraduateScheduler({
    fs, locks, stowFenceLocks, fsMoveFenceLocks: fsMoveLocks, statePath,
    pollIntervalMs: 60_000, settleMs: SETTLE_MS, admissionStallMs: STALL_MS,
    now: () => clock.nowMs,
    getRuntime: async () => ({ fs, git, host, lifecycle, triesRoot: TRIES_ROOT, codeRoot: CODE_ROOT }),
    onEvent: (event, detail) => {
      try {
        handleSchedulerEvent(harness, host, event, detail);
      } catch (error) {
        observerErrors.push(error);
      }
    },
    writeState: async (filePath: string, data: PersistedStateFile) => {
      if (data.intents.some((i) => i.status === "claiming") && harness.onClaimPersistHook !== null) {
        const hook = harness.onClaimPersistHook;
        harness.onClaimPersistHook = null;
        await hook();
      }
      if (data.intents.some((i) => i.status === "moving") && harness.onMovingPersistHook !== null) {
        const hook = harness.onMovingPersistHook;
        harness.onMovingPersistHook = null;
        await hook();
      }
      await writeStateFileAtomic(filePath, data);
    },
  });
  schedulerRef = scheduler;

  host.onArchiveHook = (wsId) => {
    if (wsId !== "ws-parent") return;
    const parent = host.agents.find((a) => a.agentId === "ag-parent");
    if (parent && parent.status !== "closed") {
      replaceAgent(host, "ag-parent", { status: "closed", requiresAttention: false, attentionReason: null });
    }
    if (harness.prevObservedPhase === "archiving" && !harness.emittedArchivePrecheck) {
      harness.emittedArchivePrecheck = true;
      harness.emit("AcquireStowFencePrecheck");
    }
  };

  harness = {
    scenario, nonce, fs, git, host, locks, stowFenceLocks, fsMoveLocks, lifecycle, scheduler, rows, rawLines,
    stepChainAcc: "init", clock, remainingBudget: 2, isChildDetached: false,
    slot1Token: null, slot2Token: null, stowFenceOwner: "none", graduateHoldsFsMoveFence: false,
    externalStowHandoffInFlight: false, externalFsMoveWaitersActive: 0, prevObservedPhase: "none",
    didSymlinkFail: false, didCommitWhileBusy: false, didCommitOnError: false, emittedArchivePrecheck: false,
    onClaimHook: null, onClaimPersistHook: null, onMovingPersistHook: null,
    emit(action?: string) { recordStep(harness, action); },
    async cleanup() {
      scheduler.close();
      await scheduler.flushPersistence();
      await rm(tempDir, { recursive: true, force: true });
      if (observerErrors.length) throw observerErrors[0];
    },
  };
  await scheduler.ensureReady();
  harness.emit();
  return harness;
}

function finishParentTurn(h: TraceHarness): void {
  replaceAgent(h.host, "ag-parent", { status: "idle", requiresAttention: true, attentionReason: "finished" });
  h.emit("ParentFinishTurn");
}

function spawnChild(h: TraceHarness): void {
  h.fs.addDir(CHILD_WT_PATH);
  h.host.workspaces.push(
    makeWorkspace({ workspaceId: "ws-child", projectId: "proj-child", cwd: CHILD_WT_PATH, parentWorkspaceId: "ws-parent" }),
  );
  h.host.agents.push(
    makeAgent({ agentId: "ag-child", workspaceId: "ws-child", cwd: CHILD_WT_PATH, status: "running", parentAgentId: "ag-parent", createdAtMs: 600 }),
  );
  h.scheduler.onActivityHint({ agentId: "ag-child", parentAgentId: "ag-parent", workspaceId: "ws-child", cwd: CHILD_WT_PATH, resetSettle: true });
  h.remainingBudget -= 1;
  h.emit("SpawnChildSubagent");
}

async function setupChildWakeSettling(h: TraceHarness): Promise<void> {
  spawnChild(h);
  finishParentTurn(h);
  replaceAgent(h.host, "ag-child", { status: "closed" });
  h.host.agentQueueCounts.set("ag-parent", 1);
  await h.scheduler.tick();
  h.emit("ChildFinishQueueNotif");

  h.host.workspaces = h.host.workspaces.filter((w) => w.workspaceId !== "ws-child");
  h.emit("ArchiveChildWorktree");

  h.host.agentQueueCounts.set("ag-parent", 0);
  replaceAgent(h.host, "ag-parent", { status: "running", requiresAttention: false, attentionReason: null });
  h.scheduler.onActivityHint({ agentId: "ag-parent", cwd: SOURCE_PATH, resetSettle: true });
  h.emit("WakeParentResetSettle");

  finishParentTurn(h);
  await h.scheduler.tick();
}

async function completeAgentAdmission(h: TraceHarness, agentId: string, token: string): Promise<void> {
  await h.scheduler.onAgentOpenBefore(
    { agentId, cwd: SOURCE_PATH, workspaceId: "ws-parent", reason: "create", purpose: "interactive", env: { PASEO_TRY_CREATE_SEQ: token } },
    { supportsV20: true },
  );
  h.scheduler.onAgentCreateAfter({ agent: { id: agentId, cwd: SOURCE_PATH, workspaceId: "ws-parent" } });
}

async function runChildDetachGraduate(h: TraceHarness): Promise<void> {
  spawnChild(h);
  finishParentTurn(h);
  replaceAgent(h.host, "ag-parent", { status: "closed", requiresAttention: false, attentionReason: null });
  replaceAgent(h.host, "ag-child", { parentAgentId: null });
  h.host.archivedLineageRecords = [
    { agentId: "ag-parent", parentAgentId: null, workspaceId: "ws-parent", cwd: SOURCE_PATH, createdAtMs: 500, hasUnresolvedLocalParent: false, isArchivedOnDisk: true },
    { agentId: "ag-child", parentAgentId: "ag-parent", workspaceId: "ws-child", cwd: CHILD_WT_PATH, createdAtMs: 600, hasUnresolvedLocalParent: false, isArchivedOnDisk: false },
  ];
  h.isChildDetached = true;
  await h.scheduler.tick();
  h.emit("DetachChildOnParentArchive");

  replaceAgent(h.host, "ag-child", { status: "closed" });
  await h.scheduler.tick();
  h.emit("ChildFinishQueueNotif");

  h.host.workspaces = h.host.workspaces.filter((w) => w.workspaceId !== "ws-child");
  h.emit("ArchiveChildWorktree");

  await h.scheduler.tick();
  h.host.onOpenHook = () => {
    replaceAgent(h.host, "ag-parent", { status: "running" });
    h.remainingBudget -= 1;
    h.emit("PostFenceActivityDuringOpening");
  };
  h.clock.nowMs += SETTLE_MS + 100;
  await h.scheduler.tick();
}

async function runChildWakeParentGraduate(h: TraceHarness): Promise<void> {
  await setupChildWakeSettling(h);
  let externalReleasePromise: Promise<void> | null = null;
  h.onClaimHook = () => {
    h.onClaimHook = null;
    externalReleasePromise = h.stowFenceLocks.acquire([STOW_FENCE_KEY]).then(async (release) => {
      h.stowFenceOwner = "external";
      h.remainingBudget -= 1;
      h.emit("ExternalAcquireStowFence");
      await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 15));
      h.externalStowHandoffInFlight = true;
      h.stowFenceOwner = "none";
      release();
      h.emit("ExternalReleaseStowFence");
      h.externalStowHandoffInFlight = false;
    });
  };
  h.clock.nowMs += SETTLE_MS + 100;
  await h.scheduler.tick();
  if (externalReleasePromise !== null) await externalReleasePromise;
}

async function runOutOfOrderAdmissionsAbortClaim(h: TraceHarness): Promise<void> {
  finishParentTurn(h);
  await h.scheduler.tick();
  h.onClaimPersistHook = async () => {
    const tok1 = h.scheduler.onAgentCreateBefore({ cwd: SOURCE_PATH, workspaceId: "ws-parent" }).token;
    h.slot1Token = tok1;
    h.remainingBudget -= 1;
    h.emit("BeginAdmission1");

    const tok2 = h.scheduler.onAgentCreateBefore({ cwd: SOURCE_PATH, workspaceId: "ws-parent" }).token;
    h.slot2Token = tok2;
    h.remainingBudget -= 1;
    h.emit("BeginAdmission2");

    await completeAgentAdmission(h, "ag-adm-2", tok2);
    h.slot2Token = null;
    h.emit("FinishAdmission2");

    await completeAgentAdmission(h, "ag-adm-1", tok1);
    h.slot1Token = null;
    h.emit("FinishAdmission1");
  };
  h.clock.nowMs += SETTLE_MS + 100;
  await h.scheduler.tick();

  await h.scheduler.tick();
  h.clock.nowMs += SETTLE_MS + 100;
  await h.scheduler.tick();
}

async function runPhaseBLateTurnAbort(h: TraceHarness): Promise<void> {
  await setupChildWakeSettling(h);
  const origLexists = h.fs.lexists.bind(h.fs);
  let injected = false;
  h.fs.lexists = async (targetPath: string) => {
    if (
      !injected &&
      targetPath === TARGET_PATH &&
      h.graduateHoldsFsMoveFence &&
      h.scheduler.getObservedStatus(SOURCE_PATH) === "archiving"
    ) {
      injected = true;
      replaceAgent(h.host, "ag-child", { status: "running" });
      h.scheduler.onActivityHint({ agentId: "ag-child", resetSettle: true });
      h.remainingBudget -= 1;
      h.emit("BeginPhaseBLateTurn");
    }
    return origLexists(targetPath);
  };
  h.clock.nowMs += SETTLE_MS + 100;
  await h.scheduler.tick();

  replaceAgent(h.host, "ag-child", { status: "closed" });
  h.emit("ChildFinishQueueNotif");

  await h.scheduler.tick();
  h.clock.nowMs += SETTLE_MS + 100;
  await h.scheduler.tick();
}

async function runMovingPersistLateTurn(h: TraceHarness): Promise<void> {
  await setupChildWakeSettling(h);
  h.onMovingPersistHook = async () => {
    replaceAgent(h.host, "ag-child", { status: "running" });
    h.scheduler.onActivityHint({ agentId: "ag-child", resetSettle: true });
    h.remainingBudget -= 1;
    h.emit("BeginMovingPersistLateTurn");
  };
  h.clock.nowMs += SETTLE_MS + 100;
  await h.scheduler.tick();

  replaceAgent(h.host, "ag-child", { status: "closed" });
  h.emit("ChildFinishQueueNotif");

  await h.scheduler.tick();
  h.clock.nowMs += SETTLE_MS + 100;
  await h.scheduler.tick();
}

async function runMoveErrorReleaseFences(h: TraceHarness): Promise<void> {
  h.fs.failRename = true;
  finishParentTurn(h);
  await h.scheduler.tick();
  h.clock.nowMs += SETTLE_MS + 100;
  await h.scheduler.tick();
}

async function runStallAdmissionPause(h: TraceHarness): Promise<void> {
  finishParentTurn(h);
  await h.scheduler.tick();
  const tok = h.scheduler.onAgentCreateBefore({ cwd: SOURCE_PATH, workspaceId: "ws-parent" }).token;
  h.slot1Token = tok;
  h.remainingBudget -= 1;
  h.prevObservedPhase = "armed";
  h.emit("BeginAdmission1");
  h.clock.nowMs += STALL_MS + 100;
  await h.scheduler.tick();
}

async function runFaultErrorPause(h: TraceHarness): Promise<void> {
  replaceAgent(h.host, "ag-parent", { status: "error", requiresAttention: true, attentionReason: "error" });
  h.emit("FaultToError");
  await h.scheduler.tick();
}

async function runSymlinkFailureGraduate(h: TraceHarness): Promise<void> {
  h.fs.failSymlink = true;
  finishParentTurn(h);
  await h.scheduler.tick();
  h.clock.nowMs += SETTLE_MS + 100;
  await h.scheduler.tick();
}

const SCENARIOS: Record<string, (h: TraceHarness) => Promise<void>> = {
  "child-detach-graduate": runChildDetachGraduate,
  "child-wake-parent-graduate": runChildWakeParentGraduate,
  "out-of-order-admissions-abort-claim": runOutOfOrderAdmissionsAbortClaim,
  "phase-b-late-turn-abort": runPhaseBLateTurnAbort,
  "stall-admission-pause": runStallAdmissionPause,
  "fault-error-pause": runFaultErrorPause,
  "cancel-intent": async (h) => { await h.scheduler.cancel({ sourcePath: SOURCE_PATH }); },
  "symlink-failure-graduate": runSymlinkFailureGraduate,
  "moving-persist-late-turn": runMovingPersistLateTurn,
  "move-error-release-fences": runMoveErrorReleaseFences,
};

export const TRACE_SCENARIO_NAMES: readonly string[] = Object.keys(SCENARIOS);

export async function runTraceScenario(name: string, nonce = "in-process"): Promise<TraceScenarioResult> {
  const runner = SCENARIOS[name];
  if (!runner) throw new Error(`Unknown trace scenario: ${name}`);
  const h = await createHarness(name, nonce);
  try {
    await h.scheduler.schedule({ sourcePath: SOURCE_PATH, targetName: TARGET_NAME });
    h.emit("ScheduleIntent");
    await runner(h);
    const body = `${h.rawLines.join("\n")}\n`;
    return {
      scenario: name,
      rows: h.rows,
      rawLines: h.rawLines,
      traceSha256: sha256Hex(body),
      stepChainSha256: h.stepChainAcc,
      transitionCount: h.rawLines.length - 1,
      witnessCounts: h.scheduler.getTraceWitnessCounts(),
      finalObservedStatus: h.scheduler.getObservedStatus(SOURCE_PATH),
      finalSummary: h.scheduler.getSummary(SOURCE_PATH),
      targetExists: await h.fs.lexists(TARGET_PATH),
      sourceIsSymlink: h.fs.lstatEntrySync(SOURCE_PATH)?.isSymlink === true,
    };
  } finally {
    await h.cleanup();
  }
}

function parseCliScenario(argv: readonly string[]): string | null {
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--scenario" && i + 1 < argv.length) return argv[i + 1] ?? null;
  }
  return argv[2] && !argv[2].startsWith("-") ? argv[2] : null;
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const scenario = parseCliScenario(process.argv.slice(0));
  if (!scenario) {
    console.error("Usage: node --experimental-strip-types tests/deferred-graduate-trace.ts --scenario <name>");
    process.exit(1);
  }
  const nonce = process.env.SPEC_GUARD_TRACE_NONCE ?? "local-run";
  const result = await runTraceScenario(scenario, nonce);
  const body = `${result.rawLines.join("\n")}\n`;
  const outPath = process.env.SPEC_GUARD_TRACE_PATH;
  const attestPath = process.env.SPEC_GUARD_TRACE_ATTEST_PATH;
  if (outPath) {
    await writeFile(outPath, body, "utf8");
  } else {
    process.stdout.write(body);
  }
  if (attestPath) {
    const attestPayload = {
      nonce,
      scenario: result.scenario,
      traceSha256: result.traceSha256,
      stepChainSha256: result.stepChainSha256,
      transitionCount: result.transitionCount,
      witnessCounts: result.witnessCounts,
    };
    await writeFile(attestPath, `${JSON.stringify(attestPayload)}\n`, "utf8");
  }
}
