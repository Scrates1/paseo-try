/**
 * Pure Host Admission Ledger (v9 §2.2: Boot-UUID Agent Tokens & Worktree W1-W5).
 */

import { normalizeObservedPath, observedPathsOverlap } from "./posix-path.ts";
import type { AgentCreateReservation, WorktreeReservation } from "./types.ts";

export const PASEO_TRY_CREATE_SEQ_ENV = "PASEO_TRY_CREATE_SEQ";

function normAdmissionPath(raw: string | null | undefined): string | null {
  return normalizeObservedPath(raw);
}

function overlapPosix(a: string, b: string): boolean {
  return observedPathsOverlap(a, b);
}

export function stripCreateSeqEnv(
  env: Record<string, string> | undefined,
): { readonly rawToken: string | null; readonly stripped: Record<string, string> | undefined; readonly hadToken: boolean } {
  if (!env || !(PASEO_TRY_CREATE_SEQ_ENV in env)) {
    return { rawToken: null, stripped: env, hadToken: false };
  }
  const raw = env[PASEO_TRY_CREATE_SEQ_ENV];
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k !== PASEO_TRY_CREATE_SEQ_ENV) next[k] = v;
  }
  return { rawToken: typeof raw === "string" ? raw : null, stripped: next, hadToken: true };
}

export interface AdmissionOutcome {
  readonly pausePaths: readonly string[];
  readonly pauseWorkspaceId?: string | null;
  readonly pauseAgentId?: string | null;
  readonly pauseReason: string | null;
  readonly activityPaths: readonly string[];
}

export interface AdmissionMatchContext {
  readonly treePaths?: ReadonlySet<string>;
  readonly treeWorkspaceIds?: ReadonlySet<string>;
  readonly treeAgentIds?: ReadonlySet<string>;
}

function admissionPathMatches(
  sourcePath: string,
  candidate: string | undefined,
  treePaths: ReadonlySet<string> | undefined,
): boolean {
  if (!candidate) return false;
  if (overlapPosix(sourcePath, candidate)) return true;
  if (treePaths === undefined) return false;
  for (const tp of treePaths) {
    if (overlapPosix(tp, candidate)) return true;
  }
  return false;
}

const NO_OP_OUTCOME: AdmissionOutcome = { pausePaths: [], pauseReason: null, activityPaths: [] };

export class HostAdmissionLedger {
  readonly #bootUuid: string;
  readonly #admissionStallMs: number;
  readonly #now: () => number;
  readonly #pendingAgentCreates = new Map<string, AgentCreateReservation>();
  readonly #worktreeRecordsBySeq = new Map<number, WorktreeReservation>();
  #seq = 0;

  constructor(options: { readonly bootUuid: string; readonly admissionStallMs: number; readonly now: () => number }) {
    this.#bootUuid = options.bootUuid;
    this.#admissionStallMs = options.admissionStallMs;
    this.#now = options.now;
  }

  get pendingAgentCreateCount(): number {
    let count = 0;
    for (const res of this.#pendingAgentCreates.values()) {
      if (!res.stalled) count += 1;
    }
    return count;
  }

  hasPendingAgentAdmission(token: string): boolean {
    const res = this.#pendingAgentCreates.get(token);
    return res !== undefined && !res.stalled;
  }

  get worktreeReservations(): readonly WorktreeReservation[] {
    return [...this.#worktreeRecordsBySeq.values()];
  }

  /** Rule W1 (`worktree.create.before`). */
  onWorktreeCreateBefore(request: {
    readonly path: string;
    readonly sourceCheckout: string;
    readonly repoRoot: string;
  }): AdmissionOutcome {
    const P = normAdmissionPath(request.path);
    const S = normAdmissionPath(request.sourceCheckout);
    const R = normAdmissionPath(request.repoRoot);
    if (P === null || S === null || R === null) return NO_OP_OUTCOME;
    const conflicting: WorktreeReservation[] = [];
    for (const other of this.#worktreeRecordsBySeq.values()) {
      if (other.state === "completed") continue;
      const pathConflict = overlapPosix(P, other.expectedWorktreePath) || overlapPosix(P, other.actualWorktreePath);
      const stage1Conflict =
        other.sourceCheckout === S && (other.state === "checkout" || other.state === "stalled_checkout");
      if (pathConflict || stage1Conflict) conflicting.push(other);
    }
    const hasConflict = conflicting.length > 0;
    const seq = ++this.#seq;
    this.#worktreeRecordsBySeq.set(seq, {
      seq,
      state: hasConflict ? "stalled_checkout" : "checkout",
      sourceCheckout: S,
      repoRoot: R,
      expectedWorktreePath: P,
      actualWorktreePath: P,
      ambiguous: hasConflict,
      atMs: this.#now(),
    });
    if (!hasConflict) return { pausePaths: [], pauseReason: null, activityPaths: [S, R] };
    const affected: string[] = [S, R];
    for (const other of conflicting) {
      other.ambiguous = true;
      affected.push(other.sourceCheckout, other.repoRoot);
    }
    return { pausePaths: affected, pauseReason: "conflicting worktree checkout admission", activityPaths: [] };
  }

  /** Rule W2 (`worktree.create.after`). */
  onWorktreeCreateAfter(worktree: {
    readonly path: string;
    readonly sourceCheckout: string;
    readonly repoRoot?: string;
  }): AdmissionOutcome {
    const P = normAdmissionPath(worktree.path);
    const S = normAdmissionPath(worktree.sourceCheckout);
    if (P === null || S === null) return NO_OP_OUTCOME;
    const overlappingHolders: WorktreeReservation[] = [];
    const unresolvedStage1ForSource: WorktreeReservation[] = [];
    for (const entry of this.#worktreeRecordsBySeq.values()) {
      if (entry.state === "completed") continue;
      if (overlapPosix(P, entry.expectedWorktreePath) || overlapPosix(P, entry.actualWorktreePath)) {
        overlappingHolders.push(entry);
      }
      if (entry.sourceCheckout === S && (entry.state === "checkout" || entry.state === "stalled_checkout")) {
        unresolvedStage1ForSource.push(entry);
      }
    }
    if (
      overlappingHolders.length === 1 &&
      unresolvedStage1ForSource.length === 1 &&
      overlappingHolders[0].seq === unresolvedStage1ForSource[0].seq
    ) {
      const res = overlappingHolders[0];
      if (res.state === "checkout" && !res.ambiguous && res.sourceCheckout === S && res.expectedWorktreePath === P) {
        res.state = "provisioning_workspace";
        res.actualWorktreePath = P;
        res.atMs = this.#now();
        return NO_OP_OUTCOME;
      }
    }
    const affected: string[] = [S];
    const R = normAdmissionPath(worktree.repoRoot);
    if (R !== null) affected.push(R);
    for (const entry of new Set<WorktreeReservation>([...overlappingHolders, ...unresolvedStage1ForSource])) {
      entry.ambiguous = true;
      affected.push(entry.sourceCheckout, entry.repoRoot);
    }
    if (overlappingHolders.length === 0) {
      const seq = ++this.#seq;
      this.#worktreeRecordsBySeq.set(seq, {
        seq,
        state: "stalled_provisioning",
        sourceCheckout: S,
        repoRoot: R ?? S,
        expectedWorktreePath: P,
        actualWorktreePath: P,
        ambiguous: true,
        atMs: this.#now(),
      });
    }
    return { pausePaths: affected, pauseReason: "ambiguous worktree.create.after correlation", activityPaths: [] };
  }

  /** Rule W3 (Stage-2 workspace registration). */
  reconcileWorktreeStage2(W: string): {
    readonly matched: boolean;
    readonly outcome: AdmissionOutcome;
    readonly sourcePaths: readonly string[];
  } {
    const overlapping: WorktreeReservation[] = [];
    for (const entry of this.#worktreeRecordsBySeq.values()) {
      if (entry.state === "completed") continue;
      if (overlapPosix(W, entry.actualWorktreePath) || overlapPosix(W, entry.expectedWorktreePath)) {
        overlapping.push(entry);
      }
    }
    if (overlapping.length === 0) return { matched: false, outcome: NO_OP_OUTCOME, sourcePaths: [] };
    const sourcePaths = [...new Set(overlapping.flatMap((entry) => [entry.sourceCheckout, entry.repoRoot]))];
    if (overlapping.length === 1) {
      const res = overlapping[0];
      if (res.state === "provisioning_workspace" && !res.ambiguous && W === res.actualWorktreePath) {
        res.state = "completed";
        return { matched: true, outcome: NO_OP_OUTCOME, sourcePaths };
      }
    }
    const affected: string[] = [W, ...sourcePaths];
    for (const entry of overlapping) entry.ambiguous = true;
    return {
      matched: true,
      sourcePaths,
      outcome: {
        pausePaths: affected,
        pauseReason: `ambiguous Stage-2 worktree workspace registration at ${W}`,
        activityPaths: [],
      },
    };
  }

  /** `agent.create.before` token allocation. */
  beginAgentCreate(request: {
    readonly cwd?: string;
    readonly workspaceId?: string;
    readonly env?: Record<string, string>;
  }): { readonly token: string; readonly env: Record<string, string>; readonly cwd: string; readonly workspaceId: string | null } {
    const seq = ++this.#seq;
    const token = `${this.#bootUuid}:${seq}`;
    const cwd = normAdmissionPath(request.cwd) ?? "";
    const workspaceId = request.workspaceId ?? null;
    this.#pendingAgentCreates.set(token, {
      seq,
      token,
      cwd,
      workspaceId,
      boundAgentId: null,
      stalled: false,
      atMs: this.#now(),
    });
    return { token, env: { ...(request.env ?? {}), [PASEO_TRY_CREATE_SEQ_ENV]: token }, cwd, workspaceId };
  }

  /** `agent.open.before` Case A / Case B token binding. */
  bindAgentOpenToken(
    rawToken: string | null,
    agentId: string,
  ): { readonly matched: true; readonly reservation: AgentCreateReservation } | { readonly matched: false } {
    const res = rawToken !== null ? this.#pendingAgentCreates.get(rawToken) : undefined;
    if (res !== undefined && res.boundAgentId === null && !res.stalled) {
      res.boundAgentId = agentId;
      return { matched: true, reservation: res };
    }
    return { matched: false };
  }

  /** `agent.create.after`: clears ONLY the entry whose `boundAgentId === agentId`. */
  completeAgentCreate(agentId: string): AgentCreateReservation | null {
    for (const [token, res] of this.#pendingAgentCreates.entries()) {
      if (res.boundAgentId !== agentId) continue;
      this.#pendingAgentCreates.delete(token);
      return res;
    }
    return null;
  }

  /** Rule W4 + agent create stall timeout checks. */
  sweepStalls(): readonly AdmissionOutcome[] {
    const now = this.#now();
    const outcomes: AdmissionOutcome[] = [];
    for (const res of this.#pendingAgentCreates.values()) {
      if (!res.stalled && now - res.atMs >= this.#admissionStallMs) {
        res.stalled = true;
        outcomes.push({
          pausePaths: res.cwd ? [res.cwd] : [],
          pauseWorkspaceId: res.workspaceId,
          pauseAgentId: res.boundAgentId,
          pauseReason: "agent create admission stalled",
          activityPaths: [],
        });
      }
    }
    for (const res of this.#worktreeRecordsBySeq.values()) {
      if ((res.state === "checkout" || res.state === "provisioning_workspace") && now - res.atMs >= this.#admissionStallMs) {
        res.state = res.state === "checkout" ? "stalled_checkout" : "stalled_provisioning";
        outcomes.push({
          pausePaths: [res.sourceCheckout, res.repoRoot],
          pauseReason: `worktree admission stalled (${res.state})`,
          activityPaths: [],
        });
      }
    }
    return outcomes;
  }

  /** Rule W5 + pending agent create readiness check. */
  stateFor(
    sourcePath: string,
    workspaceCwdLookup: (workspaceId: string) => string | undefined,
    context?: AdmissionMatchContext,
  ): { readonly blocking: boolean; readonly ambiguous: boolean } {
    let blocking = false;
    let ambiguous = false;
    const treePaths = context?.treePaths;
    for (const res of this.#pendingAgentCreates.values()) {
      if (res.stalled) continue;
      const wsCwd = res.workspaceId ? workspaceCwdLookup(res.workspaceId) : undefined;
      const wsMatched = res.workspaceId !== null && context?.treeWorkspaceIds?.has(res.workspaceId) === true;
      const agentMatched = res.boundAgentId !== null && context?.treeAgentIds?.has(res.boundAgentId) === true;
      if (
        wsMatched ||
        agentMatched ||
        admissionPathMatches(sourcePath, res.cwd, treePaths) ||
        admissionPathMatches(sourcePath, wsCwd, treePaths)
      ) {
        blocking = true;
      }
    }
    for (const res of this.#worktreeRecordsBySeq.values()) {
      const matches =
        admissionPathMatches(sourcePath, res.sourceCheckout, treePaths) ||
        admissionPathMatches(sourcePath, res.repoRoot, treePaths) ||
        admissionPathMatches(sourcePath, res.expectedWorktreePath, treePaths) ||
        admissionPathMatches(sourcePath, res.actualWorktreePath, treePaths);
      if (!matches) continue;
      if (res.ambiguous && res.state !== "completed") ambiguous = true;
      if (res.state === "checkout" || res.state === "provisioning_workspace") blocking = true;
    }
    return { blocking, ambiguous };
  }
}
