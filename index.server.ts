import { join } from "node:path";
import type { PluginHandlerContext, PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { NodeFsGitAdapter } from "./server/node-fs-git-adapter.ts";
import { PaseoDaemonHostAdapter, type HostOptions, type PaseoRuntimeApi } from "./server/paseo-host-adapter.ts";
import { handleRemoteWorkspaceCreateAfter, handleRemoteWorkspaceCreateBefore } from "./server/remote-create-hook.ts";
import { SweeperScheduler } from "./server/sweeper-scheduler.ts";
import { trySettings } from "./shared/settings.ts";
import { tryCatalogQueryRpc, tryExecuteIntentRpc, tryGraduateRpc, tryRenameRpc, tryCleanupRpc, trySweepNowRpc } from "./shared/contracts.ts";
import { AsyncLockRegistry, AutoStowService, CatalogService, LifecycleService, RemoteCreateLedger, STOW_FENCE_KEY, TryCoreError,
  formatDatePrefix, parseOmniIntent, parseRemote, rankCatalog, resolveUniqueNameAsync, slugify, stripDatePrefix,
  type OmniIntent, type TryCatalogItem } from "./shared/try-core/index.ts";

Object.freeze(TryCoreError.prototype);
const framedClones = new WeakSet<Error>();

function isPrimitiveValue(v: unknown): boolean {
  return v === null || (typeof v !== "object" && typeof v !== "function");
}

function cloneDetails(raw: unknown): readonly string[] {
  const out: string[] = [];
  if (Array.isArray(raw)) {
    const len = raw.length;
    for (let i = 0; i < len; i++) {
      out.push(String(raw[i] ?? ""));
    }
  }
  return Object.freeze(out);
}

function formatFallbackStack(framedMessage: string): string {
  try {
    const s = new Error(framedMessage).stack;
    return typeof s === "string" ? s : "";
  } catch {
    return "";
  }
}

function buildFrozenClone(
  isTryCore: boolean,
  source: Error | null,
  framedMessage: string,
  code: string | undefined,
  details?: readonly string[],
): Error {
  const srcStackDesc = source ? Object.getOwnPropertyDescriptor(source, "stack") : undefined;
  const stackValue = srcStackDesc && "value" in srcStackDesc && typeof srcStackDesc.value === "string"
    ? srcStackDesc.value
    : formatFallbackStack(framedMessage);
  const clone = new Error(framedMessage);
  Object.setPrototypeOf(clone, isTryCore ? TryCoreError.prototype : Error.prototype);
  if (source) {
    for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(source))) {
      if (k !== "message" && k !== "code" && k !== "details" && k !== "stack" && "value" in d && isPrimitiveValue(d.value)) {
        Object.defineProperty(clone, k, {
          value: d.value,
          writable: false,
          enumerable: d.enumerable ?? false,
          configurable: false,
        });
      }
    }
  }
  if (isTryCore) {
    Object.defineProperty(clone, "details", {
      value: details ?? Object.freeze([]),
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }
  Object.defineProperty(clone, "code", {
    value: code,
    writable: false,
    enumerable: code !== undefined,
    configurable: false,
  });
  Object.defineProperty(clone, "message", {
    value: framedMessage,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  Object.defineProperty(clone, "stack", {
    value: stackValue,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  Object.freeze(clone);
  framedClones.add(clone);
  return clone;
}

function framePayload(code: string | undefined, msg: string): string {
  if (typeof code === "string" && /^ERR_[A-Z0-9_]+$/.test(code)) return `[paseo-try:${code}] ${msg}`;
  return msg.startsWith("[paseo-try:") ? `[paseo-try:RAW] ${msg}` : msg;
}

function withWireErrorCode(error: unknown): never {
  if (error instanceof Error) {
    if (framedClones.has(error)) throw error;
    const isTryCore = error instanceof TryCoreError;
    const msg = String(error.message ?? "");
    const rawCode = "code" in error ? (error as { readonly code?: unknown }).code : undefined;
    const code = typeof rawCode === "string" ? rawCode : undefined;
    const details = isTryCore ? cloneDetails((error as { readonly details?: unknown }).details) : undefined;
    throw buildFrozenClone(isTryCore, error, framePayload(code, msg), code, details);
  }
  const raw = String(error);
  if ((typeof error === "object" && error !== null) || typeof error === "function" || raw.startsWith("[paseo-try:")) {
    throw buildFrozenClone(false, null, framePayload(undefined, raw), undefined);
  }
  throw error;
}

function rpc<I, R>(fn: (input: I, ctx: PluginHandlerContext) => Promise<R>) {
  return async (input: I, ctx: PluginHandlerContext): Promise<R> => {
    try {
      return await fn(input, ctx);
    } catch (error) {
      return withWireErrorCode(error);
    }
  };
}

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

export interface ServerContributeOptions extends HostOptions {
  home?: string;
  intervalMs?: number;
  remoteCloneTimeoutMs?: number;
  remoteLedger?: RemoteCreateLedger;
  pendingJournalDir?: string;
}

export default function contribute(server: PluginServerContext, options: ServerContributeOptions = {}) {
  const settings = server.registerSettings(trySettings);
  const fs = new NodeFsGitAdapter(options.home);
  const locks = new AsyncLockRegistry();
  const stowFenceLocks = new AsyncLockRegistry();
  const remoteLedger = options.remoteLedger ?? new RemoteCreateLedger();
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

  const remoteHookDeps = {
    fs,
    ledger: remoteLedger,
    getLifecycle: async (api: PaseoRuntimeApi) => (await services(api)).lifecycle,
    remoteCloneTimeoutMs: options.remoteCloneTimeoutMs,
    pendingJournalDir: options.pendingJournalDir ?? options.paseoHome,
  };
  const hooks = [
    server.addHook("workspace.create.before", async (payload, ctx: PluginHookContext) => {
      bindRuntime(ctx.paseo);
      await stowFenceLocks.runExclusive([STOW_FENCE_KEY], async () => {}, { signal: ctx.signal });
      return handleRemoteWorkspaceCreateBefore(payload, ctx, remoteHookDeps);
    }),
    server.addHook("workspace.create.after", async (payload, ctx: PluginHookContext) => {
      bindRuntime(ctx.paseo);
      await handleRemoteWorkspaceCreateAfter(payload, remoteHookDeps);
    }),
    ...(["agent.create.before", "agent.open.before"] as const).map(name =>
      server.addHook(name, async (_event: unknown, ctx: PluginHookContext) => {
        bindRuntime(ctx.paseo);
        await stowFenceLocks.runExclusive([STOW_FENCE_KEY], async () => {}, { signal: ctx.signal });
      })),
  ];

  server.handle(tryCatalogQueryRpc, rpc(async (input, ctx) => {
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
  }));
  server.handle(tryExecuteIntentRpc, rpc(async (input, ctx) => {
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
  }));
  server.handle(tryGraduateRpc, rpc(async (input, ctx) => {
    bindRuntime(ctx.paseo);
    return (await services(ctx.paseo)).lifecycle.graduate(input);
  }));
  server.handle(tryRenameRpc, rpc(async (input, ctx) => {
    bindRuntime(ctx.paseo);
    return (await services(ctx.paseo)).lifecycle.renameEntry(input);
  }));
  server.handle(tryCleanupRpc, rpc(async (input, ctx) => {
    bindRuntime(ctx.paseo);
    const { lifecycle } = await services(ctx.paseo);
    const result = await lifecycle.cleanupEntries(input);
    if (input.mode === "stow") await scheduler.refresh();
    return tryCleanupRpc.output.parse(result);
  }));
  server.handle(trySweepNowRpc, rpc(async ({ dryRun = true, projectIds }, ctx) => {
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
  }));
  return () => { scheduler.close(); for (const remove of hooks) remove(); };
}
