import type { SpacetrackRow } from "./spacetrack";

/**
 * In-memory hold of a SATCAT payload that was already downloaded today.
 * Autoscale recycles lose this; there is no durable staging table, so a
 * process death after download still waits until the next UTC day rather
 * than sending a second Space-Track request.
 *
 * committedRows / storeComplete are in-memory only. A later day's payload
 * must never resume from a previous store's persisted progress.
 */
export interface PendingSatcat {
  rows: SpacetrackRow[];
  started: Date;
  prevFile: number | null;
  /** satcatLastRequestMs written by the session before the GET. */
  requestMs: number | null;
  committedRows: number;
  storeComplete: boolean;
}

let pending: PendingSatcat | null = null;

export function setPendingSatcat(next: PendingSatcat): void {
  pending = next;
}

export function getPendingSatcat(): PendingSatcat | null {
  return pending;
}

export function clearPendingSatcat(): void {
  pending = null;
}

export function markPendingSatcatProgress(committedRows: number): void {
  if (!pending) return;
  pending.committedRows = committedRows;
}

export function markPendingSatcatStored(): void {
  if (!pending) return;
  pending.storeComplete = true;
  pending.committedRows = pending.rows.length;
}
