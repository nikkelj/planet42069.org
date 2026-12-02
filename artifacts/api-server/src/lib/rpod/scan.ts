import { currentPoolClient, db, poolDb, runWithDbClient } from "@workspace/db";
import { rpodEvents, rpodEventMembers, obcSyncLog } from "@workspace/db/schema";
import { sql, eq, and, inArray, lt, desc } from "drizzle-orm";
import { logger } from "../logger";
import { getLatestElsetsOrSkip, formatDbError, withAdvisoryLock, LOCK_RPOD_SCAN, ELSET_FUTURE_SLACK_MS, retryOnceOnTransient, retryTransactionBegin, retryTransientConnection, isTransientConnectionError, ensureAdvisoryLockClient, DB_CONNECT_RETRY_ATTEMPTS, DB_CONNECT_RETRY_DELAYS_MS, type LatestElset } from "../obc/tleArchive";
import { getSatcatFromStore } from "../obc/store";
import {
  MAX_RPOD_SCAN_MS, RPOD_ALERT_TIMEOUT_MS, RPOD_POST_SCREEN_TAIL_MS, RPOD_POST_SCREEN_STOP_WAIT_MS,
  withDeadline, cancelScanAttempt, markScanLogged, sgp4ShouldStop, screenStopDeadlineMs,
  isRpodScanHardCapError, dispositionAfterHardCap, catalogScreenCountsAsScreened,
  type ScreenedScanTally, type ScanAttemptFlag,
} from "./scanPolicy";
import {
  screenCandidatePairs, screenCoAlignedPairs, closeApproach, clusterPairs,
  DEFAULT_SCREEN, DEFAULT_COALIGNED, RPOD_MAX_RANGE_KM, RPOD_MAX_RELVEL_KM_S,
  COALIGNED_MAX_RANGE_KM, COALIGNED_MAX_RELVEL_KM_S, semiMajorAxisKm, minPhaseDiffDeg,
  hasUsableTleLines, tleEpochIsCurrent, yieldToEventLoop, SCREEN_YIELD_EVERY,
  alongTrackRulesOutRange,
  type ScreenElset, type FlaggedPair, type ScreenOptions, type ScreenStop,
} from "./screen";
import {
  selectEndedCoplanarIds, selectReopenCandidate, selectUnseenConjunctionIds, selectUnseenDockedIds,
  selectWindowStaleIds, stationKeepingRetireAllowed, reopenWindowMsForKind,
  COPLANAR_REOPEN_WINDOW_MS, CONJUNCTION_REOPEN_WINDOW_MS,
  DOCKED_REOPEN_WINDOW_MS, WINDOW_STALE_AFTER_MS,
} from "./retire";
import { isEscalation, type NewRpodEvent, type EscalatedRpodEvent } from "./alert";
import { deliverPolicyAlerts, type TrackedRpodEvent } from "./alertDispatch";
import { designatorFromTleLine1 } from "../obc/designator";
import { forceOf, type Force } from "./force";
import { isSuspectedCrossTag, type ElsetSnap } from "./maneuver";
import {
  DOCKED_MAX_RANGE_KM, DOCKED_MAX_RELVEL_KM_S, isDockedGeometry,
  isProvenSamePair, prioritizeSgp4Pairs, selectInterestingEvents, shouldStoreDocked,
  type InterestCatalogMeta,
} from "./interest";
import {
  argumentAndAnomaly, loadStationKeepingSamples, readStationKeepingAlertState,
  rpodKindsShareAFile, screenStationKeeping, stationKeepingAlertStep,
  stationKeepingLedgerKey, stationKeepingOptions, stationPairKey,
  type ElementSample, type StationKeepingCatalog, type StationKeepingHit,
  type StationKeepingQueuedAlert, type StationKeepingVerdict,
} from "./stationKeeping";

export {
  rpodScanIsDue, RPOD_SCAN_INTERVAL_MS, RPOD_SCAN_ERROR_RETRY_MS, RPOD_SCAN_CHECK_INTERVAL_MS, RPOD_SCAN_BOOT_DELAY_MS,
  MAX_RPOD_SCAN_MS, RPOD_ALERT_TIMEOUT_MS, RPOD_POST_SGP4_RESERVE_MS, sgp4ShouldStop, screenStopDeadlineMs,
  RPOD_POST_SCREEN_TAIL_MS, RPOD_POST_SCREEN_STOP_WAIT_MS,
  withDeadline, cancelScanAttempt, markScanLogged,
  isRpodScanHardCapError, dispositionAfterHardCap, catalogScreenCountsAsScreened, syncLogForHardCap,
} from "./scanPolicy";
export { DOCKED_MAX_RANGE_KM, DOCKED_MAX_RELVEL_KM_S, isDockedGeometry };

/**
 * RPOD scan orchestrator: pulls the latest archived elsets, runs the
 * screen → SGP4-diff → cluster pipeline, and upserts flagged events.
 *
 * Guardrails for catalog-scale runs:
 *  - only elsets fresher than ELSET_MAX_AGE feed the scan
 *  - same-launch pairs younger than DEPLOY_QUIET_DAYS are skipped
 *    (deployment dispersion is not proximity OPERATIONS)
 *  - SGP4 differencing is capped at MAX_SGP4_PAIRS per run; mixed-force
 *    pairs take the budget first, then tightest same-operator planes
 *  - same-plane pairs whose along-track phase cannot enter the range
 *    bubble are dropped before that budget (a Starlink plane otherwise
 *    fills it with approaches that are still thousands of km apart)
 *  - every pre-persist stage stops RPOD_POST_SGP4_RESERVE_MS before the
 *    hard cap so a long hour still persists what it found instead of
 *    logging "timed out before persist"
 *  - once that screen has a tally, the outer 25-minute cap does not store
 *    error / null. The persist / alert / retire tail finishes under
 *    RPOD_POST_SCREEN_TAIL_MS and the hour is success with that count
 *  - persist only interesting events (red paired with blue or neutral,
 *    exercise-flagged blue-on-blue, messy clusters, ultra-close
 *    near-misses, docked geometry, known stations) — see interest.ts
 *  - station keeping is a separate kind: a plane-matched red-versus-blue
 *    pair whose along-track offset stays inside the configured cap
 *    (default 1000 km). One elset per object is enough. History is sought
 *    only for those candidates, not per catalog object, and the drift-rate
 *    check runs only when a second sample exists. Existing classes are
 *    not relabeled.
 */

const ELSET_MAX_AGE_MS = 3 * 86400_000;
const DEPLOY_QUIET_DAYS = 60;
const MAX_SGP4_PAIRS = 1200;
/** Separate SGP4 budget for the co-aligned (coplanar shadowing) screen. */
const MAX_COALIGNED_SGP4_PAIRS = 1200;
/** Coplanar events merge on a wider window — they evolve over days, not hours. */
const COALIGNED_MERGE_WINDOW_MS = 24 * 3600_000;
const MEMBER_CAP = 5;

let scanInFlight: Promise<void> | null = null;

export function runRpodScan(): Promise<void> {
  if (scanInFlight) return scanInFlight;
  const started = new Date();
  const abort: ScanAbort = { cancelled: false, logged: false };
  scanInFlight = (async () => {
    try {
      await withAdvisoryLock(LOCK_RPOD_SCAN, "rpod-scan", async (client) => {
        // Persist used to dial a new pool client after SGP4. Idle clients
        // are gone by then (60s idle timeout), and that handshake is what
        // pg-pool aborts as "Connection terminated due to connection timeout".
        await runWithDbClient(client, async () => {
          const deadlineMs = Date.now() + MAX_RPOD_SCAN_MS;
          const scanPromise = doScan(deadlineMs, abort);
          try {
            await withDeadline(scanPromise, MAX_RPOD_SCAN_MS, "rpod-scan");
          } catch (err) {
            // withDeadline does not cancel doScan. A cap before the catalog
            // was screened still logs error / null (the hour retries). A cap
            // after the screen published a tally lets persist, alerts, and
            // retire finish; the sync-log row is success with that count.
            // Live 2026-11-18 17:09Z wrote events at 17:07Z and then stored
            // "rpod-scan timed out after 1500000ms" with lastScanEvents null.
            const timeoutError = formatDbError(err);
            if (isRpodScanHardCapError(err)) {
              const disposition = await dispositionAfterHardCap(
                abort.tally,
                timeoutError,
                scanPromise,
                abort,
                RPOD_POST_SCREEN_TAIL_MS,
                RPOD_POST_SCREEN_STOP_WAIT_MS,
              );
              if (disposition.kind === "keep") {
                if (disposition.failed) throw err;
                return;
              }
              if (disposition.kind === "write") {
                try {
                  if (disposition.via === "pool") {
                    abort.loggedStatus = disposition.row.status;
                    await insertRpodScanSyncLog(
                      {
                        status: disposition.row.status,
                        startedAt: started,
                        rowCount: disposition.row.rowCount,
                        error: disposition.row.error,
                      },
                      async (values) => { await poolDb.insert(obcSyncLog).values(values); },
                    );
                  } else if (cancelScanAttempt(abort)) {
                    await logScanRow(
                      disposition.row.status, started, disposition.row.rowCount, disposition.row.error, abort, true,
                    );
                  }
                } catch (logErr) {
                  logger.error({ err: logErr }, "rpod-scan: failed to write sync log");
                  throw err;
                }
                return;
              }
            }
            // Unscreened cap, or a failure that is not the outer timer.
            // Set cancelled so a late inner return cannot insert a second
            // row after the lock is released — but still write one row here,
            // or lastScanAt stays on the previous success.
            if (cancelScanAttempt(abort)) {
              await logScanRow("error", started, null, timeoutError, abort, true).catch((logErr) => {
                logger.error({ err: logErr }, "rpod-scan: failed to write sync log");
              });
            }
            throw err;
          }
        });
      });
    } catch (err) {
      // Lock checkout can fail before doScan (pool connect). That attempt
      // started; leave a row so lastScanAt cannot sit on the previous success.
      if (cancelScanAttempt(abort)) {
        await logScanRow("error", started, null, formatDbError(err), abort, true).catch((logErr) => {
          logger.error({ err: logErr }, "rpod-scan: failed to write sync log");
        });
      }
      throw err;
    }
  })().finally(() => { scanInFlight = null; });
  return scanInFlight;
}

export interface RpodScanSyncLogRow {
  status: "success" | "error";
  startedAt: Date;
  rowCount: number | null;
  error: string | null;
}

/**
 * Insert one rpod-scan sync-log row, retrying the live handshake-abort class.
 * The final failure throws — a brief flap must not look like a successful write,
 * or lastScanAt stays on the previous row for hours. A commit whose response
 * was lost can leave a second adjacent row; status reads the newest finishedAt.
 */
export async function insertRpodScanSyncLog(
  row: RpodScanSyncLogRow,
  insert: (values: RpodScanSyncLogRow & { source: "rpod-scan" }) => Promise<unknown> = async (values) => {
    try {
      await db.insert(obcSyncLog).values(values);
    } catch (err) {
      // The scan client can be dead after a socket destroy. Record the row
      // on the shared pool so lastScanAt still moves.
      if (currentPoolClient() == null || !isTransientConnectionError(err)) throw err;
      await poolDb.insert(obcSyncLog).values(values);
    }
  },
  delaysMs: readonly number[] = DB_CONNECT_RETRY_DELAYS_MS,
): Promise<void> {
  const error = row.error == null ? null : row.error.slice(0, 2000);
  await retryTransientConnection(
    "rpod-scan sync log",
    () => insert({ ...row, source: "rpod-scan", error }),
    DB_CONNECT_RETRY_ATTEMPTS,
    delaysMs,
  );
}

/**
 * Latest rpod-scan sync-log finishedAt, or null if none. Cheap LIMIT 1.
 * Transient connect errors are retried; a hard failure after that still throws
 * so the scheduler tick can log it and try again next interval.
 */
export async function latestRpodScanFinishedAtMs(
  read: () => Promise<Array<{ finishedAt: Date | null }>> = async () =>
    db
      .select({ finishedAt: obcSyncLog.finishedAt })
      .from(obcSyncLog)
      .where(eq(obcSyncLog.source, "rpod-scan"))
      .orderBy(desc(obcSyncLog.finishedAt))
      .limit(1),
  delaysMs: readonly number[] = DB_CONNECT_RETRY_DELAYS_MS,
): Promise<number | null> {
  const fresh = await latestRpodScanFreshness(
    async () => {
      const rows = await read();
      return rows.map((row) => ({ finishedAt: row.finishedAt, status: null }));
    },
    delaysMs,
  );
  return fresh.finishedAtMs;
}

export interface RpodScanFreshness {
  finishedAtMs: number | null;
  status: string | null;
}

/**
 * Newest rpod-scan sync-log row. `status` is how the scheduler tells an
 * error (retry after RPOD_SCAN_ERROR_RETRY_MS) from a success (wait an hour).
 * Transient connect errors are retried; a hard failure after that still throws
 * so the scheduler tick can log it and try again next interval.
 */
export async function latestRpodScanFreshness(
  read: () => Promise<Array<{ finishedAt: Date | null; status: string | null }>> = async () =>
    db
      .select({ finishedAt: obcSyncLog.finishedAt, status: obcSyncLog.status })
      .from(obcSyncLog)
      .where(eq(obcSyncLog.source, "rpod-scan"))
      .orderBy(desc(obcSyncLog.finishedAt))
      .limit(1),
  delaysMs: readonly number[] = DB_CONNECT_RETRY_DELAYS_MS,
): Promise<RpodScanFreshness> {
  const [row] = await retryTransientConnection(
    "rpod-scan freshness",
    read,
    DB_CONNECT_RETRY_ATTEMPTS,
    delaysMs,
  );
  const t = row?.finishedAt?.getTime();
  return {
    finishedAtMs: t != null && Number.isFinite(t) ? t : null,
    status: row?.status ?? null,
  };
}

function throwIfScanDeadline(deadlineMs: number, where: string, abort?: ScanAbort): void {
  if (abort?.cancelled) throw new Error(`rpod-scan cancelled ${where}`);
  if (Date.now() > deadlineMs) throw new Error(`rpod-scan timed out ${where}`);
}

function screenBudgetWarnings(
  stage1Truncated: boolean,
  coTruncated: boolean,
  sgp4Truncated: boolean,
  skNotes: string[],
): string[] {
  const warnings = [...skNotes];
  if (stage1Truncated || coTruncated) warnings.push("screen stopped early to leave time for persist");
  if (sgp4Truncated) warnings.push("sgp4 stopped early to stay inside the scan deadline");
  return warnings;
}

/**
 * Publish the screened tally before any await the outer cap might win.
 * Updates the same object when one was already published: the hard-cap
 * waiter holds that reference and reads the count when it writes.
 */
function publishScanTally(
  abort: ScanAbort,
  input: Parameters<typeof catalogScreenCountsAsScreened>[0] & { warnings: string[] },
): void {
  const catalogScreened = catalogScreenCountsAsScreened(input);
  if (abort.tally) {
    abort.tally.catalogScreened = catalogScreened;
    abort.tally.rowCount = input.rowCount;
    abort.tally.warnings = input.warnings;
    return;
  }
  abort.tally = { catalogScreened, rowCount: input.rowCount, warnings: input.warnings };
}

type ScanAbort = ScanAttemptFlag & {
  /** Set once the catalog walk has a persistable tally. Read by the hard cap. */
  tally?: ScreenedScanTally;
  /** Which row logScanRow claimed, so a hard cap can tell success from error. */
  loggedStatus?: "success" | "error";
};

interface CatalogMeta extends InterestCatalogMeta {
  launchTag: string | null;
  ldate: string | null;
  opOrbit: string | null;
}

/** Both objects are active payloads (shadowing needs two spacecraft, not debris/stages). */
function isPayloadPair(a: number, b: number, meta: Map<number, CatalogMeta>): boolean {
  return meta.get(a)?.objectClass === "P" && meta.get(b)?.objectClass === "P";
}

/** Same launch, any age — co-launched formations are routine, not RPOD. */
function isSameLaunch(a: number, b: number, meta: Map<number, CatalogMeta>): boolean {
  const la = meta.get(a)?.launchTag;
  const lb = meta.get(b)?.launchTag;
  return la != null && lb != null && la === lb;
}

async function loadCatalogMeta(): Promise<Map<number, CatalogMeta>> {
  const map = new Map<number, CatalogMeta>();
  try {
    const entries = await getSatcatFromStore();
    const launchStateByTag = new Map<string, string>();
    for (const e of entries) {
      if (!e.launchTag || !e.state || e.objectClass !== "P") continue;
      if (!launchStateByTag.has(e.launchTag)) launchStateByTag.set(e.launchTag, e.state);
    }
    for (const e of entries) {
      if (e.satno != null) {
        map.set(e.satno, {
          launchTag: e.launchTag ?? null,
          ldate: e.ldate,
          opOrbit: e.opOrbit ?? null,
          name: e.name ?? e.plName ?? null,
          objectClass: e.objectClass ?? null,
          owner: e.owner ?? null,
          state: e.state ?? null,
          gunterOperator: e.gunterOperator ?? null,
          gunterNation: e.gunterNation ?? null,
          launchState: e.launchTag ? launchStateByTag.get(e.launchTag) ?? null : null,
        });
      }
    }
  } catch (err) {
    logger.warn({ err }, "rpod-scan: catalog meta unavailable, proceeding without launch filtering");
  }
  return map;
}

function toScreenElset(e: LatestElset): ScreenElset {
  return {
    norad: e.norad,
    epochMs: new Date(e.epoch).getTime(),
    line1: e.line1,
    line2: e.line2,
    incDeg: e.incDeg,
    raanDeg: e.raanDeg,
    eccentricity: e.eccentricity,
    meanMotionRevPerDay: e.meanMotionRevPerDay,
  };
}

function pairKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function isSameFreshLaunch(a: number, b: number, meta: Map<number, CatalogMeta>, nowMs: number): boolean {
  const ma = meta.get(a);
  const mb = meta.get(b);
  if (!ma?.launchTag || !mb?.launchTag || ma.launchTag !== mb.launchTag) return false;
  const t = ma.ldate ? Date.parse(ma.ldate) : NaN;
  return Number.isFinite(t) && nowMs - t < DEPLOY_QUIET_DAYS * 86400_000;
}

function elementFromElset(e: ScreenElset): ElementSample | null {
  const ang = argumentAndAnomaly(e.line2);
  if (!ang) return null;
  return {
    norad: e.norad,
    epochMs: e.epochMs,
    incDeg: e.incDeg,
    raanDeg: e.raanDeg,
    eccentricity: e.eccentricity,
    argPerigeeDeg: ang.argPerigeeDeg,
    meanAnomalyDeg: ang.meanAnomalyDeg,
    meanMotionRevPerDay: e.meanMotionRevPerDay,
  };
}

function stationCatalog(
  meta: Map<number, CatalogMeta>,
  forceOfNorad: (norad: number) => Force,
): Map<number, StationKeepingCatalog> {
  const out = new Map<number, StationKeepingCatalog>();
  for (const [norad, row] of meta) {
    out.set(norad, {
      force: forceOfNorad(norad),
      payload: row.objectClass === "P",
      launchTag: row.launchTag,
    });
  }
  return out;
}

function stationKeepingCluster(hit: StationKeepingHit): ReturnType<typeof clusterPairs>[number] {
  const v = hit.verdict;
  const rel = Math.abs(v.driftKmPerDay) / 86400;
  const members = [hit.a, hit.b].sort((x, y) => x - y);
  return {
    members,
    pairs: [{ a: hit.a, b: hit.b, minRangeKm: v.offsetKm, relVelKmS: rel, tcaMs: v.latestEpochMs }],
    minRangeKm: v.offsetKm,
    relVelKmS: rel,
    tcaMs: v.latestEpochMs,
    windowStartMs: v.spanStartMs,
    windowEndMs: v.latestEpochMs + 6 * 3600_000,
    hitCap: false,
  };
}

/** Let HTTP (e.g. GET /rpod/status) run between sync SGP4 pair diffs. */
async function sgp4FlagPairs(
  pairs: { a: ScreenElset; b: ScreenElset }[],
  nowMs: number,
  maxRangeKm: number,
  maxRelVelKmS: number,
  deadlineMs: number,
  abort?: ScanAbort,
  truncated?: { current: boolean },
): Promise<FlaggedPair[]> {
  const flagged: FlaggedPair[] = [];
  for (let i = 0; i < pairs.length; i++) {
    // Leave the reserve for cluster / persist / alerts / retire. Stopping
    // here keeps pairs already flagged; throwing at the hard cap would
    // discard them ("rpod-scan timed out before persist").
    if (sgp4ShouldStop(Date.now(), deadlineMs)) {
      if (truncated) truncated.current = true;
      logger.warn({ done: i, total: pairs.length }, "rpod-scan: stopping SGP4 to leave time for persist");
      break;
    }
    throwIfScanDeadline(deadlineMs, "during SGP4", abort);
    const { a, b } = pairs[i];
    try {
      const ca = closeApproach(a, b, nowMs, DEFAULT_SCREEN.windowMs);
      if (ca && ca.minRangeKm <= maxRangeKm && ca.relVelKmS <= maxRelVelKmS) {
        flagged.push({ a: a.norad, b: b.norad, minRangeKm: ca.minRangeKm, relVelKmS: ca.relVelKmS, tcaMs: ca.tcaMs });
      }
    } catch (err) {
      logger.warn({ err: String(err), a: a.norad, b: b.norad }, "rpod-scan: closeApproach skipped pair");
    }
    await yieldToEventLoop();
  }
  return flagged;
}

const CONJ_PHASE_SLACK_DEG = DEFAULT_SCREEN.maxRaanDiffDeg + DEFAULT_SCREEN.maxIncDiffDeg;
const COALIGNED_PHASE_SLACK_DEG = DEFAULT_COALIGNED.maxRaanDiffDeg + DEFAULT_COALIGNED.maxIncDiffDeg;

/**
 * Connection loss and statement/read timeouts mean the hour did not screen.
 * Logging success with 0 events used to consume the hour (live 2026-10-21
 * degraded scans). Those failures should retry. An ordinary skip warning
 * ("not enough elsets") stays a success row.
 */
export function elsetFetchFailureShouldRetryScan(warning: string): boolean {
  // isTransientConnectionError covers the live "not queryable" string. A
  // statement or query-read timeout is not a dead socket, but the hour was
  // still not screened, so the scheduler must retry it too.
  if (isTransientConnectionError(warning)) return true;
  // A missing pointer table used to fall through to the catalog-wide history
  // probe. Refusing that probe must still fail the hour (so it retries)
  // rather than log success with 0 events.
  // The 30s client deadline is the same class: the hour did not screen.
  // Live 2026-10-23 02:35Z stored it as success / 0 events because this
  // regex did not match "client deadline" (isTransientConnectionError does
  // not either, so the fetch is not immediately re-run on the wedged host).
  return /statement timeout|query read timeout|client deadline|could not be reacquired|refusing full-catalog history probe/i.test(warning);
}

/**
 * A dead lock socket is not a bad event. Soft-skipping it logged the hour
 * as success (or burned it on one not-queryable select). Connection loss
 * and a failed lock reacquire abort the scan so the scheduler retries.
 */
export function rethrowIfConnectionLost(err: unknown): void {
  if (isTransientConnectionError(err)) throw err instanceof Error ? err : new Error(formatDbError(err));
  if (/could not be reacquired/i.test(formatDbError(err))) {
    throw err instanceof Error ? err : new Error(formatDbError(err));
  }
}

async function doScan(deadlineMs: number, abort: ScanAbort): Promise<void> {
  const started = new Date();
  const nowMs = Date.now();
  try {
    throwIfScanDeadline(deadlineMs, "before elset fetch", abort);
    const [loaded, meta] = await Promise.all([
      getLatestElsetsOrSkip(nowMs - ELSET_MAX_AGE_MS, nowMs + ELSET_FUTURE_SLACK_MS),
      loadCatalogMeta(),
    ]);
    if (loaded.warning) {
      if (elsetFetchFailureShouldRetryScan(loaded.warning)) {
        // A connection or statement timeout used to log success with 0
        // events, which consumed the hour. Fail so the scheduler retries.
        throw new Error(loaded.warning);
      }
      await logScanRow("success", started, 0, loaded.warning, abort);
      logger.warn({ warning: loaded.warning }, "rpod-scan: skipping hour after elset fetch failure");
      return;
    }
    const latest = loaded.rows;
    if (latest.length < 2) {
      // Must write a sync-log row: a skip with no row leaves lastScanAt on
      // the previous success, which looks like a stuck scanner.
      await logScanRow("success", started, 0, `not enough archived elsets yet (${latest.length})`, abort);
      logger.info({ elsets: latest.length }, "rpod-scan: not enough archived elsets yet, skipping");
      return;
    }
    const elsets = latest.map(toScreenElset).filter((e) =>
      hasUsableTleLines(e)
      && Number.isFinite(e.epochMs) && e.epochMs <= nowMs + ELSET_FUTURE_SLACK_MS
      && tleEpochIsCurrent(e.line1, nowMs),
    );
    if (elsets.length < 2) {
      await logScanRow("success", started, 0, `not enough usable elsets (${elsets.length} of ${latest.length} fetched)`, abort);
      logger.info({ fetched: latest.length, usable: elsets.length }, "rpod-scan: not enough usable elsets, skipping");
      return;
    }
    const byNorad = new Map(elsets.map((e) => [e.norad, e]));
    // Catalog intl_des is often null until the GCAT piece backfill. The TLE
    // line carries the same designator, which is what co-launch filtering needs.
    for (const e of elsets) {
      const tag = designatorFromTleLine1(e.line1)?.launchTag ?? null;
      if (!tag) continue;
      const m = meta.get(e.norad);
      if (m) { if (!m.launchTag) m.launchTag = tag; }
      else meta.set(e.norad, {
        launchTag: tag, ldate: null, opOrbit: null, name: null, objectClass: null,
        owner: null, state: null, gunterOperator: null, gunterNation: null, launchState: null,
      });
    }

    // Stage 1. Screens stop at the persist reserve and return pairs already
    // accepted. Throwing here used to drop the hour before persist.
    const planeScore = (p: { a: ScreenElset; b: ScreenElset }) =>
      Math.abs(p.a.incDeg - p.b.incDeg) + Math.abs(p.a.meanMotionRevPerDay - p.b.meanMotionRevPerDay) * 4;
    const sgp4Truncated = { current: false };
    const stage1Stop: ScreenStop = { truncated: false };
    const screenDeadlineMs = screenStopDeadlineMs(deadlineMs);
    let stage1Invoked = false;
    let stage1Pairs: { a: ScreenElset; b: ScreenElset }[] = [];
    if (!sgp4ShouldStop(Date.now(), deadlineMs)) {
      stage1Invoked = true;
      stage1Pairs = await screenCandidatePairs(elsets, DEFAULT_SCREEN, SCREEN_YIELD_EVERY, screenDeadlineMs, undefined, stage1Stop);
    } else {
      stage1Stop.truncated = true;
    }
    if (stage1Stop.truncated) sgp4Truncated.current = true;
    let candidates = stage1Pairs
      .filter((p) => !isSameFreshLaunch(p.a.norad, p.b.norad, meta, nowMs))
      // Same-plane housekeeping never enters the 30 km bubble. Drop it
      // before the SGP4 cap so the budget is spent on pairs that can.
      .filter((p) => !alongTrackRulesOutRange(
        p.a, p.b, nowMs, DEFAULT_SCREEN.windowMs, RPOD_MAX_RANGE_KM, CONJ_PHASE_SLACK_DEG,
      ));
    // Mixed-force pairs take the SGP4 budget first so Starlink housekeeping
    // cannot crowd red-vs-blue approaches off the hour.
    if (candidates.length > MAX_SGP4_PAIRS) {
      candidates = prioritizeSgp4Pairs(candidates, meta, MAX_SGP4_PAIRS, planeScore);
    }

    // Stage 2 — yield between pairs so GET /api/rpod/status can still flush.
    const flagged = await sgp4FlagPairs(
      candidates, nowMs, RPOD_MAX_RANGE_KM, RPOD_MAX_RELVEL_KM_S, deadlineMs, abort, sgp4Truncated,
    );

    // Co-aligned (coplanar shadowing) screen: same plane + same radial shell,
    // slowly drifting in phase. The 30 km bubble rarely closes for these, so
    // they're flagged on geometry with loose range/velocity caps instead.
    // Skipped once the persist reserve is reached — running it into the hard
    // cap is what stored "rpod-scan timed out before persist".
    const flaggedKeys = new Set(flagged.map((f) => pairKey(f.a, f.b)));
    const coStop: ScreenStop = { truncated: false };
    let coInvoked = false;
    let coRaw: { a: ScreenElset; b: ScreenElset }[] = [];
    if (!sgp4ShouldStop(Date.now(), deadlineMs)) {
      coInvoked = true;
      coRaw = await screenCoAlignedPairs(elsets, DEFAULT_COALIGNED, nowMs, SCREEN_YIELD_EVERY, screenDeadlineMs, coStop);
    } else {
      coStop.truncated = true;
    }
    if (coStop.truncated) sgp4Truncated.current = true;
    let coCandidates = coRaw
      .filter((p) => isPayloadPair(p.a.norad, p.b.norad, meta))
      .filter((p) => !isSameLaunch(p.a.norad, p.b.norad, meta))
      // Slow same-plane neighbor screen only. Same-constellation still
      // goes through the conjunction path for crossing / near-miss / cluster.
      .filter((p) => !isProvenSamePair(p.a.norad, p.b.norad, meta))
      .filter((p) => !flaggedKeys.has(pairKey(p.a.norad, p.b.norad)))
      .filter((p) => !alongTrackRulesOutRange(
        p.a, p.b, nowMs, DEFAULT_COALIGNED.windowMs, COALIGNED_MAX_RANGE_KM, COALIGNED_PHASE_SLACK_DEG,
      ));
    if (coCandidates.length > MAX_COALIGNED_SGP4_PAIRS) {
      // Tightest co-alignment first: plane deltas + shell separation + in-track phase.
      coCandidates = coCandidates
        .map((p) => ({
          p,
          score:
            Math.abs(p.a.incDeg - p.b.incDeg) +
            Math.abs(((p.a.raanDeg - p.b.raanDeg + 540) % 360) - 180) +
            Math.abs(semiMajorAxisKm(p.a.meanMotionRevPerDay) - semiMajorAxisKm(p.b.meanMotionRevPerDay)) / 10 +
            minPhaseDiffDeg(p.a, p.b, nowMs, DEFAULT_COALIGNED.windowMs) / DEFAULT_COALIGNED.maxPhaseDiffDeg,
        }))
        .sort((x, y) => x.score - y.score)
        .slice(0, MAX_COALIGNED_SGP4_PAIRS)
        .map((x) => x.p);
    }
    const coFlagged = await sgp4FlagPairs(
      coCandidates, nowMs, COALIGNED_MAX_RANGE_KM, COALIGNED_MAX_RELVEL_KM_S, deadlineMs, abort, sgp4Truncated,
    );

    // Stage 3 + widened scan for capped clusters
    let events = clusterPairs(flagged, MEMBER_CAP);
    if (!sgp4ShouldStop(Date.now(), deadlineMs)) {
      for (const ev of events) {
        if (!ev.hitCap) continue;
        // Big messy event: re-screen every member against the FULL fresh-elset
        // set with relaxed plane margins so no participant is missed.
        const relaxed: ScreenOptions = { ...DEFAULT_SCREEN, maxIncDiffDeg: 1.2, maxRaanDiffDeg: 3, maxMeanMotionDiff: 0.8 };
        const memberSet = new Set(ev.members);
        const neighborhood = elsets.filter((e) => {
          if (memberSet.has(e.norad)) return true;
          return ev.members.some((m) => {
            const me = byNorad.get(m);
            return me != null &&
              Math.abs(me.incDeg - e.incDeg) <= relaxed.maxIncDiffDeg &&
              Math.abs(me.meanMotionRevPerDay - e.meanMotionRevPerDay) <= relaxed.maxMeanMotionDiff;
          });
        });
        const wideFlaggedKeys = new Set(flagged.map((f) => pairKey(f.a, f.b)));
        const wideSlack = relaxed.maxRaanDiffDeg + relaxed.maxIncDiffDeg;
        const wideStop: ScreenStop = { truncated: false };
        // Anchor on the event members. Screening the whole neighborhood
        // all-pairs the shell (and any high-e elset in it) for a 5-craft cluster.
        const widePairs = (await screenCandidatePairs(neighborhood, relaxed, SCREEN_YIELD_EVERY, screenStopDeadlineMs(deadlineMs), memberSet, wideStop))
          .filter((p) => memberSet.has(p.a.norad) || memberSet.has(p.b.norad))
          .filter((p) => !isSameFreshLaunch(p.a.norad, p.b.norad, meta, nowMs))
          .filter((p) => !wideFlaggedKeys.has(pairKey(p.a.norad, p.b.norad)))
          .filter((p) => !alongTrackRulesOutRange(
            p.a, p.b, nowMs, relaxed.windowMs, RPOD_MAX_RANGE_KM, wideSlack,
          ))
          .slice(0, 400);
        if (wideStop.truncated) sgp4Truncated.current = true;
        flagged.push(...await sgp4FlagPairs(
          widePairs, nowMs, RPOD_MAX_RANGE_KM, RPOD_MAX_RELVEL_KM_S, deadlineMs, abort, sgp4Truncated,
        ));
        // Re-cluster once after all widened pairs are in.
        events = clusterPairs(flagged, MEMBER_CAP);
        break;
      }
    } else if (events.some((ev) => ev.hitCap)) {
      sgp4Truncated.current = true;
    }

    const coEvents = clusterPairs(coFlagged, MEMBER_CAP, COALIGNED_MERGE_WINDOW_MS);

    // Interesting-only filter is pure. Publish a tally before station-keeping
    // so a hard cap during that history read still sees a screened catalog.
    // Boring same-operator routine RPOD must not land in rpod_events.
    const conjKept = selectInterestingEvents(events, meta);
    const coKept = selectInterestingEvents(coEvents, meta);
    const interestStats = {
      conjunction: conjKept.stats,
      coplanar: coKept.stats,
    };
    const tallyInput = {
      stage1Invoked,
      stage1Pairs: stage1Pairs.length,
      stage1Truncated: stage1Stop.truncated,
      coInvoked,
      coPairs: coRaw.length,
      coTruncated: coStop.truncated,
    };
    publishScanTally(abort, {
      ...tallyInput,
      skRan: false,
      rowCount: conjKept.kept.length + coKept.kept.length,
      warnings: screenBudgetWarnings(stage1Stop.truncated, coStop.truncated, sgp4Truncated.current, []),
    });

    // Station keeping uses the latest elsets already loaded, then one
    // bounded history seek for the red-versus-blue plane matches. It does
    // not relabel a pair this hour already flagged as conjunction or coplanar.
    // The old 20s gate started the history read inside the persist reserve
    // (alerts alone need 45s) and the seek had no statement timeout.
    const skOpts = stationKeepingOptions();
    let skEvents: ReturnType<typeof clusterPairs> = [];
    const skGeom = new Map<string, StationKeepingVerdict>();
    let skRan = false;
    let skScreenHits = 0;
    const skNotes: string[] = [];
    if (!sgp4ShouldStop(Date.now(), deadlineMs)) {
      try {
        const samples: ElementSample[] = [];
        for (const e of elsets) {
          const sample = elementFromElset(e);
          if (sample) samples.push(sample);
        }
        const forceOfNoradEarly = (norad: number): Force => {
          const m = meta.get(norad);
          return forceOf({
            name: m?.name, owner: m?.owner, state: m?.state, gunterNation: m?.gunterNation,
            objectClass: m?.objectClass, launchState: m?.launchState,
          });
        };
        const sampleByNorad = new Map(samples.map((s) => [s.norad, s]));
        const screened = await screenStationKeeping({
          latest: samples,
          catalog: stationCatalog(meta, forceOfNoradEarly),
          excludePairs: new Set([...flagged, ...coFlagged].map((f) => pairKey(f.a, f.b))),
          nowMs,
          opts: skOpts,
          loadHistory: (norads, sinceMs, untilMs, limit) => loadStationKeepingSamples(norads, sinceMs, untilMs, limit),
        });
        for (const hit of screened.hits) {
          const a = sampleByNorad.get(hit.a);
          const b = sampleByNorad.get(hit.b);
          if (a && b && isSuspectedCrossTag(a, b)) continue;
          skEvents.push(stationKeepingCluster(hit));
          skGeom.set(stationPairKey(hit.a, hit.b), hit.verdict);
        }
        skScreenHits = screened.hits.length;
        skRan = true;
        if (screened.capped) skNotes.push(`station-keeping history capped at ${skOpts.pairCap} pairs`);
      } catch (err) {
        rethrowIfConnectionLost(err);
        skNotes.push(`station-keeping: ${formatDbError(err)}`.slice(0, 300));
        logger.warn({ err }, "rpod-scan: station-keeping screen failed");
      }
    } else {
      skNotes.push("skipped station-keeping to stay inside the scan deadline");
    }

    publishScanTally(abort, {
      ...tallyInput,
      skRan,
      rowCount: conjKept.kept.length + coKept.kept.length + skEvents.length,
      warnings: screenBudgetWarnings(stage1Stop.truncated, coStop.truncated, sgp4Truncated.current, skNotes),
    });

    // Persist what this hour already flagged. The hard cap used to throw
    // here ("rpod-scan timed out before persist") and store lastScanEvents
    // null after screening had finished. The outer cap does not set
    // cancelled until RPOD_POST_SCREEN_TAIL_MS has elapsed, so a screened
    // hour still persists. This return is the unscreened abort (and a tail
    // that is still stuck when that budget finally runs out).
    if (abort.cancelled) return;
    const crossTagPairs = new Set<string>();
    for (const p of [...flagged, ...coFlagged]) {
      const a = byNorad.get(p.a);
      const b = byNorad.get(p.b);
      if (a && b && isSuspectedCrossTag(a, b)) crossTagPairs.add(pairKey(p.a, p.b));
    }
    const elsetEpochs = new Map<number, number>(elsets.map((e) => [e.norad, e.epochMs]));
    const forceOfNorad = (norad: number): Force => {
      const m = meta.get(norad);
      return forceOf({
        name: m?.name, owner: m?.owner, state: m?.state, gunterNation: m?.gunterNation,
        objectClass: m?.objectClass, launchState: m?.launchState,
      });
    };
    const forceByNorad = new Map<number, Force>();
    for (const norad of meta.keys()) forceByNorad.set(norad, forceOfNorad(norad));
    const persistOpts = {
      crossTagPairs, elsetEpochs, forceOfNorad,
      shouldStop: () => abort.cancelled,
    };
    const conjResult = await persistEvents(conjKept.kept, "conjunction", persistOpts);
    if (abort.cancelled) return;
    const coResult = await persistEvents(coKept.kept, "coplanar", persistOpts);
    if (abort.cancelled) return;
    const skResult = await persistEvents(skEvents, "station-keeping", {
      ...persistOpts,
      stationKeeping: skGeom,
      stationKeepingSignificantKm: skOpts.significantChangeKm,
    });
    if (abort.cancelled) return;
    const warnings = [
      ...conjResult.errors,
      ...coResult.errors,
      ...skResult.errors,
      ...screenBudgetWarnings(stage1Stop.truncated, coStop.truncated, sgp4Truncated.current, skNotes),
    ];
    // Alert on genuinely NEW cases (never routine updates/reopens), plus
    // one follow-up when an ACTIVE case escalates (min range tightening
    // sharply). Failures are swallowed inside — posting must never fail
    // the scan.
    const elsetSnaps = new Map<number, ElsetSnap>(elsets.map((e) => [e.norad, e]));
    try {
      await withDeadline(
        deliverPolicyAlerts({
          tracked: [...conjResult.tracked, ...coResult.tracked],
          escalated: [...conjResult.escalated, ...coResult.escalated],
          stationKeeping: skResult.stationAlerts,
          meta,
          elsets: elsetSnaps,
          nowMs,
        }),
        RPOD_ALERT_TIMEOUT_MS,
        "rpod-alert",
      );
    } catch (err) {
      warnings.push(`alerts: ${String(err)}`.slice(0, 300));
      logger.warn({ err }, "rpod-scan: alert posting failed");
    }
    if (abort.cancelled) return;
    for (const [label, fn] of [
      ["reclassify", () => reclassifyDockedEvents(forceByNorad)],
      ["markStale", markStaleEvents],
    ] as const) {
      try {
        await fn();
      } catch (err) {
        rethrowIfConnectionLost(err);
        warnings.push(`${label}: ${String(err)}`.slice(0, 300));
        logger.warn({ err }, `rpod-scan: ${label} failed (scan otherwise ok)`);
      }
    }
    if (abort.cancelled) return;
    // A partial SGP4 pass did not re-see every coplanar pair. Retire uses
    // lastSeenAt, so ending cases off a truncated hour would drop shadowers
    // the scan simply did not get to.
    if (sgp4Truncated.current) {
      warnings.push("skipped coplanar retire after partial sgp4");
    } else {
      try {
        await retireDriftedCoplanarEvents();
      } catch (err) {
        rethrowIfConnectionLost(err);
        warnings.push(`retireCoplanar: ${String(err)}`.slice(0, 300));
        logger.warn({ err }, "rpod-scan: retireCoplanar failed (scan otherwise ok)");
      }
      try {
        await retireUnseenConjunctions();
      } catch (err) {
        rethrowIfConnectionLost(err);
        warnings.push(`retireConjunction: ${String(err)}`.slice(0, 300));
        logger.warn({ err }, "rpod-scan: retireConjunction failed (scan otherwise ok)");
      }
    }
    // Station keeping does not use the SGP4 budget. Retire it only on an
    // hour that actually screened it, so a skipped hour cannot end a hold.
    // Zero hits and zero persisted events is a hollow success: lastSeenAt
    // was not refreshed, and ending holds from it is how a plane-gate miss
    // closed event 2575.
    if (skRan && stationKeepingRetireAllowed(skScreenHits, skResult.tracked.length)) {
      try {
        await retireDriftedStationKeepingEvents();
      } catch (err) {
        rethrowIfConnectionLost(err);
        warnings.push(`retireStationKeeping: ${String(err)}`.slice(0, 300));
        logger.warn({ err }, "rpod-scan: retireStationKeeping failed (scan otherwise ok)");
      }
    } else if (skRan) {
      warnings.push("skipped station-keeping retire after an empty screen");
    }
    await logScanRow(
      "success",
      started,
      conjKept.kept.length + coKept.kept.length + skEvents.length,
      warnings.length ? warnings.join("; ").slice(0, 2000) : undefined,
      abort,
    );
    logger.info(
      {
        elsets: elsets.length,
        candidates: candidates.length,
        flaggedPairs: flagged.length,
        events: events.length,
        interestingEvents: conjKept.kept.length,
        coCandidates: coCandidates.length,
        coplanarEvents: coEvents.length,
        interestingCoplanar: coKept.kept.length,
        stationKeeping: skEvents.length,
        interest: interestStats,
      },
      "rpod-scan: complete",
    );
  } catch (err) {
    // The outer waiter has claimed the sync-log row, or it will write the
    // screened success row on this client once we return. Returning
    // (instead of rethrowing) keeps doScan from rejecting and skips a
    // second row.
    if (abort.cancelled) return;
    await logScanRow("error", started, null, formatDbError(err), abort).catch((logErr) => {
      logger.error({ err: logErr }, "rpod-scan: failed to write sync log");
    });
    logger.error({ err }, "rpod-scan: failed");
    throw err; // propagate so the scheduler can schedule a short retry
  }
}

async function logScanRow(
  status: "success" | "error",
  startedAt: Date,
  rowCount: number | null,
  error?: string,
  abort?: ScanAbort,
  force = false,
) {
  // Already claimed: the in-flight insert is retrying, or it already finished.
  // A second insert would duplicate the row or burn another flap's worth of dials.
  if (abort?.logged) return;
  if (abort?.cancelled && !force) return;
  // Set before the insert so a deadline firing mid-write does not add another row.
  if (abort) {
    markScanLogged(abort);
    abort.loggedStatus = status;
  }
  await insertRpodScanSyncLog({ status, startedAt, rowCount, error: error ?? null });
}

/**
 * Upsert: an incoming event matches an existing ACTIVE event of the same
 * kind when they share ≥2 members — for conjunctions, additionally the TCAs
 * must be within 24h (discrete approaches); coplanar shadowing events match
 * on membership alone since they persist for weeks with a moving "TCA".
 *
 * Coplanar events additionally check recently-ENDED cases: if the same pair
 * (≥2 shared members) closed ranks again within COPLANAR_REOPEN_WINDOW_MS
 * of ending, the old case is REACTIVATED (same RPOD number, reopenCount
 * incremented) instead of opening a fresh case, keeping repeat offenders on
 * a single continuous file.
 *
 * Conjunction-track events get the analogous treatment against STALE cases:
 * a conjunction/docked case whose window lapsed (marked "stale" by
 * markStaleEvents) is reactivated when the same pair is re-flagged within
 * CONJUNCTION_REOPEN_WINDOW_MS of last being seen — same case number,
 * reopenCount incremented, the lapsed spell archived into closedSpells.
 * TCA proximity is deliberately NOT required on this path: a stale case is
 * by definition days past its window, so membership alone identifies the
 * continuing pair.
 *
 * A scan that still sees docked geometry also reactivates a stale or ended
 * docked row of the same pair out to DOCKED_REOPEN_WINDOW_MS (longer than
 * the conjunction window, because the old 24 h retire froze those files
 * for weeks or months). The geometry has to come back; nothing flips a
 * lapsed dock to active on its own. An active file of the same members
 * wins, so a live coplanar stack is relabeled in place instead of also
 * resurrecting an older docked id.
 *
 * An ended station-keeping hold uses the same reactivation as that docked
 * path: when the pair passes the screen again inside the shadowing window,
 * the old id goes active, reopenCount increments, and the lapsed spell is
 * archived. Nothing reopens a hold the screen did not see.
 */
export interface PersistOptions {
  crossTagPairs?: Set<string>;
  elsetEpochs?: Map<number, number>;
  forceOfNorad?: (norad: number) => Force;
  /** Verdicts for this hour's station-keeping pairs, keyed by stationPairKey. */
  stationKeeping?: Map<string, StationKeepingVerdict>;
  stationKeepingSignificantKm?: number;
  /** Stop between events once the hard-cap tail budget has been spent. */
  shouldStop?: () => boolean;
}

export interface PersistResult {
  /** Freshly INSERTED cases (candidates for the new-case citation). */
  inserted: NewRpodEvent[];
  /** Every case written this pass, inserts and updates, for the alert policy. */
  tracked: TrackedRpodEvent[];
  /** ACTIVE cases whose min range tightened sharply against the case's first/max range. */
  escalated: EscalatedRpodEvent[];
  /** Station-keeping onset and significant-change rows. Empty for other kinds. */
  stationAlerts: StationKeepingQueuedAlert[];
  /** Per-event persist failures; the rest of the scan still succeeded. */
  errors: string[];
}

/** Shape GET /api/rpod/status uses for the latest rpod-scan sync-log row. */
export function formatRpodScanStatus(row?: {
  finishedAt: Date;
  status: string;
  rowCount: number | null;
  error: string | null;
} | null): { lastScanAt: string | null; lastScanStatus: string | null; lastScanEvents: number | null; lastScanError: string | null } {
  return {
    lastScanAt: row ? row.finishedAt.toISOString() : null,
    lastScanStatus: row?.status ?? null,
    lastScanEvents: row?.rowCount ?? null,
    lastScanError: row?.error ?? null,
  };
}

interface LapsedRpodCase {
  id: number;
  endedAt: Date | null;
  members: number[];
  firstDetectedAt: Date;
  lastSeenAt: Date;
  lastReopenedAt: Date | null;
  closedSpells: { start: string; lastSeenAt: string; endedAt: string }[];
  screeningMeta?: Record<string, unknown> | null;
}

/** Stale or ended docked rows still inside the docked reopen window. */
async function loadLapsedDockedCases(): Promise<LapsedRpodCase[]> {
  const rows = await retryOnceOnTransient("rpod lapsed docked", () =>
    db
      .select({
        id: rpodEvents.id,
        endedAt: rpodEvents.endedAt,
        firstDetectedAt: rpodEvents.firstDetectedAt,
        lastSeenAt: rpodEvents.lastSeenAt,
        lastReopenedAt: rpodEvents.lastReopenedAt,
        closedSpells: rpodEvents.closedSpells,
        screeningMeta: rpodEvents.screeningMeta,
      })
      .from(rpodEvents)
      .where(and(
        inArray(rpodEvents.status, ["stale", "ended"]),
        eq(rpodEvents.kind, "docked"),
        sql`COALESCE(${rpodEvents.endedAt}, ${rpodEvents.lastSeenAt}) > now() - make_interval(secs => ${DOCKED_REOPEN_WINDOW_MS / 1000})`,
      )),
  );
  if (rows.length === 0) return [];
  const memberRows = await retryOnceOnTransient("rpod lapsed docked members", () =>
    db.select().from(rpodEventMembers).where(inArray(rpodEventMembers.eventId, rows.map((e) => e.id))),
  );
  const byId = new Map<number, number[]>();
  for (const m of memberRows) {
    const arr = byId.get(m.eventId) ?? [];
    arr.push(m.norad);
    byId.set(m.eventId, arr);
  }
  return rows.map((e) => ({
    id: e.id,
    endedAt: e.endedAt ?? e.lastSeenAt,
    members: byId.get(e.id) ?? [],
    firstDetectedAt: e.firstDetectedAt,
    lastSeenAt: e.lastSeenAt,
    lastReopenedAt: e.lastReopenedAt,
    closedSpells: e.closedSpells ?? [],
    screeningMeta: (e.screeningMeta ?? null) as Record<string, unknown> | null,
  }));
}

function withLapsedDocks(pool: LapsedRpodCase[], extra: LapsedRpodCase[]): LapsedRpodCase[] {
  if (extra.length === 0) return pool;
  const seen = new Set(pool.map((e) => e.id));
  const add = extra.filter((e) => !seen.has(e.id));
  return add.length === 0 ? pool : [...pool, ...add];
}

export async function persistEvents(
  events: ReturnType<typeof clusterPairs>,
  kind: "conjunction" | "coplanar" | "station-keeping",
  opts: PersistOptions = {},
): Promise<PersistResult> {
  const newlyInserted: NewRpodEvent[] = [];
  const tracked: TrackedRpodEvent[] = [];
  const escalated: EscalatedRpodEvent[] = [];
  const stationAlerts: StationKeepingQueuedAlert[] = [];
  const errors: string[] = [];
  if (events.length === 0) return { inserted: newlyInserted, tracked, escalated, stationAlerts, errors };
  // Conjunction-track events may be stored as "conjunction" OR "docked" —
  // match across both so a stack flipping labels never spawns a duplicate case.
  const kinds = kind === "conjunction" ? ["conjunction", "docked"] : [kind];
  // These selects run before any write. A handshake abort here used to
  // escape persistEvents and stamp the whole hour lastScanStatus=error.
  // One case per pair, across conjunction / coplanar / docked. A shadowing
  // file and a later conjunction of the same objects stay on the same id.
  const active = await retryOnceOnTransient("rpod active events", () =>
    db.select().from(rpodEvents).where(eq(rpodEvents.status, "active")),
  );
  const activeMembers = active.length
    ? await retryOnceOnTransient("rpod active members", () =>
        db.select().from(rpodEventMembers).where(inArray(rpodEventMembers.eventId, active.map((e) => e.id))),
      )
    : [];
  const membersByEvent = new Map<number, Set<number>>();
  for (const m of activeMembers) {
    const s = membersByEvent.get(m.eventId) ?? new Set<number>();
    s.add(m.norad);
    membersByEvent.set(m.eventId, s);
  }

  // Ended coplanar and station-keeping cases use the shadowing window.
  // Conjunction uses the shorter stale window. Docked geometry widens
  // that further when the incoming pass is still docked. An ended
  // station-keeping hold reopens on this same path when the pair passes
  // again: same id, reopen count incremented, the lapsed spell archived.
  const reopenWindowMs = reopenWindowMsForKind(kind);
  let endedWithMembers: LapsedRpodCase[] = [];
  if (kind === "coplanar" || kind === "station-keeping") {
    const ended = await retryOnceOnTransient(`rpod ended ${kind}`, () =>
      db
        .select({
          id: rpodEvents.id, endedAt: rpodEvents.endedAt, reopenCount: rpodEvents.reopenCount,
          firstDetectedAt: rpodEvents.firstDetectedAt, lastSeenAt: rpodEvents.lastSeenAt,
          lastReopenedAt: rpodEvents.lastReopenedAt, closedSpells: rpodEvents.closedSpells,
          screeningMeta: rpodEvents.screeningMeta,
        })
        .from(rpodEvents)
        .where(and(
          eq(rpodEvents.status, "ended"),
          eq(rpodEvents.kind, kind),
          sql`${rpodEvents.endedAt} > now() - make_interval(secs => ${COPLANAR_REOPEN_WINDOW_MS / 1000})`,
        )),
    );
    const endedMembers = ended.length
      ? await retryOnceOnTransient(`rpod ended ${kind} members`, () =>
          db.select().from(rpodEventMembers).where(inArray(rpodEventMembers.eventId, ended.map((e) => e.id))),
        )
      : [];
    const byId = new Map<number, number[]>();
    for (const m of endedMembers) {
      const arr = byId.get(m.eventId) ?? [];
      arr.push(m.norad);
      byId.set(m.eventId, arr);
    }
    endedWithMembers = ended.map((e) => ({
      id: e.id, endedAt: e.endedAt, members: byId.get(e.id) ?? [],
      firstDetectedAt: e.firstDetectedAt, lastSeenAt: e.lastSeenAt,
      lastReopenedAt: e.lastReopenedAt, closedSpells: e.closedSpells ?? [],
      screeningMeta: (e.screeningMeta ?? null) as Record<string, unknown> | null,
    }));
  } else {
    // Stale conjunction-track cases (window lapsed >3d ago). They carry no
    // endedAt, so lastSeenAt — the last scan that re-detected the pair —
    // stands in as the end of the lapsed spell.
    const stale = await retryOnceOnTransient("rpod stale conjunction", () =>
      db
        .select({
          id: rpodEvents.id, reopenCount: rpodEvents.reopenCount,
          firstDetectedAt: rpodEvents.firstDetectedAt, lastSeenAt: rpodEvents.lastSeenAt,
          lastReopenedAt: rpodEvents.lastReopenedAt, closedSpells: rpodEvents.closedSpells,
        })
        .from(rpodEvents)
        .where(and(
          eq(rpodEvents.status, "stale"),
          inArray(rpodEvents.kind, kinds),
          sql`${rpodEvents.lastSeenAt} > now() - make_interval(secs => ${CONJUNCTION_REOPEN_WINDOW_MS / 1000})`,
        )),
    );
    const staleMembers = stale.length
      ? await retryOnceOnTransient("rpod stale conjunction members", () =>
          db.select().from(rpodEventMembers).where(inArray(rpodEventMembers.eventId, stale.map((e) => e.id))),
        )
      : [];
    const byId = new Map<number, number[]>();
    for (const m of staleMembers) {
      const arr = byId.get(m.eventId) ?? [];
      arr.push(m.norad);
      byId.set(m.eventId, arr);
    }
    endedWithMembers = stale.map((e) => ({
      id: e.id, endedAt: e.lastSeenAt, members: byId.get(e.id) ?? [],
      firstDetectedAt: e.firstDetectedAt, lastSeenAt: e.lastSeenAt,
      lastReopenedAt: e.lastReopenedAt, closedSpells: e.closedSpells ?? [],
    }));
  }
  // Docked files the 24 h retire or the window archive already closed.
  // Only a later pass that still looks docked may resume them, and only
  // inside DOCKED_REOPEN_WINDOW_MS. Station keeping does not share a file.
  let lapsedDocked: LapsedRpodCase[] = kind === "station-keeping" ? [] : await loadLapsedDockedCases();

  for (const ev of events) {
    if (opts.shouldStop?.()) break;
    if (
      ev.members.length < 2 ||
      !ev.members.every((n) => Number.isFinite(n)) ||
      !Number.isFinite(ev.tcaMs) ||
      !Number.isFinite(ev.minRangeKm) ||
      !Number.isFinite(ev.relVelKmS) ||
      !Number.isFinite(ev.windowStartMs) ||
      !Number.isFinite(ev.windowEndMs)
    ) {
      logger.warn({ members: ev.members }, "rpod-scan: skipping event with non-finite geometry");
      continue;
    }

    try {
    // The lock socket can die during SGP4. Wait for the replacement (and
    // its reacquired advisory lock) before writing; a not-queryable client
    // never sent this transaction.
    await ensureAdvisoryLockClient();
    const evSet = new Set(ev.members);
    let match: (typeof active)[number] | undefined;
    let matchScore = -1;
    for (const ex of active) {
      if (!rpodKindsShareAFile(ex.kind, kind)) continue;
      const exSet = membersByEvent.get(ex.id);
      if (!exSet) continue;
      let shared = 0;
      for (const n of evSet) if (exSet.has(n)) shared++;
      if (shared < 2) continue;
      const exact = shared === evSet.size && exSet.size === evSet.size;
      const score = (exact ? 1000 : 0) + shared;
      if (!match || score > matchScore || (score === matchScore && ex.id < match.id)) {
        match = ex;
        matchScore = score;
      }
    }

    const cross = ev.members.length >= 2 && (opts.crossTagPairs?.has(pairKey(ev.members[0], ev.members[1])) ?? false);
    const forces = ev.members.map((n) => opts.forceOfNorad?.(n) ?? "neutral");
    const geometryDocked = isDockedGeometry(ev.minRangeKm, ev.relVelKmS);
    const labelDocked = kind !== "station-keeping"
      && shouldStoreDocked(ev.minRangeKm, ev.relVelKmS, ev.members, forces, cross);
    let storedKind: "conjunction" | "coplanar" | "docked" | "station-keeping" =
      kind === "station-keeping" ? "station-keeping"
      : labelDocked ? "docked"
      : kind === "coplanar" ? "coplanar"
      : "conjunction";
    // One file per pair among conjunction / coplanar / docked. A coplanar
    // shadow stays coplanar when a later conjunction of the same objects is
    // all this hour re-detected, unless this hour is docked geometry the
    // policy allows to label. Station keeping keeps its own file.
    if (match?.kind === "coplanar" && storedKind === "conjunction") storedKind = "coplanar";
    const dockedFrom: "coplanar" | "conjunction" | null = storedKind !== "docked"
      ? null
      : (kind === "coplanar" || match?.kind === "coplanar" ? "coplanar" : "conjunction");
    // A cross-tag, or a red-vs-blue "dock" invented from elsets, reports ~0 km.
    // Don't let that overwrite a real range already on the case.
    const keepPriorRange = match != null && match.minRangeKm > 1 && ev.minRangeKm < 1
      && !labelDocked && (cross || geometryDocked);

    const skVerdict = kind === "station-keeping"
      ? opts.stationKeeping?.get(stationPairKey(ev.members[0], ev.members[1]))
      : undefined;
    let skAlert: (Omit<StationKeepingQueuedAlert, "eventId" | "ledgerKey"> & { generation: number }) | null = null;
    let skMeta: Record<string, unknown> | null = null;
    if (kind === "station-keeping" && skVerdict) {
      const reopenPeek = match
        ? null
        : selectReopenCandidate(endedWithMembers, ev.members, Date.now(), reopenWindowMs);
      const priorMeta = match
        ? match.screeningMeta
        : endedWithMembers.find((e) => e.id === reopenPeek)?.screeningMeta;
      const prior = readStationKeepingAlertState(priorMeta);
      const resumed = reopenPeek != null;
      const step = stationKeepingAlertStep(
        skVerdict.offsetKm,
        resumed ? null : prior.alertAnchorKm,
        resumed ? prior.alertGeneration + 1 : prior.alertGeneration,
        opts.stationKeepingSignificantKm ?? stationKeepingOptions().significantChangeKm,
      );
      skMeta = {
        pairs: ev.pairs.length,
        stationKeeping: {
          offsetKm: Math.round(skVerdict.offsetKm * 1000) / 1000,
          signedOffsetKm: Math.round(skVerdict.signedOffsetKm * 1000) / 1000,
          driftKmPerDay: Math.round(skVerdict.driftKmPerDay * 100) / 100,
          dIncDeg: skVerdict.dIncDeg,
          dRaanDeg: skVerdict.dRaanDeg,
          dSmaKm: skVerdict.dSmaKm,
          crossTrackKm: skVerdict.crossTrackKm,
          samples: skVerdict.samples,
          spanDays: Math.round(skVerdict.spanDays * 100) / 100,
          leadNorad: skVerdict.leadNorad,
          trailNorad: skVerdict.trailNorad,
          alertAnchorKm: step.anchorKm,
          alertGeneration: step.generation,
        },
      };
      if (step.what) {
        skAlert = {
          members: ev.members,
          minRangeKm: skVerdict.offsetKm,
          relVelKmS: Math.abs(skVerdict.driftKmPerDay) / 86400,
          tcaMs: ev.tcaMs,
          what: step.what,
          offsetKm: skVerdict.offsetKm,
          previousOffsetKm: resumed ? null : prior.alertAnchorKm,
          driftKmPerDay: skVerdict.driftKmPerDay,
          dIncDeg: skVerdict.dIncDeg,
          dRaanDeg: skVerdict.dRaanDeg,
          dSmaKm: skVerdict.dSmaKm,
          leadNorad: skVerdict.leadNorad,
          trailNorad: skVerdict.trailNorad,
          generation: step.generation,
        };
      }
    }

    const base = {
      kind: storedKind,
      windowStart: new Date(ev.windowStartMs),
      windowEnd: new Date(ev.windowEndMs),
      tca: new Date(ev.tcaMs),
      minRangeKm: Math.round((keepPriorRange ? match!.minRangeKm : ev.minRangeKm) * 1000) / 1000,
      relVelKmS: Math.round((keepPriorRange ? match!.relVelKmS : ev.relVelKmS) * 10000) / 10000,
      memberCount: ev.members.length,
      widenedScan: ev.hitCap,
      screeningMeta: skMeta ?? {
        pairs: ev.pairs.length,
        ...(dockedFrom ? { dockedFrom } : {}),
      },
      status: "active",
      lastSeenAt: new Date(),
    };

    const memberStats = ev.members.map((norad) => {
      const mine = ev.pairs.filter((p) => p.a === norad || p.b === norad);
      const tight = mine.reduce((m, p) => (p.minRangeKm < m.minRangeKm ? p : m), mine[0]);
      return {
        norad,
        minRangeKm: tight && Number.isFinite(tight.minRangeKm) ? Math.round(tight.minRangeKm * 1000) / 1000 : null,
        relVelKmS: tight && Number.isFinite(tight.relVelKmS) ? Math.round(tight.relVelKmS * 10000) / 10000 : null,
      };
    });

    // Update + replace members in one transaction so a failed insert cannot
    // leave an active case with an empty member list (prod case 274).
    // A connection lost on `begin` sent nothing, so that one case is re-sent.
    const persisted = await retryTransactionBegin("rpod persist event", () => db.transaction(async (tx) => {
      let eventId: number;
      let inserted = false;
      let reopened = false;
      let escalation: EscalatedRpodEvent | null = null;
      if (match) {
        const reference = Math.max(
          match.firstMinRangeKm ?? match.minRangeKm,
          match.maxRangeKm ?? match.minRangeKm,
        );
        const nextMax = Math.max(reference, base.minRangeKm);
        const epochs = epochRecord(ev.members, opts.elsetEpochs);
        await tx.update(rpodEvents).set({
          ...base,
          scanCount: sql`${rpodEvents.scanCount} + 1`,
          firstMinRangeKm: match.firstMinRangeKm ?? match.minRangeKm,
          maxRangeKm: nextMax,
          lastElsetEpochs: epochs,
          suspectedCrossTag: cross,
          updatedAt: sql`now()`,
        }).where(eq(rpodEvents.id, match.id));
        eventId = match.id;
        if (kind !== "station-keeping" && base.kind !== "docked" && !cross && isEscalation(reference, base.minRangeKm)) {
          escalation = {
            eventId,
            kind: base.kind,
            members: ev.members,
            minRangeKm: base.minRangeKm,
            relVelKmS: base.relVelKmS,
            tcaMs: ev.tcaMs,
            prevMinRangeKm: reference,
          };
        }
        await tx.delete(rpodEventMembers).where(eq(rpodEventMembers.eventId, eventId));
      } else {
        const reopenPool = labelDocked ? withLapsedDocks(endedWithMembers, lapsedDocked) : endedWithMembers;
        const reopenFor = labelDocked ? Math.max(reopenWindowMs, DOCKED_REOPEN_WINDOW_MS) : reopenWindowMs;
        const reopenId = selectReopenCandidate(reopenPool, ev.members, Date.now(), reopenFor);
        if (reopenId != null) {
          const prior = reopenPool.find((e) => e.id === reopenId)!;
          const spellStart = prior.lastReopenedAt ?? prior.firstDetectedAt;
          const closedSpells = [
            ...prior.closedSpells,
            {
              start: spellStart.toISOString(),
              lastSeenAt: prior.lastSeenAt.toISOString(),
              endedAt: (prior.endedAt ?? prior.lastSeenAt).toISOString(),
            },
          ];
          await tx
            .update(rpodEvents)
            .set({
              ...base,
              endedAt: null,
              reopenCount: sql`${rpodEvents.reopenCount} + 1`,
              lastReopenedAt: sql`now()`,
              closedSpells,
              scanCount: 1,
              firstMinRangeKm: base.minRangeKm,
              maxRangeKm: base.minRangeKm,
              lastElsetEpochs: epochRecord(ev.members, opts.elsetEpochs),
              suspectedCrossTag: cross,
              updatedAt: sql`now()`,
            })
            .where(eq(rpodEvents.id, reopenId));
          eventId = reopenId;
          reopened = true;
          await tx.delete(rpodEventMembers).where(eq(rpodEventMembers.eventId, eventId));
        } else {
          const [row] = await tx.insert(rpodEvents).values({
            ...base,
            scanCount: 1,
            firstMinRangeKm: base.minRangeKm,
            maxRangeKm: base.minRangeKm,
            lastElsetEpochs: epochRecord(ev.members, opts.elsetEpochs),
            suspectedCrossTag: cross,
          }).returning({ id: rpodEvents.id });
          eventId = row.id;
          inserted = true;
        }
      }
      await tx.insert(rpodEventMembers).values(memberStats.map((m) => ({ eventId, ...m }))).onConflictDoNothing();
      return { eventId, inserted, reopened, escalation };
    }));

    const trackedEvent: TrackedRpodEvent = {
      eventId: persisted.eventId,
      kind: base.kind,
      members: ev.members,
      minRangeKm: base.minRangeKm,
      relVelKmS: base.relVelKmS,
      tcaMs: ev.tcaMs,
      firstDetectedAtMs: match ? match.firstDetectedAt.getTime() : Date.now(),
      lastSeenAtMs: Date.now(),
      scanCount: match ? (match.scanCount ?? 1) + 1 : 1,
      firstRangeKm: match ? (match.firstMinRangeKm ?? match.minRangeKm) : base.minRangeKm,
      maxRangeKm: match
        ? Math.max(match.firstMinRangeKm ?? match.minRangeKm, match.maxRangeKm ?? match.minRangeKm, base.minRangeKm)
        : base.minRangeKm,
      previousElsetEpochs: match?.lastElsetEpochs ?? null,
      previousMinRangeKm: match ? match.minRangeKm : null,
      suspectedCrossTag: cross,
      pairs: ev.pairs.map((p) => ({ a: p.a, b: p.b, minRangeKm: p.minRangeKm, relVelKmS: p.relVelKmS })),
    };
    tracked.push(trackedEvent);
    if (persisted.inserted) {
      newlyInserted.push(trackedEvent);
    }
    if (persisted.escalation) escalated.push(persisted.escalation);
    if (skAlert) {
      const { generation, ...rest } = skAlert;
      stationAlerts.push({
        ...rest,
        eventId: persisted.eventId,
        ledgerKey: stationKeepingLedgerKey(persisted.eventId, generation),
        minRangeKm: base.minRangeKm,
        relVelKmS: base.relVelKmS,
      });
    }
    if (persisted.reopened) {
      endedWithMembers = endedWithMembers.filter((e) => e.id !== persisted.eventId);
      lapsedDocked = lapsedDocked.filter((e) => e.id !== persisted.eventId);
      logger.info({ eventId: persisted.eventId, kind }, "rpod-scan: reopened lapsed case (same pair re-detected)");
    }
    } catch (err) {
      rethrowIfConnectionLost(err);
      const msg = `members ${ev.members.join("+")}: ${err instanceof Error ? err.message : String(err)}`;
      errors.push(msg.slice(0, 300));
      logger.warn({ err, members: ev.members, kind }, "rpod-scan: persist skipped one event");
    }
  }
  return { inserted: newlyInserted, tracked, escalated, stationAlerts, errors };
}

function epochRecord(members: number[], epochs: Map<number, number> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!epochs) return out;
  for (const n of members) {
    const e = epochs.get(n);
    if (e != null && Number.isFinite(e)) out[String(n)] = e;
  }
  return out;
}

/**
 * Sweep conjunction, coplanar, and docked rows so the label matches the
 * policy, not just the range reading. Near-zero range and relative velocity
 * is "docked" only for a known station/stack or a same-force pair. A red
 * object next to a blue or neutral one is never docked from elsets (event
 * 1638). Coplanar rows (ISS modules that never passed through the
 * conjunction label) can become docked. Geometry that no longer qualifies
 * flips a coplanar-origin dock back to "coplanar" and every other dock
 * back to "conjunction".
 *
 * `knownForces` is the scan's catalog map. Omitted, the sweep loads the
 * catalog itself (the flip test, and a manual re-run). A NORAD with no
 * row is neutral, so an uncatalogued pair still follows geometry.
 */
export async function reclassifyDockedEvents(knownForces?: Map<number, Force>): Promise<void> {
  await ensureAdvisoryLockClient();
  const rows = await db
    .select({
      id: rpodEvents.id,
      kind: rpodEvents.kind,
      minRangeKm: rpodEvents.minRangeKm,
      relVelKmS: rpodEvents.relVelKmS,
      screeningMeta: rpodEvents.screeningMeta,
    })
    .from(rpodEvents)
    .where(inArray(rpodEvents.kind, ["conjunction", "coplanar", "docked"]));
  if (rows.length === 0) return;

  const memberRows = await db
    .select({ eventId: rpodEventMembers.eventId, norad: rpodEventMembers.norad })
    .from(rpodEventMembers)
    .where(inArray(rpodEventMembers.eventId, rows.map((r) => r.id)));
  const membersByEvent = new Map<number, number[]>();
  for (const m of memberRows) {
    const arr = membersByEvent.get(m.eventId) ?? [];
    arr.push(m.norad);
    membersByEvent.set(m.eventId, arr);
  }

  let forces = knownForces;
  if (!forces) {
    const meta = await loadCatalogMeta();
    forces = new Map();
    for (const [norad, m] of meta) {
      forces.set(norad, forceOf({
        name: m.name, owner: m.owner, state: m.state, gunterNation: m.gunterNation,
        objectClass: m.objectClass, launchState: m.launchState,
      }));
    }
  }

  const toDockedCoplanar: number[] = [];
  const toDockedOther: number[] = [];
  const toCoplanar: number[] = [];
  const toConjunction: number[] = [];
  for (const row of rows) {
    const norads = membersByEvent.get(row.id) ?? [];
    const memberForces = norads.map((n) => forces!.get(n) ?? "neutral");
    const dock = shouldStoreDocked(row.minRangeKm, row.relVelKmS, norads, memberForces);
    if (dock && row.kind !== "docked") {
      if (row.kind === "coplanar") toDockedCoplanar.push(row.id);
      else toDockedOther.push(row.id);
    } else if (!dock && row.kind === "docked") {
      const fromCoplanar = row.screeningMeta != null
        && typeof row.screeningMeta === "object"
        && (row.screeningMeta as { dockedFrom?: unknown }).dockedFrom === "coplanar";
      if (fromCoplanar) toCoplanar.push(row.id);
      else toConjunction.push(row.id);
    }
  }
  const stampDocked = async (ids: number[], from: "coplanar" | "conjunction") => {
    if (ids.length === 0) return;
    await db.update(rpodEvents).set({
      kind: "docked",
      screeningMeta: sql`coalesce(${rpodEvents.screeningMeta}, '{}'::jsonb) || ${JSON.stringify({ dockedFrom: from })}::jsonb`,
      updatedAt: sql`now()`,
    }).where(inArray(rpodEvents.id, ids));
  };
  await stampDocked(toDockedCoplanar, "coplanar");
  await stampDocked(toDockedOther, "conjunction");
  if (toCoplanar.length) {
    await db.update(rpodEvents).set({ kind: "coplanar", updatedAt: sql`now()` }).where(inArray(rpodEvents.id, toCoplanar));
  }
  if (toConjunction.length) {
    await db.update(rpodEvents).set({ kind: "conjunction", updatedAt: sql`now()` }).where(inArray(rpodEvents.id, toConjunction));
  }
  const toDocked = toDockedCoplanar.length + toDockedOther.length;
  if (toDocked || toConjunction.length || toCoplanar.length) {
    logger.info(
      { toDocked, toConjunction: toConjunction.length, toCoplanar: toCoplanar.length },
      "rpod-scan: reclassified docked stacks",
    );
  }
}

/**
 * Active events whose window has long passed become stale (kept for history).
 * Docked stacks and station-keeping holds are excluded: both inherit a short
 * window (a TCA, or the latest elset plus six hours). A dock stays active
 * until the geometry breaks or the long unseen retire. A station-keeping
 * hold stays active until the 48 h unseen retire.
 */
async function markStaleEvents(): Promise<void> {
  await ensureAdvisoryLockClient();
  const nowMs = Date.now();
  const active = await db
    .select({ id: rpodEvents.id, kind: rpodEvents.kind, windowEnd: rpodEvents.windowEnd })
    .from(rpodEvents)
    .where(and(eq(rpodEvents.status, "active"), lt(rpodEvents.windowEnd, new Date(nowMs - WINDOW_STALE_AFTER_MS))));
  const ids = selectWindowStaleIds(active, nowMs);
  if (ids.length === 0) return;
  await db
    .update(rpodEvents)
    .set({ status: "stale", updatedAt: sql`now()` })
    .where(and(inArray(rpodEvents.id, ids), eq(rpodEvents.status, "active")));
}

/**
 * Retire coplanar shadowing events whose pair has drifted apart: if no scan
 * has re-detected the event for COPLANAR_END_AFTER_MS, mark it "ended" with
 * an end date. lastSeenAt is left untouched so the UI can show when the pair
 * was last observed together. Only runs after a successful scan, so an outage
 * of the scanner itself can't retire cases.
 */
async function retireDriftedCoplanarEvents(): Promise<void> {
  await ensureAdvisoryLockClient();
  const active = await db
    .select({ id: rpodEvents.id, lastSeenAt: rpodEvents.lastSeenAt })
    .from(rpodEvents)
    .where(and(eq(rpodEvents.status, "active"), eq(rpodEvents.kind, "coplanar")));
  const ids = selectEndedCoplanarIds(active, Date.now());
  if (ids.length === 0) return;
  await db
    .update(rpodEvents)
    .set({ status: "ended", endedAt: sql`now()`, updatedAt: sql`now()` })
    .where(inArray(rpodEvents.id, ids));
  logger.info({ ended: ids.length }, "rpod-scan: retired drifted coplanar events");
}

/**
 * Station-keeping holds that the screen no longer re-detects age out on the
 * same 48h window as coplanar shadowing. A pair that starts drifting fails
 * the element history test and drops off the board instead of being re-queued.
 */
async function retireDriftedStationKeepingEvents(): Promise<void> {
  await ensureAdvisoryLockClient();
  const active = await db
    .select({ id: rpodEvents.id, lastSeenAt: rpodEvents.lastSeenAt })
    .from(rpodEvents)
    .where(and(eq(rpodEvents.status, "active"), eq(rpodEvents.kind, "station-keeping")));
  const ids = selectEndedCoplanarIds(active, Date.now());
  if (ids.length === 0) return;
  await db
    .update(rpodEvents)
    .set({ status: "ended", endedAt: sql`now()`, updatedAt: sql`now()` })
    .where(inArray(rpodEvents.id, ids));
  logger.info({ ended: ids.length }, "rpod-scan: retired drifted station-keeping events");
}

/**
 * Conjunction cases unseen for 24 h are ended. Docked stacks are not:
 * they stay active until a later scan's geometry is no longer docked
 * (the label flips off) or until no scan has re-seen them for
 * DOCKED_UNSEEN_MS (~14 days).
 */
async function retireUnseenConjunctions(): Promise<void> {
  await ensureAdvisoryLockClient();
  const active = await db
    .select({ id: rpodEvents.id, kind: rpodEvents.kind, lastSeenAt: rpodEvents.lastSeenAt })
    .from(rpodEvents)
    .where(and(eq(rpodEvents.status, "active"), inArray(rpodEvents.kind, ["conjunction", "docked"])));
  const now = Date.now();
  const conjunctionIds = selectUnseenConjunctionIds(active, now);
  const dockedIds = selectUnseenDockedIds(active, now);
  const ids = [...conjunctionIds, ...dockedIds];
  if (ids.length === 0) return;
  await db
    .update(rpodEvents)
    .set({ status: "ended", endedAt: sql`now()`, updatedAt: sql`now()` })
    .where(inArray(rpodEvents.id, ids));
  logger.info(
    { ended: ids.length, conjunction: conjunctionIds.length, docked: dockedIds.length },
    "rpod-scan: retired unseen conjunction and docked events",
  );
}
