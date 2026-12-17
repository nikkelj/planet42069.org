/**
 * Space-Track kill switch (2026-12-16 suspension). Nothing may contact
 * space-track.org unless SPACETRACK_ENABLED is exactly "true".
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isSpacetrackEnabled, assertSpacetrackEnabled, SpacetrackDisabledError } from "../lib/obc/spacetrackGate";
import { catalogNeedsSync } from "../lib/obc/catalogPolicy";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failed++;
}

check("unset env is OFF", isSpacetrackEnabled({}) === false);
for (const v of ["", "1", "TRUE", "True", "yes", " true", "true "]) {
  check(`SPACETRACK_ENABLED=${JSON.stringify(v)} is OFF`, isSpacetrackEnabled({ SPACETRACK_ENABLED: v }) === false);
}
check("SPACETRACK_ENABLED=\"true\" is ON", isSpacetrackEnabled({ SPACETRACK_ENABLED: "true" }) === true);

const prev = process.env["SPACETRACK_ENABLED"];
delete process.env["SPACETRACK_ENABLED"];
let threw: unknown = null;
try { assertSpacetrackEnabled("test"); } catch (e) { threw = e; }
check("assertSpacetrackEnabled throws when off", threw instanceof SpacetrackDisabledError);
if (prev !== undefined) process.env["SPACETRACK_ENABLED"] = prev;

const NOW = Date.parse("2026-12-16T22:00:00Z");
const h = (n: number) => new Date(NOW - n * 3600_000).toISOString();
const f = { mergeSyncedAt: h(1), gcatSyncedAt: h(1), spacetrackSyncedAt: h(200) };
check("stale space-track triggers sync when enabled", catalogNeedsSync(f, NOW) === true);
check("stale space-track does NOT trigger sync when disabled", catalogNeedsSync(f, NOW, undefined, false) === false);

// Source contract: every module that builds a space-track.org request must
// import the gate, and every login/query entry point must assert it.
const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..");
function walk(d: string, out: string[] = []): string[] {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) { if (n !== "tests") walk(p, out); }
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}
const callers = walk(srcRoot).filter((p) => /https:\/\/www\.space-track\.org/.test(readFileSync(p, "utf8")));
check("found the space-track caller modules", callers.length >= 3, callers.map((p) => p.slice(srcRoot.length)).join(", "));
for (const p of callers) {
  const s = readFileSync(p, "utf8");
  const logins = (s.match(/ajaxauth\/login/g) ?? []).length;
  const asserts = (s.match(/assertSpacetrackEnabled\(/g) ?? []).length;
  check(`${p.slice(srcRoot.length)} asserts the gate before login/query`, asserts >= logins && asserts > 0, `logins=${logins} asserts=${asserts}`);
}
const sched = readFileSync(join(srcRoot, "lib/obc/scheduler.ts"), "utf8");
check("scheduler only schedules tle-recent behind the gate", /if \(isSpacetrackEnabled\(\)\) \{\s*setTimeout\(\(\) => safeTick\("tle-recent"/.test(sched));
const tle = readFileSync(join(srcRoot, "lib/tle.ts"), "utf8");
check("getTle returns local data when disabled", tle.includes("if (!isSpacetrackEnabled()) return getLocalTle(norad);"));
const sync = readFileSync(join(srcRoot, "lib/obc/sync.ts"), "utf8");
check("doSync skips satcat download when disabled", /if \(!isSpacetrackEnabled\(\)\) \{[\s\S]{0,300}skipping satcat download/.test(sync));
const arch = readFileSync(join(srcRoot, "lib/obc/tleArchive.ts"), "utf8");
check("backfill is prune-only when disabled", arch.includes("cursorMs <= horizonMs || !isSpacetrackEnabled()"));

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log("all spacetrack kill-switch checks passed");
