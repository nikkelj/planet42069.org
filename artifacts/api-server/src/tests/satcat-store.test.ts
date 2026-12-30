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
  readSatcatStoreState,
  SATCAT_STORE_CHUNK,
  type SpacetrackRow,
} from "../lib/obc/spacetrack";
import { satcatPersistPending, EMPTY_BUDGET } from "../lib/obc/spacetrackPolicy";
import { clearPendingSatcat, getPendingSatcat, setPendingSatcat } from "../lib/obc/satcatPending";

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

function manyRows(count: number): SpacetrackRow[] {
  return Array.from({ length: count }, (_, i) => row(99997000 + i, "21"));
}

async function cleanup(): Promise<void> {
  await db.delete(obcSpacetrackSatcat).where(inArray(obcSpacetrackSatcat.norad, [
    ...NORADS,
    ...Array.from({ length: SATCAT_STORE_CHUNK + 5 }, (_, i) => 99997000 + i),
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
  const again = await storeSatcatRows([row(NORADS[0]!, "13")]);
  check("chunk upsert is idempotent", again === 1);
  const updated = await db.select().from(obcSpacetrackSatcat).where(inArray(obcSpacetrackSatcat.norad, [NORADS[0]!]));
  check("upsert advances FILE", updated[0]?.file === 13, String(updated[0]?.file));

  await db.insert(obcSpacetrackSatcat).values({
    norad: NORADS[2]!,
    file: 1,
    row: row(NORADS[2]!, "1") as unknown as Record<string, unknown>,
  });
  await markSatcatStoreIncomplete(1, true);
  const hidden = await loadStoredSatcat();
  check("incomplete seed is invisible to readers", hidden == null, JSON.stringify(hidden?.length ?? null));
  await storeSatcatRows([row(NORADS[0]!, "13"), row(NORADS[1]!, "12"), row(NORADS[2]!, "1")], true);
  const visible = await loadStoredSatcat();
  check("completed store is visible again", (visible ?? []).some((r) => r.NORAD_CAT_ID === String(NORADS[2]!)));

  const dead = await pool.connect();
  dead.on("error", () => undefined);
  await killClient(dead);
  let deadStoreOk = false;
  try {
    await runWithDbClient(dead, () => storeSatcatRows([row(NORADS[0]!, "14")]));
    deadStoreOk = true;
  } catch (err) {
    check("store recovers after the lock client is killed", false, String(err));
  }
  try { dead.release(true); } catch { /* already discarded */ }
  check("store recovers after the lock client is killed", deadStoreOk);
  const afterKill = await db.select().from(obcSpacetrackSatcat).where(inArray(obcSpacetrackSatcat.norad, [NORADS[0]!]));
  check("recovered store wrote on a live connection", afterKill[0]?.file === 14, String(afterKill[0]?.file));

  const seedRows = manyRows(SATCAT_STORE_CHUNK + 5);
  await cleanup();
  const firstChunk = seedRows.slice(0, SATCAT_STORE_CHUNK);
  await storeSatcatRows(firstChunk, true);
  await markSatcatStoreIncomplete(SATCAT_STORE_CHUNK, true);
  const firstUpdated = await db
    .select({ updatedAt: obcSpacetrackSatcat.updatedAt })
    .from(obcSpacetrackSatcat)
    .where(eq(obcSpacetrackSatcat.norad, 99997000));
  const firstStamp = firstUpdated[0]?.updatedAt?.toISOString() ?? "";
  check("partial seed stays hidden", (await loadStoredSatcat()) == null);

  const mid = await pool.connect();
  mid.on("error", () => undefined);
  const storePromise = runWithDbClient(mid, () => storeSatcatRows(seedRows, true));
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
  const state = await readSatcatStoreState();
  check("finished store is marked complete", state?.complete === true, JSON.stringify(state));
  const resumed = await db
    .select({ updatedAt: obcSpacetrackSatcat.updatedAt })
    .from(obcSpacetrackSatcat)
    .where(eq(obcSpacetrackSatcat.norad, 99997000));
  check(
    "retry does not rewrite an already committed chunk",
    (resumed[0]?.updatedAt?.toISOString() ?? "") === firstStamp,
    `${firstStamp} vs ${resumed[0]?.updatedAt?.toISOString() ?? ""}`,
  );
  const completeLoad = await loadStoredSatcat();
  check("completed seed is readable", (completeLoad ?? []).length >= SATCAT_STORE_CHUNK + 5, String(completeLoad?.length ?? 0));

  setPendingSatcat({ rows: [row(NORADS[0]!, "13")], started: new Date(), prevFile: null, requestMs: Date.now() });
  check("pending payload is held in memory", getPendingSatcat()?.rows.length === 1);
  check("persist pending does not require a second download decision",
    satcatPersistPending({ ...EMPTY_BUDGET, satcatLastRequestMs: Date.now() }, Date.now()));
  clearPendingSatcat();
  check("pending payload can be cleared", getPendingSatcat() == null);

  await cleanup();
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
