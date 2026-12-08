import { join } from "node:path";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { NodeFsGitAdapter } from "./server/node-fs-git-adapter.ts";
import { PaseoDaemonHostAdapter, type HostOptions, type PaseoRuntimeApi } from "./server/paseo-host-adapter.ts";
import { SweeperScheduler } from "./server/sweeper-scheduler.ts";
import { trySettings } from "./shared/settings.ts";
import { tryCatalogQueryRpc, tryExecuteIntentRpc, tryGraduateRpc, tryRenameRpc, tryCleanupRpc, trySweepNowRpc } from "./shared/contracts.ts";
import { AsyncLockRegistry, AutoStowService, CatalogService, LifecycleService, STOW_FENCE_KEY,
  formatDatePrefix, parseOmniIntent, parseRemote, rankCatalog, resolveUniqueNameAsync, slugify, stripDatePrefix,
  type OmniIntent, type TryCatalogItem } from "./shared/try-core/index.ts";

async function preview(intent: OmniIntent, items: readonly TryCatalogItem[], fs: NodeFsGitAdapter, root: string, now: number) {
  if (intent.kind === "browse") return null;
  const date = formatDatePrefix(now);
  async function target(slug: string) {
    const basename = await resolveUniqueNameAsync(date + "-" + slug, name => fs.lexists(join(root, name)));
    return { basename, targetPath: fs.expand(join(root, basename)) };
  }
  if (intent.kind === "cut_worktree") {
    const [match] = rankCatalog(items.filter(item => item.isGitRepo), intent.repoQuery, { nowMs: now, tierFilter: "code", limit: 1 });
    if (!match) return null;
    const sourceRepo = match.item.realPath;
    const repoSlug = slugify(stripDatePrefix(match.item.basename).rest, "repo");
    const destination = await target(repoSlug + "-" + slugify(intent.topic ?? "wt", "wt"));
    const topicPart = destination.basename.slice(date.length + repoSlug.length + 2);
    return { action: "cut_worktree" as const, ...destination, sourceRepo, sourceRepoPath: sourceRepo,
      topic: intent.topic, branchName: "try/" + date + "-" + topicPart };
  }
  const destination = await target(intent.slug);
  if (intent.kind === "search_or_create") return { action: "create" as const, ...destination, query: intent.query };
  const clone = { ...destination, remoteUrl: intent.remoteUrl, slug: intent.slug };
  return intent.kind === "checkout_pr" ? { action: "checkout_pr" as const, ...clone, prNumber: intent.prNumber }
    : { action: "clone" as const, ...clone };
}

export default function contribute(server: PluginServerContext, options: HostOptions & { home?: string; intervalMs?: number } = {}) {
  const settings = server.registerSettings(trySettings);
  const fs = new NodeFsGitAdapter(options.home);
  const locks = new AsyncLockRegistry();
  const stowFenceLocks = new AsyncLockRegistry();
  let runtime: PaseoRuntimeApi | undefined;
  function bindRuntime(api: PaseoRuntimeApi) { runtime = api; }

  async function services(api: PaseoRuntimeApi) {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(state.error);
    const values = state.values;
    const config = { ...values, triesRoot: fs.expand(values.triesRoot), codeRoot: fs.expand(values.codeRoot),
      extraCodeRoots: values.extraCodeRoots.map(root => fs.expand(root)), trashRoot: fs.expand(values.trashRoot || "~/.paseo-try-trash"),
      idleThresholdMs: values.autoArchiveIdleHours * 3_600_000 };
    const host = new PaseoDaemonHostAdapter(api, options);
    const deps = { fs, git: fs, host, locks, stowFenceLocks, fenceLocks: stowFenceLocks };
    return { config, catalog: new CatalogService(deps, config), lifecycle: new LifecycleService(deps, config), sweep: new AutoStowService(deps, config) };
  }
  const scheduler = new SweeperScheduler(async () => {
    if (!runtime) return null;
    const { config, sweep } = await services(runtime);
    return config.autoArchiveEnabled ? sweep : null;
  }, options.intervalMs);

  const hooks = (["workspace.create.before", "agent.create.before", "agent.open.before"] as const).map(name =>
    server.addHook(name, async (_event: unknown, ctx: PluginHookContext) => {
      bindRuntime(ctx.paseo);
      await stowFenceLocks.runExclusive([STOW_FENCE_KEY], async () => {}, { signal: ctx.signal });
    }));

  server.handle(tryCatalogQueryRpc, async (input, ctx) => {
    bindRuntime(ctx.paseo);
    const { config, catalog } = await services(ctx.paseo);
    const snapshot = await catalog.scan();
    const now = Date.now();
    const intent = parseOmniIntent(input.query ?? "");
    const query = intent.kind === "search_or_create" ? intent.query : intent.kind === "cut_worktree" ? intent.repoQuery : "";
    const tries = snapshot.items.filter(item => item.tier === "try");
    return tryCatalogQueryRpc.output.parse({ intent, entries: rankCatalog(snapshot.items, query, { ...input, nowMs: now }),
      synthesizedAction: await preview(intent, snapshot.items, fs, config.triesRoot, now),
      quarantinedCount: snapshot.quarantined.length, rootErrors: snapshot.rootErrors, observationComplete: snapshot.observationComplete,
      idleCandidateCount: config.autoArchiveEnabled ? scheduler.idleCandidateCount : 0,
      stats: { totalTries: tries.length, totalCode: snapshot.items.length - tries.length,
        activeTryWorkspaces: new Set(tries.flatMap(item => item.workspaces.map(w => w.workspaceId))).size } });
  });
  server.handle(tryExecuteIntentRpc, async (input, ctx) => {
    bindRuntime(ctx.paseo);
    const { config, lifecycle } = await services(ctx.paseo);
    const opts = { spawnAgent: input.spawnAgent ? { providerModel: config.shiftEnterAgentProfile } : undefined };
    switch (input.action) {
      case "open": return lifecycle.openExisting({ path: input.targetPath, ...opts });
      case "create": return lifecycle.createNewTry({ query: input.query ?? "untitled", ...opts });
      case "cut_worktree": return lifecycle.cutWorktree({ ...input, ...opts });
      case "clone":
      case "checkout_pr": {
        const remote = parseRemote(input.remoteUrl);
        if (!remote) throw new Error("Unsupported remote");
        const prNumber = input.action === "checkout_pr" ? input.prNumber : undefined;
        const slug = input.slug ?? (prNumber ? remote.repo + "-pr-" + prNumber : [...remote.ownerSegments, remote.repo].join("-"));
        return lifecycle.cloneRepo({ remoteUrl: remote.remoteUrl, slug, prNumber, ...opts });
      }
    }
  });
  server.handle(tryGraduateRpc, async (input, ctx) => {
    bindRuntime(ctx.paseo);
    return (await services(ctx.paseo)).lifecycle.graduate(input);
  });
  server.handle(tryRenameRpc, async (input, ctx) => {
    bindRuntime(ctx.paseo);
    return (await services(ctx.paseo)).lifecycle.renameEntry(input);
  });
  server.handle(tryCleanupRpc, async (input, ctx) => {
    bindRuntime(ctx.paseo);
    const { lifecycle } = await services(ctx.paseo);
    const result = await lifecycle.cleanupEntries(input);
    if (input.mode === "stow") await scheduler.refresh();
    return tryCleanupRpc.output.parse(result);
  });
  server.handle(trySweepNowRpc, async ({ dryRun = true, projectIds }, ctx) => {
    bindRuntime(ctx.paseo);
    const { sweep } = await services(ctx.paseo);
    const report = await sweep.computeCandidates();
    const selected = projectIds && new Set(projectIds);
    const candidates = report.candidates.filter(plan => !selected || selected.has(plan.projectId));
    const decisions = report.decisions.filter(d => !selected || selected.has(d.projectId));
    // An explicit stow rechecks eligibility under the dedicated fence.
    const execution = dryRun === false && report.observationComplete
      ? await sweep.stowProjects(projectIds ?? candidates.map(p => p.projectId))
      : null;
    if (execution) await scheduler.refresh();
    return trySweepNowRpc.output.parse({ dryRun, observationComplete: report.observationComplete, candidates, decisions, execution });
  });
  return () => { scheduler.close(); for (const remove of hooks) remove(); };
}
