import { join } from "node:path";
import type { PluginHandlerContext, PluginHookContext, PluginServerContext, WorkspaceUpdate } from "@getpaseo/plugin/server";
import { DeferredGraduateScheduler } from "./server/deferred-graduate-scheduler.ts";
import { NodeFsGitAdapter } from "./server/node-fs-git-adapter.ts";
import { PaseoDaemonHostAdapter, type HostOptions, type PaseoRuntimeApi } from "./server/paseo-host-adapter.ts";
import {
  handleRemoteWorkspaceCreateAfter,
  handleRemoteWorkspaceCreateBefore,
  type RemoteCreateHookDeps,
} from "./server/remote-create-hook.ts";
import { SweeperScheduler } from "./server/sweeper-scheduler.ts";
import { trySettings } from "./shared/settings.ts";
import {
  tryCancelGraduateRpc,
  tryCatalogQueryRpc,
  tryCleanupRpc,
  tryExecuteIntentRpc,
  tryGraduateRpc,
  tryRenameRpc,
  tryScheduleGraduateRpc,
  trySweepNowRpc,
} from "./shared/contracts.ts";
import {
  AsyncLockRegistry,
  AutoStowService,
  CatalogService,
  FS_MOVE_FENCE_KEY,
  LifecycleService,
  RemoteCreateLedger,
  STOW_FENCE_KEY,
  TryCoreError,
  formatDatePrefix,
  parseOmniIntent,
  parseRemote,
  rankCatalog,
  resolveUniqueNameAsync,
  slugify,
  stripDatePrefix,
  type OmniIntent,
  type TryCatalogItem,
} from "./shared/try-core/index.ts";

Object.freeze(TryCoreError.prototype);
const framedClones = new WeakSet<Error>();

function isPrimitiveValue(v: unknown): boolean {
  return v === null || (typeof v !== "object" && typeof v !== "function");
}

function cloneDetails(raw: unknown): readonly string[] {
  const out: string[] = [];
  if (Array.isArray(raw)) {
    const len = raw.length;
    for (let i = 0; i < len; i++) out.push(String(raw[i] ?? ""));
  }
  return Object.freeze(out);
}

function formatFallbackStack(framedMessage: string): string {
  try {
    const s = new Error(framedMessage).stack;
    return typeof s === "string" ? s : "";
  } catch (error) {
    void error;
    return "";
  }
}

function buildFrozenClone(params: {
  readonly isTryCore: boolean;
  readonly source: Error | null;
  readonly framedMessage: string;
  readonly code: string | undefined;
  readonly details?: readonly string[];
}): Error {
  const { isTryCore, source, framedMessage, code, details } = params;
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
          value: d.value, writable: false, enumerable: d.enumerable ?? false, configurable: false,
        });
      }
    }
  }
  if (isTryCore) {
    Object.defineProperty(clone, "details", {
      value: details ?? Object.freeze([]), writable: false, enumerable: true, configurable: false,
    });
  }
  Object.defineProperty(clone, "code", { value: code, writable: false, enumerable: code !== undefined, configurable: false });
  Object.defineProperty(clone, "message", { value: framedMessage, writable: false, enumerable: false, configurable: false });
  Object.defineProperty(clone, "stack", { value: stackValue, writable: false, enumerable: false, configurable: false });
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
    throw buildFrozenClone({ isTryCore, source: error, framedMessage: framePayload(code, msg), code, details });
  }
  const raw = String(error);
  if ((typeof error === "object" && error !== null) || typeof error === "function" || raw.startsWith("[paseo-try:")) {
    throw buildFrozenClone({ isTryCore: false, source: null, framedMessage: framePayload(undefined, raw), code: undefined });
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

async function preview(params: {
  readonly intent: OmniIntent;
  readonly items: readonly TryCatalogItem[];
  readonly fs: NodeFsGitAdapter;
  readonly root: string;
  readonly now: number;
}) {
  const { intent, items, fs, root, now } = params;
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

function prop(obj: unknown, key: string): unknown {
  return obj && typeof obj === "object" ? (obj as Record<string, unknown>)[key] : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function extractWorkspaceBeforeTarget(payloadOrReq: unknown): { cwd?: string; projectId?: string; callerAgentId?: string } {
  const req = prop(payloadOrReq, "request") ?? payloadOrReq;
  const source = prop(req, "source");
  const cwd = str(prop(source, "path")) ?? str(prop(source, "cwd")) ?? str(prop(req, "cwd"));
  const projectId = str(prop(source, "projectId")) ?? str(prop(req, "projectId"));
  const callerAgentId = str(prop(req, "callerAgentId"));
  return {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(callerAgentId !== undefined ? { callerAgentId } : {}),
  };
}

type HookAdder = (name: string, fn: (event: unknown, ctx: PluginHookContext) => unknown) => void;

function registerBeforeHooks(params: {
  readonly add: HookAdder;
  readonly waitStow: (ctx: PluginHookContext) => Promise<void>;
  readonly waitFsMove: (ctx: PluginHookContext) => Promise<void>;
  readonly runFsMove: <T>(ctx: PluginHookContext, fn: () => Promise<T>) => Promise<T>;
  readonly deferred: DeferredGraduateScheduler;
  readonly remoteHookDeps: RemoteCreateHookDeps;
  readonly bindRuntime: (api: PaseoRuntimeApi) => void;
  readonly getSupportsV20: () => boolean;
}): void {
  const { add, waitStow, waitFsMove, runFsMove, deferred, remoteHookDeps, bindRuntime, getSupportsV20 } = params;
  add("workspace.create.before", async (event, ctx) => {
    bindRuntime(ctx.paseo);
    await deferred.ensureReady({ fromReentrantHook: true }).catch((err: unknown) => { void err; });
    const transformed = await handleRemoteWorkspaceCreateBefore(event, ctx, remoteHookDeps);
    await waitStow(ctx);
    const rawPayloadRequest = prop(event, "request") ?? event;
    const effectiveRequest = transformed ?? rawPayloadRequest;
    deferred.onWorkspaceCreateBefore(extractWorkspaceBeforeTarget(effectiveRequest));
    return transformed;
  });
  add("worktree.create.before", async (event, ctx) => {
    bindRuntime(ctx.paseo);
    await deferred.ensureReady({ fromReentrantHook: true }).catch((err: unknown) => { void err; });
    await waitStow(ctx);
    const req = (prop(event, "request") ?? event) as { path?: string; sourceCheckout?: string; repoRoot?: string };
    if (req.path && req.sourceCheckout && req.repoRoot) {
      deferred.onWorktreeCreateBefore({ path: req.path, sourceCheckout: req.sourceCheckout, repoRoot: req.repoRoot });
    }
  });
  add("agent.create.before", async (event, ctx) => {
    bindRuntime(ctx.paseo);
    await deferred.ensureReady({ fromReentrantHook: true }).catch((err: unknown) => { void err; });
    await waitFsMove(ctx);
    const rawReq = prop(event, "request") as Record<string, unknown> | undefined;
    if (!rawReq || typeof rawReq !== "object") return undefined;
    const cfg = prop(rawReq, "config");
    const env = prop(rawReq, "env") as Record<string, string> | undefined;
    const { env: nextEnv } = deferred.onAgentCreateBefore({
      cwd: str(prop(cfg, "cwd")) ?? str(prop(rawReq, "cwd")),
      workspaceId: str(prop(rawReq, "workspaceId")),
      env,
    });
    return { ...rawReq, env: nextEnv };
  });
  add("agent.open.before", async (event, ctx) => {
    bindRuntime(ctx.paseo);
    const rawReq = prop(event, "request") as Record<string, unknown> | undefined;
    if (!rawReq || typeof rawReq !== "object") {
      await deferred.ensureAliasesLoaded().catch((err: unknown) => { void err; });
      await deferred.ensureReady({ fromReentrantHook: true }).catch((err: unknown) => { void err; });
      return undefined;
    }
    const req = {
      agentId: str(prop(rawReq, "agentId")) ?? "",
      cwd: str(prop(rawReq, "cwd")),
      workspaceId: str(prop(rawReq, "workspaceId")),
      reason: str(prop(rawReq, "reason")),
      purpose: str(prop(rawReq, "purpose")),
      env: prop(rawReq, "env") as Record<string, string> | undefined,
      appendSystemPrompt: prop(rawReq, "appendSystemPrompt") as readonly string[] | undefined,
      labels: prop(rawReq, "labels") as Record<string, string | null> | undefined,
    };
    deferred.recordAgentOpenLineageEarly(req);
    await deferred.ensureAliasesLoaded().catch((err: unknown) => { void err; });
    await deferred.ensureReady({ fromReentrantHook: true }).catch((err: unknown) => { void err; });
    return runFsMove(ctx, async () => {
      const patch = await deferred.onAgentOpenBefore(req, {
        supportsV20: getSupportsV20(),
        alreadyFenced: true,
        lineageAlreadyRecorded: true,
      });
      return patch === undefined ? undefined : { ...rawReq, ...patch };
    });
  });
}

function registerAfterHooks(params: {
  readonly add: HookAdder;
  readonly deferred: DeferredGraduateScheduler;
  readonly remoteHookDeps: RemoteCreateHookDeps;
  readonly bindRuntime: (api: PaseoRuntimeApi) => void;
}): void {
  const { add, deferred, remoteHookDeps, bindRuntime } = params;
  add("workspace.create.after", async (event, ctx) => {
    bindRuntime(ctx.paseo);
    let deferredErr: unknown;
    try {
      const workspace = prop(event, "workspace") as Record<string, unknown> | undefined;
      if (workspace) deferred.onWorkspaceCreateAfter({ workspace });
    } catch (err) {
      deferredErr = err;
    }
    await handleRemoteWorkspaceCreateAfter(event, remoteHookDeps);
    if (deferredErr !== undefined) throw deferredErr;
  });
  add("workspace.archive.after", (event, ctx) => {
    bindRuntime(ctx.paseo);
    const ws = prop(event, "workspace");
    deferred.onActivityHint({
      workspaceId: str(prop(ws, "id")),
      cwd: str(prop(ws, "cwd")),
      wake: true,
      workspaceArchived: true,
    });
  });
  add("worktree.create.after", (event, ctx) => {
    bindRuntime(ctx.paseo);
    const wt = prop(event, "worktree") as { path?: string; sourceCheckout?: string; repoRoot?: string } | undefined;
    if (wt?.path && wt.sourceCheckout) {
      deferred.onWorktreeCreateAfter({ worktree: { path: wt.path, sourceCheckout: wt.sourceCheckout, repoRoot: wt.repoRoot } });
    }
  });
  add("agent.create.after", (event, ctx) => {
    bindRuntime(ctx.paseo);
    const ag = prop(event, "agent") as {
      id?: string; cwd?: string; workspaceId?: string | null; parentAgentId?: string | null; labels?: Record<string, string | null>;
    } | undefined;
    if (ag?.id) deferred.onAgentCreateAfter({ agent: { ...ag, id: ag.id } });
  });
  const bindAgentHint = (name: string, opts: { resetSettle?: boolean; wake?: boolean; archived?: boolean }) => {
    add(name, (event, ctx) => {
      bindRuntime(ctx.paseo);
      const ag = prop(event, "agent");
      deferred.onActivityHint({
        agentId: str(prop(ag, "id")),
        parentAgentId: str(prop(ag, "parentAgentId")) ?? null,
        workspaceId: str(prop(ag, "workspaceId")),
        cwd: str(prop(ag, "cwd")),
        ...opts,
      });
    });
  };
  bindAgentHint("agent.close.after", { wake: true });
  bindAgentHint("agent.archive.after", { wake: true, archived: true });
  bindAgentHint("agent.turn.before", { resetSettle: true });
  bindAgentHint("agent.turn.after", { wake: true });
  bindAgentHint("agent.permission.before", { resetSettle: true });
  bindAgentHint("agent.permission.after", { wake: true });
}

function registerV20Hooks(params: {
  readonly add: HookAdder;
  readonly waitFsMove: (ctx: PluginHookContext) => Promise<void>;
  readonly deferred: DeferredGraduateScheduler;
  readonly bindRuntime: (api: PaseoRuntimeApi) => void;
}): boolean {
  const { add, waitFsMove, deferred, bindRuntime } = params;
  try {
    add("terminal.create.before", async (event, ctx) => {
      bindRuntime(ctx.paseo);
      await deferred.ensureReady({ fromReentrantHook: true }).catch((err: unknown) => { void err; });
      await waitFsMove(ctx);
      const req = prop(event, "request") ?? event;
      deferred.onTerminalCreateBefore({ cwd: str(prop(req, "cwd")), workspaceId: str(prop(req, "workspaceId")) });
    });
    add("command.run.before", async (event, ctx) => {
      bindRuntime(ctx.paseo);
      const req = prop(event, "request") ?? event;
      const purpose = str(prop(req, "purpose"));
      if (purpose === "teardown") return;
      await deferred.ensureReady({ fromReentrantHook: true }).catch((err: unknown) => { void err; });
      await waitFsMove(ctx);
      deferred.onCommandRunBefore({ cwd: str(prop(req, "cwd")), workspaceId: str(prop(req, "workspaceId")), purpose });
    });
    return true;
  } catch (error) {
    if (!String(error).includes("Unknown lifecycle hook")) throw error;
    return false;
  }
}

function registerLifecycleHooks(params: {
  readonly server: PluginServerContext;
  readonly stowFenceLocks: AsyncLockRegistry;
  readonly fsMoveFenceLocks: AsyncLockRegistry;
  readonly deferred: DeferredGraduateScheduler;
  readonly makeRemoteHookDeps: (isRemoteSupported: () => boolean) => RemoteCreateHookDeps;
  readonly bindRuntime: (api: PaseoRuntimeApi) => void;
}): readonly (() => void)[] {
  const { server, stowFenceLocks, fsMoveFenceLocks, deferred, makeRemoteHookDeps, bindRuntime } = params;
  const removers: (() => void)[] = [];
  let supportsV20 = false;
  const remoteHookDeps = makeRemoteHookDeps(() => supportsV20);
  const waitStow = (ctx: PluginHookContext) =>
    stowFenceLocks.runExclusive([STOW_FENCE_KEY], async () => {}, { signal: ctx.signal });
  const runFsMove = <T>(ctx: PluginHookContext, fn: () => Promise<T>) =>
    fsMoveFenceLocks.runExclusive([FS_MOVE_FENCE_KEY], fn, { signal: ctx.signal });
  const waitFsMove = (ctx: PluginHookContext) => runFsMove(ctx, async () => {});
  const add: HookAdder = (name, fn) => {
    removers.push((server.addHook as (h: string, cb: (e: unknown, c: PluginHookContext) => unknown) => () => void)(name, fn));
  };

  registerBeforeHooks({ add, waitStow, waitFsMove, runFsMove, deferred, remoteHookDeps, bindRuntime, getSupportsV20: () => supportsV20 });
  registerAfterHooks({ add, deferred, remoteHookDeps, bindRuntime });
  supportsV20 = registerV20Hooks({ add, waitFsMove, deferred, bindRuntime });
  return removers;
}

export interface ContributeOptions extends HostOptions {
  home?: string;
  intervalMs?: number;
  remoteCloneTimeoutMs?: number;
  remoteLedger?: RemoteCreateLedger;
  pendingJournalDir?: string;
  deferredStatePath?: string;
  deferredPollIntervalMs?: number;
  deferredSettleMs?: number;
  admissionStallMs?: number;
  now?: () => number;
}
export type ServerContributeOptions = ContributeOptions;

interface RuntimeServicesBundle {
  readonly config: {
    readonly triesRoot: string;
    readonly codeRoot: string;
    readonly extraCodeRoots: string[];
    readonly trashRoot: string;
    readonly idleThresholdMs: number;
    readonly autoArchiveEnabled: boolean;
    readonly shiftEnterAgentProfile: string;
    readonly autoGitInit: boolean;
    readonly leaveSymlinkOnGraduate: boolean;
  };
  readonly host: PaseoDaemonHostAdapter;
  readonly catalog: CatalogService;
  readonly lifecycle: LifecycleService;
  readonly sweep: AutoStowService;
}

async function buildRuntimeServices(params: {
  readonly host: PaseoDaemonHostAdapter;
  readonly settings: ReturnType<PluginServerContext["registerSettings"]>;
  readonly fs: NodeFsGitAdapter;
  readonly locks: AsyncLockRegistry;
  readonly stowFenceLocks: AsyncLockRegistry;
  readonly fsMoveFenceLocks: AsyncLockRegistry;
  readonly deferred: DeferredGraduateScheduler;
  readonly options: ContributeOptions;
}): Promise<RuntimeServicesBundle> {
  const { host, settings, fs, locks, stowFenceLocks, fsMoveFenceLocks, deferred, options } = params;
  const state = await settings.read();
  if (state.status !== "ready") throw new Error(state.error);
  const values = state.values as {
    readonly triesRoot: string;
    readonly codeRoot: string;
    readonly extraCodeRoots: string[];
    readonly trashRoot: string;
    readonly autoArchiveIdleHours: number;
    readonly autoArchiveEnabled: boolean;
    readonly shiftEnterAgentProfile: string;
    readonly autoGitInit: boolean;
    readonly leaveSymlinkOnGraduate: boolean;
  };
  const config = {
    ...values,
    triesRoot: fs.expand(values.triesRoot),
    codeRoot: fs.expand(values.codeRoot),
    extraCodeRoots: values.extraCodeRoots.map(root => fs.expand(root)),
    trashRoot: fs.expand(values.trashRoot || "~/.paseo-try-trash"),
    idleThresholdMs: values.autoArchiveIdleHours * 3_600_000,
  };
  const deps = {
    fs,
    git: fs,
    host,
    locks,
    stowFenceLocks,
    fsMoveFenceLocks,
    fenceLocks: stowFenceLocks,
    shouldSkipProject: (projectId: string, rootPath: string) => deferred.hasActiveIntentForProject(projectId, rootPath),
    onProjectStowedUnderFence: (projectId: string) => deferred.onProjectStowedUnderFence(projectId),
    onManualMutationCommitted: (ev: Parameters<DeferredGraduateScheduler["onManualMutationCommitted"]>[0]) =>
      deferred.onManualMutationCommitted(ev),
    beforeManualMutationCommit: (p: Parameters<DeferredGraduateScheduler["beforeManualMutationCommit"]>[0]) =>
      deferred.beforeManualMutationCommit(p),
    confirmManualMutationCommit: (
      id: string,
      ev?: Parameters<DeferredGraduateScheduler["confirmManualMutationCommit"]>[1],
    ) => deferred.confirmManualMutationCommit(id, ev),
    rollbackManualMutationCommit: (id: string) => deferred.rollbackManualMutationCommit(id),
    onGraduatedAlias: (alias: Parameters<DeferredGraduateScheduler["recordGraduatedAlias"]>[0]) =>
      deferred.recordGraduatedAlias(alias),
    ...(options.now ? { now: options.now } : {}),
  };
  return {
    config,
    host,
    catalog: new CatalogService(deps, config),
    lifecycle: new LifecycleService(deps, config),
    sweep: new AutoStowService(deps, config),
  };
}

function attachWorkspaceSubscription(
  api: PaseoRuntimeApi,
  deferred: DeferredGraduateScheduler,
  registerSubCleanup: (fn: () => void) => void,
): void {
  if (typeof api.workspaces?.subscribe !== "function") return;
  registerSubCleanup(
    api.workspaces.subscribe((update: WorkspaceUpdate) => {
      if (update.kind === "upsert") deferred.onWorkspaceDirectoryUpsert(update.workspace);
    }),
  );
  void api.workspaces
    .list({ includeBackground: true, subscribe: {} })
    .then((res) => {
      registerSubCleanup(() => {
        void res.subscription?.release().catch((err: unknown) => {
          void err;
        });
      });
    })
    .catch((err: unknown) => {
      void err;
    });
}

export default function contribute(server: PluginServerContext, options: ContributeOptions = {}) {
  const settings = server.registerSettings(trySettings);
  const fs = new NodeFsGitAdapter(options.home);
  const locks = new AsyncLockRegistry();
  const stowFenceLocks = new AsyncLockRegistry();
  const fsMoveFenceLocks = new AsyncLockRegistry();
  const remoteLedger = options.remoteLedger ?? new RemoteCreateLedger();
  let runtime: PaseoRuntimeApi | undefined;
  let pluginClosed = false;
  const subCleanups: Array<() => void> = [];
  const registerSubCleanup = (fn: () => void): void => {
    if (pluginClosed) {
      try {
        fn();
      } catch (err) {
        void err;
      }
      return;
    }
    subCleanups.push(fn);
  };

  let cachedHost: { api: PaseoRuntimeApi; adapter: PaseoDaemonHostAdapter } | null = null;
  const hostFor = (api: PaseoRuntimeApi): PaseoDaemonHostAdapter => {
    if (cachedHost !== null && cachedHost.api === api) return cachedHost.adapter;
    const adapter = new PaseoDaemonHostAdapter(api, options);
    cachedHost = { api, adapter };
    return adapter;
  };

  const services = (api: PaseoRuntimeApi): Promise<RuntimeServicesBundle> =>
    buildRuntimeServices({ host: hostFor(api), settings, fs, locks, stowFenceLocks, fsMoveFenceLocks, deferred, options });

  const deferred: DeferredGraduateScheduler = new DeferredGraduateScheduler({
    fs,
    locks,
    stowFenceLocks,
    fsMoveFenceLocks,
    paseoHome: options.paseoHome,
    statePath: options.deferredStatePath,
    pollIntervalMs: options.deferredPollIntervalMs,
    settleMs: options.deferredSettleMs,
    admissionStallMs: options.admissionStallMs,
    now: options.now,
    getRuntime: async () => {
      if (!runtime) return null;
      const { config, host, lifecycle } = await services(runtime);
      return {
        fs,
        git: fs,
        host,
        lifecycle,
        triesRoot: config.triesRoot,
        codeRoot: config.codeRoot,
        extraCodeRoots: config.extraCodeRoots,
        trashRoot: config.trashRoot,
      };
    },
  });

  function bindRuntime(api: PaseoRuntimeApi) {
    const first = runtime === undefined;
    runtime = api;
    if (!first) return;
    attachWorkspaceSubscription(api, deferred, registerSubCleanup);
    void deferred.reconcileOnStartup().catch((error: unknown) => { void error; });
  }

  const scheduler = new SweeperScheduler(async () => {
    if (!runtime) return null;
    const { config, sweep } = await services(runtime);
    return config.autoArchiveEnabled ? sweep : null;
  }, options.intervalMs);

  const makeRemoteHookDeps = (isRemoteSupported: () => boolean): RemoteCreateHookDeps => ({
    fs,
    ledger: remoteLedger,
    getLifecycle: async (api: PaseoRuntimeApi) => (await services(api)).lifecycle,
    remoteCloneTimeoutMs: options.remoteCloneTimeoutMs,
    pendingJournalDir: options.pendingJournalDir ?? options.paseoHome,
    isRemoteSupported,
  });
  const hooks = registerLifecycleHooks({ server, stowFenceLocks, fsMoveFenceLocks, deferred, makeRemoteHookDeps, bindRuntime });
  registerRpcHandlers({ server, fs, deferred, scheduler, services, bindRuntime, now: options.now });
  return () => {
    pluginClosed = true;
    while (subCleanups.length > 0) {
      try {
        subCleanups.pop()!();
      } catch (err) {
        void err;
      }
    }
    scheduler.close();
    deferred.close();
    for (const remove of hooks) remove();
  };
}

function executeLifecycleIntent(
  lifecycle: LifecycleService,
  shiftEnterAgentProfile: string,
  input: Parameters<Parameters<PluginServerContext["handle"]>[1]>[0] & {
    readonly action: "open" | "create" | "cut_worktree" | "clone" | "checkout_pr";
    readonly targetPath?: string;
    readonly query?: string;
    readonly sourceRepoPath?: string;
    readonly topic?: string | null;
    readonly remoteUrl?: string;
    readonly slug?: string;
    readonly prNumber?: number;
    readonly spawnAgent?: boolean;
  },
) {
  const opts = { spawnAgent: input.spawnAgent ? { providerModel: shiftEnterAgentProfile } : undefined };
  switch (input.action) {
    case "open": return lifecycle.openExisting({ path: input.targetPath!, ...opts });
    case "create": return lifecycle.createNewTry({ query: input.query ?? "untitled", ...opts });
    case "cut_worktree": return lifecycle.cutWorktree({ sourceRepoPath: input.sourceRepoPath!, topic: input.topic, ...opts });
    case "clone":
    case "checkout_pr": {
      const remote = parseRemote(input.remoteUrl!);
      if (!remote) throw new Error("Unsupported remote");
      const prNumber = input.action === "checkout_pr" ? input.prNumber : undefined;
      const slug = input.slug ?? (prNumber ? remote.repo + "-pr-" + prNumber : [...remote.ownerSegments, remote.repo].join("-"));
      return lifecycle.cloneRepo({ remoteUrl: remote.remoteUrl, slug, prNumber, ...opts });
    }
  }
}

function registerRpcHandlers(params: {
  readonly server: PluginServerContext;
  readonly fs: NodeFsGitAdapter;
  readonly deferred: DeferredGraduateScheduler;
  readonly scheduler: SweeperScheduler;
  readonly services: (api: PaseoRuntimeApi) => Promise<{
    readonly config: { readonly triesRoot: string; readonly autoArchiveEnabled: boolean; readonly shiftEnterAgentProfile: string };
    readonly catalog: CatalogService;
    readonly lifecycle: LifecycleService;
    readonly sweep: AutoStowService;
  }>;
  readonly bindRuntime: (api: PaseoRuntimeApi) => void;
  readonly now?: () => number;
}): void {
  const { server, fs, deferred, scheduler, services, bindRuntime, now: clock } = params;
  server.handle(tryCatalogQueryRpc, rpc(async (input, ctx) => {
    bindRuntime(ctx.paseo);
    await deferred.ensureReady();
    const { config, catalog } = await services(ctx.paseo);
    const snapshot = await catalog.scan();
    const summaries = await deferred.getSummaryForPaths(snapshot.items.map(item => item.realPath));
    const items = snapshot.items.map(item => ({
      ...item,
      deferredGraduate: summaries.get(item.realPath) ?? null,
    }));
    const now = clock ? clock() : Date.now();
    const intent = parseOmniIntent(input.query ?? "");
    const query = intent.kind === "search_or_create" ? intent.query : intent.kind === "cut_worktree" ? intent.repoQuery : "";
    const tries = items.filter(item => item.tier === "try");
    return tryCatalogQueryRpc.output.parse({
      intent,
      entries: rankCatalog(items, query, { ...input, nowMs: now }),
      synthesizedAction: await preview({ intent, items, fs, root: config.triesRoot, now }),
      quarantinedCount: snapshot.quarantined.length,
      rootErrors: snapshot.rootErrors,
      observationComplete: snapshot.observationComplete,
      idleCandidateCount: config.autoArchiveEnabled ? scheduler.idleCandidateCount : 0,
      stats: {
        totalTries: tries.length,
        totalCode: items.length - tries.length,
        activeTryWorkspaces: new Set(tries.flatMap(item => item.workspaces.map(w => w.workspaceId))).size,
      },
    });
  }));
  server.handle(tryExecuteIntentRpc, rpc(async (input, ctx) => {
    bindRuntime(ctx.paseo);
    await deferred.ensureReady().catch((err: unknown) => { void err; });
    const { config, lifecycle } = await services(ctx.paseo);
    try {
      return await executeLifecycleIntent(lifecycle, config.shiftEnterAgentProfile, input);
    } finally {
      if (!deferred.mapsRestored) void deferred.ensureReady().catch((err: unknown) => { void err; });
    }
  }));
  server.handle(tryGraduateRpc, rpc(async (input, ctx) => {
    bindRuntime(ctx.paseo);
    await deferred.ensureReady().catch((err: unknown) => { void err; });
    return (await services(ctx.paseo)).lifecycle.graduate(input);
  }));
  server.handle(tryScheduleGraduateRpc, rpc(async (input, ctx) => {
    bindRuntime(ctx.paseo);
    const summary = await deferred.schedule(input);
    await scheduler.refresh();
    return tryScheduleGraduateRpc.output.parse(summary);
  }));
  server.handle(tryCancelGraduateRpc, rpc(async (input, ctx) => {
    bindRuntime(ctx.paseo);
    const result = await deferred.cancel(input);
    await scheduler.refresh();
    return tryCancelGraduateRpc.output.parse(result);
  }));
  server.handle(tryRenameRpc, rpc(async (input, ctx) => {
    bindRuntime(ctx.paseo);
    await deferred.ensureReady().catch((err: unknown) => { void err; });
    return (await services(ctx.paseo)).lifecycle.renameEntry(input);
  }));
  server.handle(tryCleanupRpc, rpc(async (input, ctx) => {
    bindRuntime(ctx.paseo);
    await deferred.ensureReady().catch((err: unknown) => { void err; });
    const { lifecycle } = await services(ctx.paseo);
    const result = await lifecycle.cleanupEntries(input);
    if (input.mode === "stow") await scheduler.refresh();
    return tryCleanupRpc.output.parse(result);
  }));
  server.handle(trySweepNowRpc, rpc(async ({ dryRun = true, projectIds }, ctx) => {
    bindRuntime(ctx.paseo);
    await deferred.ensureReady().catch((err: unknown) => { void err; });
    const { sweep } = await services(ctx.paseo);
    const report = await sweep.computeCandidates();
    const selected = projectIds && new Set(projectIds);
    const candidates = report.candidates.filter(plan => !selected || selected.has(plan.projectId));
    const decisions = report.decisions.filter(d => !selected || selected.has(d.projectId));
    const execution = dryRun === false && report.observationComplete
      ? await sweep.stowProjects(projectIds ?? candidates.map(p => p.projectId))
      : null;
    if (execution) await scheduler.refresh();
    return trySweepNowRpc.output.parse({ dryRun, observationComplete: report.observationComplete, candidates, decisions, execution });
  }));
}
