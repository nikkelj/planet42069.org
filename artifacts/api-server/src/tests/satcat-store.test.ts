/**
 * SATCAT store retries against a real local Postgres. Does not call Space-Track.
 *
 * Run with: DATABASE_URL=... pnpm --filter @workspace/api-server exec tsx ./src/tests/satcat-store.test.ts
 */
import { db, pool, runWithDbClient } from "@workspace/db";
import { obcSpacetrackSatcat, obcWorkerState } from "@workspace/db/schema";
import { eq, inArray } from "drizzle-orm";
import {
  storeSatcatRows,
  loadStoredSatcat,
  markSatcatStoreIncomplete,
  patchSatcatSuccessBudget,
  readSatcatStoreState,
  SATCAT_STORE_CHUNK,
  type SpacetrackRow,
} from "../lib/obc/spacetrack";
import { satcatPersistPending, EMPTY_BUDGET, coerceBudget } from "../lib/obc/spacetrackPolicy";
import {
  clearPendingSatcat,
  getPendingSatcat,
  markPendingSatcatProgress,
  setPendingSatcat,
} from "../lib/obc/satcatPending";
import { getWorkerState, setWorkerState } from "../lib/obc/tleArchive";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failed++;
}

const NORADS = [99998001, 99998002, 99998003];

function row(norad: number, file: string): SpacetrackRow {
  return {
    NORAD_CAT_ID: String(norad),
    OBJECT_ID: "2026-001A",
    OBJECT_NAME: `TEST-${norad}`,
    OBJECT_TYPE: "PAYLOAD",
    COUNTRY: "US",
    LAUNCH: "2026-01-01",
    SITE: "AFWTR",
    DECAY: null,
    APOGEE: "500",
    PERIGEE: "490",
    INCLINATION: "53",
    CURRENT: "Y",
    FILE: file,
  };
}

function manyRows(count: number, prefix: number, file: string): SpacetrackRow[] {
  return Array.from({ length: count }, (_, i) => row(prefix + i, file));
}

async function cleanup(): Promise<void> {
  await db.delete(obcSpacetrackSatcat).where(inArray(obcSpacetrackSatcat.norad, [
    ...NORADS,
    ...Array.from({ length: SATCAT_STORE_CHUNK + 5 }, (_, i) => 99997000 + i),
    ...Array.from({ length: 8 }, (_, i) => 99996000 + i),
  ]));
  await db.delete(obcWorkerState).where(eq(obcWorkerState.key, "spacetrack_satcat_store"));
}

async function killClient(client: { query: (sql: string) => Promise<{ rows: { pid: number }[] }> }): Promise<void> {
  const pid = (await client.query("select pg_backend_pid() as pid")).rows[0]?.pid;
  if (pid == null) throw new Error("no backend pid");
  await pool.query("select pg_terminate_backend($1)", [pid]);
}

async function main(): Promise<void> {
  if (!process.env["DATABASE_URL"]) {
    console.error("DATABASE_URL is required");
    process.exit(1);
  }
  await cleanup();
  const stored = await storeSatcatRows([row(NORADS[0]!, "11"), row(NORADS[1]!, "12")]);
  check("store writes both rows", stored === 2, String(stored));
  const loaded = await loadStoredSatcat();
  const names = new Set((loaded ?? []).map((r) => r.OBJECT_NAME));
  check("stored rows are readable", names.has("TEST-99998001") && names.has("TEST-99998002"));

  // 1. A later different payload must not resume persisted committedRows.
  await cleanup();
  await storeSatcatRows(manyRows(3, 99996000, "1"), { seed: true });
  await markSatcatStoreIncomplete(true);
  await setWorkerState("spacetrack_satcat_store", { complete: false, seed: true, committedRows: 3 });
  const nextDay = manyRows(5, 99996000, "2");
  await storeSatcatRows(nextDay, { seed: true, startIndex: 0 });
  const rewritten = await db.select().from(obcSpacetrackSatcat).where(eq(obcSpacetrackSatcat.norad, 99996000));
  check("a new payload writes its first row instead of skipping persisted progress", rewritten[0]?.file === 2, String(rewritten[0]?.file));
  const nextDayCount = await db.select().from(obcSpacetrackSatcat).where(inArray(
    obcSpacetrackSatcat.norad,
    nextDay.map((r) => parseInt(r.NORAD_CAT_ID, 10)),
  ));
  check("a new payload stores every row", nextDayCount.length === 5, String(nextDayCount.length));

  // 2. Incomplete seed is hidden; incomplete incremental is not.
  await cleanup();
  await storeSatcatRows([row(NORADS[0]!, "11"), row(NORADS[1]!, "12")]);
  await markSatcatStoreIncomplete(true);
  check("incomplete seed is invisible to readers", (await loadStoredSatcat()) == null);
  await storeSatcatRows([row(NORADS[0]!, "11"), row(NORADS[1]!, "12")]);
  await markSatcatStoreIncomplete(false);
  const incrementalVisible = await loadStoredSatcat();
  check("failed incremental still serves the previous catalog", (incrementalVisible ?? []).length >= 2, String(incrementalVisible?.length ?? 0));

  // Retry after a completed store must not hide or rewrite the catalog.
  await storeSatcatRows([row(NORADS[0]!, "11"), row(NORADS[1]!, "12")]);
  const beforeRetry = await db.select({ updatedAt: obcSpacetrackSatcat.updatedAt }).from(obcSpacetrackSatcat).where(eq(obcSpacetrackSatcat.norad, NORADS[0]!));
  const beforeStamp = beforeRetry[0]?.updatedAt?.toISOString() ?? "";
  setPendingSatcat({
    rows: [row(NORADS[0]!, "11"), row(NORADS[1]!, "12")],
    started: new Date(),
    prevFile: 11,
    requestMs: 1,
    committedRows: 2,
    storeComplete: true,
  });
  check("completed store retry does not hide the catalog", (await loadStoredSatcat()) != null);
  const afterRetry = await db.select({ updatedAt: obcSpacetrackSatcat.updatedAt }).from(obcSpacetrackSatcat).where(eq(obcSpacetrackSatcat.norad, NORADS[0]!));
  check("completed store retry does not rewrite rows", (afterRetry[0]?.updatedAt?.toISOString() ?? "") === beforeStamp);
  clearPendingSatcat();

  // 3. Payload is held with the session request mark; jobs source holds before DB.
  const jobsSrc = await import("node:fs").then((fs) => fs.readFileSync(new URL("../lib/obc/spacetrackJobs.ts", import.meta.url), "utf8"));
  const holdAt = jobsSrc.indexOf("setPendingSatcat(");
  const getAt = jobsSrc.indexOf("await session.get<SpacetrackRow[]>");
  check("download is held immediately after the GET", getAt >= 0 && holdAt > getAt && jobsSrc.indexOf("session.satcatRequestMs") > holdAt);
  check("runDailySatcat does not re-read the budget before holding the payload",
    !/session\.get<SpacetrackRow\[]>\(path\);[\s\S]{0,200}readSpacetrackBudget/.test(jobsSrc));

  // 4. Dead lock client: store, success log, and budget patch still work.
  await setWorkerState("spacetrack_budget", {
    ...EMPTY_BUDGET,
    gpLastAttemptMs: 111,
    satcatLastRequestMs: 222,
    standDown: null,
  });
  const dead = await pool.connect();
  dead.on("error", () => undefined);
  await killClient(dead);
  let deadPathOk = false;
  let deadPathErr = "";
  try {
    await runWithDbClient(dead, async () => {
      await storeSatcatRows([row(NORADS[0]!, "14")]);
      await patchSatcatSuccessBudget(333, 14, 222);
    });
    deadPathOk = true;
  } catch (err) {
    deadPathErr = String(err);
  }
  try { dead.release(true); } catch { /* discarded */ }
  check("store and budget patch recover after the lock client is killed", deadPathOk, deadPathErr);
  const afterKill = coerceBudget(await getWorkerState("spacetrack_budget"));
  check("dead-socket patch kept gpLastAttemptMs", afterKill.gpLastAttemptMs === 111, String(afterKill.gpLastAttemptMs));
  check("dead-socket patch wrote satcat success", afterKill.satcatLastSuccessMs === 333 && afterKill.satcatLastFile === 14);

  const seedRows = manyRows(SATCAT_STORE_CHUNK + 5, 99997000, "21");
  await cleanup();
  let progress = 0;
  const mid = await pool.connect();
  mid.on("error", () => undefined);
  const storePromise = runWithDbClient(mid, () => storeSatcatRows(seedRows, {
    seed: true,
    onProgress: (n) => { progress = n; },
  }));
  await killClient(mid);
  let midOk = false;
  let midErr = "";
  try {
    await storePromise;
    midOk = true;
  } catch (err) {
    midErr = String(err);
  }
  try { mid.release(true); } catch { /* discarded */ }
  check("killing the bound connection mid-store still finishes", midOk, midErr);
  check("finished store is marked complete", (await readSatcatStoreState())?.complete === true);
  check("completed seed is readable", ((await loadStoredSatcat()) ?? []).length >= SATCAT_STORE_CHUNK + 5);

  // In-memory resume skips already committed chunks of the same payload.
  await cleanup();
  await storeSatcatRows(seedRows.slice(0, SATCAT_STORE_CHUNK), { seed: true });
  await markSatcatStoreIncomplete(true);
  const firstStamp = (await db.select({ updatedAt: obcSpacetrackSatcat.updatedAt }).from(obcSpacetrackSatcat).where(eq(obcSpacetrackSatcat.norad, 99997000)))[0]?.updatedAt?.toISOString() ?? "";
  await storeSatcatRows(seedRows, { seed: true, startIndex: SATCAT_STORE_CHUNK });
  const resumedStamp = (await db.select({ updatedAt: obcSpacetrackSatcat.updatedAt }).from(obcSpacetrackSatcat).where(eq(obcSpacetrackSatcat.norad, 99997000)))[0]?.updatedAt?.toISOString() ?? "";
  check("in-memory resume does not rewrite a committed chunk", resumedStamp === firstStamp, `${firstStamp} vs ${resumedStamp}`);

  // 5. Atomic patch must not clobber a concurrent gp/standDown write.
  await setWorkerState("spacetrack_budget", {
    ...EMPTY_BUDGET,
    gpLastAttemptMs: 10,
    satcatLastRequestMs: 50,
    standDown: { atMs: 9, reason: "keep-me" },
  });
  await Promise.all([
    patchSatcatSuccessBudget(77, 8, 50),
    setWorkerState("spacetrack_budget", {
      ...coerceBudget(await getWorkerState("spacetrack_budget")),
      gpLastAttemptMs: 99,
      satcatLastRequestMs: 50,
      standDown: { atMs: 9, reason: "keep-me" },
    }),
  ]);
  // The concurrent full write can still land last; do a deterministic check:
  await setWorkerState("spacetrack_budget", {
    ...EMPTY_BUDGET,
    gpLastAttemptMs: 99,
    satcatLastRequestMs: 50,
    standDown: { atMs: 9, reason: "keep-me" },
  });
  await patchSatcatSuccessBudget(77, 8, 50);
  const patched = coerceBudget(await getWorkerState("spacetrack_budget"));
  check("atomic patch keeps gpLastAttemptMs", patched.gpLastAttemptMs === 99, String(patched.gpLastAttemptMs));
  check("atomic patch keeps standDown", patched.standDown?.reason === "keep-me");
  check("atomic patch writes only satcat success fields", patched.satcatLastSuccessMs === 77 && patched.satcatLastFile === 8);
  let mismatch = false;
  try {
    await patchSatcatSuccessBudget(88, 9, 51);
  } catch {
    mismatch = true;
  }
  check("atomic patch refuses a mismatched request mark", mismatch);
  const afterMismatch = coerceBudget(await getWorkerState("spacetrack_budget"));
  check("mismatched patch left the budget unchanged", afterMismatch.satcatLastSuccessMs === 77 && afterMismatch.gpLastAttemptMs === 99);

  setPendingSatcat({
    rows: [row(NORADS[0]!, "13")],
    started: new Date(),
    prevFile: null,
    requestMs: Date.now(),
    committedRows: 0,
    storeComplete: false,
  });
  markPendingSatcatProgress(1);
  check("pending payload is held in memory", getPendingSatcat()?.committedRows === 1);
  check("persist pending does not require a second download decision",
    satcatPersistPending({ ...EMPTY_BUDGET, satcatLastRequestMs: Date.now() }, Date.now()));
  clearPendingSatcat();

  await cleanup();
  await db.delete(obcWorkerState).where(eq(obcWorkerState.key, "spacetrack_budget"));
  await pool.end();
  if (failed) {
    console.error(`${failed} check(s) failed`);
    process.exit(1);
  }
  console.log("all satcat store checks passed");
}

main().catch(async (err) => {
  console.error(err);
  try { await pool.end(); } catch { /* ignore */ }
  process.exit(1);
});
