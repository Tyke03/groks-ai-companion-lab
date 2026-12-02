const activeRunIds = new Set<string>();

export function beginRun(runId: string): void {
  activeRunIds.add(runId);
}

export function endRun(runId: string): void {
  activeRunIds.delete(runId);
}

export function isCurrentRun(runId: string): boolean {
  return activeRunIds.has(runId);
}

export class StaleRunError extends Error {
  constructor() {
    super("stale run");
    this.name = "StaleRunError";
  }
}
