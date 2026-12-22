import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  borrowRemoteClient,
  buildRemoteCatalogView,
  fetchRemoteHostSnapshot,
  type DeviceHost,
  type RemoteHostSnapshot,
} from "./remote-host.ts";
import { useCatalog, type Catalog, type CatalogReply, type Tier } from "./use-try-rpc.ts";

export interface OtherHostGroup {
  readonly host: DeviceHost;
  readonly status: "loading" | "ready" | "error";
  readonly entries: Catalog["entries"];
  readonly error?: unknown;
}

export interface MultiHostCatalogInput {
  readonly hosts: readonly DeviceHost[];
  readonly targetHost: DeviceHost | null;
  readonly targetReady?: boolean;
  readonly query: string;
  readonly tier: Tier;
  readonly limit: number;
  readonly revision: number;
  readonly localRevisionOffset?: number;
  readonly includeOtherHosts?: boolean;
}

export interface MultiHostCatalogState {
  readonly targetCatalog: CatalogReply;
  readonly scope: "full_disk" | "registered_only" | "unready";
  readonly worktreeProjectId: string | null;
  readonly otherGroups: readonly OtherHostGroup[];
}

interface SnapshotCacheEntry {
  readonly cacheKey: string;
  readonly status: "ready" | "error";
  readonly snapshot?: RemoteHostSnapshot;
  readonly error?: unknown;
}

interface OtherGroupBuildParams {
  readonly host: DeviceHost;
  readonly localCatalog: CatalogReply;
  readonly cache: Readonly<Record<string, SnapshotCacheEntry>>;
  readonly expectedKey: string;
  readonly query: string;
  readonly tier: Tier;
  readonly cap: number;
}

function buildOtherHostGroup(p: OtherGroupBuildParams): OtherHostGroup {
  if (p.host.isLocal) {
    if (p.localCatalog.status === "loading") return { host: p.host, status: "loading", entries: [] };
    if (p.localCatalog.status === "error") return { host: p.host, status: "error", entries: [], error: p.localCatalog.error };
    return { host: p.host, status: "ready", entries: p.localCatalog.data.entries.slice(0, p.cap) };
  }
  const cached = p.cache[p.host.serverId];
  if (!cached || cached.cacheKey !== p.expectedKey) {
    return { host: p.host, status: "loading", entries: [] };
  }
  if (cached.status === "error" || !cached.snapshot) {
    return { host: p.host, status: "error", entries: [], error: cached.error };
  }
  const built = buildRemoteCatalogView(cached.snapshot, p.query, p.tier, p.cap);
  return { host: p.host, status: "ready", entries: built.catalog.entries };
}

function resolveRemoteTargetCatalog(params: {
  readonly targetHost: DeviceHost;
  readonly remoteRequestId: number;
  readonly cached: SnapshotCacheEntry | undefined;
  readonly expectedKey: string;
  readonly query: string;
  readonly tier: Tier;
  readonly limit: number;
}): { readonly targetCatalog: CatalogReply; readonly worktreeProjectId: string | null } {
  if (params.targetHost.status !== "online") {
    return { targetCatalog: { status: "error", requestId: params.remoteRequestId, error: "ERR_REMOTE_HOST_OFFLINE" }, worktreeProjectId: null };
  }
  if (!params.cached || params.cached.cacheKey !== params.expectedKey) {
    return { targetCatalog: { status: "loading", requestId: params.remoteRequestId }, worktreeProjectId: null };
  }
  if (params.cached.status === "error" || !params.cached.snapshot) {
    return { targetCatalog: { status: "error", requestId: params.remoteRequestId, error: params.cached.error ?? "ERR_UNKNOWN" }, worktreeProjectId: null };
  }
  const built = buildRemoteCatalogView(params.cached.snapshot, params.query, params.tier, params.limit);
  return { targetCatalog: { status: "ready", requestId: params.remoteRequestId, data: built.catalog }, worktreeProjectId: built.worktreeProjectId };
}

interface HostTransitionResult {
  readonly nextOnline: Map<string, boolean>;
  readonly nextGen: Map<string, number>;
  readonly disconnectedIds: readonly string[];
}

function computeCatalogHostTransitions(
  prevOnline: ReadonlyMap<string, boolean>,
  prevGen: ReadonlyMap<string, number>,
  hosts: readonly DeviceHost[],
): HostTransitionResult {
  const nextOnline = new Map(prevOnline);
  const nextGen = new Map(prevGen);
  const disconnectedIds: string[] = [];
  const seen = new Set<string>();
  for (const host of hosts) {
    if (host.isLocal) continue;
    seen.add(host.serverId);
    const isOnline = host.status === "online";
    const wasOnline = prevOnline.get(host.serverId);
    if (wasOnline !== undefined && wasOnline !== isOnline) {
      nextGen.set(host.serverId, (nextGen.get(host.serverId) ?? 0) + 1);
      if (!isOnline) disconnectedIds.push(host.serverId);
    }
    nextOnline.set(host.serverId, isOnline);
  }
  for (const [knownId, wasOnline] of prevOnline) {
    if (seen.has(knownId) || !wasOnline) continue;
    nextGen.set(knownId, (nextGen.get(knownId) ?? 0) + 1);
    nextOnline.set(knownId, false);
    disconnectedIds.push(knownId);
  }
  return { nextOnline, nextGen, disconnectedIds };
}

function pruneCacheHosts(
  cache: Readonly<Record<string, SnapshotCacheEntry>>,
  ids: readonly string[],
): Readonly<Record<string, SnapshotCacheEntry>> {
  let changed = false;
  const copy: Record<string, SnapshotCacheEntry> = { ...cache };
  for (const id of ids) {
    if (id in copy) {
      delete copy[id];
      changed = true;
    }
  }
  return changed ? copy : cache;
}

/**
 * Coordinates local RPC catalog and cached remote SDK snapshots.
 *
 * Per-host fetches use independent tokens + `mountedRef` (never a shared effect `live` flag tied
 * to `cache`), so fast host A settling never cancels slow host B, and a host disconnecting,
 * disappearing from the host list, or reconnecting invalidates cache & in-flight fetches immediately
 * and forces a fresh fetch when it returns online. When the target host is remote, the local host
 * remains enabled and appears in `otherGroups` for explicit-only open.
 */
function useRemoteSnapshotCache(params: {
  readonly hosts: readonly DeviceHost[];
  readonly targetHost: DeviceHost | null;
  readonly targetReady: boolean;
  readonly otherOnlineHosts: readonly DeviceHost[];
  readonly revision: number;
}) {
  const { hosts, targetHost, targetReady, otherOnlineHosts, revision } = params;
  const prevOnlineRef = useRef(new Map<string, boolean>());
  const reconnectGenRef = useRef(new Map<string, number>());
  const hostTransitions = computeCatalogHostTransitions(prevOnlineRef.current, reconnectGenRef.current, hosts);
  const targetReconnectGen = targetHost && !targetHost.isLocal
    ? (hostTransitions.nextGen.get(targetHost.serverId) ?? 0)
    : 0;

  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const [cache, setCache] = useState<Readonly<Record<string, SnapshotCacheEntry>>>({});
  const cacheRef = useRef(cache);
  cacheRef.current = cache;

  const tokenSeqRef = useRef(0);
  const activeTokenRef = useRef(new Map<string, number>());
  const inFlightRef = useRef(new Map<string, { readonly cacheKey: string; readonly token: number }>());

  useLayoutEffect(() => {
    prevOnlineRef.current = hostTransitions.nextOnline;
    reconnectGenRef.current = hostTransitions.nextGen;
    if (hostTransitions.disconnectedIds.length === 0) return;
    for (const id of hostTransitions.disconnectedIds) {
      activeTokenRef.current.set(id, ++tokenSeqRef.current);
      inFlightRef.current.delete(id);
    }
    const pruned = pruneCacheHosts(cacheRef.current, hostTransitions.disconnectedIds);
    if (pruned !== cacheRef.current) {
      cacheRef.current = pruned;
      setCache(prev => pruneCacheHosts(prev, hostTransitions.disconnectedIds));
    }
  });

  const cacheKeyFor = (serverId: string) => `${revision}:${hostTransitions.nextGen.get(serverId) ?? 0}`;
  const onlineRemoteIds = [
    ...new Set([
      ...(targetHost && targetReady && !targetHost.isLocal && targetHost.status === "online" ? [targetHost.serverId] : []),
      ...otherOnlineHosts.filter(h => !h.isLocal).map(h => h.serverId),
    ]),
  ];
  const loadSignature = onlineRemoteIds.map(id => `${id}@${cacheKeyFor(id)}`).join("\n");

  useEffect(() => {
    if (!loadSignature) return;
    for (const part of loadSignature.split("\n")) {
      const sep = part.lastIndexOf("@");
      if (sep <= 0) continue;
      const serverId = part.slice(0, sep), cacheKey = part.slice(sep + 1);
      if (cacheRef.current[serverId]?.cacheKey === cacheKey || inFlightRef.current.get(serverId)?.cacheKey === cacheKey) continue;
      const token = ++tokenSeqRef.current;
      activeTokenRef.current.set(serverId, token);
      inFlightRef.current.set(serverId, { cacheKey, token });
      void (async () => {
        try {
          const snapshot = await fetchRemoteHostSnapshot(serverId, borrowRemoteClient(serverId));
          if (!mountedRef.current || activeTokenRef.current.get(serverId) !== token) return;
          const entry: SnapshotCacheEntry = { cacheKey, status: "ready", snapshot };
          cacheRef.current = { ...cacheRef.current, [serverId]: entry };
          setCache(prev => ({ ...prev, [serverId]: entry }));
        } catch (error) {
          if (!mountedRef.current || activeTokenRef.current.get(serverId) !== token) return;
          const entry: SnapshotCacheEntry = { cacheKey, status: "error", error };
          cacheRef.current = { ...cacheRef.current, [serverId]: entry };
          setCache(prev => ({ ...prev, [serverId]: entry }));
        } finally {
          if (inFlightRef.current.get(serverId)?.token === token) inFlightRef.current.delete(serverId);
        }
      })();
    }
  }, [loadSignature]);

  return { cache, targetReconnectGen, cacheKeyFor };
}

export function useMultiHostCatalog(input: MultiHostCatalogInput): MultiHostCatalogState {
  const { hosts, targetHost, targetReady = targetHost !== null && (targetHost.isLocal || targetHost.status === "online"), query, tier, limit, revision, localRevisionOffset = 0, includeOtherHosts = true } = input;
  const otherOnlineHosts = includeOtherHosts && targetHost !== null
    ? hosts.filter(host => host.serverId !== targetHost.serverId && (host.isLocal || host.status === "online"))
    : [];
  const localCatalog = useCatalog({
    query,
    tierFilter: tier,
    limit,
    revision: revision + localRevisionOffset,
    enabled: targetHost !== null && ((targetReady && targetHost.isLocal) || otherOnlineHosts.some(host => host.isLocal)),
    pollDeferred: Boolean(targetReady && targetHost?.isLocal),
  });
  const { cache, targetReconnectGen, cacheKeyFor } = useRemoteSnapshotCache({
    hosts, targetHost, targetReady, otherOnlineHosts, revision,
  });

  const reqKey = JSON.stringify([targetHost?.serverId ?? null, targetReady, targetReconnectGen, query, tier, limit, revision]);
  const [req, setReq] = useState({ key: reqKey, id: 1 });
  const sameReq = req.key === reqKey;
  const remoteRequestId = sameReq ? req.id : req.id + 1;
  useLayoutEffect(() => {
    if (!sameReq) setReq(prev => prev.key === reqKey ? prev : { key: reqKey, id: prev.id + 1 });
  });

  const resolved = targetHost === null
    ? { targetCatalog: { status: "loading" as const, requestId: remoteRequestId }, worktreeProjectId: null }
    : targetHost.isLocal
      ? { targetCatalog: localCatalog, worktreeProjectId: null }
      : resolveRemoteTargetCatalog({
          targetHost,
          remoteRequestId,
          cached: cache[targetHost.serverId],
          expectedKey: cacheKeyFor(targetHost.serverId),
          query,
          tier,
          limit,
        });

  const cap = Math.min(limit, 20);
  const otherGroups: OtherHostGroup[] = otherOnlineHosts.map(host =>
    buildOtherHostGroup({ host, localCatalog, cache, expectedKey: cacheKeyFor(host.serverId), query, tier, cap }),
  );

  return {
    targetCatalog: resolved.targetCatalog,
    scope: targetHost === null ? "unready" : targetHost.isLocal ? "full_disk" : "registered_only",
    worktreeProjectId: resolved.worktreeProjectId,
    otherGroups,
  };
}
