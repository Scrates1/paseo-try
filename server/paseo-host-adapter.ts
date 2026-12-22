import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  AgentQueueObservation,
  ArchivedAgentLineageRecord,
  ArchivedLineageSnapshot,
  HostSnapshot,
  LiveAgentSummary,
  LiveWorkspaceSummary,
  PersistedArchivedAgentsObservation,
  PersistedWorkspacesObservation,
  SpawnAgentRequest,
  WorkspaceHostPort,
} from "../shared/try-core/types.ts";
import {
  codeOfError,
  extractParentLabels,
  mergeLineageRecord,
  parseStoredAgentRecord,
  parseTimestamp,
  readNonEmptyString,
  readObjectProp,
  readPersistedArchivedAgentsDiskAsync,
  readPersistedArchivedAgentsDiskSync,
  readPersistedWorkspacesDiskAsync,
  readPersistedWorkspacesDiskSync,
} from "./paseo-persisted-store.ts";

export type PaseoRuntimeApi = PluginHandlerContext["paseo"];
type CliRunner = (bin: string, args: string[], env: Record<string, string | undefined>) => Promise<void>;
export interface HostOptions {
  paseoHome?: string;
  paseoBin?: string;
  runCli?: CliRunner;
  readonly onMidStatBracketRead?: (filePath: string) => void;
}

const runCli: CliRunner = (bin, args, env) => new Promise((resolve, reject) =>
  execFile(bin, args, { env, timeout: 30_000, encoding: "utf8" }, error => error ? reject(error) : resolve()));

function latest(...values: unknown[]): number | null {
  const dates = values.map(parseTimestamp).filter((v): v is number => v !== null);
  return dates.length ? Math.max(...dates) : null;
}

function marker(value?: string | null) { return value ? latest(value) ?? 1 : null; }

function extractBackgroundWorkCount(agent: unknown): number {
  const bw = readObjectProp(agent, "backgroundWork");
  if (!bw || typeof bw !== "object") return 0;
  const count = readObjectProp(bw, "count");
  const runningCount = readObjectProp(bw, "runningCount");
  const n1 = typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const n2 = typeof runningCount === "number" && Number.isFinite(runningCount) && runningCount > 0 ? Math.floor(runningCount) : 0;
  return Math.max(n1, n2);
}

interface Page<T> { entries: T[]; pageInfo: { nextCursor: string | null; hasMore: boolean } }
async function collect<T>(read: (options: { includeBackground: true; page: { limit: number; cursor?: string } }) => Promise<Page<T>>) {
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 1024; page++) {
    const { entries, pageInfo } = await read({ includeBackground: true, page: { limit: 200, cursor } });
    rows.push(...entries);
    if (pageInfo.hasMore === false) return rows;
    if (!pageInfo.nextCursor || seen.has(pageInfo.nextCursor)) throw new Error("Invalid pagination cursor");
    cursor = pageInfo.nextCursor;
    seen.add(cursor);
  }
  throw new Error("Pagination limit exceeded");
}

export class PaseoDaemonHostAdapter implements WorkspaceHostPort {
  private readonly api: PaseoRuntimeApi;
  private readonly options: HostOptions;
  private cachedPaseoHome: string | null = null;
  private cachedSelfServerId: string | null = null;
  constructor(api: PaseoRuntimeApi, options: HostOptions = {}) { this.api = api; this.options = options; }

  private configuredHome(): string {
    return this.options.paseoHome ?? process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  }

  async observeSelfServerId(): Promise<string | null> {
    try {
      return (await this.resolveVerifiedHome()).selfServerId;
    } catch (error) {
      void error;
    }
    try {
      const id = readNonEmptyString((await this.api.hosts.list()).self?.serverId);
      if (id !== null) this.cachedSelfServerId = id;
      return id;
    } catch (error) {
      void error;
      return null;
    }
  }

  private async resolveVerifiedHome(): Promise<{ readonly home: string; readonly selfServerId: string }> {
    const id = (await this.api.hosts.list()).self?.serverId;
    const home = await realpath(this.configuredHome());
    const diskId = (await readFile(join(home, "server-id"), "utf8")).trim();
    if (!id?.trim() || id.trim() !== diskId) throw new Error("ID mismatch");
    this.cachedPaseoHome = home;
    this.cachedSelfServerId = id.trim();
    return { home, selfServerId: id.trim() };
  }

  private async resolveDiskCacheAsync(): Promise<{ readonly home: string; readonly selfServerId: string } | null> {
    if (this.cachedSelfServerId === null || this.cachedPaseoHome === null) {
      try {
        return await this.resolveVerifiedHome();
      } catch (error) {
        void error;
        return null;
      }
    }
    return { home: this.cachedPaseoHome, selfServerId: this.cachedSelfServerId };
  }

  private resolveDiskCacheSync(): { readonly home: string; readonly selfServerId: string } | null {
    if (this.cachedSelfServerId === null) return null;
    let home = this.cachedPaseoHome;
    if (home === null) {
      try {
        home = realpathSync(this.configuredHome());
        this.cachedPaseoHome = home;
      } catch (error) {
        void error;
        return null;
      }
    }
    return { home, selfServerId: this.cachedSelfServerId };
  }

  async observePersistedWorkspaces(): Promise<PersistedWorkspacesObservation> {
    const cache = await this.resolveDiskCacheAsync();
    if (cache === null) return { complete: false, workspaces: [], statSignature: null };
    return readPersistedWorkspacesDiskAsync(
      cache.home,
      cache.selfServerId,
      this.options.onMidStatBracketRead ? { onMidStatBracketRead: this.options.onMidStatBracketRead } : undefined,
    );
  }

  observePersistedWorkspacesSync(): PersistedWorkspacesObservation {
    const cache = this.resolveDiskCacheSync();
    if (cache === null) return { complete: false, workspaces: [], statSignature: null };
    return readPersistedWorkspacesDiskSync(
      cache.home,
      cache.selfServerId,
      this.options.onMidStatBracketRead ? { onMidStatBracketRead: this.options.onMidStatBracketRead } : undefined,
    );
  }

  async observePersistedArchivedAgents(): Promise<PersistedArchivedAgentsObservation> {
    const cache = await this.resolveDiskCacheAsync();
    if (cache === null) return { complete: false, records: [], statSignature: null };
    return readPersistedArchivedAgentsDiskAsync(cache.home, cache.selfServerId);
  }

  observePersistedArchivedAgentsSync(): PersistedArchivedAgentsObservation {
    const cache = this.resolveDiskCacheSync();
    if (cache === null) return { complete: false, records: [], statSignature: null };
    return readPersistedArchivedAgentsDiskSync(cache.home, cache.selfServerId);
  }

  async observe(): Promise<HostSnapshot> {
    try {
      return await this.readSnapshot();
    } catch (error) {
      // A malformed daemon response also makes a mutation precheck inconclusive.
      return { observationComplete: false, observedAtMs: Date.now(), projects: [], workspaces: [],
        agents: [], errors: ["Invalid host snapshot: " + String(error)] };
    }
  }

  private async readSnapshot(): Promise<HostSnapshot> {
    const errors: string[] = [];
    async function attempt<T>(name: string, read: () => Promise<T>, fallback: T) {
      try { return await read(); }
      catch (error) { errors.push(name + ": " + String(error)); return fallback; }
    }
    const [projects, rows, agentsPage, selfServerId] = await Promise.all([
      attempt("projects.list", async () => (await this.api.projects.list()).projects.map(p => ({
        projectId: p.projectId, rootPath: p.projectRootPath, displayName: p.projectDisplayName, kind: p.projectKind,
      })), []),
      attempt("workspaces.list", () => collect(options => this.api.workspaces.list(options)), []),
      attempt("agents.list", () => collect(options => this.api.agents.list(options)), []),
      (async () => {
        return this.observeSelfServerId();
      })(),
    ]);
    const backgroundIds = new Set(rows.filter(w => w.background).map(w => w.id));
    const agents: LiveAgentSummary[] = agentsPage.map(({ agent }) => {
      const parentInfo = extractParentLabels(readObjectProp(agent, "labels"), selfServerId);
      return {
        agentId: agent.id, workspaceId: agent.workspaceId ?? null, cwd: agent.cwd, status: agent.status,
        requiresAttention: agent.requiresAttention === true, attentionReason: agent.attentionReason ?? null,
        pendingPermissionCount: agent.pendingPermissions.length, isBackground: backgroundIds.has(agent.workspaceId ?? ""),
        activityAtMs: latest("lastActivityAt" in agent ? agent.lastActivityAt : null, agent.updatedAt, agent.createdAt),
        parentAgentId: parentInfo.parentAgentId,
        hasForeignParent: parentInfo.hasForeignParent,
        hasUnresolvedLocalParent: parentInfo.hasUnresolvedLocalParent,
        backgroundWorkCount: extractBackgroundWorkCount(agent),
        createdAtMs: parseTimestamp(agent.createdAt),
      };
    });
    const workspaces: LiveWorkspaceSummary[] = [];
    for (const row of rows) {
      const cwd = row.workspaceDirectory ?? row.projectRootPath;
      const count = await attempt("terminals.list " + row.id, async () => (await this.api.terminals.list({ workspaceId: row.id })).entries.length, 0);
      const members = agents.filter(a => a.workspaceId === row.id);
      workspaces.push({
        workspaceId: row.id, projectId: row.projectId, cwd, title: row.title ?? row.name,
        branch: row.gitRuntime?.currentBranch ?? null, kind: row.workspaceKind, status: row.status,
        state: row.archivingAt ? "archiving" : row.status === "done" ? "idle" : row.status === "failed" ? "attention" : row.status,
        pinnedAt: marker(row.pinnedAt), archivingAt: marker(row.archivingAt),
        hasRunningScripts: (row.scripts ?? []).some(s => s.lifecycle !== "stopped"), activeTerminalCount: count,
        isBackground: row.background === true, isPaseoManagedWorktree: !!(row.gitRuntime?.isPaseoOwnedWorktree || row.worktreeSlug || cwd.includes("/.paseo/worktrees/")),
        activityAtMs: latest(row.activityAt, row.lastUserMessageAt, row.statusEnteredAt, row.createdAt),
        activeAgentCount: members.filter(a => a.status !== "closed").length,
        runningAgentCount: members.filter(a => a.status === "initializing" || a.status === "running").length, diffStat: row.diffStat ?? null,
        parentWorkspaceId: readNonEmptyString(readObjectProp(row, "parentWorkspaceId")),
      });
    }
    return { projects, agents, workspaces, observationComplete: errors.length === 0, errors, observedAtMs: Date.now(), selfServerId };
  }

  async observeArchivedLineage(): Promise<ArchivedLineageSnapshot> {
    let verified: { readonly home: string; readonly selfServerId: string };
    try {
      verified = await this.resolveVerifiedHome();
    } catch (error) {
      return { complete: false, records: [], errors: ["server-id verification failed: " + String(error)] };
    }
    const errors: string[] = [];
    const byId = new Map<string, ArchivedAgentLineageRecord>();
    const addRecord = (rec: ArchivedAgentLineageRecord) => {
      byId.set(rec.agentId, mergeLineageRecord(byId.get(rec.agentId), rec));
    };

    try {
      const apiAgents = await collect(options =>
        this.api.agents.list({
          ...options,
          filter: { includeArchived: true },
        } as Parameters<PaseoRuntimeApi["agents"]["list"]>[0]),
      );
      for (const { agent } of apiAgents) {
        const parentInfo = extractParentLabels(readObjectProp(agent, "labels"), verified.selfServerId);
        addRecord({
          agentId: agent.id,
          workspaceId: agent.workspaceId ?? null,
          cwd: agent.cwd,
          parentAgentId: parentInfo.parentAgentId,
          diskParentAgentId: null,
          hasForeignParent: parentInfo.hasForeignParent,
          hasUnresolvedLocalParent: parentInfo.hasUnresolvedLocalParent,
          createdAtMs: parseTimestamp(agent.createdAt),
          isArchivedOnDisk: readNonEmptyString(readObjectProp(agent, "archivedAt")) !== null,
        });
      }
    } catch (error) {
      errors.push("agents.list(includeArchived): " + String(error));
    }

    await this.scanStoredAgentFiles(join(verified.home, "agents"), verified.selfServerId, addRecord, errors);
    return { complete: errors.length === 0, records: [...byId.values()], errors, selfServerId: verified.selfServerId };
  }

  private async collectNestedJsonFiles(dirPath: string, out: string[], errors: string[]): Promise<void> {
    try {
      const nested = await readdir(dirPath, { withFileTypes: true });
      for (const child of nested) {
        if (child.isFile() && child.name.endsWith(".json")) out.push(join(dirPath, child.name));
      }
    } catch (error) {
      if (codeOfError(error) !== "ENOENT") errors.push("readdir nested agents: " + String(error));
    }
  }

  private async scanStoredAgentFiles(
    agentsRoot: string,
    selfServerId: string,
    addRecord: (rec: ArchivedAgentLineageRecord) => void,
    errors: string[],
  ): Promise<void> {
    let topEntries: Awaited<ReturnType<typeof readdir>>;
    try {
      topEntries = await readdir(agentsRoot, { withFileTypes: true });
    } catch (error) {
      if (codeOfError(error) !== "ENOENT") errors.push("readdir agents: " + String(error));
      return;
    }
    const jsonFiles: string[] = [];
    for (const entry of topEntries) {
      const fullPath = join(agentsRoot, entry.name);
      if (entry.isFile() && entry.name.endsWith(".json")) {
        jsonFiles.push(fullPath);
      } else if (entry.isDirectory()) {
        await this.collectNestedJsonFiles(fullPath, jsonFiles, errors);
      }
    }
    for (const filePath of jsonFiles) {
      try {
        const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
        const rec = parseStoredAgentRecord(parsed, selfServerId);
        if (rec !== null) addRecord(rec);
      } catch (error) {
        if (codeOfError(error) !== "ENOENT") errors.push("parse agent file " + filePath + ": " + String(error));
      }
    }
  }

  async observeAgentQueues(agentIds: readonly string[]): Promise<AgentQueueObservation> {
    const refFn = readObjectProp(this.api.agents, "ref");
    if (typeof refFn !== "function") {
      return { complete: true, counts: new Map(), errors: [] };
    }
    const errors: string[] = [];
    const counts = new Map<string, number>();
    for (const agentId of new Set(agentIds)) {
      try {
        const handle = (refFn as (id: string) => unknown).call(this.api.agents, agentId);
        const queue = readObjectProp(handle, "queue");
        const listFn = readObjectProp(queue, "list");
        if (typeof listFn !== "function") continue;
        const result = await (listFn as () => Promise<unknown>).call(queue);
        const items = readObjectProp(result, "items");
        const count = Array.isArray(items) ? items.length : 0;
        if (count > 0) counts.set(agentId, count);
      } catch (error) {
        errors.push(`queue.list ${agentId}: ${String(error)}`);
      }
    }
    return { complete: errors.length === 0, counts, errors };
  }

  private async agentConfig(request: SpawnAgentRequest) {
    const wanted = request.providerModel;
    if (wanted.includes("/")) return { provider: wanted, modeId: request.modeId, thinkingOptionId: request.thinkingOptionId };
    const settings = await this.api.config.get().catch(error => {
      if (wanted !== "auto") throw error;
      return null;
    });
    const profiles = settings?.config.agentProfiles ?? [];
    const profile = wanted === "auto" ? profiles[0] : profiles.find(p => p.id === wanted);
    if (!profile && wanted !== "auto") throw new Error("Unknown agent profile: " + wanted);
    const options = { modeId: request.modeId ?? profile?.modeId, thinkingOptionId: request.thinkingOptionId ?? profile?.thinkingOptionId };
    if (profile?.model) return { provider: profile.provider + "/" + profile.model, ...options };
    const entries = (await this.api.providers.snapshot()).entries;
    const available = entries.filter(entry => entry.enabled && entry.status === "ready");
    // A profile may specify just the provider. Prefer a selectable model for it.
    const preferred = profile ? available.filter(entry => entry.provider === profile.provider) : [];
    for (const entry of wanted === "auto" ? [...preferred, ...available] : preferred) {
      const model = entry.models?.find(m => m.isSelectable !== false);
      if (model) return { provider: entry.provider + "/" + model.id, ...options };
    }
    throw new Error("No available provider model");
  }

  async openDirectoryWorkspace(input: Parameters<WorkspaceHostPort["openDirectoryWorkspace"]>[0]) {
    const handle = await this.api.workspaces.open({ cwd: input.cwd });
    const projectId = handle.projectId ?? (await handle.refresh())?.projectId;
    if (!projectId) throw new Error("Opened workspace has no project ID");
    if (input.title) await handle.setTitle(input.title);
    if (input.graduatedFromPath) {
      const setMeta = readObjectProp(handle, "setMetadata");
      if (typeof setMeta === "function") {
        try {
          await (setMeta as (patch: Record<string, unknown>) => Promise<unknown>).call(handle, {
            "paseo-try.graduatedFrom": input.graduatedFromPath,
          });
        } catch (error) {
          void error;
        }
      }
    }
    const request = input.spawnAgent;
    const agent = request && await handle.agents.create({ config: await this.agentConfig(request), prompt: request.initialPrompt });
    return { workspaceId: handle.id, projectId, agentId: agent?.id ?? null };
  }
  async archiveWorkspace(id: string) {
    const result = await this.api.workspaces.archive(id);
    if (result.error || !result.archivedAt) throw new Error(result.error || "Workspace archive was not confirmed");
  }

  async unregisterProjectKeepFiles(projectId: string) {
    let home: string;
    try {
      home = (await this.resolveVerifiedHome()).home;
    } catch (cause) {
      throw Object.assign(new Error("ERR_DAEMON_IDENTITY_MISMATCH", { cause }), { code: "ERR_DAEMON_IDENTITY_MISMATCH" });
    }
    const { PASEO_HOST: _host, ...env } = process.env;
    await (this.options.runCli ?? runCli)(this.options.paseoBin ?? "paseo", ["project", "delete", projectId, "--home", home, "--json"], env);
  }
}
