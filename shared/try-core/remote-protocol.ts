/**
 * Clean-room remote-create protocol, nonce/idempotency ledger, and client
 * multi-host launcher state machine.
 *
 * Zero host/Node/SDK/React dependencies so both server hooks, clients, and
 * TLA+ runtime trace conformance tests execute the exact same transitions.
 */

import { TryCoreError } from "./guards.ts";
import { parseRemote } from "./intent-parser.ts";
import {
  hasControlChars,
  hasParentSegment,
  isAbsolutePosix,
  isFilesystemRoot,
  normalizePosix,
} from "./posix-path.ts";

export const REMOTE_CREATE_METADATA_KEY = "paseo-try.remoteCreate";
export const REMOTE_CREATE_PROTOCOL_VERSION = 1 as const;
export const REMOTE_CREATE_SENTINEL_ROOT = "/__paseo_try_remote_create__";
export const REMOTE_CREATE_SENTINEL_PREFIX = `${REMOTE_CREATE_SENTINEL_ROOT}/v1/`;
export const REMOTE_IDEMPOTENCY_PREFIX = "paseo-try:v1:";
export const DEFAULT_REMOTE_CLONE_TIMEOUT_MS = 20_000;

const NONCE_RE = /^[a-z0-9]{16,64}$/;
const MAX_QUERY_LEN = 200;
const MAX_URL_LEN = 512;
const MAX_SLUG_LEN = 128;
const MAX_SERVER_ID_LEN = 128;
const MAX_PR_NUMBER = 1_000_000_000;

export type RemoteCreateIntent =
  | { readonly action: "create"; readonly query: string }
  | { readonly action: "clone"; readonly remoteUrl: string; readonly slug?: string }
  | { readonly action: "checkout_pr"; readonly remoteUrl: string; readonly slug?: string; readonly prNumber: number };

export interface RemoteCreateRequestEnvelope {
  readonly phase: "request";
  readonly version: typeof REMOTE_CREATE_PROTOCOL_VERSION;
  readonly nonce: string;
  readonly idempotencyKey: string;
  readonly targetServerId: string;
  readonly intent: RemoteCreateIntent;
}

export interface RemoteCreateAckEnvelope {
  readonly phase: "ack";
  readonly version: typeof REMOTE_CREATE_PROTOCOL_VERSION;
  readonly nonce: string;
  readonly idempotencyKey: string;
  readonly targetServerId: string;
  readonly targetPath: string;
  readonly basename: string;
  readonly action: RemoteCreateIntent["action"];
  readonly warning: string | null;
}

export interface RemoteCreateWirePayload {
  readonly sentinelPath: string;
  readonly idempotencyKey: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly envelope: RemoteCreateRequestEnvelope;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidRemoteNonce(value: unknown): value is string {
  return typeof value === "string" && NONCE_RE.test(value);
}

export function buildRemoteSentinelPath(nonce: string): string {
  if (!isValidRemoteNonce(nonce)) {
    throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Invalid remote create nonce");
  }
  return `${REMOTE_CREATE_SENTINEL_PREFIX}${nonce}`;
}

export function buildRemoteIdempotencyKey(nonce: string): string {
  if (!isValidRemoteNonce(nonce)) {
    throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Invalid remote create nonce");
  }
  return `${REMOTE_IDEMPOTENCY_PREFIX}${nonce}`;
}

export function isRemoteCreateSentinelPath(path: unknown): boolean {
  return typeof path === "string" && (path === REMOTE_CREATE_SENTINEL_ROOT || path.startsWith(`${REMOTE_CREATE_SENTINEL_ROOT}/`));
}

/** True when a `workspace.create.before` request touches Try's protocol key or sentinel path. */
export function isRemoteCreateCandidate(request: unknown): boolean {
  if (!isRecord(request)) return false;
  if (isRecord(request.metadata) && Object.prototype.hasOwnProperty.call(request.metadata, REMOTE_CREATE_METADATA_KEY)) {
    return true;
  }
  if (isRecord(request.source) && isRemoteCreateSentinelPath(request.source.path)) {
    return true;
  }
  return false;
}

function validateBoundedString(value: unknown, maxLen: number, label: string, allowEmpty = false): string {
  if (typeof value !== "string" || hasControlChars(value) || value.length > maxLen) {
    throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", `Invalid ${label}`);
  }
  if (!allowEmpty && value.trim().length === 0) {
    throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", `Empty ${label}`);
  }
  return value;
}

function validateRemoteIntent(raw: unknown): RemoteCreateIntent {
  if (!isRecord(raw)) throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Missing remote create intent");
  if (raw.action === "create") {
    const query = validateBoundedString(raw.query, MAX_QUERY_LEN, "query", true);
    return { action: "create", query };
  }
  if (raw.action === "clone" || raw.action === "checkout_pr") {
    const remoteUrl = validateBoundedString(raw.remoteUrl, MAX_URL_LEN, "remoteUrl");
    if (/\s/.test(remoteUrl) || parseRemote(remoteUrl) === null) {
      throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Unsupported remote URL");
    }
    const slug = raw.slug === undefined ? undefined : validateBoundedString(raw.slug, MAX_SLUG_LEN, "slug");
    if (raw.action === "clone") {
      return slug !== undefined ? { action: "clone", remoteUrl, slug } : { action: "clone", remoteUrl };
    }
    if (typeof raw.prNumber !== "number" || !Number.isInteger(raw.prNumber) || raw.prNumber <= 0 || raw.prNumber > MAX_PR_NUMBER) {
      throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Invalid PR number");
    }
    return slug !== undefined
      ? { action: "checkout_pr", remoteUrl, slug, prNumber: raw.prNumber }
      : { action: "checkout_pr", remoteUrl, prNumber: raw.prNumber };
  }
  throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Unsupported remote create action");
}

export function buildRemoteCreateRequestPayload(input: {
  readonly nonce: string;
  readonly targetServerId: string;
  readonly intent: RemoteCreateIntent;
}): RemoteCreateWirePayload {
  const nonce = isValidRemoteNonce(input.nonce)
    ? input.nonce
    : (() => {
        throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Invalid remote create nonce");
      })();
  const targetServerId = validateBoundedString(input.targetServerId, MAX_SERVER_ID_LEN, "targetServerId").trim();
  const intent = validateRemoteIntent(input.intent);
  const sentinelPath = buildRemoteSentinelPath(nonce);
  const idempotencyKey = buildRemoteIdempotencyKey(nonce);
  const envelope: RemoteCreateRequestEnvelope = {
    phase: "request",
    version: REMOTE_CREATE_PROTOCOL_VERSION,
    nonce,
    idempotencyKey,
    targetServerId,
    intent,
  };
  return {
    sentinelPath,
    idempotencyKey,
    metadata: { [REMOTE_CREATE_METADATA_KEY]: envelope },
    envelope,
  };
}

/** Strictly parses and validates an incoming `workspace.create.before` request for Try remote creation. */
export function parseRemoteCreateRequest(request: unknown): RemoteCreateRequestEnvelope {
  if (!isRecord(request)) throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Malformed workspace create request");
  if (request.agent !== undefined) {
    throw new TryCoreError("ERR_REMOTE_AGENT_FORBIDDEN", "Remote Try create must not attach an initial agent");
  }
  if (!isRecord(request.source) || request.source.kind !== "directory" || typeof request.source.path !== "string") {
    throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Remote Try create requires a directory sentinel source");
  }
  if (!isRecord(request.metadata) || !isRecord(request.metadata[REMOTE_CREATE_METADATA_KEY])) {
    throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Missing Try remote create metadata envelope");
  }
  const raw = request.metadata[REMOTE_CREATE_METADATA_KEY];
  if (raw.phase !== "request" || raw.version !== REMOTE_CREATE_PROTOCOL_VERSION) {
    throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Unsupported Try remote create protocol version or phase");
  }
  if (!isValidRemoteNonce(raw.nonce)) {
    throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Invalid remote create nonce");
  }
  const expectedKey = buildRemoteIdempotencyKey(raw.nonce);
  const expectedSentinel = buildRemoteSentinelPath(raw.nonce);
  if (raw.idempotencyKey !== expectedKey || request.idempotencyKey !== expectedKey) {
    throw new TryCoreError("ERR_REMOTE_NONCE_CONFLICT", "Idempotency key does not match bound nonce");
  }
  if (request.source.path !== expectedSentinel) {
    throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Sentinel path does not strictly match bound nonce");
  }
  const targetServerId = validateBoundedString(raw.targetServerId, MAX_SERVER_ID_LEN, "targetServerId").trim();
  const intent = validateRemoteIntent(raw.intent);
  return {
    phase: "request",
    version: REMOTE_CREATE_PROTOCOL_VERSION,
    nonce: raw.nonce,
    idempotencyKey: expectedKey,
    targetServerId,
    intent,
  };
}

export function buildRemoteCreateAck(input: {
  readonly nonce: string;
  readonly idempotencyKey: string;
  readonly targetServerId: string;
  readonly targetPath: string;
  readonly basename: string;
  readonly action: RemoteCreateIntent["action"];
  readonly warning: string | null;
}): RemoteCreateAckEnvelope {
  return {
    phase: "ack",
    version: REMOTE_CREATE_PROTOCOL_VERSION,
    nonce: input.nonce,
    idempotencyKey: input.idempotencyKey,
    targetServerId: input.targetServerId,
    targetPath: normalizePosix(input.targetPath),
    basename: input.basename,
    action: input.action,
    warning: input.warning,
  };
}

export interface ExpectedRemoteAck {
  readonly nonce: string;
  readonly idempotencyKey: string;
  readonly targetServerId: string;
  readonly action: RemoteCreateIntent["action"];
}

export interface WorkspaceAckCandidate {
  readonly id: string | null | undefined;
  readonly directory: string | null | undefined;
  readonly metadata: Readonly<Record<string, unknown>> | null | undefined;
}

export type VerifyRemoteAckResult =
  | { readonly ok: true; readonly ack: RemoteCreateAckEnvelope }
  | { readonly ok: false; readonly reason: string };

/** Strictly authenticates a returned workspace ack against the expected nonce, key, target, and real directory. */
export function verifyRemoteCreateAck(
  expected: ExpectedRemoteAck,
  workspace: WorkspaceAckCandidate,
): VerifyRemoteAckResult {
  if (typeof workspace.id !== "string" || workspace.id.length === 0) {
    return { ok: false, reason: "Missing workspace id" };
  }
  if (typeof workspace.directory !== "string" || hasControlChars(workspace.directory) || hasParentSegment(workspace.directory) || !isAbsolutePosix(workspace.directory)) {
    return { ok: false, reason: "Missing or invalid workspace directory" };
  }
  const normalizedDir = normalizePosix(workspace.directory);
  const sentinelPath = buildRemoteSentinelPath(expected.nonce);
  if (isFilesystemRoot(normalizedDir) || normalizedDir === sentinelPath || isRemoteCreateSentinelPath(normalizedDir)) {
    return { ok: false, reason: "Workspace directory points to sentinel or filesystem root" };
  }
  const raw = isRecord(workspace.metadata) ? workspace.metadata[REMOTE_CREATE_METADATA_KEY] : null;
  if (!isRecord(raw)) return { ok: false, reason: "Missing Try ack metadata" };
  if (raw.phase !== "ack" || raw.version !== REMOTE_CREATE_PROTOCOL_VERSION) {
    return { ok: false, reason: "Invalid ack phase or version" };
  }
  if (raw.nonce !== expected.nonce || raw.idempotencyKey !== expected.idempotencyKey) {
    return { ok: false, reason: "Ack nonce or idempotencyKey mismatch" };
  }
  if (raw.targetServerId !== expected.targetServerId || raw.action !== expected.action) {
    return { ok: false, reason: "Ack target server or action mismatch" };
  }
  if (typeof raw.targetPath !== "string" || hasControlChars(raw.targetPath) || hasParentSegment(raw.targetPath) || !isAbsolutePosix(raw.targetPath)) {
    return { ok: false, reason: "Invalid ack targetPath" };
  }
  const normalizedTarget = normalizePosix(raw.targetPath);
  if (isFilesystemRoot(normalizedTarget) || normalizedTarget !== normalizedDir) {
    return { ok: false, reason: `Workspace directory (${normalizedDir}) does not match ack targetPath (${normalizedTarget})` };
  }
  if (typeof raw.basename !== "string" || raw.basename.length === 0) {
    return { ok: false, reason: "Invalid ack basename" };
  }
  if (raw.warning !== null && typeof raw.warning !== "string") {
    return { ok: false, reason: "Invalid ack warning" };
  }
  return {
    ok: true,
    ack: {
      phase: "ack",
      version: REMOTE_CREATE_PROTOCOL_VERSION,
      nonce: raw.nonce,
      idempotencyKey: raw.idempotencyKey,
      targetServerId: raw.targetServerId,
      targetPath: normalizedTarget,
      basename: raw.basename,
      action: expected.action,
      warning: raw.warning,
    },
  };
}

/** Read-only nonce reconciliation over a target host's workspace list. */
export function findReconciledWorkspaceByNonce<T extends WorkspaceAckCandidate>(
  expected: ExpectedRemoteAck,
  workspaces: readonly T[],
): { readonly workspace: T; readonly ack: RemoteCreateAckEnvelope } | null {
  for (const ws of workspaces) {
    const verified = verifyRemoteCreateAck(expected, ws);
    if (verified.ok) return { workspace: ws, ack: verified.ack };
  }
  return null;
}

export function fingerprintRemoteIntent(intent: RemoteCreateIntent): string {
  switch (intent.action) {
    case "create":
      return `create:${intent.query}`;
    case "clone":
      return `clone:${intent.remoteUrl}:${intent.slug ?? ""}`;
    case "checkout_pr":
      return `checkout_pr:${intent.remoteUrl}:${intent.prNumber}:${intent.slug ?? ""}`;
  }
}

// ---------------------------------------------------------------------------
// Target-side atomic nonce/idempotency & pending/orphan ledger
// ---------------------------------------------------------------------------

export type RemoteLedgerStatus = "in_flight" | "prepared" | "confirmed" | "failed";

export interface RemoteLedgerEntry {
  readonly nonce: string;
  readonly idempotencyKey: string;
  readonly targetServerId: string;
  readonly fingerprint: string;
  readonly action: RemoteCreateIntent["action"];
  readonly status: RemoteLedgerStatus;
  readonly dirCount: number;
  readonly ackValid: boolean;
  readonly targetPath: string | null;
  readonly basename: string | null;
  readonly warning: string | null;
  readonly workspaceId: string | null;
  readonly createdAtMs: number;
  readonly error: string | null;
}

export type RemoteLedgerBeginOutcome =
  | { readonly kind: "acquired" }
  | { readonly kind: "replay"; readonly entry: RemoteLedgerEntry };

export interface RemoteLedgerClaim {
  readonly nonce: string;
  readonly idempotencyKey: string;
  readonly targetServerId: string;
  readonly action: RemoteCreateIntent["action"];
  readonly fingerprint: string;
}

export interface RemoteLedgerTransition {
  readonly action: "ClaimNonce" | "RejectConflict" | "PrepareDir" | "ConfirmWorkspace" | "FailPrepare";
  readonly nonce: string;
  readonly status: RemoteLedgerStatus | "rejected";
}

export class RemoteCreateLedger {
  readonly #entries = new Map<string, RemoteLedgerEntry>();
  readonly #now: () => number;
  readonly #onTransition?: (event: RemoteLedgerTransition) => void;

  constructor(options: { readonly now?: () => number; readonly onTransition?: (event: RemoteLedgerTransition) => void } = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#onTransition = options.onTransition;
  }

  /** Atomically claims `nonce` before any async I/O; rejects key/payload mismatches and concurrent races. */
  begin(claim: RemoteLedgerClaim): RemoteLedgerBeginOutcome {
    const existing = this.#entries.get(claim.nonce);
    if (existing !== undefined) {
      const sameBinding =
        existing.idempotencyKey === claim.idempotencyKey &&
        existing.targetServerId === claim.targetServerId &&
        existing.fingerprint === claim.fingerprint;
      if (!sameBinding || existing.status === "failed") {
        this.#onTransition?.({ action: "RejectConflict", nonce: claim.nonce, status: "rejected" });
        throw new TryCoreError("ERR_REMOTE_NONCE_CONFLICT", `Nonce ${claim.nonce} conflicts with an earlier request`);
      }
      if (existing.status === "in_flight") {
        this.#onTransition?.({ action: "RejectConflict", nonce: claim.nonce, status: "rejected" });
        throw new TryCoreError("ERR_REMOTE_CREATE_IN_FLIGHT", `Nonce ${claim.nonce} is already being prepared`);
      }
      return { kind: "replay", entry: existing };
    }
    this.#entries.set(claim.nonce, {
      nonce: claim.nonce,
      idempotencyKey: claim.idempotencyKey,
      targetServerId: claim.targetServerId,
      fingerprint: claim.fingerprint,
      action: claim.action,
      status: "in_flight",
      dirCount: 0,
      ackValid: false,
      targetPath: null,
      basename: null,
      warning: null,
      workspaceId: null,
      createdAtMs: this.#now(),
      error: null,
    });
    this.#onTransition?.({ action: "ClaimNonce", nonce: claim.nonce, status: "in_flight" });
    return { kind: "acquired" };
  }

  markPrepared(nonce: string, input: { readonly targetPath: string; readonly basename: string; readonly warning: string | null }): RemoteLedgerEntry {
    const existing = this.#entries.get(nonce);
    if (!existing || existing.status !== "in_flight") {
      throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", `Cannot mark nonce ${nonce} prepared from state ${existing?.status ?? "missing"}`);
    }
    const next: RemoteLedgerEntry = {
      ...existing,
      status: "prepared",
      dirCount: existing.dirCount + 1,
      ackValid: false,
      targetPath: normalizePosix(input.targetPath),
      basename: input.basename,
      warning: input.warning,
    };
    this.#entries.set(nonce, next);
    this.#onTransition?.({ action: "PrepareDir", nonce, status: "prepared" });
    return next;
  }

  markConfirmed(nonce: string, input: { readonly workspaceId: string; readonly cwd: string }): boolean {
    const existing = this.#entries.get(nonce);
    if (!existing || existing.status !== "prepared" || existing.targetPath === null) return false;
    if (normalizePosix(input.cwd) !== existing.targetPath) return false;
    this.#entries.set(nonce, { ...existing, status: "confirmed", ackValid: true, workspaceId: input.workspaceId });
    this.#onTransition?.({ action: "ConfirmWorkspace", nonce, status: "confirmed" });
    return true;
  }

  markFailed(nonce: string, error: string): void {
    const existing = this.#entries.get(nonce);
    if (!existing || (existing.status !== "in_flight" && existing.status !== "prepared")) return;
    this.#entries.set(nonce, { ...existing, status: "failed", ackValid: false, error });
    this.#onTransition?.({ action: "FailPrepare", nonce, status: "failed" });
  }

  get(nonce: string): RemoteLedgerEntry | undefined {
    return this.#entries.get(nonce);
  }

  listPendingOrphans(): RemoteLedgerEntry[] {
    return [...this.#entries.values()].filter((entry) => entry.status === "prepared");
  }

  snapshot(): readonly RemoteLedgerEntry[] {
    return [...this.#entries.values()];
  }
}

// ---------------------------------------------------------------------------
// Client-side request-generation & ack-gated execution state machine
// ---------------------------------------------------------------------------

export type LauncherTraceAction =
  | "SwitchHost"
  | "InvalidateContext"
  | "HostReconnect"
  | "BeginRemoteCreate"
  | "ClientSettleVerified"
  | "ClientDropStale"
  | "ClientRejectUnverified";

export interface PendingWorkspaceConfirmation {
  readonly hostId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly nonce?: string;
}

export interface HostConnectionSnapshot {
  readonly serverId: string;
  readonly isLocal: boolean;
  readonly status: string;
}

export interface LauncherContextInput {
  readonly activeHostId: string | null;
  readonly ready: boolean;
  readonly hosts: readonly HostConnectionSnapshot[];
  readonly contextSeq?: string | number;
}

export interface LauncherContextPreview {
  readonly activeHostId: string | null;
  readonly ready: boolean;
  readonly generation: number;
  readonly connEpochs: ReadonlyMap<string, number>;
  readonly onlineHosts: ReadonlyMap<string, boolean>;
}

export interface ExecutionContextCheck {
  readonly generation: number;
  readonly contextHostId: string;
  readonly executionHostId: string;
  readonly executionConnEpoch: number;
  readonly contextConnEpoch?: number;
}

export interface ClientCreateSlot {
  readonly nonce: string;
  readonly contextHostId: string;
  readonly targetHostId: string;
  readonly generation: number;
  readonly contextConnEpoch: number;
  readonly execConnEpoch: number;
  readonly spawnAgent: boolean;
  readonly outcome: "in_flight" | "ok" | "rejected" | "stale";
  readonly pendingConfirmation: boolean;
  readonly workspaceId: string | null;
  readonly cwd: string | null;
  readonly navCount: 0 | 1;
  readonly agentCount: 0 | 1;
}

export interface MultiHostClientState {
  readonly activeHostId: string | null;
  readonly ready: boolean;
  readonly generation: number;
  readonly pendingSubmitGen: number | null;
  readonly activeCreate: ClientCreateSlot | null;
  readonly pendingConfirmations: readonly PendingWorkspaceConfirmation[];
  readonly navigatedHostId: string | null;
  readonly agentSpawnedHostId: string | null;
  readonly retryCount: number;
}

function computeNextHostEpochs(
  prevOnline: ReadonlyMap<string, boolean>,
  prevEpochs: ReadonlyMap<string, number>,
  hosts: readonly HostConnectionSnapshot[],
): { readonly online: Map<string, boolean>; readonly epochs: Map<string, number>; readonly changedIds: string[] } {
  const online = new Map(prevOnline);
  const epochs = new Map(prevEpochs);
  const changedIds: string[] = [];
  const seen = new Set<string>();
  for (const host of hosts) {
    seen.add(host.serverId);
    const isOnline = host.isLocal || host.status === "online";
    const wasOnline = online.get(host.serverId);
    if (wasOnline !== undefined && wasOnline !== isOnline) {
      epochs.set(host.serverId, (epochs.get(host.serverId) ?? 0) + 1);
      changedIds.push(host.serverId);
    }
    online.set(host.serverId, isOnline);
  }
  for (const [knownId, wasOnline] of prevOnline) {
    if (seen.has(knownId) || !wasOnline) continue;
    epochs.set(knownId, (epochs.get(knownId) ?? 0) + 1);
    online.set(knownId, false);
    changedIds.push(knownId);
  }
  return { online, epochs, changedIds };
}

export class MultiHostLauncherMachine {
  #state: MultiHostClientState;
  readonly #slots = new Map<string, ClientCreateSlot>();
  readonly #hostOnline = new Map<string, boolean>();
  readonly #hostConnEpoch = new Map<string, number>();
  #hostsTracked = false;
  #contextSeq: string | number | undefined;
  readonly #onTransition?: (action: LauncherTraceAction, nonce?: string) => void;

  constructor(
    initialHostId: string | null,
    options: {
      readonly ready?: boolean;
      readonly hosts?: readonly HostConnectionSnapshot[];
      readonly contextSeq?: string | number;
      readonly onTransition?: (action: LauncherTraceAction, nonce?: string) => void;
    } = {},
  ) {
    this.#onTransition = options.onTransition;
    this.#contextSeq = options.contextSeq;
    const ready = options.ready ?? initialHostId !== null;
    if (options.hosts) {
      this.#hostsTracked = true;
      for (const h of options.hosts) {
        this.#hostOnline.set(h.serverId, h.isLocal || h.status === "online");
      }
    } else if (initialHostId !== null) {
      this.#hostOnline.set(initialHostId, ready);
    }
    this.#state = {
      activeHostId: initialHostId,
      ready,
      generation: 1,
      pendingSubmitGen: null,
      activeCreate: null,
      pendingConfirmations: [],
      navigatedHostId: null,
      agentSpawnedHostId: null,
      retryCount: 0,
    };
  }

  get state(): MultiHostClientState {
    return this.#state;
  }

  slotOf(nonce: string): ClientCreateSlot | undefined {
    return this.#slots.get(nonce);
  }

  connectionEpochOf(hostId: string): number {
    return this.#hostConnEpoch.get(hostId) ?? 0;
  }

  isHostOnline(hostId: string): boolean {
    if (this.#hostsTracked) return this.#hostOnline.get(hostId) === true;
    return this.#hostOnline.get(hostId) !== false;
  }

  /** Purely derives the post-commit screen generation & host epochs without mutating state. */
  peekContext(input: LauncherContextInput): LauncherContextPreview {
    const nextHosts = computeNextHostEpochs(this.#hostOnline, this.#hostConnEpoch, input.hosts);
    const changed =
      input.activeHostId !== this.#state.activeHostId
      || input.ready !== this.#state.ready
      || (input.contextSeq !== undefined && this.#contextSeq !== undefined && input.contextSeq !== this.#contextSeq);
    return {
      activeHostId: input.activeHostId,
      ready: input.ready,
      generation: changed ? this.#state.generation + 1 : this.#state.generation,
      connEpochs: nextHosts.epochs,
      onlineHosts: nextHosts.online,
    };
  }

  /** Commits observed screen context & host connectivity transitions with strictly monotonic epochs. */
  syncContext(input: LauncherContextInput): MultiHostClientState {
    const nextHosts = computeNextHostEpochs(this.#hostOnline, this.#hostConnEpoch, input.hosts);
    this.#hostsTracked = true;
    this.#hostOnline.clear();
    for (const [id, isOnline] of nextHosts.online) this.#hostOnline.set(id, isOnline);
    this.#hostConnEpoch.clear();
    for (const [id, epoch] of nextHosts.epochs) this.#hostConnEpoch.set(id, epoch);
    for (const changedId of nextHosts.changedIds) {
      this.#onTransition?.("HostReconnect", changedId);
    }

    const hostChanged = input.activeHostId !== this.#state.activeHostId;
    const readyChanged = input.ready !== this.#state.ready;
    const seqChanged =
      input.contextSeq !== undefined && this.#contextSeq !== undefined && input.contextSeq !== this.#contextSeq;
    this.#contextSeq = input.contextSeq;
    if (!hostChanged && !readyChanged && !seqChanged) return this.#state;

    this.#state = {
      ...this.#state,
      activeHostId: input.activeHostId,
      ready: input.ready,
      generation: this.#state.generation + 1,
      pendingSubmitGen: null,
    };
    this.#onTransition?.(input.ready ? "SwitchHost" : "InvalidateContext");
    return this.#state;
  }

  /** Records an explicit host disconnect or reconnect transition (same host ID never revives stale ops). */
  recordHostConnection(hostId: string, online: boolean): number {
    const prev = this.#hostOnline.get(hostId);
    this.#hostOnline.set(hostId, online);
    if (prev !== undefined && prev !== online) {
      const nextEpoch = (this.#hostConnEpoch.get(hostId) ?? 0) + 1;
      this.#hostConnEpoch.set(hostId, nextEpoch);
      this.#onTransition?.("HostReconnect", hostId);
      return nextEpoch;
    }
    return this.connectionEpochOf(hostId);
  }

  /** Invalidates the screen context (e.g. unmount or settings becoming unready), incrementing generation. */
  invalidate(): MultiHostClientState {
    this.#state = {
      ...this.#state,
      ready: false,
      generation: this.#state.generation + 1,
      pendingSubmitGen: null,
    };
    this.#onTransition?.("InvalidateContext");
    return this.#state;
  }

  /** Switching host increments generation and clears pending submit (A -> B -> A stays distinct). */
  switchHost(nextHostId: string): MultiHostClientState {
    if (nextHostId === this.#state.activeHostId && this.#state.ready) return this.#state;
    this.#hostOnline.set(nextHostId, true);
    this.#state = {
      ...this.#state,
      activeHostId: nextHostId,
      ready: true,
      generation: this.#state.generation + 1,
      pendingSubmitGen: null,
    };
    this.#onTransition?.("SwitchHost");
    return this.#state;
  }

  queuePendingSubmit(): MultiHostClientState {
    if (!this.#state.ready || this.#state.activeHostId === null) return this.#state;
    this.#state = { ...this.#state, pendingSubmitGen: this.#state.generation };
    return this.#state;
  }

  /** Unified screen-context + execution-host validity check (separates screen context from execution host). */
  isCurrentExecution(check: ExecutionContextCheck): boolean {
    return (
      this.#state.ready
      && this.#state.generation === check.generation
      && this.#state.activeHostId === check.contextHostId
      && this.isHostOnline(check.contextHostId)
      && this.isHostOnline(check.executionHostId)
      && this.connectionEpochOf(check.executionHostId) === check.executionConnEpoch
      && (check.contextConnEpoch === undefined || this.connectionEpochOf(check.contextHostId) === check.contextConnEpoch)
    );
  }

  /** True iff the captured generation and active screen host are still live and ready. */
  isCurrentGeneration(generation: number, hostId: string): boolean {
    return (
      this.#state.ready
      && this.#state.generation === generation
      && this.#state.activeHostId === hostId
      && this.isHostOnline(hostId)
    );
  }

  isCurrentSlot(slot: ClientCreateSlot): boolean {
    return this.isCurrentExecution({
      generation: slot.generation,
      contextHostId: slot.contextHostId,
      executionHostId: slot.targetHostId,
      executionConnEpoch: slot.execConnEpoch,
      contextConnEpoch: slot.contextConnEpoch,
    });
  }

  beginRemoteCreate(nonce: string, spawnAgent: boolean, targetHostId?: string): ClientCreateSlot {
    if (!this.#state.ready || this.#state.activeHostId === null) {
      throw new TryCoreError("ERR_REMOTE_HOST_OFFLINE", "Target device is not ready");
    }
    if (this.#state.activeCreate?.outcome === "in_flight") {
      throw new TryCoreError("ERR_REMOTE_CREATE_IN_FLIGHT", "Another remote create is already in flight");
    }
    const execHostId = targetHostId ?? this.#state.activeHostId;
    if (!this.isHostOnline(execHostId)) {
      throw new TryCoreError("ERR_REMOTE_HOST_OFFLINE", `Target device ${execHostId} is offline`);
    }
    const slot: ClientCreateSlot = {
      nonce,
      contextHostId: this.#state.activeHostId,
      targetHostId: execHostId,
      generation: this.#state.generation,
      contextConnEpoch: this.connectionEpochOf(this.#state.activeHostId),
      execConnEpoch: this.connectionEpochOf(execHostId),
      spawnAgent,
      outcome: "in_flight",
      pendingConfirmation: false,
      workspaceId: null,
      cwd: null,
      navCount: 0,
      agentCount: 0,
    };
    this.#slots.set(nonce, slot);
    this.#state = { ...this.#state, pendingSubmitGen: null, activeCreate: slot };
    this.#onTransition?.("BeginRemoteCreate", nonce);
    return slot;
  }

  #recordPendingConfirmation(info: PendingWorkspaceConfirmation): readonly PendingWorkspaceConfirmation[] {
    if (this.#state.pendingConfirmations.some(item => item.workspaceId === info.workspaceId && item.hostId === info.hostId)) {
      return this.#state.pendingConfirmations;
    }
    return [...this.#state.pendingConfirmations, info];
  }

  /** Evaluates ack + current generation & host epochs before allowing separate agent spawn or navigation. */
  evaluateCreateReply(input: {
    readonly nonce: string;
    readonly ackValid: boolean;
    readonly workspaceId?: string;
    readonly cwd?: string;
  }): { readonly allowProceed: boolean; readonly allowSpawnAgent: boolean; readonly outcome: "in_flight" | "rejected" | "stale" } {
    const slot = this.#slots.get(input.nonce);
    if (!slot || slot.outcome !== "in_flight") {
      return { allowProceed: false, allowSpawnAgent: false, outcome: "rejected" };
    }
    if (!input.ackValid) {
      const next: ClientCreateSlot = { ...slot, outcome: "rejected" };
      this.#slots.set(input.nonce, next);
      this.#state = { ...this.#state, activeCreate: next };
      this.#onTransition?.("ClientRejectUnverified", input.nonce);
      return { allowProceed: false, allowSpawnAgent: false, outcome: "rejected" };
    }
    if (!this.isCurrentSlot(slot)) {
      const workspaceId = input.workspaceId ?? slot.workspaceId;
      const cwd = input.cwd ?? slot.cwd;
      const next: ClientCreateSlot = {
        ...slot,
        outcome: "stale",
        pendingConfirmation: true,
        workspaceId,
        cwd,
      };
      const pendingConfirmations = workspaceId
        ? this.#recordPendingConfirmation({ hostId: slot.targetHostId, workspaceId, cwd: cwd ?? "", nonce: slot.nonce })
        : this.#state.pendingConfirmations;
      this.#slots.set(input.nonce, next);
      this.#state = { ...this.#state, activeCreate: next, pendingConfirmations };
      this.#onTransition?.("ClientDropStale", input.nonce);
      return { allowProceed: false, allowSpawnAgent: false, outcome: "stale" };
    }
    return { allowProceed: true, allowSpawnAgent: slot.spawnAgent, outcome: "in_flight" };
  }

  /** Marks an in-flight (or confirmed stale) create as pending confirmation without deleting, retrying, or navigating. */
  markStale(nonce: string, createdWorkspace?: { readonly workspaceId: string; readonly cwd: string }): void {
    const slot = this.#slots.get(nonce);
    if (!slot || (slot.outcome !== "in_flight" && slot.outcome !== "stale")) return;
    const wasInFlight = slot.outcome === "in_flight";
    const workspaceId = createdWorkspace?.workspaceId ?? slot.workspaceId;
    const cwd = createdWorkspace?.cwd ?? slot.cwd;
    const pendingConfirmation = slot.pendingConfirmation || Boolean(createdWorkspace);
    const next: ClientCreateSlot = {
      ...slot,
      outcome: "stale",
      pendingConfirmation,
      workspaceId,
      cwd,
    };
    const pendingConfirmations = createdWorkspace
      ? this.#recordPendingConfirmation({ hostId: slot.targetHostId, workspaceId: createdWorkspace.workspaceId, cwd: createdWorkspace.cwd, nonce: slot.nonce })
      : this.#state.pendingConfirmations;
    this.#slots.set(nonce, next);
    this.#state = { ...this.#state, activeCreate: next, pendingConfirmations };
    if (wasInFlight) this.#onTransition?.("ClientDropStale", nonce);
  }

  /** Commits real verified navigation / agent spawn side effects once current context & host epoch are confirmed. */
  commitVerified(nonce: string, effects: { readonly navigated: boolean; readonly agentSpawned: boolean }): boolean {
    const slot = this.#slots.get(nonce);
    if (!slot || slot.outcome !== "in_flight") return false;
    if (!this.isCurrentSlot(slot)) {
      this.markStale(nonce);
      return false;
    }
    const next: ClientCreateSlot = {
      ...slot,
      outcome: "ok",
      navCount: effects.navigated ? 1 : 0,
      agentCount: effects.agentSpawned ? 1 : 0,
    };
    this.#slots.set(nonce, next);
    this.#state = {
      ...this.#state,
      activeCreate: next,
      navigatedHostId: effects.navigated ? slot.targetHostId : this.#state.navigatedHostId,
      agentSpawnedHostId: effects.agentSpawned ? slot.targetHostId : this.#state.agentSpawnedHostId,
    };
    this.#onTransition?.("ClientSettleVerified", nonce);
    return true;
  }

  /** Convenience helper settling a verified or rejected create in one step when no separate agent await is pending. */
  settleRemoteCreate(input: {
    readonly nonce: string;
    readonly ackValid: boolean;
  }): { readonly allowNavigate: boolean; readonly allowSpawnAgent: boolean; readonly state: MultiHostClientState } {
    const evalRes = this.evaluateCreateReply(input);
    if (!evalRes.allowProceed) {
      return { allowNavigate: false, allowSpawnAgent: false, state: this.#state };
    }
    this.commitVerified(input.nonce, { navigated: true, agentSpawned: evalRes.allowSpawnAgent });
    return { allowNavigate: true, allowSpawnAgent: evalRes.allowSpawnAgent, state: this.#state };
  }
}
