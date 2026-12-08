import type { AutoStowService } from "../shared/try-core/index.ts";

export class SweeperScheduler {
  idleCandidateCount = 0;
  private pending?: Promise<void>;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly current: () => Promise<Pick<AutoStowService, "computeCandidates"> | null>;

  constructor(current: SweeperScheduler["current"], intervalMs = 60_000) {
    this.current = current;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }
  tick() { return this.pending ?? this.refresh(); }

  async refresh() {
    // A scan started before stow can still see the old project. Queue a new read
    // behind it and publish snapshots in order before acknowledging the RPC.
    const next = (this.pending ?? Promise.resolve()).then(() => this.readCount());
    this.pending = next;
    try { await next; }
    finally { if (this.pending === next) this.pending = undefined; }
  }

  private async readCount() {
    try {
      const service = await this.current();
      const report = await service?.computeCandidates();
      this.idleCandidateCount = report?.observationComplete ? report.candidates.length : 0;
    } catch { this.idleCandidateCount = 0; }
  }
  close() { clearInterval(this.timer); }
}
