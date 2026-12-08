import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { HostSnapshot, LiveWorkspaceSummary, LiveAgentSummary, WorkspaceHostPort, SpawnAgentRequest } from "../shared/try-core/types.ts";

export type PaseoRuntimeApi = PluginHandlerContext["paseo"];
type CliRunner = (bin: string, args: string[], env: Record<string, string | undefined>) => Promise<void>;
export interface HostOptions { paseoHome?: string; paseoBin?: string; runCli?: CliRunner }

const runCli: CliRunner = (bin, args, env) => new Promise((resolve, reject) =>
  execFile(bin, args, { env, timeout: 30_000, encoding: "utf8" }, error => error ? reject(error) : resolve()));

function latest(...values: unknown[]): number | null {
  const dates = values.filter((value): value is string => typeof value === "string").map(Date.parse).filter(Number.isFinite);
  return dates.length ? Math.max(...dates) : null;
}

function marker(value?: string | null) { return value ? latest(value) ?? 1 : null; }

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
  constructor(api: PaseoRuntimeApi, options: HostOptions = {}) { this.api = api; this.options = options; }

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
    const [projects, rows, agentsPage] = await Promise.all([
      attempt("projects.list", async () => (await this.api.projects.list()).projects.map(p => ({
        projectId: p.projectId, rootPath: p.projectRootPath, displayName: p.projectDisplayName, kind: p.projectKind,
      })), []),
      attempt("workspaces.list", () => collect(options => this.api.workspaces.list(options)), []),
      attempt("agents.list", () => collect(options => this.api.agents.list(options)), []),
    ]);
    const backgroundIds = new Set(rows.filter(w => w.background).map(w => w.id));
    const agents: LiveAgentSummary[] = agentsPage.map(({ agent }) => ({
      agentId: agent.id, workspaceId: agent.workspaceId ?? null, cwd: agent.cwd, status: agent.status,
      requiresAttention: agent.requiresAttention === true, attentionReason: agent.attentionReason ?? null,
      pendingPermissionCount: agent.pendingPermissions.length, isBackground: backgroundIds.has(agent.workspaceId ?? ""),
      activityAtMs: latest("lastActivityAt" in agent ? agent.lastActivityAt : null, agent.updatedAt, agent.createdAt),
    }));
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
      });
    }
    return { projects, agents, workspaces, observationComplete: errors.length === 0, errors, observedAtMs: Date.now() };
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
      const id = (await this.api.hosts.list()).self?.serverId;
      home = await realpath(this.options.paseoHome ?? process.env.PASEO_HOME ?? join(homedir(), ".paseo"));
      if (!id?.trim() || id !== (await readFile(join(home, "server-id"), "utf8")).trim()) throw new Error("ID mismatch");
    } catch (cause) {
      throw Object.assign(new Error("ERR_DAEMON_IDENTITY_MISMATCH", { cause }), { code: "ERR_DAEMON_IDENTITY_MISMATCH" });
    }
    const { PASEO_HOST: _host, ...env } = process.env;
    await (this.options.runCli ?? runCli)(this.options.paseoBin ?? "paseo", ["project", "delete", projectId, "--home", home, "--json"], env);
  }
}
