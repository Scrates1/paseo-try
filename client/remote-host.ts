import * as pluginClient from "@getpaseo/plugin/client";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import {
  MultiHostLauncherMachine,
  TryCoreError,
  basenamePosix,
  buildRemoteCreateRequestPayload,
  errorMessage,
  findReconciledWorkspaceByNonce,
  formatDatePrefix,
  hasControlChars,
  hasParentSegment,
  isAbsolutePosix,
  isFilesystemRoot,
  normalizePosix,
  parseOmniIntent,
  parseRemote,
  rankCatalog,
  slugify,
  stripDatePrefix,
  verifyRemoteCreateAck,
  type LiveWorkspaceState,
  type LiveWorkspaceSummary,
  type RemoteCreateIntent,
  type TryCatalogItem,
} from "../shared/try-core/index.ts";
import type { Catalog, Intent, Tier } from "./use-try-rpc.ts";

export interface DeviceHost {
  readonly serverId: string;
  readonly label: string;
  readonly status: PluginHostSummary["status"];
  readonly isLocal: boolean;
}

export interface RemoteHostSnapshot {
  readonly serverId: string;
  readonly items: readonly TryCatalogItem[];
  readonly projectIdsByPath: ReadonlyMap<string, string>;
  readonly observationComplete: boolean;
  readonly rootErrors: readonly { readonly rootPath: string; readonly message: string }[];
  readonly fetchedAtMs: number;
}

export interface RemoteWorkspaceApi {
  projects: {
    list(): Promise<{
      projects: readonly {
        projectId: string;
        projectRootPath: string;
        projectDisplayName: string;
        projectKind: "git" | "non_git" | "directory";
      }[];
    }>;
  };
  workspaces: {
    list(options: { includeBackground?: boolean; page?: { limit: number; cursor?: string } }): Promise<{
      entries: readonly RemoteWorkspaceRecord[];
      pageInfo: { hasMore: boolean; nextCursor: string | null };
    }>;
    open(input: { cwd: string }): Promise<RemoteWorkspaceHandle>;
    create?(input: {
      source:
        | { kind: "directory"; path: string; projectId?: string }
        | { kind: "worktree"; cwd?: string; projectId?: string; action?: "branch-off" | "checkout"; branchName?: string; worktreeSlug?: string };
      idempotencyKey?: string;
      title?: string;
      metadata?: Record<string, unknown>;
    }): Promise<RemoteWorkspaceHandle>;
  };
  config: {
    get(): Promise<{ config: { agentProfiles?: readonly { id: string; provider: string; model?: string; modeId?: string; thinkingOptionId?: string }[] } }>;
  };
  providers: {
    snapshot(): Promise<{
      entries: readonly { status: string; enabled: boolean; provider: string; models?: readonly { id: string; isSelectable?: boolean }[] }[];
    }>;
  };
}

export interface RemoteWorkspaceRecord {
  readonly id: string;
  readonly projectId: string;
  readonly projectRootPath: string;
  readonly workspaceDirectory: string;
  readonly name: string;
  readonly title?: string | null;
  readonly workspaceKind: LiveWorkspaceSummary["kind"];
  readonly status: LiveWorkspaceSummary["status"];
  readonly background?: boolean;
  readonly worktreeSlug?: string;
  readonly gitRuntime?: { readonly currentBranch?: string | null; readonly isPaseoOwnedWorktree?: boolean } | null;
  readonly pinnedAt?: string | null;
  readonly archivingAt: string | null;
  readonly activityAt: string | null;
  readonly createdAt?: string;
  readonly lastUserMessageAt?: string | null;
  readonly statusEnteredAt: string | null;
  readonly diffStat?: LiveWorkspaceSummary["diffStat"];
  readonly scripts: readonly { readonly lifecycle: "running" | "stopped" }[];
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export interface RemoteWorkspaceHandle {
  readonly id: string;
  readonly projectId: string | null;
  readonly directory?: string | null;
  readonly name?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  refresh(): Promise<RemoteWorkspaceRecord | null>;
  agents: {
    create(input: { config: { provider: string; modeId?: string; thinkingOptionId?: string }; prompt?: string }): Promise<{ id: string }>;
  };
}

const sdkUseHosts = typeof pluginClient.useHosts === "function" ? pluginClient.useHosts : null;
const sdkGetPaseoClient = typeof pluginClient.getPaseoClient === "function" ? pluginClient.getPaseoClient : null;

/** Reads configured hosts safely, always preserving single-host mode when `useHosts` is absent or empty. */
export function useKnownHosts(localHost: { readonly id: string; readonly label: string }): readonly DeviceHost[] {
  const raw = sdkUseHosts ? sdkUseHosts() : [];
  const seen = new Set<string>();
  const localEntry = raw.find(item => item.serverId === localHost.id);
  const out: DeviceHost[] = [{
    serverId: localHost.id,
    label: localEntry?.label || localHost.label || localHost.id,
    status: "online",
    isLocal: true,
  }];
  seen.add(localHost.id);
  for (const item of raw) {
    if (!item?.serverId || seen.has(item.serverId)) continue;
    seen.add(item.serverId);
    out.push({
      serverId: item.serverId,
      label: item.label || item.serverId,
      status: item.status,
      isLocal: false,
    });
  }
  return out;
}

export function borrowRemoteClient(serverId: string): RemoteWorkspaceApi {
  if (!sdkGetPaseoClient) {
    throw new TryCoreError("ERR_REMOTE_TRY_UNSUPPORTED", "Multi-host client API is unavailable on this host");
  }
  try {
    return sdkGetPaseoClient(serverId) as unknown as RemoteWorkspaceApi;
  } catch (error) {
    throw new TryCoreError("ERR_REMOTE_HOST_OFFLINE", errorMessage(error));
  }
}

let fallbackNonceSeq = 0;
export function generateRemoteNonce(): string {
  const cryptoObj = (globalThis as { crypto?: { getRandomValues?(buf: Uint8Array): Uint8Array } }).crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i]!.toString(16).padStart(2, "0");
    }
    return hex;
  }
  fallbackNonceSeq += 1;
  const raw = `${Date.now().toString(36)}${fallbackNonceSeq.toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  return raw.replace(/[^a-z0-9]/g, "0").slice(0, 32).padEnd(24, "0");
}

function parseDateMs(...values: unknown[]): number | null {
  const parsed = values
    .filter((value): value is string => typeof value === "string")
    .map(Date.parse)
    .filter(Number.isFinite);
  return parsed.length ? Math.max(...parsed) : null;
}

function deriveWorkspaceState(row: RemoteWorkspaceRecord): Exclude<LiveWorkspaceState, "unregistered"> {
  if (row.archivingAt) return "archiving";
  if (row.status === "done") return "idle";
  if (row.status === "failed") return "attention";
  return row.status;
}

async function listAllWorkspaces(api: RemoteWorkspaceApi): Promise<RemoteWorkspaceRecord[]> {
  const rows: RemoteWorkspaceRecord[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 64; page += 1) {
    const reply = await api.workspaces.list({ includeBackground: true, page: { limit: 200, cursor } });
    rows.push(...reply.entries);
    if (!reply.pageInfo.hasMore) return rows;
    if (!reply.pageInfo.nextCursor || seen.has(reply.pageInfo.nextCursor)) {
      throw new Error("Invalid workspace pagination cursor");
    }
    cursor = reply.pageInfo.nextCursor;
    seen.add(cursor);
  }
  return rows;
}

function aggregateStateFor(workspaces: readonly LiveWorkspaceSummary[]): LiveWorkspaceState {
  const priority: readonly LiveWorkspaceState[] = ["needs_input", "running", "attention", "archiving", "idle"];
  for (const state of priority) {
    if (workspaces.some(ws => ws.state === state)) return state;
  }
  return "unregistered";
}

function toLiveWorkspace(row: RemoteWorkspaceRecord): LiveWorkspaceSummary {
  const cwd = normalizePosix(row.workspaceDirectory || row.projectRootPath);
  return {
    workspaceId: row.id,
    projectId: row.projectId,
    cwd,
    title: row.title ?? row.name,
    branch: row.gitRuntime?.currentBranch ?? null,
    kind: row.workspaceKind,
    status: row.status,
    state: deriveWorkspaceState(row),
    pinnedAt: parseDateMs(row.pinnedAt),
    archivingAt: parseDateMs(row.archivingAt),
    hasRunningScripts: (row.scripts ?? []).some(s => s.lifecycle !== "stopped"),
    activeTerminalCount: 0,
    isBackground: row.background === true,
    isPaseoManagedWorktree: Boolean(row.gitRuntime?.isPaseoOwnedWorktree || row.worktreeSlug || cwd.includes("/.paseo/worktrees/")),
    activityAtMs: parseDateMs(row.activityAt, row.lastUserMessageAt, row.statusEnteredAt, row.createdAt),
    activeAgentCount: 0,
    runningAgentCount: 0,
    diffStat: row.diffStat ?? null,
  };
}

/**
 * Fetches registered projects and workspaces from a remote host via public Paseo SDK APIs only
 * (zero shell commands, honest registered-only scope).
 */
export async function fetchRemoteHostSnapshot(serverId: string, api: RemoteWorkspaceApi): Promise<RemoteHostSnapshot> {
  const rootErrors: { rootPath: string; message: string }[] = [];
  const [projectsRes, workspacesRes] = await Promise.all([
    api.projects.list().catch(error => {
      rootErrors.push({ rootPath: `${serverId}:projects`, message: errorMessage(error) });
      return null;
    }),
    listAllWorkspaces(api).catch(error => {
      rootErrors.push({ rootPath: `${serverId}:workspaces`, message: errorMessage(error) });
      return null;
    }),
  ]);
  const projects = projectsRes?.projects ?? [];
  const workspaces = (workspacesRes ?? []).map(toLiveWorkspace);
  const projectIdsByPath = new Map<string, string>();
  const byPath = new Map<string, {
    path: string;
    displayName: string;
    isGitRepo: boolean;
    projectIds: Set<string>;
    workspaces: LiveWorkspaceSummary[];
  }>();

  for (const project of projects) {
    const path = normalizePosix(project.projectRootPath);
    projectIdsByPath.set(path, project.projectId);
    const existing = byPath.get(path) ?? {
      path,
      displayName: project.projectDisplayName || basenamePosix(path),
      isGitRepo: project.projectKind === "git",
      projectIds: new Set<string>(),
      workspaces: [],
    };
    existing.projectIds.add(project.projectId);
    if (project.projectKind === "git") existing.isGitRepo = true;
    byPath.set(path, existing);
  }
  for (const ws of workspaces) {
    const path = normalizePosix(ws.cwd);
    const existing = byPath.get(path) ?? {
      path,
      displayName: ws.title || basenamePosix(path),
      isGitRepo: ws.kind === "worktree" || ws.branch !== null,
      projectIds: new Set<string>(),
      workspaces: [],
    };
    if (ws.projectId) {
      existing.projectIds.add(ws.projectId);
      if (!projectIdsByPath.has(path)) projectIdsByPath.set(path, ws.projectId);
    }
    existing.workspaces.push(ws);
    byPath.set(path, existing);
  }

  const now = Date.now();
  const items: TryCatalogItem[] = [];
  for (const record of byPath.values()) {
    const base = basenamePosix(record.path) || record.displayName;
    const stripped = stripDatePrefix(base);
    const tier = stripped.datePrefix ? "try" : "code";
    const activity = record.workspaces.reduce((acc, ws) => Math.max(acc, ws.activityAtMs ?? 0), 0);
    items.push({
      id: `${serverId}:${tier}:${record.path}`,
      tier,
      basename: base,
      displayName: stripped.rest || base,
      datePrefix: stripped.datePrefix,
      realPath: record.path,
      entryPath: record.path,
      aliasPaths: [record.path],
      isSymlink: false,
      graduatedFromTryName: null,
      isGitRepo: record.isGitRepo,
      isGitWorktree: record.workspaces.some(ws => ws.kind === "worktree"),
      deviceId: null,
      mtimeMs: activity,
      ctimeMs: activity,
      diskActivityMs: activity,
      diskProbeComplete: false,
      effectiveActivityMs: activity,
      projectIds: [...record.projectIds],
      workspaces: record.workspaces,
      agents: [],
      aggregateState: aggregateStateFor(record.workspaces),
    });
  }
  return {
    serverId,
    items,
    projectIdsByPath,
    observationComplete: rootErrors.length === 0,
    rootErrors,
    fetchedAtMs: now,
  };
}

function synthesizeRemoteCatalogAction(
  snapshot: RemoteHostSnapshot,
  intent: ReturnType<typeof parseOmniIntent>,
  date: string,
  nowMs: number,
): { readonly synthesizedAction: Catalog["synthesizedAction"]; readonly worktreeProjectId: string | null } {
  if (intent.kind === "search_or_create") {
    const basename = `${date}-${intent.slug}`;
    return {
      worktreeProjectId: null,
      synthesizedAction: { action: "create", basename, targetPath: basename, query: intent.query },
    };
  }
  if (intent.kind === "clone_repo") {
    const basename = `${date}-${intent.slug}`;
    return {
      worktreeProjectId: null,
      synthesizedAction: { action: "clone", basename, targetPath: basename, remoteUrl: intent.remoteUrl, slug: intent.slug },
    };
  }
  if (intent.kind === "checkout_pr") {
    const basename = `${date}-${intent.slug}`;
    return {
      worktreeProjectId: null,
      synthesizedAction: {
        action: "checkout_pr",
        basename,
        targetPath: basename,
        remoteUrl: intent.remoteUrl,
        slug: intent.slug,
        prNumber: intent.prNumber,
      },
    };
  }
  if (intent.kind !== "cut_worktree") {
    return { synthesizedAction: null, worktreeProjectId: null };
  }
  const [match] = rankCatalog(snapshot.items.filter(item => item.isGitRepo), intent.repoQuery, { nowMs, limit: 1 });
  if (!match) return { synthesizedAction: null, worktreeProjectId: null };
  const sourceRepo = match.item.realPath;
  const repoSlug = slugify(stripDatePrefix(match.item.basename).rest, "repo");
  const topicSlug = slugify(intent.topic ?? "wt", "wt");
  const basename = `${date}-${repoSlug}-${topicSlug}`;
  const worktreeProjectId = snapshot.projectIdsByPath.get(sourceRepo) ?? match.item.projectIds[0] ?? null;
  return {
    worktreeProjectId,
    synthesizedAction: {
      action: "cut_worktree",
      basename,
      targetPath: basename,
      sourceRepo,
      sourceRepoPath: sourceRepo,
      topic: intent.topic,
      branchName: `try/${date}-${topicSlug}`,
    },
  };
}

/** Pure in-memory fuzzy filtering and action preview for a cached remote host snapshot. */
export function buildRemoteCatalogView(
  snapshot: RemoteHostSnapshot,
  query: string,
  tierFilter: Tier,
  limit: number,
): { readonly catalog: Catalog; readonly worktreeProjectId: string | null } {
  const nowMs = Date.now();
  const intent = parseOmniIntent(query);
  const rankQuery = intent.kind === "search_or_create" ? intent.query : intent.kind === "cut_worktree" ? intent.repoQuery : "";
  const entries = rankCatalog(snapshot.items, rankQuery, { nowMs, tierFilter, limit });
  const date = formatDatePrefix(nowMs);
  const { synthesizedAction, worktreeProjectId } = synthesizeRemoteCatalogAction(snapshot, intent, date, nowMs);
  const tries = snapshot.items.filter(item => item.tier === "try");
  const activeTryWorkspaces = new Set(tries.flatMap(item => item.workspaces.map(w => w.workspaceId))).size;
  return {
    worktreeProjectId,
    catalog: {
      intent,
      synthesizedAction,
      entries: entries as Catalog["entries"],
      quarantinedCount: 0,
      rootErrors: [...snapshot.rootErrors],
      observationComplete: snapshot.observationComplete,
      idleCandidateCount: 0,
      stats: { totalTries: tries.length, totalCode: snapshot.items.length - tries.length, activeTryWorkspaces },
    },
  };
}

export async function resolveRemoteAgentConfig(
  api: RemoteWorkspaceApi,
  profileHint = "auto",
  isCurrent: () => boolean = () => true,
) {
  const wanted = profileHint.trim() || "auto";
  if (!isCurrent()) return null;
  if (wanted.includes("/")) return { provider: wanted };
  const settings = await api.config.get().catch(error => {
    if (wanted !== "auto") throw error;
    return null;
  });
  if (!isCurrent()) return null;
  const profiles = settings?.config.agentProfiles ?? [];
  const profile = wanted === "auto" ? profiles[0] : profiles.find(p => p.id === wanted);
  if (!profile && wanted !== "auto") throw new Error("Unknown agent profile: " + wanted);
  const options = {
    ...(profile?.modeId ? { modeId: profile.modeId } : {}),
    ...(profile?.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
  };
  if (profile?.model) return { provider: `${profile.provider}/${profile.model}`, ...options };
  const entries = (await api.providers.snapshot()).entries;
  if (!isCurrent()) return null;
  const available = entries.filter(entry => entry.enabled && entry.status === "ready");
  const preferred = profile ? available.filter(entry => entry.provider === profile.provider) : [];
  for (const entry of wanted === "auto" ? [...preferred, ...available] : preferred) {
    const model = entry.models?.find(m => m.isSelectable !== false);
    if (model) return { provider: `${entry.provider}/${model.id}`, ...options };
  }
  throw new Error("No available provider model");
}

function isUnsupportedRemoteCreateError(error: unknown, sentinelPath: string): boolean {
  const message = errorMessage(error);
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : "";
  if (code === "directory_not_found") return true;
  if (message.includes(sentinelPath) && /directory not found|not found|enoent/i.test(message)) return true;
  if (/unrecognized_keys|unrecognized key.*metadata|unknown key.*metadata/i.test(message)) return true;
  return false;
}

function extractKnownErrorCode(error: unknown): string | null {
  const rawCode = typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : "";
  if (/^ERR_[A-Z0-9_]+$/.test(rawCode)) return rawCode;
  const match = errorMessage(error).match(/ERR_[A-Z0-9_]+/);
  return match ? match[0] : null;
}

function toRemoteCreateIntent(intent: Exclude<Intent, { action: "open" | "cut_worktree" }>): RemoteCreateIntent {
  if (intent.action === "create") return { action: "create", query: intent.query ?? "untitled" };
  const parsed = parseRemote(intent.remoteUrl);
  if (!parsed) throw new TryCoreError("ERR_INVALID_INPUT", "Unsupported remote URL");
  if (intent.action === "clone") {
    return intent.slug ? { action: "clone", remoteUrl: parsed.remoteUrl, slug: intent.slug } : { action: "clone", remoteUrl: parsed.remoteUrl };
  }
  return intent.slug
    ? { action: "checkout_pr", remoteUrl: parsed.remoteUrl, slug: intent.slug, prNumber: intent.prNumber }
    : { action: "checkout_pr", remoteUrl: parsed.remoteUrl, prNumber: intent.prNumber };
}

async function spawnAgentSeparately(
  api: RemoteWorkspaceApi,
  handle: RemoteWorkspaceHandle,
  agentProfile: string,
  isCurrent: () => boolean,
): Promise<{ readonly cancelled: boolean; readonly agentId: string | null; readonly warning: string | null }> {
  if (!isCurrent()) return { cancelled: true, agentId: null, warning: null };
  try {
    const config = await resolveRemoteAgentConfig(api, agentProfile, isCurrent);
    if (!config || !isCurrent()) return { cancelled: true, agentId: null, warning: null };
    const agent = await handle.agents.create({ config });
    if (!isCurrent()) return { cancelled: true, agentId: null, warning: null };
    return { cancelled: false, agentId: agent.id, warning: null };
  } catch (error) {
    if (!isCurrent()) return { cancelled: true, agentId: null, warning: null };
    return { cancelled: false, agentId: null, warning: errorMessage(error) };
  }
}

export interface RemoteExecutionParams {
  readonly api: RemoteWorkspaceApi;
  readonly targetServerId: string;
  readonly intent: Intent;
  readonly spawnAgent: boolean;
  readonly agentProfile?: string;
  readonly sourceProjectId?: string | null;
  readonly nonce?: string;
  readonly launcher?: MultiHostLauncherMachine;
  readonly isCurrent: () => boolean;
  readonly onUnsupported?: (serverId: string) => void;
}

export type RemoteExecutionResult =
  | {
      readonly cancelled: true;
      readonly pendingConfirmation?: {
        readonly hostId: string;
        readonly workspaceId: string;
        readonly cwd: string;
        readonly nonce?: string;
      };
    }
  | {
      readonly cancelled: false;
      readonly hostId: string;
      readonly workspaceId: string;
      readonly projectId: string;
      readonly agentId: string | null;
      readonly cwd: string;
      readonly warning: string | null;
      readonly nonce?: string;
    };

function assertValidRemoteWorktreeSource(api: RemoteWorkspaceApi, sourcePath: string): void {
  if (typeof api.workspaces.create !== "function") {
    throw new TryCoreError("ERR_REMOTE_WORKTREE_UNSUPPORTED", "Target host does not support workspace worktree creation");
  }
  if (
    typeof sourcePath !== "string" ||
    hasControlChars(sourcePath) ||
    hasParentSegment(sourcePath) ||
    !isAbsolutePosix(sourcePath) ||
    isFilesystemRoot(normalizePosix(sourcePath))
  ) {
    throw new TryCoreError("ERR_REMOTE_WORKTREE_UNSUPPORTED", "Invalid remote worktree source repository path");
  }
}

async function executeRemoteWorktree(
  params: RemoteExecutionParams & { readonly intent: Extract<Intent, { action: "cut_worktree" }> },
): Promise<RemoteExecutionResult> {
  if (!params.isCurrent()) return { cancelled: true };
  assertValidRemoteWorktreeSource(params.api, params.intent.sourceRepoPath);
  const nonce = params.nonce ?? generateRemoteNonce();
  const date = formatDatePrefix(Date.now());
  const topicSlug = slugify(params.intent.topic ?? "wt", "wt");
  const repoSlug = slugify(stripDatePrefix(basenamePosix(params.intent.sourceRepoPath)).rest, "repo");
  const handle = await params.api.workspaces.create!({
    source: {
      kind: "worktree",
      cwd: params.intent.sourceRepoPath,
      ...(params.sourceProjectId ? { projectId: params.sourceProjectId } : {}),
      action: "branch-off",
      branchName: `try/${date}-${topicSlug}`,
      worktreeSlug: `${date}-${repoSlug}-${topicSlug}`,
    },
    idempotencyKey: `paseo-try:wt:v1:${nonce}`,
  });
  const mkStale = (cwd: string): RemoteExecutionResult => ({
    cancelled: true,
    pendingConfirmation: { hostId: params.targetServerId, workspaceId: handle.id, cwd, nonce },
  });
  if (!params.isCurrent()) return mkStale(handle.directory ?? "");
  const refreshed = handle.directory ? null : await handle.refresh();
  const cwd = handle.directory ?? refreshed?.workspaceDirectory ?? "";
  if (!params.isCurrent()) return mkStale(cwd);
  const projectId = handle.projectId ?? refreshed?.projectId ?? params.sourceProjectId ?? "";
  if (!handle.id || !cwd) {
    throw new TryCoreError("ERR_REMOTE_ACK_INVALID", "Remote worktree workspace response lacked id or directory");
  }
  let agentId: string | null = null;
  let warning: string | null = null;
  if (params.spawnAgent) {
    const spawned = await spawnAgentSeparately(params.api, handle, params.agentProfile ?? "auto", params.isCurrent);
    if (spawned.cancelled || !params.isCurrent()) return mkStale(cwd);
    agentId = spawned.agentId;
    warning = spawned.warning;
  }
  return { cancelled: false, hostId: params.targetServerId, workspaceId: handle.id, projectId, agentId, cwd, warning };
}

async function executeRemoteOpenIntent(
  params: RemoteExecutionParams,
  intent: Extract<Intent, { action: "open" }>,
): Promise<RemoteExecutionResult> {
  const { api, targetServerId, spawnAgent, isCurrent } = params;
  const handle = await api.workspaces.open({ cwd: intent.targetPath });
  if (!isCurrent()) return { cancelled: true };
  const refreshed = handle.projectId ? null : await handle.refresh();
  if (!isCurrent()) return { cancelled: true };
  const projectId = handle.projectId ?? refreshed?.projectId ?? "";
  const cwd = handle.directory ?? refreshed?.workspaceDirectory ?? intent.targetPath;
  let agentId: string | null = null;
  let warning: string | null = null;
  if (spawnAgent) {
    const spawned = await spawnAgentSeparately(api, handle, params.agentProfile ?? "auto", isCurrent);
    if (spawned.cancelled || !isCurrent()) return { cancelled: true };
    agentId = spawned.agentId;
    warning = spawned.warning;
  }
  return { cancelled: false, hostId: targetServerId, workspaceId: handle.id, projectId, agentId, cwd, warning };
}

async function invokeRemoteCreateOrReconcile(params: {
  readonly api: RemoteWorkspaceApi;
  readonly targetServerId: string;
  readonly nonce: string;
  readonly wire: ReturnType<typeof buildRemoteCreateRequestPayload>;
  readonly expectedAck: {
    readonly nonce: string;
    readonly idempotencyKey: string;
    readonly targetServerId: string;
    readonly action: RemoteCreateIntent["action"];
  };
  readonly launcher: MultiHostLauncherMachine;
  readonly isCurrent: () => boolean;
  readonly onUnsupported?: (serverId: string) => void;
}): Promise<RemoteWorkspaceHandle> {
  try {
    // Revision B: NEVER include `agent` in `workspaces.create`.
    return await params.api.workspaces.create!({
      source: { kind: "directory", path: params.wire.sentinelPath },
      idempotencyKey: params.wire.idempotencyKey,
      metadata: { ...params.wire.metadata },
    });
  } catch (error) {
    params.launcher.evaluateCreateReply({ nonce: params.nonce, ackValid: false });
    if (isUnsupportedRemoteCreateError(error, params.wire.sentinelPath)) {
      if (params.isCurrent()) params.onUnsupported?.(params.targetServerId);
      throw new TryCoreError("ERR_REMOTE_TRY_UNSUPPORTED", errorMessage(error));
    }
    const knownCode = extractKnownErrorCode(error);
    if (knownCode) throw new TryCoreError(knownCode as TryCoreError["code"], errorMessage(error));
    const reconciled = await listAllWorkspaces(params.api)
      .then(rows =>
        findReconciledWorkspaceByNonce(
          params.expectedAck,
          rows.map(row => ({ id: row.id, directory: row.workspaceDirectory, metadata: row.metadata })),
        ),
      )
      .catch(() => null);
    const detail = reconciled
      ? `Reconciled workspace ${reconciled.workspace.id} at ${reconciled.ack.targetPath} on ${params.targetServerId} (nonce=${params.nonce}).`
      : `Unconfirmed remote create on ${params.targetServerId} (nonce=${params.nonce}); check target tries directory — files were preserved.`;
    throw new TryCoreError("ERR_REMOTE_TIMEOUT", detail, [errorMessage(error)]);
  }
}

/**
 * Executes an explicit user intent against a remote host.
 * Drives the shared `MultiHostLauncherMachine`, never passes `agent` in `workspaces.create`,
 * strictly verifies the ack, re-checks `isCurrent()` after every async step before side effects,
 * and never auto-retries or deletes files on timeout/tampering.
 */
export async function executeRemoteIntent(params: RemoteExecutionParams): Promise<RemoteExecutionResult> {
  const { api, targetServerId, intent, spawnAgent, isCurrent } = params;
  if (!isCurrent()) return { cancelled: true };
  if (intent.action === "open") return executeRemoteOpenIntent(params, intent);
  if (intent.action === "cut_worktree") return executeRemoteWorktree({ ...params, intent });
  if (typeof api.workspaces.create !== "function") {
    params.onUnsupported?.(targetServerId);
    throw new TryCoreError("ERR_REMOTE_TRY_UNSUPPORTED", "Target host client does not support workspaces.create");
  }

  const remoteIntent = toRemoteCreateIntent(intent);
  const nonce = params.nonce ?? generateRemoteNonce();
  const wire = buildRemoteCreateRequestPayload({ nonce, targetServerId, intent: remoteIntent });
  const expectedAck = { nonce, idempotencyKey: wire.idempotencyKey, targetServerId, action: remoteIntent.action };
  const launcher = params.launcher ?? new MultiHostLauncherMachine(targetServerId);
  const slot = launcher.beginRemoteCreate(nonce, spawnAgent, targetServerId);
  const stillLive = () => isCurrent() && launcher.isCurrentSlot(slot);

  const handle = await invokeRemoteCreateOrReconcile({
    api,
    targetServerId,
    nonce,
    wire,
    expectedAck,
    launcher,
    isCurrent,
    ...(params.onUnsupported !== undefined ? { onUnsupported: params.onUnsupported } : {}),
  });
  const verified = verifyRemoteCreateAck(expectedAck, {
    id: handle.id,
    directory: handle.directory,
    metadata: handle.metadata,
  });
  const decision = launcher.evaluateCreateReply({
    nonce,
    ackValid: verified.ok,
    ...(verified.ok ? { workspaceId: handle.id, cwd: verified.ack.targetPath } : {}),
  });
  if (!verified.ok) {
    throw new TryCoreError(
      "ERR_REMOTE_ACK_INVALID",
      `Ack verification failed for nonce=${nonce} on ${targetServerId}: ${verified.reason}`,
    );
  }
  const targetPath = verified.ack.targetPath;
  const markAndCancel = (): RemoteExecutionResult => {
    launcher.markStale(nonce, { workspaceId: handle.id, cwd: targetPath });
    return { cancelled: true, pendingConfirmation: { hostId: targetServerId, workspaceId: handle.id, cwd: targetPath, nonce } };
  };
  if (!decision.allowProceed || !stillLive()) return markAndCancel();

  let agentId: string | null = null;
  let warning = verified.ack.warning;
  if (decision.allowSpawnAgent) {
    const spawned = await spawnAgentSeparately(api, handle, params.agentProfile ?? "auto", stillLive);
    if (spawned.cancelled || !stillLive()) return markAndCancel();
    agentId = spawned.agentId;
    warning = warning ?? spawned.warning;
  }
  if (!stillLive()) return markAndCancel();
  return {
    cancelled: false,
    hostId: targetServerId,
    workspaceId: handle.id,
    projectId: handle.projectId ?? "",
    agentId,
    cwd: targetPath,
    warning,
    nonce,
  };
}
