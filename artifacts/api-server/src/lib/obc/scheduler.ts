import { logger } from "../logger";
import { runObcSync } from "./sync";
import { runGunterSync } from "./gunter";
import { getFreshness, primeCache, CatalogLoadingError, getSatcatFromStore } from "./store";
import { catalogNeedsSync, CATALOG_SYNC_INTERVAL_MS } from "./catalogPolicy";
import { runTlePrune } from "./tleArchive";
import { runHourlyGp, runDailySatcat } from "./spacetrackJobs";
import { nextGpSlotMs, nextSatcatSlotMs, satcatQuietPeriod } from "./spacetrackPolicy";
import { syncStarlinkManifest } from "./starlinkEphem";
import { createWorkerGuard } from "./workerGuard";
import { startDbDiagnostics } from "../dbDiagnostics";
import {
  runRpodScan, latestRpodScanFreshness, rpodScanIsDue,
  RPOD_SCAN_INTERVAL_MS, RPOD_SCAN_CHECK_INTERVAL_MS, RPOD_SCAN_BOOT_DELAY_MS,
} from "../rpod/scan";

export { catalogNeedsSync, CATALOG_SYNC_INTERVAL_MS, RPOD_SCAN_INTERVAL_MS, rpodScanIsDue };

const SYNC_INTERVAL_MS = CATALOG_SYNC_INTERVAL_MS;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;     // hourly staleness check
const TLE_PRUNE_INTERVAL_MS = 30 * 60 * 1000;    // local retention prune cadence

/**
 * Retry delays for a failed catalog-sync tick. Shorter than the hourly
 * interval so a transient DB blip does not leave the catalog stale all day.
 */
const SYNC_RETRY_DELAYS_MS = [5 * 60_000, 10 * 60_000]; // 5 min, then 10 min

function ageHours(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.round((nowMs - t) / 3_600_000 * 10) / 10;
}

async function syncIfStale(): Promise<void> {
  // ── catalog sync (with retry) ──────────────────────────────────────────
  for (let attempt = 0; ; attempt++) {
    try {
      const f = await getFreshness();
      const nowMs = Date.now();
      // Space-Track staleness never triggers a catalog sync: the satcat has its
      // own daily 17:42 UTC job, and the merge only reads the stored copy.
      if (!catalogNeedsSync(f, nowMs, SYNC_INTERVAL_MS, false)) {
        logger.info(
          {
            mergeAgeHours: ageHours(f.mergeSyncedAt, nowMs),
            gcatAgeHours: ageHours(f.gcatSyncedAt, nowMs),
            spacetrackAgeHours: ageHours(f.spacetrackSyncedAt, nowMs),
          },
          "obc-scheduler: catalog fresh, skipping sync",
        );
      } else if (satcatQuietPeriod(nowMs)) {
        logger.info("obc-scheduler: catalog sync deferred during the satcat window");
      } else {
        logger.info(
          {
            mergeAgeHours: ageHours(f.mergeSyncedAt, nowMs),
            gcatAgeHours: ageHours(f.gcatSyncedAt, nowMs),
            spacetrackAgeHours: ageHours(f.spacetrackSyncedAt, nowMs),
          },
          "obc-scheduler: catalog stale, running sync",
        );
        await runObcSync();
      }
      break; // success
    } catch (err) {
      const delay = SYNC_RETRY_DELAYS_MS[attempt];
      if (delay == null) {
        logger.error({ err: String(err), attempts: attempt + 1 }, "obc-scheduler: sync exhausted all retries");
        break;
      }
      logger.warn(
        { err: String(err), attempt: attempt + 1, retryInMs: delay },
        "obc-scheduler: sync failed, scheduling retry",
      );
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }

  // ── Gunter sync (with retry) ───────────────────────────────────────────
  // Separate daily cadence; run strictly after the main merge so annotations
  // land on fresh rows.
  for (let attempt = 0; ; attempt++) {
    try {
      const f = await getFreshness();
      const last = f.gunterSyncedAt ? new Date(f.gunterSyncedAt).getTime() : 0;
      const ageMs = Date.now() - last;
      if (ageMs < SYNC_INTERVAL_MS) {
        logger.info({ ageHours: Math.round(ageMs / 3600000 * 10) / 10 }, "obc-scheduler: gunter fresh, skipping");
        return;
      }
      logger.info("obc-scheduler: gunter stale, running daily crawl batch");
      await runGunterSync();
      return; // success
    } catch (err) {
      const delay = SYNC_RETRY_DELAYS_MS[attempt];
      if (delay == null) {
        logger.error({ err: String(err), attempts: attempt + 1 }, "obc-scheduler: gunter sync exhausted all retries");
        return;
      }
      logger.warn(
        { err: String(err), attempt: attempt + 1, retryInMs: delay },
        "obc-scheduler: gunter sync failed, scheduling retry",
      );
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * Run one scheduled tick, swallowing every error. Worker entry points catch
 * their own failures, but errors thrown BEFORE their try blocks (advisory
 * lock acquisition, backoff-state reads — both DB round-trips) or from
 * failure-recording inside their catch blocks would otherwise escape as
 * unhandled rejections and kill the process on a transient DB disconnect.
 * A failed tick logs and waits for the next interval instead.
 */
const guardWorker = createWorkerGuard();

function safeTick(label: string, fn: () => Promise<void>): void {
  guardWorker(label, fn).then((ran) => {
    if (!ran) logger.info({ label }, "obc-scheduler: tick already active (including retries), skipping");
  }).catch((err) => {
    logger.error({ err: String(err) }, `obc-scheduler: ${label} tick failed (will retry next interval)`);
  });
}

/**
 * Arm a clock-aligned job: fire at nextSlot(now) (strictly in the future, so
 * a boot never fetches), then re-arm. No retries; the shared budget in
 * spacetrackClient.ts enforces the limits across every instance.
 */
function scheduleClock(label: string, nextSlot: (nowMs: number) => number, fn: () => Promise<void>): void {
  const arm = (): void => {
    const delay = Math.max(1_000, nextSlot(Date.now()) - Date.now());
    setTimeout(() => {
      safeTick(label, fn);
      arm();
    }, delay).unref();
  };
  arm();
}

/**
 * Retry delays for a failed RPOD scan tick. After each failure we wait this
 * long before trying again, so a single transient database blip does not
 * leave the case list stale for a full hour. If all retries are exhausted the
 * tick gives up and waits for the next hourly interval.
 */
const RPOD_RETRY_DELAYS_MS = [5 * 60_000, 10 * 60_000]; // 5 min, then 10 min

/**
 * Run the RPOD scan when lastScanAt is older than RPOD_SCAN_INTERVAL_MS.
 * Checked on a short cadence so autoscale cold boots and a missed hourly
 * tick still recover — matching catalogNeedsSync, not a fire-and-forget
 * 60-minute setInterval from this process's boot.
 *
 * Space-Track backoff does not apply: the scan is local (DB + CPU).
 * If the in-memory catalog is still loading, defer to the next check so
 * interesting-only filtering has owner/operator metadata.
 */
async function runRpodScanIfDue(): Promise<void> {
  // Retries transient connect errors internally. After those retries a hard
  // failure rejects this tick; safeTick logs it and the interval continues.
  // An error row is due again after 5 minutes, not an hour: the 5/10-minute
  // sleeps live only in this process, and a recycle during that sleep used
  // to leave lastScanAt on the error until the success interval elapsed.
  const fresh = await latestRpodScanFreshness();
  if (!rpodScanIsDue(fresh.finishedAtMs, Date.now(), RPOD_SCAN_INTERVAL_MS, fresh.status)) {
    logger.info(
      {
        ageMin: fresh.finishedAtMs != null ? Math.round((Date.now() - fresh.finishedAtMs) / 60_000) : null,
        status: fresh.status,
      },
      "obc-scheduler: rpod-scan fresh, skipping",
    );
    return;
  }
  try {
    await getSatcatFromStore();
  } catch (err) {
    if (err instanceof CatalogLoadingError) {
      logger.info("obc-scheduler: rpod-scan deferred, catalog still loading");
      return;
    }
  }
  await runRpodScanWithRetry();
}

/**
 * Run the RPOD scan. On failure, retry up to RPOD_RETRY_DELAYS_MS.length
 * times with increasing delays before giving up until the next due-check.
 * doScan() re-throws after logging so the retries here actually fire.
 */
async function runRpodScanWithRetry(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await runRpodScan();
      return;
    } catch (err) {
      const delay = RPOD_RETRY_DELAYS_MS[attempt];
      if (delay == null) {
        logger.error({ err: String(err), attempts: attempt + 1 }, "obc-scheduler: rpod-scan exhausted all retries");
        return;
      }
      logger.warn(
        { err: String(err), attempt: attempt + 1, retryInMs: delay },
        "obc-scheduler: rpod-scan failed, scheduling retry",
      );
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** Boot-time staleness check + hourly re-check. Safe for autoscale: also
 *  fires on cold boot, so long-idle instances catch up immediately. */
export function startObcScheduler(): void {
  startDbDiagnostics();
  // Start loading the in-memory catalog in the background immediately so
  // the server is ready to accept requests without waiting for the full
  // ~70 k-row DB query to complete (which can take several minutes cold).
  // Requests that arrive before the load finishes receive a 503 rather
  // than hanging; once the load lands all subsequent requests are served
  // from the warm cache.
  primeCache();

  setTimeout(() => safeTick("sync", syncIfStale), 2000);
  setInterval(() => safeTick("sync", syncIfStale), CHECK_INTERVAL_MS).unref();

  // Space-Track: clock-aligned jobs through the single client
  // (spacetrackClient.ts): bulk gp at HH:18 UTC and incremental satcat at
  // 17:42 UTC. Nothing at boot. Satcat may retry later the same UTC day
  // only when the budget says no request was sent; the 10-minute check
  // never fires immediately on boot, and satcatDecision enforces the
  // windows, 20-minute spacing, stand-down, and one real pull per day.
  scheduleClock("spacetrack-gp", nextGpSlotMs, runHourlyGp);
  scheduleClock("spacetrack-satcat", nextSatcatSlotMs, runDailySatcat);
  setInterval(() => safeTick("spacetrack-satcat", runDailySatcat), 10 * 60_000).unref();

  // Local retention prune of the TLE archive (no network). Skip the
  // 17:35-18:10 UTC satcat window so horizon deletes are not competing
  // with the daily seed store. Horizon and per-tick delete limits stay.
  const pruneTick = async (): Promise<void> => {
    if (satcatQuietPeriod(Date.now())) {
      logger.info("obc-scheduler: tle-prune deferred during the satcat window");
      return;
    }
    await runTlePrune();
  };
  setTimeout(() => safeTick("tle-prune", pruneTick), 3 * 60_000);
  setInterval(() => safeTick("tle-prune", pruneTick), TLE_PRUNE_INTERVAL_MS).unref();

  // The RPOD scan is purely local (DB + CPU). It re-checks lastScanAt every
  // few minutes so a stale board recovers on the next tick.
  setTimeout(() => safeTick("rpod-scan", runRpodScanIfDue), RPOD_SCAN_BOOT_DELAY_MS);
  setInterval(() => safeTick("rpod-scan", runRpodScanIfDue), RPOD_SCAN_CHECK_INTERVAL_MS).unref();

  // Starlink public manifest. Names only — file bodies stay on demand.
  // Hourly so a new bird shows up in the catalog without waiting on space-track.
  setTimeout(() => safeTick("starlink-ephem", () => syncStarlinkManifest().then(() => undefined)), 20_000);
  setInterval(() => safeTick("starlink-ephem", () => syncStarlinkManifest().then(() => undefined)), CHECK_INTERVAL_MS).unref();
}
