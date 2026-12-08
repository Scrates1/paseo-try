import { useEffect, useState } from "react";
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

export function useCatalog(query: string, tierFilter: Tier, limit: number, revision = 0) {
  const queryCatalog = useRpc(contracts.tryCatalogQueryRpc);
  const key = JSON.stringify([query, tierFilter, limit, revision]);
  const [reply, setReply] = useState<{ key: string; data?: Catalog; error?: string } | null>(null);
  useEffect(() => {
    let current = true;
    queryCatalog({ query, limit, ...(tierFilter === "all" ? {} : { tierFilter }) }).then(data => {
      if (current) setReply({ key, data });
    }, error => {
      if (current) setReply({ key, error: String(error) });
    });
    return () => { current = false; };
  }, [queryCatalog, query, tierFilter, limit, revision, key]);
  return reply?.key === key ? reply : null;
}
