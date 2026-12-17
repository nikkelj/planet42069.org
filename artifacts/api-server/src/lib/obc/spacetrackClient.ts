import { logger } from "../logger";
import { assertSpacetrackEnabled, isSpacetrackEnabled } from "./spacetrackGate";
import {
  SPACETRACK_BASE, LOGIN_PATH, coerceBudget, isAllowedPath, isStandDownStatus,
  type Decision, type SpacetrackBudget,
} from "./spacetrackPolicy";
import { withAdvisoryLock, getWorkerState, setWorkerState } from "./tleArchive";

/**
 * The ONLY module in this server that talks to space-track.org.
 *
 *  - kill switch: nothing runs unless SPACETRACK_ENABLED === "true"
 *  - Postgres advisory lock: one run at a time across all autoscale instances
 *  - shared budget row (obc_worker_state "spacetrack_budget"): the attempt is
 *    recorded BEFORE the first request, so a crash or failure still spends
 *    the slot; spacing/day rules are enforced from that row for every instance
 *  - one login per run, reused for that run's requests only
 *  - path allowlist: only the agreed bulk gp / satcat queries can be sent
 *  - 401/403 or a rejected login sets a stand-down that only a manual reset clears
 *  - no retries: a failed run waits for the next scheduled slot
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
}

export async function readSpacetrackBudget(): Promise<SpacetrackBudget> {
  return coerceBudget(await getWorkerState(STATE_BUDGET));
}

async function writeBudget(b: SpacetrackBudget): Promise<void> {
  await setWorkerState(STATE_BUDGET, b as unknown as Record<string, unknown>);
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
  let attempted = false;
  await withAdvisoryLock(LOCK_SPACETRACK_FETCH, `spacetrack-${kind}`, async () => {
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
      async get<T>(path: string): Promise<T> {
        if (!isAllowedPath(path)) throw new SpacetrackPathRefusedError(path);
        assertSpacetrackEnabled("space-track query");
        if (cookie == null) cookie = await login(); // one login per run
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
      const latest = await readSpacetrackBudget();
      await writeBudget({ ...latest, ...patch });
      logger.info({ kind, requests }, "spacetrack: run ok");
    } catch (err) {
      if (err instanceof SpacetrackStandDownError) {
        const latest = await readSpacetrackBudget();
        await writeBudget({ ...latest, standDown: { atMs: Date.now(), reason: err.message } });
        logger.error({ kind, err: String(err) }, "spacetrack: STAND-DOWN set; no further requests until manually cleared");
      } else {
        logger.warn({ kind, err: String(err) }, "spacetrack: run failed; no retry, waiting for the next slot");
      }
    }
  });
  return attempted;
}
