import { logger } from "../logger";
import { runSpacetrackJob, readSpacetrackBudget, writeSpacetrackBudget } from "./spacetrackClient";
import { gpDecision, gpPathFor, satcatDecision, satcatPathFor, satcatPersistPending, maxFileNumber, GP_INITIAL_PATH } from "./spacetrackPolicy";
import { ingestGpRows, logSyncRow, withAdvisoryLock, formatDbError, logSpacetrackSyncError, type GpRow } from "./tleArchive";
import { storeSatcatRows, type SpacetrackRow } from "./spacetrack";
import { clearPendingSatcat, getPendingSatcat, setPendingSatcat } from "./satcatPending";
import { LOCK_SPACETRACK_FETCH } from "./spacetrackClient";
import { runWithDbClient } from "@workspace/db";

const STORE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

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

async function storePendingSatcat(): Promise<boolean> {
  const held = getPendingSatcat();
  if (!held) return false;
  const started = held.started;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= STORE_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const stored = await storeSatcatRows(held.rows);
      const nextFile = maxFileNumber(held.prevFile, held.rows);
      await logSyncRow("spacetrack", "success", started, stored);
      const latest = await readSpacetrackBudget();
      await writeSpacetrackBudget({ ...latest, satcatLastSuccessMs: Date.now(), satcatLastFile: nextFile });
      clearPendingSatcat();
      logger.info({ fetched: held.rows.length, stored, prevFile: held.prevFile, nextFile, attempt: attempt + 1 }, "spacetrack: satcat stored");
      return true;
    } catch (err) {
      lastErr = err;
      const delay = STORE_RETRY_DELAYS_MS[attempt];
      logger.warn({ err: formatDbError(err), attempt: attempt + 1, retryInMs: delay ?? null }, "spacetrack: satcat store failed");
      if (delay == null) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  void lastErr;
  return false;
}

async function persistHeldSatcat(): Promise<void> {
  const budget = await readSpacetrackBudget();
  if (!satcatPersistPending(budget, Date.now()) || !getPendingSatcat()) {
    if (!satcatPersistPending(budget, Date.now())) clearPendingSatcat();
    return;
  }
  const started = getPendingSatcat()?.started ?? new Date();
  try {
    await withAdvisoryLock(LOCK_SPACETRACK_FETCH, "spacetrack-satcat-store", async (client) => {
      await runWithDbClient(client, async () => {
        const ok = await storePendingSatcat();
        if (!ok) throw new Error("satcat store retry failed; payload still held");
      });
    });
  } catch (err) {
    await logSpacetrackSyncError(started, formatDbError(err));
    throw err;
  }
}

/** 17:42 UTC: one satcat pull, incremental by FILE (one full pull seeds it). */
export async function runDailySatcat(): Promise<void> {
  if (getPendingSatcat()) {
    await persistHeldSatcat();
    return;
  }
  await runSpacetrackJob("satcat", satcatDecision, async (session, budget) => {
    const path = satcatPathFor(budget);
    const started = new Date();
    const raw = await session.get<SpacetrackRow[]>(path);
    if (!Array.isArray(raw)) throw new Error("satcat response is not an array");
    if (budget.satcatLastFile == null && raw.length < 10_000) {
      throw new Error(`satcat seed suspiciously small: ${raw.length} rows`);
    }
    setPendingSatcat({ rows: raw, started, prevFile: budget.satcatLastFile });
    const storedOk = await storePendingSatcat();
    if (!storedOk) throw new Error("satcat downloaded but store failed; payload held for a local retry");
    const latest = await readSpacetrackBudget();
    return { satcatLastSuccessMs: latest.satcatLastSuccessMs, satcatLastFile: latest.satcatLastFile };
  });
}
