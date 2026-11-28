let activeRunId: string | null = null;

export function beginRun(runId: string): void {
  activeRunId = runId;
}

export function endRun(runId: string): void {
  if (activeRunId === runId) activeRunId = null;
}

export function isCurrentRun(runId: string): boolean {
  return activeRunId === runId;
}

export class StaleRunError extends Error {
  constructor() {
    super("stale run");
    this.name = "StaleRunError";
  }
}
