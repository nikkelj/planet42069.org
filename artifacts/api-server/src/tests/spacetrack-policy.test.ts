/**
 * Space-Track usage limits (agreed after the 2026-12-16 suspension):
 * gp once per hour at HH:18 UTC, satcat once per UTC day at 17:42 UTC
 * (incremental by FILE), only the agreed bulk URLs, no per-object queries,
 * no gp_history, no fetch on boot, no retries inside a slot.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EMPTY_BUDGET, GP_INCREMENTAL_PATH, GP_INITIAL_PATH, SATCAT_SEED_PATH,
  coerceBudget, gpDecision, gpPathFor, isAllowedPath, maxFileNumber, minuteAllowed,
  nextGpSlotMs, nextSatcatSlotMs, satcatDecision, satcatIncrementalPath, satcatPathFor,
  satcatPrimarySlotMs, SATCAT_RETRY_MIN_SPACING_MS,
  satcatPersistPending, satcatQuietPeriod,
  type SpacetrackBudget,
} from "../lib/obc/spacetrackPolicy";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failed++;
}
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const T0 = Date.parse("2026-12-20T00:00:00Z");

// exact URLs
check("gp incremental URL is the one Space-Track gave us",
  GP_INCREMENTAL_PATH === "/basicspacedata/query/class/gp/decay_date/null-val/CREATION_DATE/%3Enow-0.042/format/json");
check("gp initial URL", GP_INITIAL_PATH === "/basicspacedata/query/class/gp/decay_date/null-val/format/json");
check("satcat incremental URL", satcatIncrementalPath(9250) === "/basicspacedata/query/class/satcat/file/%3E9250/format/json");

// allowlist
for (const p of [GP_INCREMENTAL_PATH, GP_INITIAL_PATH, SATCAT_SEED_PATH, satcatIncrementalPath(1)]) check(`allowed: ${p}`, isAllowedPath(p));
for (const p of [
  "/basicspacedata/query/class/gp/NORAD_CAT_ID/25544/format/json",
  "/basicspacedata/query/class/gp/NORAD_CAT_ID/25544/orderby/EPOCH%20desc/limit/1/format/json",
  "/basicspacedata/query/class/gp/CREATION_DATE/%3E2026-12-16%2000:00:00/format/json",
  "/basicspacedata/query/class/gp_history/EPOCH/2026-01-01--2026-01-02/format/json",
  "/basicspacedata/query/class/satcat/format/json",
  "/basicspacedata/query/class/satcat/NORAD_CAT_ID/25544/format/json",
  "/basicspacedata/query/class/satcat/file/%3Eabc/format/json",
]) check(`refused: ${p}`, !isAllowedPath(p));

// clock slots
let slotsOk = true, bootOk = true;
for (let t = T0; t < T0 + 2 * DAY; t += 7 * MIN + 13_000) {
  const s = nextGpSlotMs(t);
  if (!(s > t && s - t <= HOUR && new Date(s).getUTCMinutes() === 18 && new Date(s).getUTCSeconds() === 0)) slotsOk = false;
  if (s === t) bootOk = false;
  const c = nextSatcatSlotMs(t);
  if (!(c > t && c - t <= DAY && new Date(c).getUTCHours() === 17 && new Date(c).getUTCMinutes() === 42)) slotsOk = false;
}
check("next gp slot is always the next HH:18:00 UTC, strictly in the future", slotsOk && bootOk);
check("a boot exactly at HH:18 waits an hour", nextGpSlotMs(Date.parse("2026-12-20T05:18:00Z")) === Date.parse("2026-12-20T06:18:00Z"));
check("HH:18 is inside the allowed window", minuteAllowed(Date.parse("2026-12-20T05:18:00Z")));
check("17:42 is inside the allowed window", minuteAllowed(Date.parse("2026-12-20T17:42:00Z")));
check(":00 and :30 are not allowed", !minuteAllowed(Date.parse("2026-12-20T05:00:00Z")) && !minuteAllowed(Date.parse("2026-12-20T05:30:00Z")));

// Hammer simulation: try every 20 s for 3 days with several "instances" sharing one budget.
function simulate(decide: (b: SpacetrackBudget, t: number) => { ok: boolean }, kind: "gp" | "satcat") {
  let b: SpacetrackBudget = { ...EMPTY_BUDGET };
  const attempts: number[] = [];
  for (let t = T0; t < T0 + 3 * DAY; t += 20_000) {
    for (let inst = 0; inst < 3; inst++) {
      if (decide(b, t).ok) {
        attempts.push(t);
        b = kind === "gp" ? { ...b, gpLastAttemptMs: t } : { ...b, satcatLastAttemptMs: t };
      }
    }
  }
  return attempts;
}
const gp = simulate(gpDecision, "gp");
const perHour = new Map<number, number>();
for (const t of gp) perHour.set(Math.floor(t / HOUR), (perHour.get(Math.floor(t / HOUR)) ?? 0) + 1);
check("gp: at most one attempt per UTC hour under hammering", [...perHour.values()].every((n) => n === 1), `max ${Math.max(...perHour.values())}`);
check("gp: attempts at least 55 min apart", gp.every((t, i) => i === 0 || t - gp[i - 1]! >= 55 * MIN));
check("gp: never outside 5-25/35-55", gp.every(minuteAllowed));
check("gp: <= 24 per UTC day", gp.length <= 72);
function simulateSatcatPulls() {
  let b: SpacetrackBudget = { ...EMPTY_BUDGET };
  const attempts: number[] = [];
  for (let t = T0; t < T0 + 3 * DAY; t += 20_000) {
    for (let inst = 0; inst < 3; inst++) {
      if (satcatDecision(b, t).ok) {
        attempts.push(t);
        // A real pull records both the attempt and the request.
        b = { ...b, satcatLastAttemptMs: t, satcatLastRequestMs: t };
      }
    }
  }
  return attempts;
}
const sc = simulateSatcatPulls();
const perDay = new Map<number, number>();
for (const t of sc) perDay.set(Math.floor(t / DAY), (perDay.get(Math.floor(t / DAY)) ?? 0) + 1);
check("satcat: exactly one real pull per UTC day under hammering", sc.length === 3 && [...perDay.values()].every((n) => n === 1), String(sc.length));
check("satcat: never before 17:00 UTC", sc.every((t) => new Date(t).getUTCHours() >= 17));
check("satcat: first pull of the day is not before 17:42", sc.every((t) => t >= satcatPrimarySlotMs(t)));
check("17:05 is before the daily satcat slot",
  !satcatDecision(EMPTY_BUDGET, Date.parse("2026-12-20T17:05:00Z")).ok);
check("17:42 is the first allowed satcat instant",
  satcatDecision(EMPTY_BUDGET, Date.parse("2026-12-20T17:42:00Z")).ok);
// a failed run still spends the slot: attempt is recorded before the request
check("failed gp run (attempt recorded, no success) is not retried in the same hour",
  !gpDecision({ ...EMPTY_BUDGET, gpLastAttemptMs: Date.parse("2026-12-20T05:18:00Z") }, Date.parse("2026-12-20T05:23:00Z")).ok);
check("satcat pull that was actually sent is not retried the same UTC day",
  !satcatDecision({
    ...EMPTY_BUDGET,
    satcatLastAttemptMs: Date.parse("2026-12-20T17:42:00Z"),
    satcatLastRequestMs: Date.parse("2026-12-20T17:42:30Z"),
  }, Date.parse("2026-12-20T18:12:00Z")).ok);
check("satcat failure before the request is not retried inside the 20 min slot",
  !satcatDecision({
    ...EMPTY_BUDGET,
    satcatLastAttemptMs: Date.parse("2026-12-20T17:42:00Z"),
  }, Date.parse("2026-12-20T17:50:00Z")).ok);
check("satcat failure before the request retries later the same UTC day in a window",
  satcatDecision({
    ...EMPTY_BUDGET,
    satcatLastAttemptMs: Date.parse("2026-12-20T17:42:00Z"),
  }, Date.parse("2026-12-20T18:12:00Z")).ok);
check("satcat retry spacing is 20 minutes", SATCAT_RETRY_MIN_SPACING_MS === 20 * MIN);
check("missed 17:42 slot with no attempt may run later the same day in a window",
  satcatDecision(EMPTY_BUDGET, Date.parse("2026-12-20T18:12:00Z")).ok);
check("satcat retry still refuses :00/:30",
  !satcatDecision({
    ...EMPTY_BUDGET,
    satcatLastAttemptMs: Date.parse("2026-12-20T17:42:00Z"),
  }, Date.parse("2026-12-20T18:30:00Z")).ok);
check("satcat success today blocks a retry even if request mark is missing",
  !satcatDecision({
    ...EMPTY_BUDGET,
    satcatLastAttemptMs: Date.parse("2026-12-20T17:42:00Z"),
    satcatLastSuccessMs: Date.parse("2026-12-20T17:43:00Z"),
  }, Date.parse("2026-12-20T18:12:00Z")).ok);
check("satcatLastRequestMs survives a budget round-trip",
  coerceBudget({ satcatLastRequestMs: 1_700_000_000_000 }).satcatLastRequestMs === 1_700_000_000_000);
check("persist is pending after a request with no success today",
  satcatPersistPending({
    ...EMPTY_BUDGET,
    satcatLastRequestMs: Date.parse("2026-12-20T17:47:42Z"),
  }, Date.parse("2026-12-20T18:12:00Z")));
check("persist is not pending after success",
  !satcatPersistPending({
    ...EMPTY_BUDGET,
    satcatLastRequestMs: Date.parse("2026-12-20T17:47:42Z"),
    satcatLastSuccessMs: Date.parse("2026-12-20T17:49:00Z"),
  }, Date.parse("2026-12-20T18:12:00Z")));
check("satcat quiet period covers 17:42 and not 18:10",
  satcatQuietPeriod(Date.parse("2026-12-20T17:42:00Z"))
    && satcatQuietPeriod(Date.parse("2026-12-20T17:35:00Z"))
    && !satcatQuietPeriod(Date.parse("2026-12-20T18:10:00Z"))
    && !satcatQuietPeriod(Date.parse("2026-12-20T17:18:00Z")));

// stand-down
const sd: SpacetrackBudget = { ...EMPTY_BUDGET, standDown: { atMs: T0, reason: "HTTP 401" } };
check("stand-down blocks gp", !gpDecision(sd, Date.parse("2026-12-21T05:18:00Z")).ok);
check("stand-down blocks satcat", !satcatDecision(sd, Date.parse("2026-12-21T17:42:00Z")).ok);
check("stand-down blocks a same-day satcat retry",
  !satcatDecision({
    ...sd,
    satcatLastAttemptMs: Date.parse("2026-12-21T17:42:00Z"),
  }, Date.parse("2026-12-21T18:12:00Z")).ok);
check("stand-down survives a budget round-trip", coerceBudget(JSON.parse(JSON.stringify(sd))).standDown?.reason === "HTTP 401");

// initial load / seeding
check("first gp run is the one-time full load", gpPathFor(EMPTY_BUDGET) === GP_INITIAL_PATH);
check("later gp runs are incremental", gpPathFor({ ...EMPTY_BUDGET, gpInitialLoadDone: true }) === GP_INCREMENTAL_PATH);
check("no stored FILE -> one seed pull", satcatPathFor(EMPTY_BUDGET) === SATCAT_SEED_PATH);
check("stored FILE -> incremental", satcatPathFor({ ...EMPTY_BUDGET, satcatLastFile: 9250 }) === satcatIncrementalPath(9250));
check("FILE advances to the max seen", maxFileNumber(9250, [{ FILE: "9251" }, { FILE: "9253" }, { FILE: null }]) === 9253);
check("FILE never moves backwards", maxFileNumber(9250, [{ FILE: "9100" }]) === 9250);
check("empty batch keeps FILE", maxFileNumber(9250, []) === 9250);

// source contracts
const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..");
const read = (p: string) => readFileSync(join(srcRoot, p), "utf8");
function walk(d: string, out: string[] = []): string[] {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) { if (n !== "tests") walk(p, out); } else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}
const all = walk(srcRoot).map((p) => readFileSync(p, "utf8")).join("\n");
check("no gp_history query anywhere", !/class\/gp_history/.test(all));
check("no per-object gp query anywhere", !/class\/gp\/NORAD_CAT_ID/.test(all));
const sched = read("lib/obc/scheduler.ts");
check("scheduler has no 20-min tle-recent watcher", !/tle-recent/.test(sched) && !/TLE_RECENT_INTERVAL_MS/.test(sched));
check("scheduler arms gp and satcat on the clock", sched.includes('scheduleClock("spacetrack-gp", nextGpSlotMs, runHourlyGp)') && sched.includes('scheduleClock("spacetrack-satcat", nextSatcatSlotMs, runDailySatcat)'));
check("scheduler rechecks satcat on a 10-minute cadence for same-day retries",
  /setInterval\(\(\) => safeTick\("spacetrack-satcat", runDailySatcat\), 10 \* 60_000\)/.test(sched));
check("space-track staleness never triggers the catalog sync", sched.includes("catalogNeedsSync(f, nowMs, SYNC_INTERVAL_MS, false)"));
const tle = read("lib/tle.ts");
check("getTle is local-only (no fetch)", !/\bfetch\(/.test(tle) && tle.includes("return getLocalTle(norad);"));
const sync = read("lib/obc/sync.ts");
check("catalog sync merges from the stored satcat", sync.includes("await loadStoredSatcat()") && !/fetchSpacetrackSatcat/.test(sync));
const st = read("lib/obc/spacetrack.ts");
check("spacetrack.ts has no network code", !/\bfetch\(/.test(st));
const jobs = read("lib/obc/spacetrackJobs.ts");
check("satcat FILE commits only after the rows are stored",
  jobs.includes("await storeSatcatRows(held.rows, {")
    && jobs.indexOf("await storeSatcatRows(held.rows, {") < jobs.indexOf("await patchSatcatSuccessBudget("));
check("download is held before any later budget read",
  jobs.indexOf("await session.get<SpacetrackRow[]>(path)") < jobs.indexOf("setPendingSatcat(")
    && jobs.includes("session.satcatRequestMs"));
check("satcat success budget patch is a single conditional UPDATE",
  st.includes("UPDATE obc_worker_state") && st.includes("satcatLastSuccessMs") && st.includes("satcatLastRequestMs"));
check("only an incomplete seed is hidden from readers",
  st.includes("state.complete === false && state.seed === true"));
check("a downloaded satcat payload is held for a local store retry",
  jobs.includes("setPendingSatcat(") && jobs.includes("persistHeldSatcat"));
check("satcat store retries use the shared pool, not the lock client",
  st.includes("runOnSharedPool") && jobs.includes("runOnSharedPool"));
check("incomplete satcat seed is hidden from readers",
  st.includes("stored satcat seed is incomplete"));
check("satcat store failure keeps the underlying DB error",
  jobs.includes("throw lastErr instanceof Error ? lastErr : new Error(formatDbError(lastErr))"));
check("scheduler skips prune and catalog sync during the satcat quiet window",
  sched.includes("satcatQuietPeriod") && sched.includes("tle-prune deferred during the satcat window"));
const client = read("lib/obc/spacetrackClient.ts");
check("satcat job success does not rewrite the whole budget on the lock client",
  client.includes("satcatJobOk = true") && client.includes("SATCAT success/FILE are patched atomically"));
check("client records the attempt before the first request",
  client.indexOf("gpLastAttemptMs: nowMs") > 0 && client.indexOf("gpLastAttemptMs: nowMs") < client.indexOf("const session"));
check("client records satcatLastRequestMs before the satcat GET",
  client.indexOf("satcatLastRequestMs: requestMs") > 0
    && client.indexOf("satcatLastRequestMs: requestMs") < client.indexOf("spacetrack: request"));
check("client logs in at most once per run", /if \(cookie == null\) cookie = await login\(\)/.test(client) && (client.match(/await login\(\)/g) ?? []).length === 1);
check("client enforces the path allowlist", client.includes("if (!isAllowedPath(path)) throw"));
check("client runs under the shared advisory lock", client.includes("withAdvisoryLock(LOCK_SPACETRACK_FETCH"));
check("client refuses from the budget before taking the advisory lock",
  client.indexOf("const preview = await readSpacetrackBudget()") > 0
    && client.indexOf("const preview = await readSpacetrackBudget()") < client.indexOf("withAdvisoryLock(LOCK_SPACETRACK_FETCH"));
check("client reuses the advisory-lock session for budget queries", client.includes("runWithDbClient(client"));
check("client writes a spacetrack error row on pre-fetch and lock failures",
  (client.match(/logSpacetrackSyncError\(/g) ?? []).length >= 2);
check("client has no in-run retry loop", !/for \(let attempt/.test(client));
const archive = read("lib/obc/tleArchive.ts");
check("spacetrack error log uses a dedicated short-lived connection",
  archive.includes("export async function logSpacetrackSyncError")
    && archive.includes("pool.connect()")
    && archive.includes("insert into obc_sync_log"));
const status = read("routes/rpod.ts");
check("GET /rpod/status exposes satcat budget fields",
  status.includes("satcatLastAttemptMs")
    && status.includes("satcatLastSuccessMs")
    && status.includes("satcatLastFile")
    && status.includes("satcatLastRequestMs")
    && status.includes("statusAgeMs")
    && status.includes("poolWaiting")
    && status.includes("standDown"));
check("GET /rpod/status does not use the long handshake retry",
  !/retryTransientConnection\(\s*"rpod status"/.test(status));
check("GET /rpod/status has a short deadline and does not wait on a scan",
  status.includes("RPOD_STATUS_DEADLINE_MS") && !/runRpodScan/.test(status));

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log("all spacetrack policy checks passed");
