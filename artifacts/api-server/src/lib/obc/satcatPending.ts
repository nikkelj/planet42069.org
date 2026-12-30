import type { SpacetrackRow } from "./spacetrack";

/**
 * In-memory hold of a SATCAT payload that was already downloaded today.
 * Autoscale recycles lose this; there is no durable staging table, so a
 * process death after download still waits until the next UTC day rather
 * than sending a second Space-Track request.
 */
export interface PendingSatcat {
  rows: SpacetrackRow[];
  started: Date;
  prevFile: number | null;
  /** satcatLastRequestMs written before the GET; budget writes must match it. */
  requestMs: number | null;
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
