/**
 * Space-Track kill switch (2026-12-16 suspension). Nothing may contact
 * space-track.org unless SPACETRACK_ENABLED is exactly "true", and only the
 * single client module may build a space-track request at all.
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
check("catalogNeedsSync can ignore space-track staleness", catalogNeedsSync(f, NOW, undefined, false) === false);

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
const files = walk(srcRoot);
const rel = (p: string) => p.slice(srcRoot.length);
const fetchers = files.filter((p) => /ajaxauth|basicspacedata|SPACETRACK_BASE\}/.test(readFileSync(p, "utf8").replace(/^\s*(\*|\/\/).*$/gm, "")));
const allowed = new Set(["/lib/obc/spacetrackClient.ts", "/lib/obc/spacetrackPolicy.ts"]);
check("only spacetrackClient/spacetrackPolicy mention space-track endpoints",
  fetchers.every((p) => allowed.has(rel(p))), fetchers.map(rel).join(", "));
const client = readFileSync(join(srcRoot, "lib/obc/spacetrackClient.ts"), "utf8");
check("client checks the kill switch before the lock", /if \(!isSpacetrackEnabled\(\)\) \{[\s\S]{0,200}return false;/.test(client));
check("client asserts the gate in login and in every query", (client.match(/assertSpacetrackEnabled\(/g) ?? []).length >= 2);
const urlFiles = files.filter((p) => /https:\/\/www\.space-track\.org/.test(readFileSync(p, "utf8")));
check("the space-track base URL lives only in spacetrackPolicy.ts",
  urlFiles.length === 1 && rel(urlFiles[0]!) === "/lib/obc/spacetrackPolicy.ts", urlFiles.map(rel).join(", "));

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log("all spacetrack kill-switch checks passed");
