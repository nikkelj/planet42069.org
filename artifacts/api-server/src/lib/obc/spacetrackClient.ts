import { runOnSharedPool, runWithDbClient } from "@workspace/db";
import { logger } from "../logger";
import { assertSpacetrackEnabled, isSpacetrackEnabled } from "./spacetrackGate";
import {
  SPACETRACK_BASE, LOGIN_PATH, coerceBudget, isAllowedPath, isStandDownStatus,
  type Decision, type SpacetrackBudget,
} from "./spacetrackPolicy";
import { withAdvisoryLock, getWorkerState, setWorkerState, formatDbError, logSpacetrackSyncError } from "./tleArchive";
import { patchSpacetrackStandDown } from "./spacetrack";

/**
 * The ONLY module in this server that talks to space-track.org.
 *
 *  - kill switch: nothing runs unless SPACETRACK_ENABLED === "true"
 *  - Postgres advisory lock: one run at a time across all autoscale instances
 *  - shared budget row (obc_worker_state "spacetrack_budget"): the attempt is
 *    recorded BEFORE the first request, so a crash or failure still spends
 *    the slot unless no Space-Track request was sent; spacing/day rules are
 *    enforced from that row for every instance
 *  - one login per run, reused for that run's requests only
 *  - path allowlist: only the agreed bulk gp / satcat queries can be sent
 *  - 401/403 or a rejected login sets a stand-down that only a manual reset clears
 *  - no retries inside a run: a satcat failure before the request may retry
 *    later the same UTC day; a sent satcat query waits until tomorrow
 */

export const LOCK_SPACETRACK_FETCH = 421074;
const STATE_BUDGET = "spacetrack_budget";
const FETCH_TIMEOUT_MS = 300_000;

export class SpacetrackStandDownError extends Error {
  constructor(msg: string) { super(msg); this.name = "SpacetrackStandDownError"; }
}
export class SpacetrackPathRefusedError extends Error {
  constructor(path: string) { super(`space-track path not on the allowlist: ${path}`); this.name = "SpacetrackPathRefusedError"; }
}

export interface SpacetrackSession {
  get<T>(path: string): Promise<T>;
  /** satcatLastRequestMs written immediately before the SATCAT GET. */
  satcatRequestMs?: number | null;
}

export async function readSpacetrackBudget(): Promise<SpacetrackBudget> {
  return coerceBudget(await getWorkerState(STATE_BUDGET));
}

async function writeBudget(b: SpacetrackBudget): Promise<void> {
  await setWorkerState(STATE_BUDGET, b as unknown as Record<string, unknown>);
}

export async function writeSpacetrackBudget(b: SpacetrackBudget): Promise<void> {
  await writeBudget(b);
}

async function login(): Promise<string> {
  assertSpacetrackEnabled("space-track login");
  const user = process.env["SPACETRACK_USERNAME"];
  const pass = process.env["SPACETRACK_PASSWORD"];
  if (!user || !pass) throw new Error("SPACETRACK_USERNAME / SPACETRACK_PASSWORD not set");
  const res = await fetch(`${SPACETRACK_BASE}${LOGIN_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ identity: user, password: pass }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  if (isStandDownStatus(res.status)) throw new SpacetrackStandDownError(`login refused: HTTP ${res.status}`);
  if (!res.ok) throw new Error(`space-track login failed: HTTP ${res.status}`);
  const body = await res.text();
  if (/"Login"\s*:\s*"Failed"/i.test(body)) throw new SpacetrackStandDownError("login rejected by space-track");
  const raw = res.headers.get("set-cookie");
  if (!raw) throw new Error("space-track login: no session cookie returned");
  return raw.split(";")[0];
}

/**
 * Run one scheduled Space-Track job. Returns true when a run was attempted
 * (budget spent), false when skipped (disabled, lock held, or budget refused).
 * The job returns the budget fields to commit after its data is stored.
 */
export async function runSpacetrackJob(
  kind: "gp" | "satcat",
  decide: (b: SpacetrackBudget, nowMs: number) => Decision,
  job: (session: SpacetrackSession, budget: SpacetrackBudget) => Promise<Partial<SpacetrackBudget>>,
): Promise<boolean> {
  if (!isSpacetrackEnabled()) {
    logger.info({ kind }, "spacetrack: disabled (SPACETRACK_ENABLED != \"true\"), skipping");
    return false;
  }
  const started = new Date();
  let attempted = false;
  let satcatJobOk = false;
  try {
    // Refused ticks must not checkout the shared Space-Track lock. The
    // 10-minute satcat check runs all day; taking the lock each time added
    // handshake load on a database that was already missing 10s connects.
    const preview = await readSpacetrackBudget();
    const previewDecision = decide(preview, Date.now());
    if (!previewDecision.ok) {
      logger.info({ kind, reason: previewDecision.reason }, "spacetrack: run refused by budget");
      return false;
    }
    await withAdvisoryLock(LOCK_SPACETRACK_FETCH, `spacetrack-${kind}`, async (client) => {
      // Reuse the lock session for budget / store queries so this job does
      // not hold the lock client idle while dialing a second handshake.
      await runWithDbClient(client, async () => {
        const nowMs = Date.now();
        const budget = await readSpacetrackBudget();
        const d = decide(budget, nowMs);
        if (!d.ok) {
          logger.info({ kind, reason: d.reason }, "spacetrack: run refused by budget");
          return;
        }
        await writeBudget(kind === "gp" ? { ...budget, gpLastAttemptMs: nowMs } : { ...budget, satcatLastAttemptMs: nowMs });
        attempted = true;

        let cookie: string | null = null;
        let requests = 0;
        const session: SpacetrackSession = {
          satcatRequestMs: null,
          async get<T>(path: string): Promise<T> {
            if (!isAllowedPath(path)) throw new SpacetrackPathRefusedError(path);
            assertSpacetrackEnabled("space-track query");
            if (cookie == null) cookie = await login(); // one login per run
            if (kind === "satcat") {
              // Persist before the GET so a crash after send still spends the day.
              const latest = await readSpacetrackBudget();
              const requestMs = Date.now();
              await writeBudget({ ...latest, satcatLastRequestMs: requestMs });
              session.satcatRequestMs = requestMs;
            }
            requests++;
            logger.info({ kind, path, requests }, "spacetrack: request");
            const res = await fetch(`${SPACETRACK_BASE}${path}`, {
              headers: { Cookie: cookie },
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
            if (isStandDownStatus(res.status)) throw new SpacetrackStandDownError(`HTTP ${res.status} on ${path}`);
            if (!res.ok) throw new Error(`space-track ${kind} fetch failed: HTTP ${res.status}`);
            return (await res.json()) as T;
          },
        };

        try {
          const patch = await job(session, budget);
          if (kind === "satcat") {
            // SATCAT success/FILE are patched atomically on the shared pool.
            satcatJobOk = true;
          } else {
            const latest = await readSpacetrackBudget();
            await writeBudget({ ...latest, ...patch });
          }
          logger.info({ kind, requests }, "spacetrack: run ok");
        } catch (err) {
          if (kind === "satcat") {
            await logSpacetrackSyncError(started, formatDbError(err));
          }
          if (err instanceof SpacetrackStandDownError) {
            await patchSpacetrackStandDown(Date.now(), err.message);
            logger.error({ kind, err: String(err) }, "spacetrack: STAND-DOWN set; no further requests until manually cleared");
          } else {
            logger.warn({ kind, err: String(err) }, "spacetrack: run failed; no in-run retry");
          }
        }
      });
    });
  } catch (err) {
    // A dead lock socket after a successful SATCAT store must not undo it.
    if (kind === "satcat" && satcatJobOk) {
      logger.warn({ err: formatDbError(err) }, "spacetrack: satcat stored; lock release failed");
      return attempted;
    }
    // Lock checkout / handshake failures never enter the job try/catch.
    if (kind === "satcat") {
      await logSpacetrackSyncError(started, formatDbError(err));
    }
    throw err;
  }
  return attempted;
}
