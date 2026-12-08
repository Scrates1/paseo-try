import type { AutoStowService } from "../shared/try-core/index.ts";

export class SweeperScheduler {
  idleCandidateCount = 0;
  private running = false;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly current: () => Promise<Pick<AutoStowService, "computeCandidates"> | null>;

  constructor(current: SweeperScheduler["current"], intervalMs = 60_000) {
    this.current = current;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const service = await this.current();
      const report = await service?.computeCandidates();
      this.idleCandidateCount = report?.observationComplete ? report.candidates.length : 0;
    } catch { this.idleCandidateCount = 0; }
    finally { this.running = false; }
  }
  close() { clearInterval(this.timer); }
}
