/**
 * Hard kill switch for every outbound space-track.org request.
 *
 * Space-Track suspended the account on 2026-12-16 for API overuse. Until the
 * compliant single-client scheduler ships, nothing in this server may talk to
 * space-track.org unless SPACETRACK_ENABLED is set to exactly "true".
 * The default (unset, empty, "1", "TRUE", anything else) is OFF.
 *
 * No DB or network imports: safe to use from pure policy modules and tests.
 */

export function isSpacetrackEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env["SPACETRACK_ENABLED"] === "true";
}

export class SpacetrackDisabledError extends Error {
  constructor(where: string) {
    super(`space-track disabled (SPACETRACK_ENABLED != "true"): ${where} skipped, no request sent`);
    this.name = "SpacetrackDisabledError";
  }
}

/** Throw before any login or query when the kill switch is off. */
export function assertSpacetrackEnabled(where: string): void {
  if (!isSpacetrackEnabled()) throw new SpacetrackDisabledError(where);
}
