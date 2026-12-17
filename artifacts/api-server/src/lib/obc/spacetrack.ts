import { db } from "@workspace/db";
import { obcSpacetrackSatcat } from "@workspace/db/schema";
import { sql } from "drizzle-orm";
import { logger } from "../logger";

/**
 * Locally stored space-track SATCAT. Filled only by the daily 17:42 UTC job
 * (spacetrackJobs.runDailySatcat); the catalog merge reads it from here and
 * never calls space-track itself.
 */
export interface SpacetrackRow {
  NORAD_CAT_ID: string;
  OBJECT_ID: string | null;   // intl designator "2026-160A"
  OBJECT_NAME: string | null;
  OBJECT_TYPE: string | null; // PAYLOAD | ROCKET BODY | DEBRIS | UNKNOWN
  COUNTRY: string | null;
  LAUNCH: string | null;      // "2026-07-14"
  SITE: string | null;
  DECAY: string | null;
  APOGEE: string | null;
  PERIGEE: string | null;
  INCLINATION: string | null;
  CURRENT: string | null;     // "Y"/"N"
  FILE?: string | null;       // space-track upload file number
}

const CHUNK = 1000;

/** Upsert satcat rows in one transaction. Returns the number of rows stored. */
export async function storeSatcatRows(rows: SpacetrackRow[]): Promise<number> {
  const values = rows
    .map((r) => {
      const norad = parseInt(r.NORAD_CAT_ID, 10);
      const file = parseInt(String(r.FILE ?? ""), 10);
      return Number.isFinite(norad)
        ? { norad, file: Number.isFinite(file) ? file : null, row: r as unknown as Record<string, unknown> }
        : null;
    })
    .filter((v): v is { norad: number; file: number | null; row: Record<string, unknown> } => v != null);
  await db.transaction(async (tx) => {
    for (let i = 0; i < values.length; i += CHUNK) {
      await tx
        .insert(obcSpacetrackSatcat)
        .values(values.slice(i, i + CHUNK))
        .onConflictDoUpdate({
          target: obcSpacetrackSatcat.norad,
          set: { file: sql`excluded.file`, row: sql`excluded.row`, updatedAt: sql`now()` },
        });
    }
  });
  return values.length;
}

/** Every stored satcat row, or null when nothing has been stored yet. Local DB only. */
export async function loadStoredSatcat(): Promise<SpacetrackRow[] | null> {
  const rows = await db.select({ row: obcSpacetrackSatcat.row }).from(obcSpacetrackSatcat);
  if (rows.length === 0) return null;
  logger.info({ count: rows.length }, "spacetrack: loaded stored satcat");
  return rows.map((r) => r.row as unknown as SpacetrackRow);
}
