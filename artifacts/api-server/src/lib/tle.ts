import { db } from "@workspace/db";
import { obcTleHistory } from "@workspace/db/schema";
import { desc, eq, and, lte } from "drizzle-orm";

/**
 * Per-NORAD element sets for the catalog 3D viewer, the Pass Finder and the
 * RPOD event detail. LOCAL DB ONLY: served from obc_tle_history, which the
 * hourly HH:18 UTC bulk gp job fills (lib/obc/spacetrackJobs.ts). This module
 * never contacts space-track.org; per-object gp queries are not allowed.
 */

export interface TleData {
  norad: number;
  name: string | null;
  line1: string;
  line2: string;
  epoch: string;
  incDeg: number;
  raanDeg: number;
  argPerigeeDeg: number;
  meanAnomalyDeg: number;
  eccentricity: number;
  meanMotionRevPerDay: number;
  fetchedAt: string;
}

/** Future-epoch slack: space-track publishes elsets days ahead; never prefer those. */
const LOCAL_FUTURE_SLACK_MS = 6 * 3600_000;

/** Latest archived elset for a NORAD id, or null when the archive has none. */
export async function getLocalTle(norad: number): Promise<TleData | null> {
  const [row] = await db
    .select()
    .from(obcTleHistory)
    .where(and(eq(obcTleHistory.norad, norad), lte(obcTleHistory.epoch, new Date(Date.now() + LOCAL_FUTURE_SLACK_MS))))
    .orderBy(desc(obcTleHistory.epoch))
    .limit(1);
  if (!row) return null;
  return {
    norad,
    name: null,
    line1: row.line1,
    line2: row.line2,
    epoch: row.epoch.toISOString(),
    incDeg: row.incDeg,
    raanDeg: row.raanDeg,
    argPerigeeDeg: row.argPerigeeDeg,
    meanAnomalyDeg: row.meanAnomalyDeg,
    eccentricity: row.eccentricity,
    meanMotionRevPerDay: row.meanMotionRevPerDay,
    fetchedAt: row.createdAt.toISOString(),
  };
}

/** Kept as the public name used by routes; always local. */
export async function getTle(norad: number): Promise<TleData | null> {
  return getLocalTle(norad);
}
