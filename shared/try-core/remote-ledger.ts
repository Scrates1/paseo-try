/**
 * Target-side atomic nonce/idempotency & pending/orphan ledger for remote Try
 * directory preparation and confirmation (`RemoteTryProtocol.tla`).
 */

import { TryCoreError } from "./guards.ts";
import { normalizePosix } from "./posix-path.ts";
import type { RemoteCreateIntent } from "./remote-protocol.ts";

export type RemoteLedgerStatus = "in_flight" | "prepared" | "confirmed" | "failed";

export interface RemoteLedgerEntry {
  readonly nonce: string;
  readonly idempotencyKey: string;
  readonly targetServerId: string;
  readonly fingerprint: string;
  readonly action: RemoteCreateIntent["action"];
  readonly status: RemoteLedgerStatus;
  readonly dirCount: number;
  readonly ackValid: boolean;
  readonly targetPath: string | null;
  readonly basename: string | null;
  readonly warning: string | null;
  readonly workspaceId: string | null;
  readonly createdAtMs: number;
  readonly error: string | null;
}

export type RemoteLedgerBeginOutcome =
  | { readonly kind: "acquired" }
  | { readonly kind: "replay"; readonly entry: RemoteLedgerEntry };

export interface RemoteLedgerClaim {
  readonly nonce: string;
  readonly idempotencyKey: string;
  readonly targetServerId: string;
  readonly action: RemoteCreateIntent["action"];
  readonly fingerprint: string;
}

export interface RemoteLedgerTransition {
  readonly action: "ClaimNonce" | "RejectConflict" | "PrepareDir" | "ConfirmWorkspace" | "FailPrepare";
  readonly nonce: string;
  readonly status: RemoteLedgerStatus | "rejected";
}

export class RemoteCreateLedger {
  readonly #entries = new Map<string, RemoteLedgerEntry>();
  readonly #now: () => number;
  readonly #onTransition?: (event: RemoteLedgerTransition) => void;

  constructor(
    options: {
      readonly now?: () => number;
      readonly onTransition?: (event: RemoteLedgerTransition) => void;
    } = {},
  ) {
    this.#now = options.now ?? (() => Date.now());
    this.#onTransition = options.onTransition;
  }

  /** Atomically claims `nonce` before any async I/O; rejects key/payload mismatches and concurrent races. */
  begin(claim: RemoteLedgerClaim): RemoteLedgerBeginOutcome {
    const existing = this.#entries.get(claim.nonce);
    if (existing !== undefined) {
      const sameBinding =
        existing.idempotencyKey === claim.idempotencyKey &&
        existing.targetServerId === claim.targetServerId &&
        existing.fingerprint === claim.fingerprint;
      if (!sameBinding || existing.status === "failed") {
        this.#onTransition?.({ action: "RejectConflict", nonce: claim.nonce, status: "rejected" });
        throw new TryCoreError("ERR_REMOTE_NONCE_CONFLICT", `Nonce ${claim.nonce} conflicts with an earlier request`);
      }
      if (existing.status === "in_flight") {
        this.#onTransition?.({ action: "RejectConflict", nonce: claim.nonce, status: "rejected" });
        throw new TryCoreError("ERR_REMOTE_CREATE_IN_FLIGHT", `Nonce ${claim.nonce} is already being prepared`);
      }
      return { kind: "replay", entry: existing };
    }
    this.#entries.set(claim.nonce, {
      nonce: claim.nonce,
      idempotencyKey: claim.idempotencyKey,
      targetServerId: claim.targetServerId,
      fingerprint: claim.fingerprint,
      action: claim.action,
      status: "in_flight",
      dirCount: 0,
      ackValid: false,
      targetPath: null,
      basename: null,
      warning: null,
      workspaceId: null,
      createdAtMs: this.#now(),
      error: null,
    });
    this.#onTransition?.({ action: "ClaimNonce", nonce: claim.nonce, status: "in_flight" });
    return { kind: "acquired" };
  }

  markPrepared(
    nonce: string,
    input: { readonly targetPath: string; readonly basename: string; readonly warning: string | null },
  ): RemoteLedgerEntry {
    const existing = this.#entries.get(nonce);
    if (!existing || existing.status !== "in_flight") {
      throw new TryCoreError(
        "ERR_REMOTE_PROTOCOL_INVALID",
        `Cannot mark nonce ${nonce} prepared from state ${existing?.status ?? "missing"}`,
      );
    }
    const next: RemoteLedgerEntry = {
      ...existing,
      status: "prepared",
      dirCount: existing.dirCount + 1,
      ackValid: false,
      targetPath: normalizePosix(input.targetPath),
      basename: input.basename,
      warning: input.warning,
    };
    this.#entries.set(nonce, next);
    this.#onTransition?.({ action: "PrepareDir", nonce, status: "prepared" });
    return next;
  }

  markConfirmed(nonce: string, input: { readonly workspaceId: string; readonly cwd: string }): boolean {
    const existing = this.#entries.get(nonce);
    if (!existing || existing.status !== "prepared" || existing.targetPath === null) return false;
    if (normalizePosix(input.cwd) !== existing.targetPath) return false;
    this.#entries.set(nonce, { ...existing, status: "confirmed", ackValid: true, workspaceId: input.workspaceId });
    this.#onTransition?.({ action: "ConfirmWorkspace", nonce, status: "confirmed" });
    return true;
  }

  markFailed(nonce: string, error: string): void {
    const existing = this.#entries.get(nonce);
    if (!existing || (existing.status !== "in_flight" && existing.status !== "prepared")) return;
    this.#entries.set(nonce, { ...existing, status: "failed", ackValid: false, error });
    this.#onTransition?.({ action: "FailPrepare", nonce, status: "failed" });
  }

  get(nonce: string): RemoteLedgerEntry | undefined {
    return this.#entries.get(nonce);
  }

  listPendingOrphans(): RemoteLedgerEntry[] {
    return [...this.#entries.values()].filter((entry) => entry.status === "prepared");
  }

  snapshot(): readonly RemoteLedgerEntry[] {
    return [...this.#entries.values()];
  }
}
