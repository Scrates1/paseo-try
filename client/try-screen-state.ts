import type { Catalog, Intent, Item, Tier } from "./use-try-rpc.ts";
import type { DeviceHost } from "./remote-host.ts";

/** A submit accepted while the catalog was loading, bound to the request, host, edit epoch, and screen context generation. */
export interface Pending {
  readonly requestId: number;
  readonly hostId: string;
  readonly epoch: number;
  readonly contextGen: number;
  readonly spawnAgent: boolean;
}

export interface ScreenState {
  readonly query: string;
  readonly tier: Tier;
  readonly targetHostId: string | null;
  readonly localReturnSeq: number;
  readonly revision: number;
  readonly cmdSeq: number;
  readonly cursor: number;
  readonly graduate: string;
  readonly gradId: number;
  readonly overlayId: number;
  readonly clean: Item[];
  readonly renaming: Item | null;
  readonly name: string;
  readonly agentMode: boolean;
  readonly epoch: number;
  readonly pending: Pending | null;
  readonly appliedQ: string;
  readonly appliedG: string;
  readonly appliedH: string;
}

export interface HostCommandTokens {
  readonly qToken: string;
  readonly qVal: string;
  readonly gToken: string;
  readonly gVal: string;
  readonly hToken: string;
  readonly hVal: string;
  readonly localHostId?: string;
  readonly hostGradId: number;
  readonly hostOverlayId: number;
}

/**
 * Applies host commands (`q`/`queryNonce`, `graduatePath`/`commandNonce`, `hostId`) exactly once per token.
 * Pure, so it can derive the next state during render and replay as a functional update in commit.
 */
export function applyHostTokens(state: ScreenState, tokens: HostCommandTokens): ScreenState {
  if (tokens.qToken === state.appliedQ && tokens.gToken === state.appliedG && tokens.hToken === state.appliedH) {
    return state;
  }
  let next = state;
  if (tokens.qToken !== next.appliedQ) {
    next = tokens.qToken !== ""
      ? {
          ...next,
          query: tokens.qVal,
          cursor: 0,
          revision: next.revision + 1,
          cmdSeq: next.cmdSeq + 1,
          epoch: next.epoch + 1,
          pending: null,
          appliedQ: tokens.qToken,
        }
      : { ...next, appliedQ: "" };
  }
  if (tokens.hToken !== next.appliedH) {
    const resolvedHost = tokens.hVal || tokens.localHostId || null;
    next = tokens.hToken !== ""
      ? {
          ...next,
          targetHostId: resolvedHost,
          localReturnSeq: resolvedHost && resolvedHost === tokens.localHostId ? next.localReturnSeq + 1 : next.localReturnSeq,
          cursor: 0,
          cmdSeq: next.cmdSeq + 1,
          epoch: next.epoch + 1,
          pending: null,
          clean: [],
          renaming: null,
          appliedH: tokens.hToken,
        }
      : { ...next, appliedH: "" };
  }
  if (tokens.gToken !== next.appliedG) {
    next = tokens.gToken !== ""
      ? {
          ...next,
          graduate: tokens.gVal,
          gradId: tokens.hostGradId,
          cmdSeq: next.cmdSeq + 1,
          epoch: next.epoch + 1,
          pending: null,
          appliedG: tokens.gToken,
          ...(tokens.gVal ? { clean: [], renaming: null, overlayId: tokens.hostOverlayId } : {}),
        }
      : { ...next, appliedG: "" };
  }
  return next;
}

export const sameEntry = (a: Item, b: Item) => a.id === b.id || a.entryPath === b.entryPath;

export function reconcileSelection(marked: Item[], data: Catalog, complete: boolean) {
  if (!marked.length) return marked;
  const next = new Map<string, Item>();
  for (const previous of marked) {
    const live = data.entries.find(({ item }) => sameEntry(item, previous))?.item;
    if (live) next.set(live.id, live);
    else if (!complete && !next.has(previous.id)) next.set(previous.id, previous);
  }
  const items = [...next.values()];
  return items.length === marked.length && items.every((item, i) => item === marked[i]) ? marked : items;
}

/**
 * The row Enter / Go acts on: the target host's cursor entry, else its synthesized action.
 * On remote hosts (registered-only scope), never auto-creates on Enter when observation is
 * incomplete/errored or when an empty plain search has no registered matches.
 */
export function selectionIntent(data: Catalog, cursor: number, isLocalTarget = true): Intent | null {
  const entries = data.entries;
  const action = data.synthesizedAction;
  const current = entries[Math.min(entries.length - (action ? 0 : 1), cursor)]?.item;
  if (current) return { action: "open", targetPath: current.realPath };
  if (!action) return null;
  if (!isLocalTarget) {
    if (!data.observationComplete || data.rootErrors.length > 0) return null;
    if (action.action === "create" && entries.length === 0) return null;
  }
  return action;
}

export type TargetReadinessStatus =
  | "ready"
  | "settings_loading"
  | "settings_error"
  | "settings_invalid"
  | "host_unknown"
  | "host_offline";

export interface TargetSettingsInput {
  readonly status: "loading" | "ready" | "error" | "invalid";
  readonly values?: { readonly defaultTargetHostId: string };
  readonly error?: string;
}

export interface TargetResolution {
  readonly status: TargetReadinessStatus;
  readonly ready: boolean;
  readonly targetHost: DeviceHost | null;
  readonly effectiveDefaultHostId: string | null;
  readonly reasonDetail: string | null;
}

/**
 * Single authoritative target-host readiness resolver for both Main Screen and Quick Popover.
 * Never implicitly falls back to local when settings are loading/invalid/errored or a target is unknown/offline.
 */
export function resolveTargetSelection(
  hosts: readonly DeviceHost[],
  localHostId: string,
  temporaryHostId: string | null,
  settings: TargetSettingsInput,
): TargetResolution {
  const effectiveDefaultHostId = settings.status === "ready" && settings.values
    ? (settings.values.defaultTargetHostId.trim() || localHostId)
    : null;

  const desiredId = temporaryHostId ?? effectiveDefaultHostId;
  if (desiredId === null) {
    if (settings.status === "loading") {
      return { status: "settings_loading", ready: false, targetHost: null, effectiveDefaultHostId: null, reasonDetail: null };
    }
    const status: TargetReadinessStatus = settings.status === "error" ? "settings_error" : "settings_invalid";
    return { status, ready: false, targetHost: null, effectiveDefaultHostId: null, reasonDetail: settings.error ?? null };
  }

  const matched = hosts.find(h => h.serverId === desiredId);
  if (!matched) {
    if (desiredId === localHostId && hosts[0]) {
      return { status: "ready", ready: true, targetHost: hosts[0], effectiveDefaultHostId, reasonDetail: null };
    }
    return {
      status: "host_unknown",
      ready: false,
      targetHost: { serverId: desiredId, label: desiredId, status: "offline", isLocal: false },
      effectiveDefaultHostId,
      reasonDetail: null,
    };
  }
  if (!matched.isLocal && matched.status !== "online") {
    return { status: "host_offline", ready: false, targetHost: matched, effectiveDefaultHostId, reasonDetail: null };
  }
  return { status: "ready", ready: true, targetHost: matched, effectiveDefaultHostId, reasonDetail: null };
}

export function extractHostTokens(params: Record<string, string>) {
  const hasQ = params.q !== undefined || params.queryNonce !== undefined;
  const qVal = params.q ?? "";
  const qToken = hasQ ? JSON.stringify([qVal, params.queryNonce ?? ""]) : "";
  const hasG = params.graduatePath !== undefined || params.commandNonce !== undefined;
  const gVal = params.graduatePath ?? "";
  const gToken = hasG ? JSON.stringify([gVal, params.commandNonce ?? ""]) : "";
  const hasH = params.hostId !== undefined;
  const hVal = params.hostId ?? "";
  const hToken = hasH ? JSON.stringify([hVal, params.queryNonce ?? "", params.commandNonce ?? ""]) : "";
  return { qVal, qToken, gVal, gToken, hVal, hToken };
}

export function createInitialScreenState(tokens: ReturnType<typeof extractHostTokens>, localHostId?: string): ScreenState {
  return {
    query: tokens.qVal,
    tier: "all",
    targetHostId: tokens.hToken !== "" ? (tokens.hVal || localHostId || null) : null,
    localReturnSeq: 0,
    revision: 0,
    cmdSeq: 0,
    cursor: 0,
    graduate: tokens.gVal,
    gradId: tokens.gVal ? 1 : 0,
    overlayId: 0,
    clean: [],
    renaming: null,
    name: "",
    agentMode: false,
    epoch: 0,
    pending: null,
    appliedQ: tokens.qToken,
    appliedG: tokens.gToken,
    appliedH: tokens.hToken,
  };
}

export interface TryKeyDispatch {
  readonly event: {
    readonly key: string;
    readonly code?: string;
    readonly isComposing?: boolean;
    readonly repeat?: boolean;
    readonly altKey?: boolean;
    readonly shiftKey?: boolean;
    readonly metaKey?: boolean;
    readonly ctrlKey?: boolean;
  };
  readonly platform: string;
  readonly isLocalTarget: boolean;
  readonly agentMode: boolean;
  readonly index: number;
  readonly current: Item | undefined;
  readonly selection: readonly Item[];
  readonly query: string;
  readonly prevent: () => void;
  readonly onCreate: (query: string) => void;
  readonly onGraduate: (entryPath: string) => void;
  readonly onRename: (item: Item) => void;
  readonly onCleanup: (items: Item[]) => void;
  readonly onCancelPending: () => void;
  readonly onMove: (nextIndex: number) => void;
  readonly onEscape: () => void;
  readonly onEnter: (spawnAgent: boolean) => void;
}

function dispatchAltTryKey(d: TryKeyDispatch, key: string): void {
  if (key === "n") {
    d.prevent();
    d.onCreate(d.query);
    return;
  }
  if (key === "g") {
    d.prevent();
    if (d.isLocalTarget && d.current?.tier === "try" && !d.current.isSymlink) d.onGraduate(d.current.entryPath);
    else d.onCancelPending();
    return;
  }
  if (key === "r") {
    d.prevent();
    if (d.isLocalTarget && d.current && !d.current.isSymlink) d.onRename(d.current);
    else d.onCancelPending();
    return;
  }
  if (key !== "d") return;
  d.prevent();
  const targets = d.selection.length > 0 ? [...d.selection] : d.current ? [d.current] : [];
  if (d.isLocalTarget && targets.length > 0) d.onCleanup(targets);
  else d.onCancelPending();
}

/** Dispatches TryScreen keyboard shortcuts while disabling local-only management keys on remote hosts. */
export function dispatchTryKey(d: TryKeyDispatch): void {
  const e = d.event;
  if (e.isComposing || e.repeat || e.ctrlKey || e.metaKey) return;
  if (e.altKey) {
    const key = (e.code?.match(/^Key([A-Z])$/)?.[1] ?? e.key).toLowerCase();
    dispatchAltTryKey(d, key);
    return;
  }
  if (e.key === "ArrowDown") { d.prevent(); d.onMove(d.index + 1); return; }
  if (e.key === "ArrowUp") { d.prevent(); d.onMove(d.index - 1); return; }
  if (e.key === "Escape") { d.prevent(); d.onEscape(); return; }
  if (e.key === "Enter" && d.platform === "web") {
    d.prevent();
    d.onEnter(Boolean(e.shiftKey) || d.agentMode);
  }
}
