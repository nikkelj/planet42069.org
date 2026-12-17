import { logger } from "../logger";
import { runSpacetrackJob } from "./spacetrackClient";
import { gpDecision, gpPathFor, satcatDecision, satcatPathFor, maxFileNumber, GP_INITIAL_PATH } from "./spacetrackPolicy";
import { ingestGpRows, logSyncRow, type GpRow } from "./tleArchive";
import { storeSatcatRows, type SpacetrackRow } from "./spacetrack";

/** HH:18 UTC: one bulk gp pull (full current catalog on the very first run). */
export async function runHourlyGp(): Promise<void> {
  await runSpacetrackJob("gp", gpDecision, async (session, budget) => {
    const path = gpPathFor(budget);
    const started = new Date();
    const raw = await session.get<GpRow[]>(path);
    if (!Array.isArray(raw)) throw new Error("gp response is not an array");
    const written = await ingestGpRows(raw, started);
    logger.info({ fetched: raw.length, written, initial: path === GP_INITIAL_PATH }, "spacetrack: gp stored");
    return { gpLastSuccessMs: Date.now(), gpInitialLoadDone: true };
  });
}

/** 17:42 UTC: one satcat pull, incremental by FILE (one full pull seeds it). */
export async function runDailySatcat(): Promise<void> {
  await runSpacetrackJob("satcat", satcatDecision, async (session, budget) => {
    const path = satcatPathFor(budget);
    const started = new Date();
    try {
      const raw = await session.get<SpacetrackRow[]>(path);
      if (!Array.isArray(raw)) throw new Error("satcat response is not an array");
      if (budget.satcatLastFile == null && raw.length < 10_000) {
        throw new Error(`satcat seed suspiciously small: ${raw.length} rows`);
      }
      const stored = await storeSatcatRows(raw); // commits before the FILE mark moves
      const nextFile = maxFileNumber(budget.satcatLastFile, raw);
      await logSyncRow("spacetrack", "success", started, stored);
      logger.info({ fetched: raw.length, stored, prevFile: budget.satcatLastFile, nextFile }, "spacetrack: satcat stored");
      return { satcatLastSuccessMs: Date.now(), satcatLastFile: nextFile };
    } catch (err) {
      await logSyncRow("spacetrack", "error", started, null, String(err));
      throw err;
    }
  });
}
