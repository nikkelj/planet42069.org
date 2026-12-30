import { runOnSharedPool, runWithDbClient } from "@workspace/db";
import { logger } from "../logger";
import { runSpacetrackJob, readSpacetrackBudget, writeSpacetrackBudget, LOCK_SPACETRACK_FETCH } from "./spacetrackClient";
import { gpDecision, gpPathFor, satcatDecision, satcatPathFor, satcatPersistPending, maxFileNumber, GP_INITIAL_PATH } from "./spacetrackPolicy";
import { ingestGpRows, logSyncRow, withAdvisoryLock, formatDbError, logSpacetrackSyncError, type GpRow } from "./tleArchive";
import { storeSatcatRows, type SpacetrackRow } from "./spacetrack";
import { clearPendingSatcat, getPendingSatcat, setPendingSatcat } from "./satcatPending";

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

async function commitSatcatBudget(nextFile: number | null, requestMs: number | null): Promise<void> {
  // Always re-read on the shared pool. A stale snapshot from a lost lock
  // session must not overwrite gpLastAttemptMs, satcatLastRequestMs, or standDown.
  await runOnSharedPool(async () => {
    const latest = await readSpacetrackBudget();
    if (requestMs != null && latest.satcatLastRequestMs !== requestMs) {
      throw new Error("satcat budget request mark changed; refusing to overwrite");
    }
    await writeSpacetrackBudget({
      ...latest,
      satcatLastSuccessMs: Date.now(),
      satcatLastFile: nextFile,
    });
  });
}

async function storePendingSatcat(): Promise<void> {
  const held = getPendingSatcat();
  if (!held) throw new Error("satcat store retry failed: no held payload");
  let lastErr: unknown;
  for (let attempt = 0; attempt <= STORE_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const stored = await storeSatcatRows(held.rows, held.prevFile == null);
      const nextFile = maxFileNumber(held.prevFile, held.rows);
      await logSyncRow("spacetrack", "success", held.started, stored);
      await commitSatcatBudget(nextFile, held.requestMs);
      clearPendingSatcat();
      logger.info({ fetched: held.rows.length, stored, prevFile: held.prevFile, nextFile, attempt: attempt + 1 }, "spacetrack: satcat stored");
      return;
    } catch (err) {
      lastErr = err;
      const delay = STORE_RETRY_DELAYS_MS[attempt];
      logger.warn({ err: formatDbError(err), attempt: attempt + 1, retryInMs: delay ?? null }, "spacetrack: satcat store failed");
      if (delay == null) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(formatDbError(lastErr));
}

async function persistHeldSatcat(): Promise<void> {
  const budget = await runOnSharedPool(() => readSpacetrackBudget());
  if (!satcatPersistPending(budget, Date.now()) || !getPendingSatcat()) {
    if (!satcatPersistPending(budget, Date.now())) clearPendingSatcat();
    return;
  }
  const started = getPendingSatcat()?.started ?? new Date();
  try {
    await withAdvisoryLock(LOCK_SPACETRACK_FETCH, "spacetrack-satcat-store", async (client) => {
      // Hold the lock so another instance cannot download, but store and
      // budget writes use the shared pool so a dead lock socket can recover.
      await runWithDbClient(client, async () => {
        await storePendingSatcat();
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
    const latest = await runOnSharedPool(() => readSpacetrackBudget());
    setPendingSatcat({
      rows: raw,
      started,
      prevFile: budget.satcatLastFile,
      requestMs: latest.satcatLastRequestMs,
    });
    await storePendingSatcat();
    const done = await runOnSharedPool(() => readSpacetrackBudget());
    return { satcatLastSuccessMs: done.satcatLastSuccessMs, satcatLastFile: done.satcatLastFile };
  });
}
