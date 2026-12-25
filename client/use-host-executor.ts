import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TextInput as NativeInput } from "react-native";
import { MultiHostLauncherMachine } from "../shared/try-core/index.ts";
import { borrowRemoteClient, executeRemoteIntent, type DeviceHost } from "./remote-host.ts";
import type { Catalog, CatalogReply, Intent, useTryRpc } from "./use-try-rpc.ts";

export interface InputKeyEvent {
  key: string;
  code?: string;
  isComposing?: boolean;
  repeat?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
}

/**
 * Listens on the native browser keydown event in capture phase on web so plugin
 * shortcuts run before React Native normalizes them, without leaking outside the input.
 */
export function useWebInputKeydown(
  platform: string,
  inputRef: { current: NativeInput | null },
  keyPress: (e: InputKeyEvent, prevent: () => void) => void,
) {
  const keyPressRef = useRef(keyPress);
  const listenRef = useRef((event: Event) =>
    keyPressRef.current(event as unknown as InputKeyEvent, () => {
      event.preventDefault();
      event.stopPropagation();
    }),
  );
  const webNode = useRef<EventTarget | null>(null);
  useLayoutEffect(() => {
    keyPressRef.current = keyPress;
    const node = inputRef.current as (NativeInput & Partial<EventTarget>) | null;
    if (platform !== "web" || !node?.addEventListener || !node.removeEventListener) return;
    const target = node as NativeInput & EventTarget;
    const listen = listenRef.current;
    webNode.current = target;
    target.addEventListener("keydown", listen, true);
    return () => {
      target.removeEventListener("keydown", listen, true);
      webNode.current = null;
    };
  });
  return webNode;
}

export interface HostLaunchParams {
  readonly localHostId: string;
  readonly destHost: DeviceHost;
  readonly intent: Intent;
  readonly spawnAgent?: boolean;
  readonly agentProfile: string;
  readonly worktreeProjectId: string | null;
  readonly launcher?: MultiHostLauncherMachine;
  readonly executeLocal: ReturnType<typeof useTryRpc>["executeIntent"];
  readonly isCurrent: () => boolean;
  readonly onUnsupported: (serverId: string) => void;
}

export interface PendingConfirmationInfo {
  readonly hostId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly nonce?: string;
}

export type HostLaunchOutcome =
  | { readonly cancelled: true; readonly pendingConfirmation?: PendingConfirmationInfo }
  | {
      readonly cancelled: false;
      readonly hostId: string;
      readonly workspaceId: string;
      readonly agentId: string | null;
      readonly cwd?: string;
      readonly warning: string | null;
      readonly nonce?: string;
    };

/** Shared local-RPC vs remote-SDK intent execution with strict generation/ack guards. */
export async function executeHostLaunch(params: HostLaunchParams): Promise<HostLaunchOutcome> {
  if (!params.isCurrent()) return { cancelled: true };
  if (params.destHost.isLocal) {
    const payload = params.spawnAgent === undefined ? params.intent : { ...params.intent, spawnAgent: params.spawnAgent };
    const res = await params.executeLocal(payload);
    if (!params.isCurrent()) return { cancelled: true };
    return {
      cancelled: false,
      hostId: params.localHostId,
      workspaceId: res.workspaceId,
      agentId: res.agentId,
      cwd: res.cwd,
      warning: res.warning,
    };
  }
  if (params.destHost.status !== "online") {
    throw new Error("ERR_REMOTE_HOST_OFFLINE");
  }
  const api = borrowRemoteClient(params.destHost.serverId);
  const res = await executeRemoteIntent({
    api,
    targetServerId: params.destHost.serverId,
    intent: params.intent,
    spawnAgent: params.spawnAgent === true,
    agentProfile: params.agentProfile,
    sourceProjectId: params.intent.action === "cut_worktree" ? params.worktreeProjectId : null,
    launcher: params.launcher,
    isCurrent: params.isCurrent,
    onUnsupported: params.onUnsupported,
  });
  if (res.cancelled) {
    return res.pendingConfirmation ? { cancelled: true, pendingConfirmation: res.pendingConfirmation } : { cancelled: true };
  }
  if (!params.isCurrent()) {
    if (res.nonce) {
      params.launcher?.markStale(res.nonce, { workspaceId: res.workspaceId, cwd: res.cwd });
      return {
        cancelled: true,
        pendingConfirmation: { hostId: res.hostId, workspaceId: res.workspaceId, cwd: res.cwd, nonce: res.nonce },
      };
    }
    return { cancelled: true };
  }
  return {
    cancelled: false,
    hostId: res.hostId,
    workspaceId: res.workspaceId,
    agentId: res.agentId,
    cwd: res.cwd,
    warning: res.warning,
    nonce: res.nonce,
  };
}

export interface PendingSubmitSpec {
  readonly pending: {
    readonly requestId: number;
    readonly hostId: string;
    readonly epoch: number;
    readonly contextGen: number;
    readonly spawnAgent: boolean;
  } | null;
  readonly catalog: CatalogReply;
  readonly targetHostId: string | null;
  readonly targetReady: boolean;
  readonly contextGen: number;
  readonly epoch: number;
  readonly blocked: boolean;
  readonly supersededEpochs: ReadonlySet<number>;
  readonly clearPending: (pending: NonNullable<PendingSubmitSpec["pending"]>) => void;
  readonly resolveIntent: (data: Catalog) => Intent | null;
  readonly onExecute: (intent: Intent, spawnAgent: boolean) => void;
}

/** Consumes a submit queued while results were loading at most once, strictly matching readiness, host, requestId, contextGen, and epoch. */
export function usePendingSubmitEffect(spec: PendingSubmitSpec): void {
  const consumedRef = useRef("");
  useEffect(() => {
    const pending = spec.pending;
    if (!pending) return;
    const stale =
      !spec.targetReady
      || !spec.targetHostId
      || spec.supersededEpochs.has(pending.epoch)
      || pending.hostId !== spec.targetHostId
      || pending.requestId !== spec.catalog.requestId
      || pending.epoch !== spec.epoch
      || pending.contextGen !== spec.contextGen;
    if (stale) {
      spec.clearPending(pending);
      return;
    }
    const consumeKey = `${pending.hostId}:${pending.requestId}:${pending.contextGen}`;
    if (spec.catalog.status === "loading" || consumedRef.current === consumeKey) return;
    consumedRef.current = consumeKey;
    spec.clearPending(pending);
    if (spec.catalog.status !== "ready" || spec.blocked) return;
    const intent = spec.resolveIntent(spec.catalog.data);
    if (intent) spec.onExecute(intent, pending.spawnAgent);
  });
}

export interface HostLauncherParams {
  readonly localHostId: string;
  readonly targetHostId: string | null;
  readonly targetReady: boolean;
  readonly screenContextKey?: string | number;
  readonly hosts: readonly DeviceHost[];
  readonly agentProfile: string;
  readonly worktreeProjectId: string | null;
  readonly executeLocal: ReturnType<typeof useTryRpc>["executeIntent"];
  readonly submit: (fn: (mounted: () => boolean) => Promise<void>) => Promise<void>;
  readonly onWarning: (message: string) => void;
  readonly onPendingConfirmation?: (info: PendingConfirmationInfo) => void;
  readonly onComplete: (outcome: Extract<HostLaunchOutcome, { readonly cancelled: false }>) => void;
}

function settleHostLaunchOutcome(args: {
  readonly outcome: HostLaunchOutcome;
  readonly launcher: MultiHostLauncherMachine;
  readonly isCurrent: () => boolean;
  readonly mounted: () => boolean;
  readonly params: HostLauncherParams;
}): void {
  const { outcome, launcher, isCurrent, mounted, params } = args;
  if (outcome.cancelled) {
    if (outcome.pendingConfirmation && mounted()) params.onPendingConfirmation?.(outcome.pendingConfirmation);
    return;
  }
  const notifyPending = () => {
    if (!outcome.nonce || !mounted()) return;
    params.onPendingConfirmation?.({
      hostId: outcome.hostId,
      workspaceId: outcome.workspaceId,
      cwd: outcome.cwd ?? "",
      nonce: outcome.nonce,
    });
  };
  if (!isCurrent()) {
    if (outcome.nonce) {
      launcher.markStale(outcome.nonce, { workspaceId: outcome.workspaceId, cwd: outcome.cwd ?? "" });
      notifyPending();
    }
    return;
  }
  if (outcome.nonce && !launcher.commitVerified(outcome.nonce, { navigated: true, agentSpawned: Boolean(outcome.agentId) })) {
    notifyPending();
    return;
  }
  if (!isCurrent()) return;
  if (outcome.warning) params.onWarning(outcome.warning);
  if (!isCurrent()) return;
  params.onComplete(outcome);
}

/**
 * Shared production controller owning the MultiHostLauncherMachine for both Main Screen and Quick Popover.
 * Separates screen context (active host, readiness, monotonic generation) from execution host ID so
 * cross-device requests (e.g. screen A launching on device B) honor every generation, /try, unmount,
 * and disconnect/reconnect guard without bypass.
 */
export function useHostLauncher(params: HostLauncherParams) {
  const [unsupportedHosts, setUnsupportedHosts] = useState<readonly string[]>([]);
  const launcherRef = useRef<MultiHostLauncherMachine | null>(null);
  const contextInput = {
    activeHostId: params.targetHostId,
    ready: params.targetReady,
    hosts: params.hosts,
    contextSeq: params.screenContextKey,
  };
  if (!launcherRef.current) {
    launcherRef.current = new MultiHostLauncherMachine(params.targetHostId, {
      ready: params.targetReady,
      hosts: params.hosts,
      contextSeq: params.screenContextKey,
    });
  }
  const preview = launcherRef.current.peekContext(contextInput);
  useLayoutEffect(() => {
    launcherRef.current?.syncContext(contextInput);
  });
  useLayoutEffect(() => () => {
    launcherRef.current?.invalidate();
  }, []);

  const isLiveContext = () => {
    const launcher = launcherRef.current!;
    return (
      preview.ready
      && preview.activeHostId !== null
      && launcher.state.ready
      && launcher.state.generation === preview.generation
      && launcher.state.activeHostId === preview.activeHostId
    );
  };

  const executeOnHost = (destHost: DeviceHost, intent: Intent, spawnAgent?: boolean) => {
    const launcher = launcherRef.current!;
    if (!isLiveContext() || !preview.activeHostId) return;
    if (!destHost.isLocal && destHost.status !== "online") return;
    const check = {
      generation: preview.generation,
      contextHostId: preview.activeHostId,
      executionHostId: destHost.serverId,
      executionConnEpoch: preview.connEpochs.get(destHost.serverId) ?? 0,
      contextConnEpoch: preview.connEpochs.get(preview.activeHostId) ?? 0,
    };
    if (!launcher.isCurrentExecution(check)) return;

    return params.submit(async mounted => {
      const isCurrent = () => mounted() && launcher.isCurrentExecution(check);
      if (!isCurrent()) return;
      const outcome = await executeHostLaunch({
        localHostId: params.localHostId, destHost, intent, spawnAgent, agentProfile: params.agentProfile,
        worktreeProjectId: intent.action === "cut_worktree" ? params.worktreeProjectId : null,
        launcher, executeLocal: params.executeLocal, isCurrent,
        onUnsupported: serverId => {
          if (mounted()) setUnsupportedHosts(prev => prev.includes(serverId) ? prev : [...prev, serverId]);
        },
      });
      settleHostLaunchOutcome({ outcome, launcher, isCurrent, mounted, params });
    });
  };

  const openOtherHost = (hostId: string, targetPath: string, spawnAgent: boolean) => {
    if (!isLiveContext()) return undefined;
    const dest = params.hosts.find(h => h.serverId === hostId);
    if (!dest || (!dest.isLocal && dest.status !== "online")) return undefined;
    return executeOnHost(dest, { action: "open", targetPath }, spawnAgent);
  };

  return { unsupportedHosts, contextGen: preview.generation, isLiveContext, executeOnHost, openOtherHost };
}

export interface PinDefaultHostParams<TValues extends { readonly defaultTargetHostId: string }> {
  readonly localHostId: string;
  readonly settings:
    | { readonly status: "ready"; readonly values: TValues; readonly revision: string; save(next: TValues, revision: string): Promise<boolean> }
    | { readonly status: string };
  readonly canAct: () => boolean;
  readonly submit: (fn: (mounted: () => boolean) => Promise<void>) => Promise<void>;
  readonly onSaved: () => void;
}

/** Saves the pinned default target host (`""` means local) via the shared settings store. */
export function usePinDefaultHost<TValues extends { readonly defaultTargetHostId: string }>(
  params: PinDefaultHostParams<TValues>,
) {
  return (serverId: string) => {
    if (!params.canAct() || params.settings.status !== "ready" || !("save" in params.settings)) return;
    const ready = params.settings;
    const nextValue = serverId === params.localHostId ? "" : serverId;
    void params.submit(async mounted => {
      const ok = await ready.save({ ...ready.values, defaultTargetHostId: nextValue }, ready.revision);
      if (ok && mounted()) params.onSaved();
    });
  };
}

export interface ActionContextSnapshot {
  readonly epoch: number;
  readonly requestId: number;
  readonly status: CatalogReply["status"];
  readonly hostId: string | null;
  readonly targetReady: boolean;
  readonly contextGen: number;
}

function sameActionContext(a: ActionContextSnapshot, b: ActionContextSnapshot): boolean {
  return (
    a.epoch === b.epoch
    && a.requestId === b.requestId
    && a.status === b.status
    && a.hostId === b.hostId
    && a.targetReady === b.targetReady
    && a.contextGen === b.contextGen
  );
}

/** Tracks the committed action snapshot and superseded epochs for live-callback validation. */
export function useLiveActionContext(
  expected: ActionContextSnapshot,
  isOwnerLive: () => boolean,
  isContextLive: () => boolean,
) {
  const committedRef = useRef(expected);
  const supersededEpochsRef = useRef(new Set<number>());
  useLayoutEffect(() => {
    committedRef.current = expected;
  });
  const isLive = () =>
    isOwnerLive()
    && expected.targetReady
    && isContextLive()
    && !supersededEpochsRef.current.has(expected.epoch)
    && sameActionContext(expected, committedRef.current);
  const supersede = () => {
    supersededEpochsRef.current.add(expected.epoch);
  };
  return { isLive, supersede, supersededEpochs: supersededEpochsRef.current };
}

export function useJumpParamEffect(
  params: Record<string, string>,
  fallbackHostId: string,
  onJump: (serverId: string, workspaceId: string, agentId?: string | null) => void,
): void {
  const handledKeyRef = useRef("");
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  useEffect(() => {
    if (!params.jumpWorkspaceId) {
      handledKeyRef.current = "";
      return;
    }
    const jumpHostId = params.jumpHostId || fallbackHostId;
    const key = JSON.stringify([jumpHostId, params.jumpWorkspaceId, params.jumpAgentId, params.jumpNonce]);
    if (key === handledKeyRef.current) return;
    handledKeyRef.current = key;
    onJumpRef.current(jumpHostId, params.jumpWorkspaceId, params.jumpAgentId);
  }, [params.jumpHostId, params.jumpWorkspaceId, params.jumpAgentId, params.jumpNonce, fallbackHostId]);
}
