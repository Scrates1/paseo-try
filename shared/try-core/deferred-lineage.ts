/**
 * Pure zero-dependency EventLineageTracker implementing E1.1/E1.4/E1.5
 * multi-source lineage verification, dispute tracking, hook precedence,
 * legacy migration, and durable serialization.
 */

import type {
  ArchivedAgentLineageRecord,
  ArchivedLineageSnapshot,
  HostSnapshot,
} from "./types.ts";

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function uniqueStrings(values: Iterable<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const v of values) {
    const s = nonEmptyString(v);
    if (s !== null && !out.includes(s)) out.push(s);
  }
  return out;
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (a === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface PersistedLineageState {
  readonly verifiedLineageEdges?: Readonly<Record<string, string>>;
  readonly hookVerifiedLineageEdges?: Readonly<Record<string, string>>;
  readonly verifiedForeignChildIds?: readonly string[];
  readonly unprovenLineageEdges?: Readonly<Record<string, string>>;
  readonly disputedLineageParents?: Readonly<Record<string, readonly string[]>>;
  readonly disputedHintLineageParents?: Readonly<Record<string, readonly string[]>>;
  readonly everUnprovenOrDisputedChildIds?: readonly string[];
  readonly hasVerifiedEdgeProvenance?: boolean;
}

export class EventLineageTracker {
  readonly verifiedEdges = new Map<string, string>();
  readonly hookVerifiedEdges = new Map<string, string>();
  readonly unverifiedEdges = new Map<string, string>();
  readonly incompletePollEdges = new Map<string, string>();
  readonly legacyUnprovenEdges = new Map<string, string>();
  readonly foreignChildIds = new Set<string>();
  readonly disputedParentsByChild = new Map<string, readonly string[]>();
  readonly disputedHintParentsByChild = new Map<string, readonly string[]>();
  readonly everUnprovenOrDisputedChildIds = new Set<string>();
  readonly #inBootHookChildren = new Set<string>();
  readonly #inBootStagedHookChildren = new Set<string>();
  readonly #deferredStoredForeignIds = new Set<string>();
  readonly #createStagedParents = new Map<string, string>();
  readonly #stagedServerIds = new Map<string, string>();
  readonly #onVerifiedChange: (() => void) | undefined;
  #selfServerId: string | null = null;

  constructor(onVerifiedChange?: () => void) {
    this.#onVerifiedChange = onVerifiedChange;
  }

  hasSelfServerId(): boolean {
    return this.#selfServerId !== null;
  }

  get selfServerId(): string | null {
    return this.#selfServerId;
  }

  effectiveParentsOf(childId: string): readonly string[] {
    if (this.foreignChildIds.has(childId)) return [];
    return uniqueStrings([
      ...(this.disputedParentsByChild.get(childId) ?? []),
      ...(this.disputedHintParentsByChild.get(childId) ?? []),
      this.verifiedEdges.get(childId),
      this.hookVerifiedEdges.get(childId),
      this.unverifiedEdges.get(childId),
      this.incompletePollEdges.get(childId),
      this.legacyUnprovenEdges.get(childId),
      this.#createStagedParents.get(childId),
    ]);
  }

  restoreStoredEdges(edges: Readonly<Record<string, string>> | undefined): void {
    this.restoreStoredLineage({ verifiedLineageEdges: edges, hasVerifiedEdgeProvenance: true });
  }

  restoreStoredLineage(stored: PersistedLineageState): void {
    const hasProvenance = stored.hasVerifiedEdgeProvenance === true;
    for (const rawId of stored.verifiedForeignChildIds ?? []) {
      const id = nonEmptyString(rawId);
      if (id === null || this.#inBootHookChildren.has(id)) continue;
      if (this.#inBootStagedHookChildren.has(id)) {
        this.#deferredStoredForeignIds.add(id);
      } else {
        this.foreignChildIds.add(id);
      }
    }
    for (const rawId of stored.everUnprovenOrDisputedChildIds ?? []) {
      const id = nonEmptyString(rawId);
      if (id !== null) this.everUnprovenOrDisputedChildIds.add(id);
    }
    this.#restoreDisputedMaps(stored);
    this.#restoreEdgeMaps(stored, hasProvenance);
  }

  #restoreDisputedMaps(stored: PersistedLineageState): void {
    for (const [rawChild, rawList] of Object.entries(stored.disputedLineageParents ?? {})) {
      const child = nonEmptyString(rawChild);
      if (child === null || this.foreignChildIds.has(child) || this.#inBootHookChildren.has(child)) continue;
      const list = uniqueStrings(rawList);
      if (list.length > 0) {
        this.disputedParentsByChild.set(child, uniqueStrings([...(this.disputedParentsByChild.get(child) ?? []), ...list]));
        this.everUnprovenOrDisputedChildIds.add(child);
      }
    }
    for (const [rawChild, rawList] of Object.entries(stored.disputedHintLineageParents ?? {})) {
      const child = nonEmptyString(rawChild);
      if (child === null || this.foreignChildIds.has(child) || this.#inBootHookChildren.has(child)) continue;
      const list = uniqueStrings(rawList);
      if (list.length > 0) {
        this.disputedHintParentsByChild.set(child, uniqueStrings([...(this.disputedHintParentsByChild.get(child) ?? []), ...list]));
        this.everUnprovenOrDisputedChildIds.add(child);
      }
    }
  }

  #restoreVerifiedOrLegacyEdges(entries: Readonly<Record<string, string>>, hasProvenance: boolean): void {
    for (const [rawChild, rawParent] of Object.entries(entries)) {
      const child = nonEmptyString(rawChild);
      const parent = nonEmptyString(rawParent);
      if (child === null || parent === null || this.foreignChildIds.has(child)) continue;
      if (this.hookVerifiedEdges.has(child) || this.verifiedEdges.has(child)) continue;
      if (hasProvenance) {
        if (!this.disputedParentsByChild.has(child)) this.verifiedEdges.set(child, parent);
      } else {
        this.legacyUnprovenEdges.set(child, parent);
        this.everUnprovenOrDisputedChildIds.add(child);
      }
    }
  }

  #restoreEdgeMaps(stored: PersistedLineageState, hasProvenance: boolean): void {
    for (const [rawChild, rawParent] of Object.entries(stored.hookVerifiedLineageEdges ?? {})) {
      const child = nonEmptyString(rawChild);
      const parent = nonEmptyString(rawParent);
      if (child === null || parent === null || this.foreignChildIds.has(child)) continue;
      if (!this.hookVerifiedEdges.has(child)) this.hookVerifiedEdges.set(child, parent);
      if (!this.verifiedEdges.has(child) && !this.disputedParentsByChild.has(child)) {
        this.verifiedEdges.set(child, parent);
      }
    }
    this.#restoreVerifiedOrLegacyEdges(stored.verifiedLineageEdges ?? {}, hasProvenance);
    for (const [rawChild, rawParent] of Object.entries(stored.unprovenLineageEdges ?? {})) {
      const child = nonEmptyString(rawChild);
      const parent = nonEmptyString(rawParent);
      if (child === null || parent === null || this.foreignChildIds.has(child)) continue;
      if (!this.verifiedEdges.has(child) && !this.hookVerifiedEdges.has(child) && !this.unverifiedEdges.has(child)) {
        this.legacyUnprovenEdges.set(child, parent);
        this.everUnprovenOrDisputedChildIds.add(child);
      }
    }
  }

  serializeLineage(): Required<PersistedLineageState> {
    const unproven: Record<string, string> = {};
    for (const [c, p] of this.legacyUnprovenEdges.entries()) unproven[c] = p;
    for (const [c, p] of this.incompletePollEdges.entries()) unproven[c] = p;
    for (const [c, p] of this.unverifiedEdges.entries()) unproven[c] = p;
    return {
      verifiedLineageEdges: Object.fromEntries(this.verifiedEdges),
      hookVerifiedLineageEdges: Object.fromEntries(this.hookVerifiedEdges),
      verifiedForeignChildIds: [...this.foreignChildIds],
      unprovenLineageEdges: unproven,
      disputedLineageParents: Object.fromEntries(this.disputedParentsByChild),
      disputedHintLineageParents: Object.fromEntries(this.disputedHintParentsByChild),
      everUnprovenOrDisputedChildIds: [...this.everUnprovenOrDisputedChildIds],
      hasVerifiedEdgeProvenance: true,
    };
  }

  #clearNonForeignForChild(child: string): boolean {
    let changed = false;
    if (this.verifiedEdges.delete(child)) changed = true;
    if (this.hookVerifiedEdges.delete(child)) changed = true;
    if (this.unverifiedEdges.delete(child)) changed = true;
    if (this.incompletePollEdges.delete(child)) changed = true;
    if (this.legacyUnprovenEdges.delete(child)) changed = true;
    if (this.disputedParentsByChild.delete(child)) changed = true;
    if (this.disputedHintParentsByChild.delete(child)) changed = true;
    this.#createStagedParents.delete(child);
    return changed;
  }

  #markForeign(child: string): boolean {
    this.#stagedServerIds.delete(child);
    this.#deferredStoredForeignIds.delete(child);
    const added = !this.foreignChildIds.has(child);
    this.foreignChildIds.add(child);
    const cleared = this.#clearNonForeignForChild(child);
    return added || cleared;
  }

  #addDisputedHintParent(child: string, parent: string): boolean {
    const cur = this.disputedHintParentsByChild.get(child) ?? [];
    if (cur.includes(parent)) return false;
    const next = [...cur, parent];
    this.disputedHintParentsByChild.set(child, next);
    if (this.disputedParentsByChild.has(child)) {
      const disp = this.disputedParentsByChild.get(child)!;
      if (!disp.includes(parent)) this.disputedParentsByChild.set(child, [...disp, parent]);
    }
    this.everUnprovenOrDisputedChildIds.add(child);
    return true;
  }

  #recomputeStagedDispute(child: string, nextParent: string): boolean {
    const existing = uniqueStrings([
      this.verifiedEdges.get(child),
      this.hookVerifiedEdges.get(child),
      this.unverifiedEdges.get(child),
      this.incompletePollEdges.get(child),
      this.legacyUnprovenEdges.get(child),
      this.#createStagedParents.get(child),
      ...(this.disputedParentsByChild.get(child) ?? []),
      ...(this.disputedHintParentsByChild.get(child) ?? []),
    ]);
    const combined = uniqueStrings([...existing, nextParent]);
    if (combined.length <= 1) return false;
    this.everUnprovenOrDisputedChildIds.add(child);
    this.#createStagedParents.delete(child);
    const prev = this.disputedParentsByChild.get(child);
    if (sameStringArray(prev, combined)) return false;
    this.disputedParentsByChild.set(child, combined);
    return true;
  }

  #resolveStagedServerIds(): boolean {
    if (this.#selfServerId === null) return false;
    let changed = false;
    for (const [child, stagedServer] of [...this.#stagedServerIds.entries()]) {
      this.#stagedServerIds.delete(child);
      this.#inBootStagedHookChildren.delete(child);
      if (stagedServer !== this.#selfServerId) {
        if (this.#markForeign(child)) changed = true;
      } else {
        this.#deferredStoredForeignIds.delete(child);
        this.#inBootHookChildren.add(child);
        this.foreignChildIds.delete(child);
        const parent = this.unverifiedEdges.get(child) ?? this.hookVerifiedEdges.get(child) ?? this.verifiedEdges.get(child);
        if (parent !== undefined) {
          if (this.#installHookVerified(child, parent)) changed = true;
        }
      }
    }
    for (const deferredId of [...this.#deferredStoredForeignIds]) {
      if (!this.#stagedServerIds.has(deferredId)) {
        this.#deferredStoredForeignIds.delete(deferredId);
        if (!this.#inBootHookChildren.has(deferredId) && this.#markForeign(deferredId)) changed = true;
      }
    }
    return changed;
  }

  #installHookVerified(child: string, parent: string): boolean {
    const changed =
      this.hookVerifiedEdges.get(child) !== parent ||
      this.verifiedEdges.get(child) !== parent ||
      this.foreignChildIds.has(child) ||
      this.unverifiedEdges.has(child) ||
      this.disputedParentsByChild.has(child);
    this.foreignChildIds.delete(child);
    this.#deferredStoredForeignIds.delete(child);
    this.hookVerifiedEdges.set(child, parent);
    this.verifiedEdges.set(child, parent);
    this.unverifiedEdges.delete(child);
    this.incompletePollEdges.delete(child);
    this.legacyUnprovenEdges.delete(child);
    this.disputedParentsByChild.delete(child);
    this.disputedHintParentsByChild.delete(child);
    return changed;
  }

  recordSelfServerId(serverId: string | null | undefined): boolean {
    const parsed = nonEmptyString(serverId);
    if (parsed === null) return false;
    this.#selfServerId = parsed;
    const changed = this.#resolveStagedServerIds();
    if (changed) this.#onVerifiedChange?.();
    return changed;
  }

  stageHookParentEdge(
    agentId: string | null | undefined,
    parentAgentId: string | null | undefined,
    options?: { readonly fromCreateHook?: boolean },
  ): boolean {
    const child = nonEmptyString(agentId);
    const parent = nonEmptyString(parentAgentId);
    if (child === null || parent === null || this.foreignChildIds.has(child)) return false;
    if (this.disputedParentsByChild.has(child)) {
      if (options?.fromCreateHook === true) this.#createStagedParents.set(child, parent);
      const changed = this.#addDisputedHintParent(child, parent);
      if (changed) this.#onVerifiedChange?.();
      return changed;
    }
    if (options?.fromCreateHook === true) {
      const prevCreate = this.#createStagedParents.get(child);
      this.#createStagedParents.set(child, parent);
      if (prevCreate !== undefined && prevCreate !== parent) {
        const disp = this.#recomputeStagedDispute(child, parent);
        if (disp) this.#onVerifiedChange?.();
        return disp;
      }
    }
    const existingVerified = this.hookVerifiedEdges.get(child) ?? this.verifiedEdges.get(child);
    if (existingVerified !== undefined) {
      if (existingVerified === parent) return false;
      if (this.hookVerifiedEdges.has(child)) return false;
      const disp = this.#recomputeStagedDispute(child, parent);
      if (disp) this.#onVerifiedChange?.();
      return disp;
    }
    const prevUnverified = this.unverifiedEdges.get(child);
    if (prevUnverified !== undefined && prevUnverified !== parent) {
      this.#createStagedParents.delete(child);
      this.unverifiedEdges.set(child, parent);
      this.everUnprovenOrDisputedChildIds.add(child);
      const disp = this.#recomputeStagedDispute(child, parent);
      if (disp) this.#onVerifiedChange?.();
      return true;
    }
    const changed = prevUnverified !== parent;
    this.unverifiedEdges.set(child, parent);
    if (options?.fromCreateHook !== true) {
      this.everUnprovenOrDisputedChildIds.add(child);
    }
    return changed;
  }

  applyVerifiedLabels(agentId: string | null | undefined, labels: Record<string, string | null> | undefined): boolean {
    const child = nonEmptyString(agentId);
    if (child === null || labels === undefined) return false;
    const rawParent = nonEmptyString(labels["paseo.parent-agent-id"]);
    const rawServer = nonEmptyString(labels["paseo.parent-server-id"]);
    if (rawServer === null) {
      if (rawParent === null) return false;
      if (this.#stagedServerIds.has(child)) {
        this.#inBootStagedHookChildren.add(child);
        const changed = this.unverifiedEdges.get(child) !== rawParent;
        this.unverifiedEdges.set(child, rawParent);
        return changed;
      }
      this.#inBootHookChildren.add(child);
      const changed = this.#installHookVerified(child, rawParent);
      if (changed) this.#onVerifiedChange?.();
      return changed;
    }
    if (this.#selfServerId === null) {
      this.#inBootStagedHookChildren.add(child);
      const prevSrv = this.#stagedServerIds.get(child);
      this.#stagedServerIds.set(child, rawServer);
      let changed = prevSrv !== rawServer;
      if (rawParent !== null && !this.hookVerifiedEdges.has(child)) {
        if (this.unverifiedEdges.get(child) !== rawParent) changed = true;
        this.unverifiedEdges.set(child, rawParent);
      }
      return changed;
    }
    if (rawServer !== this.#selfServerId) {
      this.#inBootHookChildren.add(child);
      const changed = this.#markForeign(child);
      if (changed) this.#onVerifiedChange?.();
      return changed;
    }
    this.#stagedServerIds.delete(child);
    this.#inBootStagedHookChildren.delete(child);
    this.#inBootHookChildren.add(child);
    const effectiveParent =
      rawParent ?? this.unverifiedEdges.get(child) ?? this.hookVerifiedEdges.get(child) ?? this.verifiedEdges.get(child) ?? null;
    if (effectiveParent === null) {
      const removedForeign = this.foreignChildIds.delete(child);
      this.#deferredStoredForeignIds.delete(child);
      if (removedForeign) this.#onVerifiedChange?.();
      return removedForeign;
    }
    const changed = this.#installHookVerified(child, effectiveParent);
    if (changed) this.#onVerifiedChange?.();
    return changed;
  }

  #reconcileHookVerified(params: {
    readonly id: string;
    readonly hookParent: string;
    readonly live: HostSnapshot["agents"][number] | undefined;
    readonly liveParent: string | null;
    readonly diskParent: string | null;
    readonly storedParents: readonly string[];
    readonly pollParents: readonly string[];
    readonly bothComplete: boolean;
  }): boolean {
    const { id, hookParent, live, liveParent, diskParent, storedParents, pollParents, bothComplete } = params;
    if (pollParents.length === 0) return false;
    if (pollParents.length === 1 && pollParents[0] === hookParent) {
      let changed = false;
      if (this.disputedParentsByChild.delete(id)) changed = true;
      if (this.disputedHintParentsByChild.delete(id)) changed = true;
      if (this.verifiedEdges.get(id) !== hookParent) {
        this.verifiedEdges.set(id, hookParent);
        changed = true;
      }
      if (this.unverifiedEdges.delete(id)) changed = true;
      if (this.incompletePollEdges.delete(id)) changed = true;
      if (this.legacyUnprovenEdges.delete(id)) changed = true;
      return changed;
    }
    const isInBootHook = this.#inBootHookChildren.has(id);
    const canSupersede =
      !isInBootHook &&
      bothComplete &&
      storedParents.length === 1 &&
      diskParent !== null &&
      live !== undefined &&
      liveParent === diskParent &&
      diskParent !== hookParent;
    if (canSupersede) {
      this.hookVerifiedEdges.delete(id);
      this.disputedParentsByChild.delete(id);
      this.disputedHintParentsByChild.delete(id);
      this.unverifiedEdges.delete(id);
      this.incompletePollEdges.delete(id);
      this.legacyUnprovenEdges.delete(id);
      this.verifiedEdges.set(id, diskParent);
      return true;
    }
    const nextDisputed = uniqueStrings([
      hookParent,
      ...pollParents,
      ...(this.disputedParentsByChild.get(id) ?? []),
      ...(this.disputedHintParentsByChild.get(id) ?? []),
    ]);
    this.everUnprovenOrDisputedChildIds.add(id);
    const prev = this.disputedParentsByChild.get(id);
    this.disputedParentsByChild.set(id, nextDisputed);
    return !sameStringArray(prev, nextDisputed);
  }

  #reconcileMultiPollParents(id: string, pollParents: readonly string[]): boolean {
    const nextDisputed = uniqueStrings([
      ...pollParents,
      this.verifiedEdges.get(id),
      this.unverifiedEdges.get(id),
      this.#createStagedParents.get(id),
      this.incompletePollEdges.get(id),
      this.legacyUnprovenEdges.get(id),
      ...(this.disputedParentsByChild.get(id) ?? []),
      ...(this.disputedHintParentsByChild.get(id) ?? []),
    ]);
    const removedVerified = this.verifiedEdges.delete(id);
    this.unverifiedEdges.delete(id);
    this.incompletePollEdges.delete(id);
    this.legacyUnprovenEdges.delete(id);
    this.everUnprovenOrDisputedChildIds.add(id);
    const prev = this.disputedParentsByChild.get(id);
    this.disputedParentsByChild.set(id, nextDisputed);
    return removedVerified || !sameStringArray(prev, nextDisputed);
  }

  #reconcileNonHook(params: {
    readonly id: string;
    readonly live: HostSnapshot["agents"][number] | undefined;
    readonly stored: ArchivedAgentLineageRecord | undefined;
    readonly pollParents: readonly string[];
    readonly bothComplete: boolean;
  }): boolean {
    const { id, live, stored, pollParents, bothComplete } = params;
    if (bothComplete && pollParents.length === 1) {
      const p = pollParents[0]!;
      const delHint = this.disputedHintParentsByChild.delete(id);
      const delDisputed = this.disputedParentsByChild.delete(id);
      const changedVerified = this.verifiedEdges.get(id) !== p;
      const delUnverified = this.unverifiedEdges.delete(id);
      const delIncomplete = this.incompletePollEdges.delete(id);
      const delLegacy = this.legacyUnprovenEdges.delete(id);
      this.verifiedEdges.set(id, p);
      return delHint || delDisputed || changedVerified || delUnverified || delIncomplete || delLegacy;
    }
    if (!bothComplete && pollParents.length === 1) return this.#reconcileIncompleteSingleParent(id, pollParents[0]!);
    if (pollParents.length > 1) return this.#reconcileMultiPollParents(id, pollParents);
    const unresolved = live?.hasUnresolvedLocalParent === true || stored?.hasUnresolvedLocalParent === true;
    if (!bothComplete || unresolved) return false;
    if (this.disputedParentsByChild.has(id)) {
      const nextDisputed = uniqueStrings([
        ...(this.disputedParentsByChild.get(id) ?? []),
        ...(this.disputedHintParentsByChild.get(id) ?? []),
      ]);
      const prev = this.disputedParentsByChild.get(id);
      this.disputedParentsByChild.set(id, nextDisputed);
      return !sameStringArray(prev, nextDisputed);
    }
    const staged = this.unverifiedEdges.get(id);
    if (staged !== undefined && this.#createStagedParents.get(id) === staged && !this.everUnprovenOrDisputedChildIds.has(id)) {
      this.verifiedEdges.set(id, staged);
      this.unverifiedEdges.delete(id);
      return true;
    }
    return false;
  }

  #reconcileIncompleteSingleParent(id: string, p: string): boolean {
    const existingVerified = this.verifiedEdges.get(id);
    if (existingVerified !== undefined && existingVerified !== p) {
      this.verifiedEdges.delete(id);
      this.everUnprovenOrDisputedChildIds.add(id);
      const nextDisputed = uniqueStrings([
        existingVerified,
        p,
        ...(this.disputedParentsByChild.get(id) ?? []),
        ...(this.disputedHintParentsByChild.get(id) ?? []),
      ]);
      this.disputedParentsByChild.set(id, nextDisputed);
      return true;
    }
    const existingUnv = this.unverifiedEdges.get(id);
    if (existingUnv !== undefined && existingUnv !== p) {
      this.everUnprovenOrDisputedChildIds.add(id);
      const nextDisputed = uniqueStrings([
        existingUnv,
        p,
        ...(this.disputedParentsByChild.get(id) ?? []),
        ...(this.disputedHintParentsByChild.get(id) ?? []),
      ]);
      const prev = this.disputedParentsByChild.get(id);
      this.disputedParentsByChild.set(id, nextDisputed);
      return !sameStringArray(prev, nextDisputed);
    }
    if (this.disputedParentsByChild.has(id)) {
      const prev = this.disputedParentsByChild.get(id)!;
      if (prev.includes(p)) return false;
      this.disputedParentsByChild.set(id, [...prev, p]);
      return true;
    }
    if (existingVerified === p) return false;
    const changed = this.incompletePollEdges.get(id) !== p;
    this.incompletePollEdges.set(id, p);
    this.everUnprovenOrDisputedChildIds.add(id);
    return changed;
  }

  #reconcileSingleAgent(
    id: string,
    live: HostSnapshot["agents"][number] | undefined,
    stored: ArchivedAgentLineageRecord | undefined,
    bothComplete: boolean,
  ): boolean {
    if (live === undefined && stored === undefined) return false;
    if (live?.hasForeignParent === true || stored?.hasForeignParent === true) {
      if (this.#inBootHookChildren.has(id) && this.hookVerifiedEdges.has(id)) return false;
      return this.#markForeign(id);
    }
    if (this.foreignChildIds.has(id) || this.#stagedServerIds.has(id)) return false;

    const liveParent = nonEmptyString(live?.parentAgentId);
    const diskParent = nonEmptyString(stored?.diskParentAgentId);
    const storedParents = uniqueStrings([
      stored?.parentAgentId,
      stored?.diskParentAgentId,
      ...(stored?.conflictingParentAgentIds ?? []),
    ]);
    const pollParents = uniqueStrings([liveParent, ...storedParents]);

    const hookParent = this.hookVerifiedEdges.get(id);
    if (hookParent !== undefined) {
      return this.#reconcileHookVerified({ id, hookParent, live, liveParent, diskParent, storedParents, pollParents, bothComplete });
    }
    return this.#reconcileNonHook({ id, live, stored, pollParents, bothComplete });
  }

  collectLocalAncestors(agentId: string | null | undefined, extraParentId?: string | null): string[] {
    if (agentId && this.foreignChildIds.has(agentId)) return [];
    const visited = new Set<string>();
    if (agentId) visited.add(agentId);
    const ancestors: string[] = [];
    const queue: string[] = [];
    if (agentId) queue.push(...this.effectiveParentsOf(agentId));
    if (extraParentId) queue.push(extraParentId);
    while (queue.length > 0) {
      const cur = nonEmptyString(queue.shift());
      if (cur === null || visited.has(cur) || this.foreignChildIds.has(cur)) continue;
      visited.add(cur);
      ancestors.push(cur);
      for (const next of this.effectiveParentsOf(cur)) {
        if (!visited.has(next)) queue.push(next);
      }
    }
    return ancestors;
  }

  reconcileObservation(snapshot: HostSnapshot, archivedLineage: ArchivedLineageSnapshot | undefined): boolean {
    let changed = false;
    const selfId = nonEmptyString(snapshot.selfServerId) ?? nonEmptyString(archivedLineage?.selfServerId);
    if (selfId !== null) this.#selfServerId = selfId;
    if (this.#resolveStagedServerIds()) changed = true;

    const liveMap = new Map(snapshot.agents.map((a) => [a.agentId, a]));
    const archivedMap = new Map<string, ArchivedAgentLineageRecord>(
      (archivedLineage?.records ?? []).map((r) => [r.agentId, r]),
    );
    const bothComplete = snapshot.observationComplete && (archivedLineage === undefined || archivedLineage.complete);
    const candidateIds = new Set<string>([
      ...liveMap.keys(),
      ...archivedMap.keys(),
      ...this.verifiedEdges.keys(),
      ...this.hookVerifiedEdges.keys(),
      ...this.unverifiedEdges.keys(),
      ...this.incompletePollEdges.keys(),
      ...this.legacyUnprovenEdges.keys(),
      ...this.disputedParentsByChild.keys(),
      ...this.disputedHintParentsByChild.keys(),
    ]);
    for (const id of candidateIds) {
      if (this.#reconcileSingleAgent(id, liveMap.get(id), archivedMap.get(id), bothComplete)) changed = true;
    }
    if (changed) this.#onVerifiedChange?.();
    return changed;
  }
}
