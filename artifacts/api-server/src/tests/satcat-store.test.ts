/**
 * SATCAT store retries against a real local Postgres. Does not call Space-Track.
 *
 * Run with: DATABASE_URL=... pnpm --filter @workspace/api-server exec tsx ./src/tests/satcat-store.test.ts
 */
import { db, pool } from "@workspace/db";
import { obcSpacetrackSatcat } from "@workspace/db/schema";
import { inArray } from "drizzle-orm";
import { storeSatcatRows, loadStoredSatcat, type SpacetrackRow } from "../lib/obc/spacetrack";
import { satcatPersistPending, EMPTY_BUDGET } from "../lib/obc/spacetrackPolicy";
import { clearPendingSatcat, getPendingSatcat, setPendingSatcat } from "../lib/obc/satcatPending";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failed++;
}

const NORADS = [99998001, 99998002];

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

async function main(): Promise<void> {
  if (!process.env["DATABASE_URL"]) {
    console.error("DATABASE_URL is required");
    process.exit(1);
  }
  await db.delete(obcSpacetrackSatcat).where(inArray(obcSpacetrackSatcat.norad, NORADS));
  const stored = await storeSatcatRows([row(NORADS[0]!, "11"), row(NORADS[1]!, "12")]);
  check("store writes both rows", stored === 2, String(stored));
  const loaded = await loadStoredSatcat();
  const names = new Set((loaded ?? []).map((r) => r.OBJECT_NAME));
  check("stored rows are readable", names.has("TEST-99998001") && names.has("TEST-99998002"));
  const again = await storeSatcatRows([row(NORADS[0]!, "13")]);
  check("chunk upsert is idempotent", again === 1);
  const updated = await db.select().from(obcSpacetrackSatcat).where(inArray(obcSpacetrackSatcat.norad, [NORADS[0]!]));
  check("upsert advances FILE", updated[0]?.file === 13, String(updated[0]?.file));

  setPendingSatcat({ rows: [row(NORADS[0]!, "13")], started: new Date(), prevFile: null });
  check("pending payload is held in memory", getPendingSatcat()?.rows.length === 1);
  check("persist pending does not require a second download decision",
    satcatPersistPending({ ...EMPTY_BUDGET, satcatLastRequestMs: Date.now() }, Date.now()));
  clearPendingSatcat();
  check("pending payload can be cleared", getPendingSatcat() == null);

  await db.delete(obcSpacetrackSatcat).where(inArray(obcSpacetrackSatcat.norad, NORADS));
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
