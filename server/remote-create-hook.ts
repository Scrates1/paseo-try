import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { NodeFsGitAdapter } from "./node-fs-git-adapter.ts";
import type { PaseoRuntimeApi } from "./paseo-host-adapter.ts";
import {
  DEFAULT_REMOTE_CLONE_TIMEOUT_MS,
  REMOTE_CREATE_METADATA_KEY,
  RemoteCreateLedger,
  TryCoreError,
  buildRemoteCreateAck,
  errorMessage,
  fingerprintRemoteIntent,
  isRemoteCreateCandidate,
  parseRemote,
  parseRemoteCreateRequest,
  type LifecycleService,
  type RemoteCreateIntent,
} from "../shared/try-core/index.ts";

export interface RemoteCreateHookDeps {
  readonly fs: NodeFsGitAdapter;
  readonly ledger: RemoteCreateLedger;
  readonly getLifecycle: (api: PaseoRuntimeApi) => Promise<LifecycleService>;
  readonly remoteCloneTimeoutMs?: number;
  readonly pendingJournalDir?: string;
  readonly isRemoteSupported?: () => boolean;
}

interface BeforeRequestShape {
  readonly source: { readonly kind: "directory"; readonly path: string; readonly projectId?: string };
  readonly title?: string;
  readonly metadata?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function persistPendingJournal(dir: string | undefined, ledger: RemoteCreateLedger): Promise<void> {
  if (!dir) return;
  const pending = ledger.listPendingOrphans();
  const payload = JSON.stringify({ version: 1, pending }, null, 2);
  try {
    await writeFile(join(dir, "paseo-try-remote-pending.json"), payload, "utf8");
  } catch (error) {
    // Non-fatal: the in-memory ledger remains authoritative and files stay untouched.
    void error;
  }
}

async function prepareForIntent(
  lifecycle: LifecycleService,
  intent: RemoteCreateIntent,
  timeoutMs: number,
  signal: AbortSignal,
) {
  if (intent.action === "create") {
    return lifecycle.prepareNewTryDir({ query: intent.query, signal });
  }
  const remote = parseRemote(intent.remoteUrl);
  if (!remote) throw new TryCoreError("ERR_REMOTE_PROTOCOL_INVALID", "Unsupported remote URL");
  const prNumber = intent.action === "checkout_pr" ? intent.prNumber : undefined;
  const slug = intent.slug ?? (prNumber ? `${remote.repo}-pr-${prNumber}` : [...remote.ownerSegments, remote.repo].join("-"));
  return lifecycle.prepareCloneDir({ remoteUrl: remote.remoteUrl, slug, prNumber, timeoutMs, signal });
}

function buildTransformedRequest(
  rawRequest: BeforeRequestShape,
  ack: ReturnType<typeof buildRemoteCreateAck>,
) {
  const { type: _type, requestId: _requestId, ...rest } = rawRequest;
  void _type;
  void _requestId;
  return {
    ...rest,
    source: { kind: "directory" as const, path: ack.targetPath },
    title: rawRequest.title ?? ack.basename,
    metadata: {
      ...(isObject(rawRequest.metadata) ? rawRequest.metadata : {}),
      [REMOTE_CREATE_METADATA_KEY]: ack,
    },
  };
}

/**
 * Handles `workspace.create.before` requests carrying Try's strict remote-create
 * protocol envelope. Non-Try requests return `undefined` (passthrough).
 */
export async function handleRemoteWorkspaceCreateBefore(
  payload: unknown,
  ctx: PluginHookContext,
  deps: RemoteCreateHookDeps,
) {
  const rawRequest = isObject(payload) && "request" in payload ? payload.request : undefined;
  if (!isRemoteCreateCandidate(rawRequest)) return undefined;
  if (deps.isRemoteSupported && !deps.isRemoteSupported()) {
    throw new TryCoreError("ERR_REMOTE_TRY_UNSUPPORTED", "Remote Try creation requires Paseo >= 0.20.2");
  }

  const envelope = parseRemoteCreateRequest(rawRequest);
  const hosts = await ctx.paseo.hosts.list();
  const selfServerId = hosts.self?.serverId?.trim();
  if (!selfServerId || selfServerId !== envelope.targetServerId) {
    throw new TryCoreError(
      "ERR_REMOTE_TARGET_MISMATCH",
      `Remote create target mismatch: expected ${envelope.targetServerId}, host is ${selfServerId ?? "unknown"}`,
    );
  }

  const fingerprint = fingerprintRemoteIntent(envelope.intent);
  const claim = deps.ledger.begin({
    nonce: envelope.nonce,
    idempotencyKey: envelope.idempotencyKey,
    targetServerId: selfServerId,
    action: envelope.intent.action,
    fingerprint,
  });

  if (claim.kind === "replay") {
    const entry = claim.entry;
    if (!entry.targetPath || !entry.basename || !(await deps.fs.exists(entry.targetPath))) {
      throw new TryCoreError("ERR_REMOTE_NONCE_CONFLICT", `Prepared directory for nonce ${envelope.nonce} is unavailable`);
    }
    const replayAck = buildRemoteCreateAck({
      nonce: envelope.nonce,
      idempotencyKey: envelope.idempotencyKey,
      targetServerId: selfServerId,
      targetPath: entry.targetPath,
      basename: entry.basename,
      action: envelope.intent.action,
      warning: entry.warning,
    });
    return buildTransformedRequest(rawRequest as BeforeRequestShape, replayAck);
  }

  try {
    const lifecycle = await deps.getLifecycle(ctx.paseo);
    const prepared = await prepareForIntent(
      lifecycle,
      envelope.intent,
      deps.remoteCloneTimeoutMs ?? DEFAULT_REMOTE_CLONE_TIMEOUT_MS,
      ctx.signal,
    );
    deps.ledger.markPrepared(envelope.nonce, {
      targetPath: prepared.cwd,
      basename: prepared.basename,
      warning: prepared.warning,
    });
    await persistPendingJournal(deps.pendingJournalDir, deps.ledger);
    const ack = buildRemoteCreateAck({
      nonce: envelope.nonce,
      idempotencyKey: envelope.idempotencyKey,
      targetServerId: selfServerId,
      targetPath: prepared.cwd,
      basename: prepared.basename,
      action: envelope.intent.action,
      warning: prepared.warning,
    });
    return buildTransformedRequest(rawRequest as BeforeRequestShape, ack);
  } catch (error) {
    deps.ledger.markFailed(envelope.nonce, errorMessage(error));
    await persistPendingJournal(deps.pendingJournalDir, deps.ledger);
    throw error;
  }
}

/** Confirms a prepared remote-create directory once Paseo finishes registering the workspace. */
export async function handleRemoteWorkspaceCreateAfter(
  payload: unknown,
  deps: Pick<RemoteCreateHookDeps, "ledger" | "pendingJournalDir">,
): Promise<void> {
  if (!isObject(payload) || !isObject(payload.workspace)) return;
  const workspace = payload.workspace;
  if (typeof workspace.id !== "string" || typeof workspace.cwd !== "string" || !isObject(workspace.metadata)) return;
  const rawAck = workspace.metadata[REMOTE_CREATE_METADATA_KEY];
  if (!isObject(rawAck) || rawAck.phase !== "ack" || typeof rawAck.nonce !== "string") return;
  if (deps.ledger.markConfirmed(rawAck.nonce, { workspaceId: workspace.id, cwd: workspace.cwd })) {
    await persistPendingJournal(deps.pendingJournalDir, deps.ledger);
  }
}
