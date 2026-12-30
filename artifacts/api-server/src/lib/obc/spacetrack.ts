import { db, pool, runOnSharedPool } from "@workspace/db";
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
  seed: boolean;
}

export interface StoreSatcatOptions {
  seed?: boolean;
  /** In-memory resume offset for this same payload only. */
  startIndex?: number;
  onProgress?: (committedRows: number) => void;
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
    seed: raw["seed"] === true,
  };
}

async function writeSatcatStoreState(state: SatcatStoreState): Promise<void> {
  await setWorkerState(STATE_SATCAT_STORE, state as unknown as Record<string, unknown>);
}

/** Test helper: mark a seed incomplete without writing catalog rows. */
export async function markSatcatStoreIncomplete(seed = true): Promise<void> {
  await runOnSharedPool(() => writeSatcatStoreState({ complete: false, seed }));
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
 * Resume uses only the caller-supplied startIndex for this same payload.
 * Only an incomplete initial seed is hidden from readers.
 */
export async function storeSatcatRows(rows: SpacetrackRow[], seedOrOpts: boolean | StoreSatcatOptions = false): Promise<number> {
  const opts: StoreSatcatOptions = typeof seedOrOpts === "boolean" ? { seed: seedOrOpts } : seedOrOpts;
  const seed = opts.seed === true;
  return runOnSharedPool(async () => {
    const values = satcatValues(rows);
    const startIndex = Math.max(0, Math.min(opts.startIndex ?? 0, values.length));
    if (seed) await writeSatcatStoreState({ complete: false, seed: true });
    for (let i = startIndex; i < values.length; i += SATCAT_STORE_CHUNK) {
      await upsertSatcatChunk(values.slice(i, i + SATCAT_STORE_CHUNK));
      opts.onProgress?.(Math.min(i + SATCAT_STORE_CHUNK, values.length));
    }
    await writeSatcatStoreState({ complete: true, seed: false });
    return values.length;
  });
}

/**
 * Atomically merge only the SATCAT success fields into the budget row.
 * A concurrent GP attempt or stand-down cannot be overwritten.
 */
export async function patchSatcatSuccessBudget(
  successMs: number,
  file: number | null,
  requestMs: number | null,
): Promise<void> {
  await runOnSharedPool(async () => {
    const result = await pool.query(
      `UPDATE obc_worker_state
          SET value = COALESCE(value, '{}'::jsonb) || jsonb_build_object(
                'satcatLastSuccessMs', to_jsonb($1::bigint),
                'satcatLastFile', CASE WHEN $2::int IS NULL THEN 'null'::jsonb ELSE to_jsonb($2::int) END
              ),
              updated_at = now()
        WHERE key = 'spacetrack_budget'
          AND ($3::bigint IS NULL OR (value->>'satcatLastRequestMs')::bigint = $3::bigint)`,
      [successMs, file, requestMs],
    );
    if (result.rowCount !== 1) {
      throw new Error("satcat budget request mark changed; refusing to overwrite");
    }
  });
}

/** Atomically set standDown without rewriting other budget fields. */
export async function patchSpacetrackStandDown(atMs: number, reason: string): Promise<void> {
  await runOnSharedPool(async () => {
    await pool.query(
      `UPDATE obc_worker_state
          SET value = COALESCE(value, '{}'::jsonb) || jsonb_build_object(
                'standDown', jsonb_build_object('atMs', to_jsonb($1::bigint), 'reason', to_jsonb($2::text))
              ),
              updated_at = now()
        WHERE key = 'spacetrack_budget'`,
      [atMs, reason],
    );
  });
}

/**
 * Stored satcat rows, or null when nothing usable has been stored.
 * An incomplete initial seed is invisible. A failed incremental update
 * still serves the previous catalog.
 */
export async function loadStoredSatcat(): Promise<SpacetrackRow[] | null> {
  return runOnSharedPool(async () => {
    const state = await readSatcatStoreState();
    if (state && state.complete === false && state.seed === true) {
      logger.info("spacetrack: stored satcat seed is incomplete");
      return null;
    }
    const rows = await db.select({ row: obcSpacetrackSatcat.row }).from(obcSpacetrackSatcat);
    if (rows.length === 0) return null;
    logger.info({ count: rows.length }, "spacetrack: loaded stored satcat");
    return rows.map((r) => r.row as unknown as SpacetrackRow);
  });
}
