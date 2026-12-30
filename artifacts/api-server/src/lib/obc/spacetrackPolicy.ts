/**
 * Space-Track usage policy as pure functions (no DB, no network) so the
 * limits are unit-testable. Agreed with Space-Track after the 2026-12-16
 * suspension:
 *
 *  - gp class: ONE bulk request per hour, at HH:18 UTC (5-25 / 35-55 min
 *    window), CREATION_DATE > now-0.042, stored locally. A one-time full
 *    current-catalog load replaces the first slot's incremental pull.
 *  - satcat: ONE real pull per UTC day, at 17:42 UTC (after the ~17:00 upload),
 *    incremental by FILE. If no FILE is stored yet, one full pull seeds it.
 *    A run that dies before any Space-Track request is sent (DB checkout,
 *    login timeout) may retry later the same UTC day, after 17:42, inside
 *    the 5-25 / 35-55 windows, and not sooner than 20 minutes after the
 *    last attempt. A pull that was actually sent spends the day.
 *  - one login per run; no per-object queries; no gp_history; no retries
 *    inside a slot; no fetch on boot.
 */

export const SPACETRACK_BASE = "https://www.space-track.org";
export const LOGIN_PATH = "/ajaxauth/login";

export const GP_SLOT_MINUTE_UTC = 18;
export const SATCAT_SLOT_UTC = { hour: 17, minute: 42 } as const;
/** Second guard beside "one per UTC hour": attempts are at least this far apart. */
export const GP_MIN_SPACING_MS = 55 * 60_000;
/** Same-day satcat retry after a pre-request failure: wait out the slot. */
export const SATCAT_RETRY_MIN_SPACING_MS = 20 * 60_000;

export const GP_INCREMENTAL_PATH =
  "/basicspacedata/query/class/gp/decay_date/null-val/CREATION_DATE/%3Enow-0.042/format/json";
export const GP_INITIAL_PATH =
  "/basicspacedata/query/class/gp/decay_date/null-val/format/json";
export const SATCAT_SEED_PATH =
  "/basicspacedata/query/class/satcat/orderby/NORAD_CAT_ID%20asc/format/json";
const SATCAT_FILE_RE = /^\/basicspacedata\/query\/class\/satcat\/file\/%3E(\d+)\/format\/json$/;

export function satcatIncrementalPath(lastFile: number): string {
  if (!Number.isInteger(lastFile) || lastFile < 0) throw new Error(`bad satcat FILE number: ${lastFile}`);
  return `/basicspacedata/query/class/satcat/file/%3E${lastFile}/format/json`;
}

/** The only query paths the client will ever send. */
export function isAllowedPath(path: string): boolean {
  return path === GP_INCREMENTAL_PATH
    || path === GP_INITIAL_PATH
    || path === SATCAT_SEED_PATH
    || SATCAT_FILE_RE.test(path);
}

export interface SpacetrackBudget {
  gpLastAttemptMs: number | null;
  gpLastSuccessMs: number | null;
  gpInitialLoadDone: boolean;
  satcatLastAttemptMs: number | null;
  satcatLastSuccessMs: number | null;
  /**
   * When a satcat query was actually sent to Space-Track. Null means the
   * last attempt died before the request (DB / login) and a same-day retry
   * is still allowed.
   */
  satcatLastRequestMs: number | null;
  /** Highest satcat FILE number fully stored. Advanced only after a committed store. */
  satcatLastFile: number | null;
  /** Set on 401/403 or a rejected login. Only a manual reset clears it. */
  standDown: { atMs: number; reason: string } | null;
}

export const EMPTY_BUDGET: SpacetrackBudget = {
  gpLastAttemptMs: null,
  gpLastSuccessMs: null,
  gpInitialLoadDone: false,
  satcatLastAttemptMs: null,
  satcatLastSuccessMs: null,
  satcatLastRequestMs: null,
  satcatLastFile: null,
  standDown: null,
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function coerceBudget(v: unknown): SpacetrackBudget {
  if (v == null || typeof v !== "object") return { ...EMPTY_BUDGET };
  const o = v as Record<string, unknown>;
  const sd = o["standDown"] as { atMs?: unknown; reason?: unknown } | null | undefined;
  return {
    gpLastAttemptMs: num(o["gpLastAttemptMs"]),
    gpLastSuccessMs: num(o["gpLastSuccessMs"]),
    gpInitialLoadDone: o["gpInitialLoadDone"] === true,
    satcatLastAttemptMs: num(o["satcatLastAttemptMs"]),
    satcatLastSuccessMs: num(o["satcatLastSuccessMs"]),
    satcatLastRequestMs: num(o["satcatLastRequestMs"]),
    satcatLastFile: num(o["satcatLastFile"]),
    standDown: sd && typeof sd === "object" && num(sd.atMs) != null
      ? { atMs: num(sd.atMs)!, reason: typeof sd.reason === "string" ? sd.reason : "stand-down" }
      : null,
  };
}

export type Decision = { ok: true } | { ok: false; reason: string };

/** Space-Track asks for traffic 5-25 or 35-55 minutes past the hour. */
export function minuteAllowed(nowMs: number): boolean {
  const m = new Date(nowMs).getUTCMinutes();
  return (m >= 5 && m <= 25) || (m >= 35 && m <= 55);
}

const hourBucket = (ms: number) => Math.floor(ms / 3_600_000);
const dayBucket = (ms: number) => Math.floor(ms / 86_400_000);

export function gpDecision(b: SpacetrackBudget, nowMs: number): Decision {
  if (b.standDown) return { ok: false, reason: `stand-down since ${new Date(b.standDown.atMs).toISOString()}: ${b.standDown.reason}` };
  if (!minuteAllowed(nowMs)) return { ok: false, reason: "outside the 5-25/35-55 minute window" };
  if (b.gpLastAttemptMs != null) {
    if (hourBucket(b.gpLastAttemptMs) === hourBucket(nowMs)) return { ok: false, reason: "gp already attempted this UTC hour" };
    if (nowMs - b.gpLastAttemptMs < GP_MIN_SPACING_MS) return { ok: false, reason: "gp attempted less than 55 min ago" };
  }
  return { ok: true };
}

/** Today's 17:42:00 UTC slot, whether or not it is still in the future. */
export function satcatPrimarySlotMs(nowMs: number): number {
  const d = new Date(nowMs);
  d.setUTCHours(SATCAT_SLOT_UTC.hour, SATCAT_SLOT_UTC.minute, 0, 0);
  return d.getTime();
}

export function satcatDecision(b: SpacetrackBudget, nowMs: number): Decision {
  if (b.standDown) return { ok: false, reason: `stand-down since ${new Date(b.standDown.atMs).toISOString()}: ${b.standDown.reason}` };
  if (new Date(nowMs).getUTCHours() < SATCAT_SLOT_UTC.hour) return { ok: false, reason: "before the 17:00 UTC satcat upload" };
  if (!minuteAllowed(nowMs)) return { ok: false, reason: "outside the 5-25/35-55 minute window" };
  const attemptedToday = b.satcatLastAttemptMs != null && dayBucket(b.satcatLastAttemptMs) === dayBucket(nowMs);
  // Extra ticks after 17:00 must not pull before the daily 17:42 slot.
  if (!attemptedToday && nowMs < satcatPrimarySlotMs(nowMs)) {
    return { ok: false, reason: "before the 17:42 UTC satcat slot" };
  }
  if (b.satcatLastSuccessMs != null && dayBucket(b.satcatLastSuccessMs) === dayBucket(nowMs)) {
    return { ok: false, reason: "satcat already succeeded this UTC day" };
  }
  // A real Space-Track satcat query spends the download for the day.
  // A later tick may still persist an already-downloaded payload.
  if (b.satcatLastRequestMs != null && dayBucket(b.satcatLastRequestMs) === dayBucket(nowMs)) {
    return { ok: false, reason: "satcat already requested this UTC day" };
  }
  if (attemptedToday && b.satcatLastAttemptMs != null && nowMs - b.satcatLastAttemptMs < SATCAT_RETRY_MIN_SPACING_MS) {
    return { ok: false, reason: "satcat retry too soon after the last attempt" };
  }
  return { ok: true };
}

export function gpPathFor(b: SpacetrackBudget): string {
  return b.gpInitialLoadDone ? GP_INCREMENTAL_PATH : GP_INITIAL_PATH;
}

export function satcatPathFor(b: SpacetrackBudget): string {
  return b.satcatLastFile == null ? SATCAT_SEED_PATH : satcatIncrementalPath(b.satcatLastFile);
}

/**
 * True when today's SATCAT download was marked sent but the store never
 * committed. A later tick may persist a held payload; it must not download
 * again.
 */
export function satcatPersistPending(b: SpacetrackBudget, nowMs: number): boolean {
  if (b.standDown) return false;
  if (b.satcatLastRequestMs == null || dayBucket(b.satcatLastRequestMs) !== dayBucket(nowMs)) return false;
  if (b.satcatLastSuccessMs != null && dayBucket(b.satcatLastSuccessMs) === dayBucket(nowMs)) return false;
  return true;
}

/**
 * Keep retention deletes and catalog merge off the small DB while the daily
 * SATCAT seed/store is due. Horizon and prune limits stay unchanged.
 */
export function satcatQuietPeriod(nowMs: number): boolean {
  const d = new Date(nowMs);
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  return minutes >= 17 * 60 + 35 && minutes < 18 * 60 + 10;
}

/** Next HH:18:00 UTC strictly after nowMs. A boot never fetches immediately. */
export function nextGpSlotMs(nowMs: number): number {
  const d = new Date(nowMs);
  d.setUTCMinutes(GP_SLOT_MINUTE_UTC, 0, 0);
  let t = d.getTime();
  if (t <= nowMs) t += 3_600_000;
  return t;
}

/** Next 17:42:00 UTC strictly after nowMs. */
export function nextSatcatSlotMs(nowMs: number): number {
  const d = new Date(nowMs);
  d.setUTCHours(SATCAT_SLOT_UTC.hour, SATCAT_SLOT_UTC.minute, 0, 0);
  let t = d.getTime();
  if (t <= nowMs) t += 86_400_000;
  return t;
}

/** New stored FILE high-water mark after a batch; never moves backwards. */
export function maxFileNumber(prev: number | null, rows: { FILE?: string | number | null }[]): number | null {
  let max = prev;
  for (const r of rows) {
    const f = typeof r.FILE === "number" ? r.FILE : parseInt(String(r.FILE ?? ""), 10);
    if (Number.isInteger(f) && (max == null || f > max)) max = f;
  }
  return max;
}

export function isStandDownStatus(status: number): boolean {
  return status === 401 || status === 403;
}
