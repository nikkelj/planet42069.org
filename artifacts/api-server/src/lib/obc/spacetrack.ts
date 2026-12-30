import { db, runOnSharedPool } from "@workspace/db";
import { obcSpacetrackSatcat } from "@workspace/db/schema";
import { sql } from "drizzle-orm";
import { logger } from "../logger";
import { getWorkerState, retryTransientConnection, setWorkerState } from "./tleArchive";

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

export const SATCAT_STORE_CHUNK = 1000;
const STATE_SATCAT_STORE = "spacetrack_satcat_store";

export interface SatcatStoreState {
  complete: boolean;
  committedRows: number;
  seed: boolean;
}

function satcatValues(rows: SpacetrackRow[]) {
  return rows
    .map((r) => {
      const norad = parseInt(r.NORAD_CAT_ID, 10);
      const file = parseInt(String(r.FILE ?? ""), 10);
      return Number.isFinite(norad)
        ? { norad, file: Number.isFinite(file) ? file : null, row: r as unknown as Record<string, unknown> }
        : null;
    })
    .filter((v): v is { norad: number; file: number | null; row: Record<string, unknown> } => v != null);
}

export async function readSatcatStoreState(): Promise<SatcatStoreState | null> {
  const raw = await getWorkerState<Record<string, unknown>>(STATE_SATCAT_STORE);
  if (!raw) return null;
  return {
    complete: raw["complete"] === true,
    committedRows: typeof raw["committedRows"] === "number" ? raw["committedRows"] : 0,
    seed: raw["seed"] === true,
  };
}

async function writeSatcatStoreState(state: SatcatStoreState): Promise<void> {
  await setWorkerState(STATE_SATCAT_STORE, state as unknown as Record<string, unknown>);
}

/** Test helper: mark the store incomplete without writing catalog rows. */
export async function markSatcatStoreIncomplete(committedRows = 0, seed = true): Promise<void> {
  await runOnSharedPool(() => writeSatcatStoreState({ complete: false, committedRows, seed }));
}

async function upsertSatcatChunk(chunk: { norad: number; file: number | null; row: Record<string, unknown> }[]): Promise<void> {
  await retryTransientConnection("satcat store chunk", () =>
    db
      .insert(obcSpacetrackSatcat)
      .values(chunk)
      .onConflictDoUpdate({
        target: obcSpacetrackSatcat.norad,
        set: { file: sql`excluded.file`, row: sql`excluded.row`, updatedAt: sql`now()` },
      }),
  );
}

/**
 * Upsert satcat rows on the shared pool so a dead advisory-lock socket
 * cannot pin every retry to the same connection. Chunks commit separately.
 * A retry resumes after committedRows instead of rewriting those chunks.
 * Readers see nothing until the store is marked complete.
 */
export async function storeSatcatRows(rows: SpacetrackRow[], seed = false): Promise<number> {
  return runOnSharedPool(async () => {
    const values = satcatValues(rows);
    const prev = await readSatcatStoreState();
    const resumeFrom = prev && prev.complete === false ? Math.min(prev.committedRows, values.length) : 0;
    await writeSatcatStoreState({ complete: false, committedRows: resumeFrom, seed: seed || prev?.seed === true });
    for (let i = resumeFrom; i < values.length; i += SATCAT_STORE_CHUNK) {
      await upsertSatcatChunk(values.slice(i, i + SATCAT_STORE_CHUNK));
      await writeSatcatStoreState({
        complete: false,
        committedRows: Math.min(i + SATCAT_STORE_CHUNK, values.length),
        seed: seed || prev?.seed === true,
      });
    }
    await writeSatcatStoreState({ complete: true, committedRows: values.length, seed: false });
    return values.length;
  });
}

/**
 * Every stored satcat row, or null when nothing complete has been stored.
 * An in-progress or failed seed/store is invisible so a partial chunk
 * commit cannot be merged as a finished catalog.
 */
export async function loadStoredSatcat(): Promise<SpacetrackRow[] | null> {
  return runOnSharedPool(async () => {
    const state = await readSatcatStoreState();
    if (state && state.complete === false) {
      logger.info({ committedRows: state.committedRows, seed: state.seed }, "spacetrack: stored satcat is incomplete");
      return null;
    }
    const rows = await db.select({ row: obcSpacetrackSatcat.row }).from(obcSpacetrackSatcat);
    if (rows.length === 0) return null;
    logger.info({ count: rows.length }, "spacetrack: loaded stored satcat");
    return rows.map((r) => r.row as unknown as SpacetrackRow);
  });
}
