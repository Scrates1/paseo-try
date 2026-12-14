import { useEffect, useLayoutEffect, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import * as contracts from "../shared/contracts.ts";

export function useTryRpc() {
  return {
    queryCatalog: useRpc(contracts.tryCatalogQueryRpc),
    executeIntent: useRpc(contracts.tryExecuteIntentRpc),
    graduate: useRpc(contracts.tryGraduateRpc),
    rename: useRpc(contracts.tryRenameRpc),
    cleanup: useRpc(contracts.tryCleanupRpc),
    sweepNow: useRpc(contracts.trySweepNowRpc),
  };
}

type Rpc = ReturnType<typeof useTryRpc>;
export type Catalog = Awaited<ReturnType<Rpc["queryCatalog"]>>;
export type Item = Catalog["entries"][number]["item"];
export type Intent = Parameters<Rpc["executeIntent"]>[0];
export type Tier = "all" | "try" | "code";

export type CatalogReply =
  | { readonly status: "loading"; readonly requestId: number }
  | { readonly status: "ready"; readonly requestId: number; readonly data: Catalog }
  | { readonly status: "error"; readonly requestId: number; readonly error: unknown };
type Settled = Exclude<CatalogReply, { status: "loading" }>;

/**
 * Every committed change of RPC binding or request key gets a fresh request id, so a reply is only
 * current for the exact request instance that produced it (A -> B -> A never revives A's old reply).
 */
export function useCatalog(query: string, tierFilter: Tier, limit: number, revision = 0, enabled = true): CatalogReply {
  const queryCatalog = useRpc(contracts.tryCatalogQueryRpc);
  const key = JSON.stringify([query, tierFilter, limit, revision, enabled]);
  const [req, setReq] = useState({ rpc: queryCatalog, key, id: 1 });
  // Pure render derivation: the next id is visible before the commit-phase sync below.
  const sameReq = req.rpc === queryCatalog && req.key === key;
  const activeId = sameReq ? req.id : req.id + 1;
  useLayoutEffect(() => {
    if (!sameReq) setReq(prev => prev.rpc === queryCatalog && prev.key === key ? prev : { rpc: queryCatalog, key, id: prev.id + 1 });
  });
  const [settled, setSettled] = useState<Settled | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const id = activeId, rpc = queryCatalog;
    let live = true;
    rpc({ query, limit, ...(tierFilter === "all" ? {} : { tierFilter }) }).then(data => {
      if (live) setSettled({ status: "ready", requestId: id, data });
    }, error => {
      if (live) setSettled({ status: "error", requestId: id, error });
    });
    return () => { live = false; };
  }, [queryCatalog, activeId, query, tierFilter, limit, enabled]);
  return settled?.requestId === activeId ? settled : { status: "loading", requestId: activeId };
}
