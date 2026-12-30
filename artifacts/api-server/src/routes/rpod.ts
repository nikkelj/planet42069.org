import { Router, type IRouter, type Request, type Response } from "express";
import { db, pool } from "@workspace/db";
import { rpodEvents, rpodEventMembers, obcTleHistory, obcSyncLog, rpodAlertQueue } from "@workspace/db/schema";
import { eq, desc, asc, inArray, sql, and, type SQL } from "drizzle-orm";
import { getSatcat } from "../lib/satcat";
import { getArchiveStatus } from "../lib/obc/tleArchive";
import { formatRpodScanStatus } from "../lib/rpod/scan";
import { getTle } from "../lib/tle";
import { isSpacetrackEnabled } from "../lib/obc/spacetrackGate";
import { readSpacetrackBudget } from "../lib/obc/spacetrackClient";
import type { SpacetrackBudget } from "../lib/obc/spacetrackPolicy";
import { approveQueuedAlert, rejectQueuedAlert } from "../lib/rpod/alert";
import { adminTokenMatches, presentedAdminToken } from "../lib/rpod/alertMode";
import { buildCommit } from "../lib/buildInfo";
import { logger } from "../lib/logger";
import { dbErrorFields } from "../lib/dbError";

const router: IRouter = Router();

interface MemberInfo {
  norad: number;
  name: string | null;
  owner: string | null;
  state: string | null;
  objectClass: string | null;
  opOrbit: string | null;
  ldate: string | null;
  minRangeKm: number | null;
  relVelKmS: number | null;
}

async function catalogLookup(): Promise<Map<number, { name: string; owner: string | null; state: string | null; objectClass: string | null; opOrbit: string | null; ldate: string | null }>> {
  const map = new Map<number, { name: string; owner: string | null; state: string | null; objectClass: string | null; opOrbit: string | null; ldate: string | null }>();
  try {
    const entries = await getSatcat();
    for (const e of entries) {
      if (e.satno != null) {
        map.set(e.satno, {
          name: e.name, owner: e.owner, state: e.state,
          objectClass: e.objectClass, opOrbit: e.opOrbit, ldate: e.ldate,
        });
      }
    }
  } catch {
    // catalog not ready — members degrade to NORAD-only rows
  }
  return map;
}

// ── list ────────────────────────────────────────────────────────────────────
router.get("/rpod/events", async (req, res): Promise<void> => {
  const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
  const limit = Math.min(1000, Math.max(1, parseInt(String(req.query.limit ?? "50"), 10) || 50));
  const status = req.query.status ? String(req.query.status) : undefined;
  const kind = req.query.kind ? String(req.query.kind) : undefined;
  const sortColFor = (field: string) =>
    field === "id" ? rpodEvents.id :
    field === "status" ? rpodEvents.status :
    field === "kind" ? rpodEvents.kind :
    field === "minRangeKm" ? rpodEvents.minRangeKm :
    field === "relVelKmS" ? rpodEvents.relVelKmS :
    field === "memberCount" ? rpodEvents.memberCount :
    field === "tca" ? rpodEvents.tca :
    field === "duration" ? sql`(${rpodEvents.lastSeenAt} - ${rpodEvents.firstDetectedAt})` :
    null;

  const sortCol = sortColFor(String(req.query.sort ?? "tca")) ?? rpodEvents.tca;
  const order = String(req.query.order ?? "desc") === "asc" ? asc : desc;
  const sortCol2 = req.query.sort2 ? sortColFor(String(req.query.sort2)) : null;
  const order2 = String(req.query.order2 ?? "desc") === "asc" ? asc : desc;

  const q = req.query.q ? String(req.query.q).trim() : "";

  const conditions: SQL[] = [];
  if (status === "active" || status === "stale" || status === "ended") conditions.push(eq(rpodEvents.status, status));
  if (kind === "conjunction" || kind === "coplanar" || kind === "docked" || kind === "station-keeping") {
    conditions.push(eq(rpodEvents.kind, kind));
  }
  if (String(req.query.reopened ?? "") === "true") conditions.push(sql`${rpodEvents.reopenCount} > 0`);

  if (q) {
    // Resolve the query to a set of NORAD numbers: direct numeric match plus
    // case-insensitive substring match against catalog names.
    const norads = new Set<number>();
    if (/^\d+$/.test(q)) norads.add(parseInt(q, 10));
    const needle = q.toLowerCase();
    if (needle.length >= 2 || norads.size === 0) {
      try {
        const entries = await getSatcat();
        for (const e of entries) {
          if (e.satno == null) continue;
          if (
            e.name.toLowerCase().includes(needle) ||
            (e.plName && e.plName.toLowerCase().includes(needle))
          ) {
            norads.add(e.satno);
            if (norads.size >= 20000) break;
          }
        }
      } catch {
        // catalog not ready — fall back to numeric-only matching
      }
    }
    if (norads.size === 0) {
      // no possible matches — force an empty result set
      conditions.push(sql`false`);
    } else {
      conditions.push(
        inArray(
          rpodEvents.id,
          db
            .select({ eventId: rpodEventMembers.eventId })
            .from(rpodEventMembers)
            .where(inArray(rpodEventMembers.norad, [...norads])),
        ),
      );
    }
  }
  const country = req.query.country ? String(req.query.country).trim() : "";
  if (country) {
    // Filter the (small) set of event-member NORADs by catalog country code,
    // rather than expanding the country to every catalog object — keeps the
    // IN list bounded by member count regardless of catalog size.
    const needle = country.toLowerCase();
    const memberNorads = await db
      .selectDistinct({ norad: rpodEventMembers.norad })
      .from(rpodEventMembers);
    const countryLookup = await catalogLookup();
    const norads = memberNorads
      .map((m) => m.norad)
      .filter((n) => (countryLookup.get(n)?.state ?? "").toLowerCase() === needle);
    if (norads.length === 0) {
      conditions.push(sql`false`);
    } else {
      conditions.push(
        inArray(
          rpodEvents.id,
          db
            .select({ eventId: rpodEventMembers.eventId })
            .from(rpodEventMembers)
            .where(inArray(rpodEventMembers.norad, norads)),
        ),
      );
    }
  }

  const where: SQL | undefined = conditions.length ? and(...conditions) : undefined;

  const [rows, [{ total }]] = await Promise.all([
    db.select().from(rpodEvents).where(where)
      .orderBy(...(sortCol2 ? [order(sortCol), order2(sortCol2)] : [order(sortCol)]), desc(rpodEvents.id))
      .limit(limit).offset((page - 1) * limit),
    db.select({ total: sql<number>`count(*)::int` }).from(rpodEvents).where(where),
  ]);

  const memberRows = rows.length
    ? await db.select().from(rpodEventMembers).where(inArray(rpodEventMembers.eventId, rows.map((r) => r.id)))
    : [];
  const lookup = await catalogLookup();

  const byEvent = new Map<number, MemberInfo[]>();
  for (const m of memberRows) {
    const meta = lookup.get(m.norad);
    const arr = byEvent.get(m.eventId) ?? [];
    arr.push({
      norad: m.norad,
      name: meta?.name ?? null,
      owner: meta?.owner ?? null,
      state: meta?.state ?? null,
      objectClass: meta?.objectClass ?? null,
      opOrbit: meta?.opOrbit ?? null,
      ldate: meta?.ldate ?? null,
      minRangeKm: m.minRangeKm,
      relVelKmS: m.relVelKmS,
    });
    byEvent.set(m.eventId, arr);
  }

  res.json({
    data: rows.map((r) => ({
      id: r.id,
      status: r.status,
      kind: r.kind,
      windowStart: r.windowStart.toISOString(),
      windowEnd: r.windowEnd.toISOString(),
      tca: r.tca.toISOString(),
      minRangeKm: r.minRangeKm,
      relVelKmS: r.relVelKmS,
      memberCount: r.memberCount,
      widenedScan: r.widenedScan,
      firstDetectedAt: r.firstDetectedAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
      endedAt: r.endedAt ? r.endedAt.toISOString() : null,
      reopenCount: r.reopenCount,
      lastReopenedAt: r.lastReopenedAt ? r.lastReopenedAt.toISOString() : null,
      updatedAt: r.updatedAt.toISOString(),
      members: (byEvent.get(r.id) ?? []).sort((a, b) => a.norad - b.norad),
    })),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
  });
});

// ── detail (with TLEs for the 3D plot) ─────────────────────────────────────
router.get("/rpod/events/:id", async (req, res): Promise<void> => {
  const id = parseInt(String(req.params.id), 10);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid event id" }); return; }
  const [row] = await db.select().from(rpodEvents).where(eq(rpodEvents.id, id)).limit(1);
  if (!row) { res.status(404).json({ error: "event not found" }); return; }

  const memberRows = await db.select().from(rpodEventMembers).where(eq(rpodEventMembers.eventId, id));
  const lookup = await catalogLookup();

  // Latest archived elset per member for orbit plotting (fall back to the
  // live per-object TLE cache when the archive has none).
  const members = await Promise.all(memberRows.map(async (m) => {
    const meta = lookup.get(m.norad);
    const [archived] = await db
      .select()
      .from(obcTleHistory)
      .where(eq(obcTleHistory.norad, m.norad))
      .orderBy(desc(obcTleHistory.epoch))
      .limit(1);

    let tle = null;
    if (archived) {
      tle = {
        line1: archived.line1, line2: archived.line2,
        epoch: archived.epoch.toISOString(),
        incDeg: archived.incDeg, raanDeg: archived.raanDeg, eccentricity: archived.eccentricity,
        argPerigeeDeg: archived.argPerigeeDeg, meanAnomalyDeg: archived.meanAnomalyDeg,
        meanMotionRevPerDay: archived.meanMotionRevPerDay,
      };
    } else {
      const live = await getTle(m.norad).catch(() => null);
      if (live) {
        tle = {
          line1: live.line1, line2: live.line2, epoch: live.epoch,
          incDeg: live.incDeg, raanDeg: live.raanDeg, eccentricity: live.eccentricity,
          argPerigeeDeg: live.argPerigeeDeg, meanAnomalyDeg: live.meanAnomalyDeg,
          meanMotionRevPerDay: live.meanMotionRevPerDay,
        };
      }
    }
    return {
      norad: m.norad,
      name: meta?.name ?? null,
      owner: meta?.owner ?? null,
      state: meta?.state ?? null,
      objectClass: meta?.objectClass ?? null,
      opOrbit: meta?.opOrbit ?? null,
      ldate: meta?.ldate ?? null,
      minRangeKm: m.minRangeKm,
      relVelKmS: m.relVelKmS,
      tle,
    };
  }));

  // Per-spell shadowing intervals: stored closed spells + the current spell.
  // Legacy reopened rows (reopened before spell recording existed) get a
  // synthesized first spell bounded by the most recent reopen timestamp.
  type Spell = { start: string; lastSeenAt: string | null; endedAt: string | null };
  const closed: Spell[] = (row.closedSpells ?? []).map((s) => ({
    start: s.start, lastSeenAt: s.lastSeenAt ?? null, endedAt: s.endedAt ?? null,
  }));
  if (row.reopenCount > closed.length && row.lastReopenedAt) {
    closed.unshift({
      start: row.firstDetectedAt.toISOString(),
      lastSeenAt: null,
      endedAt: row.lastReopenedAt.toISOString(),
    });
  }
  const currentStart = closed.length > 0 && row.lastReopenedAt ? row.lastReopenedAt : row.firstDetectedAt;
  const spells: Spell[] = [
    ...closed,
    {
      start: currentStart.toISOString(),
      lastSeenAt: row.lastSeenAt.toISOString(),
      endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    },
  ];

  res.json({
    id: row.id,
    status: row.status,
    kind: row.kind,
    windowStart: row.windowStart.toISOString(),
    windowEnd: row.windowEnd.toISOString(),
    tca: row.tca.toISOString(),
    minRangeKm: row.minRangeKm,
    relVelKmS: row.relVelKmS,
    memberCount: row.memberCount,
    widenedScan: row.widenedScan,
    firstDetectedAt: row.firstDetectedAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    reopenCount: row.reopenCount,
    lastReopenedAt: row.lastReopenedAt ? row.lastReopenedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
    spells,
    members: members.sort((a, b) => a.norad - b.norad),
  });
});

// ── participant countries (filter dropdown options) ────────────────────────
router.get("/rpod/countries", async (_req, res): Promise<void> => {
  const memberNorads = await db
    .selectDistinct({ norad: rpodEventMembers.norad })
    .from(rpodEventMembers);
  const lookup = await catalogLookup();
  const countries = [...new Set(
    memberNorads
      .map((m) => lookup.get(m.norad)?.state)
      .filter((s): s is string => s != null && s !== ""),
  )].sort();
  res.json({ countries });
});

const QUEUE_STATUSES = new Set(["pending", "approved", "rejected", "posted"]);

function queueJson(row: typeof rpodAlertQueue.$inferSelect) {
  return {
    id: row.id,
    eventId: row.eventId,
    objects: row.objects,
    text: row.text,
    score: row.score,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    postedAt: row.postedAt ? row.postedAt.toISOString() : null,
    tweetId: row.tweetId,
  };
}

/** True when the response has already been sent (401/503). */
function requireRpodAdmin(req: Request, res: Response): boolean {
  if (!process.env.RPOD_ADMIN_TOKEN) {
    res.status(503).json({ error: "RPOD_ADMIN_TOKEN is not configured" });
    return false;
  }
  const presented = presentedAdminToken(
    req.header("authorization"),
    req.header("x-rpod-admin-token"),
  );
  if (!adminTokenMatches(presented)) {
    res.status(401).json({ error: "unauthorized" });
    return false;
  }
  return true;
}

// ── alert queue (review mode; read-only) ───────────────────────────────────
router.get("/rpod/alert-queue", async (req, res): Promise<void> => {
  try {
    const statusRaw = req.query.status ? String(req.query.status) : "";
    const status = QUEUE_STATUSES.has(statusRaw) ? statusRaw : undefined;
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? "50"), 10) || 50));
    const where = status ? eq(rpodAlertQueue.status, status) : undefined;
    const [rows, [{ total }]] = await Promise.all([
      db.select().from(rpodAlertQueue).where(where).orderBy(desc(rpodAlertQueue.createdAt), desc(rpodAlertQueue.id)).limit(limit),
      db.select({ total: sql<number>`count(*)::int` }).from(rpodAlertQueue).where(where),
    ]);
    res.json({ data: rows.map(queueJson), total });
  } catch (err) {
    logger.error({ err, ...dbErrorFields(err) }, "GET /api/rpod/alert-queue failed");
    res.status(500).json({ error: "internal_server_error" });
  }
});

router.post("/rpod/alert-queue/:id/approve", async (req, res): Promise<void> => {
  if (!requireRpodAdmin(req, res)) return;
  const id = parseInt(String(req.params.id), 10);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid queue id" }); return; }
  try {
    const result = await approveQueuedAlert(id);
    if (result.status === "missing") { res.status(404).json({ error: result.error }); return; }
    if (!result.ok && result.status === "posted") { res.status(409).json({ error: result.error }); return; }
    if (!result.ok && result.status === "rejected") { res.status(409).json({ error: result.error }); return; }
    if (!result.ok) { res.status(502).json({ error: result.error, status: result.status }); return; }
    res.json({ id, status: "posted", tweetId: result.tweetId });
  } catch (err) {
    logger.error({ err, ...dbErrorFields(err), id }, "POST /api/rpod/alert-queue/:id/approve failed");
    res.status(500).json({ error: "internal_server_error" });
  }
});

router.post("/rpod/alert-queue/:id/reject", async (req, res): Promise<void> => {
  if (!requireRpodAdmin(req, res)) return;
  const id = parseInt(String(req.params.id), 10);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid queue id" }); return; }
  try {
    const result = await rejectQueuedAlert(id);
    if (result.status === "missing") { res.status(404).json({ error: result.error }); return; }
    if (!result.ok) { res.status(409).json({ error: result.error }); return; }
    res.json({ id, status: "rejected" });
  } catch (err) {
    logger.error({ err, ...dbErrorFields(err), id }, "POST /api/rpod/alert-queue/:id/reject failed");
    res.status(500).json({ error: "internal_server_error" });
  }
});

// ── archive status ─────────────────────────────────────────────────────────
/** Status must stay off the scan and off the 5-attempt handshake retry. */
const RPOD_STATUS_DEADLINE_MS = 5_000;
const RPOD_STATUS_CACHE_MS = 5_000;
/** Do not keep serving a failed refresh for an hour without saying so. */
const RPOD_STATUS_STALE_MS = 60_000;

interface RpodStatusPayload {
  archive: Awaited<ReturnType<typeof getArchiveStatus>>;
  activeEvents: number;
  buildCommit: string;
  spacetrackEnabled: boolean;
  satcatLastAttemptMs: number | null;
  satcatLastSuccessMs: number | null;
  satcatLastRequestMs: number | null;
  satcatLastFile: number | null;
  standDown: SpacetrackBudget["standDown"];
  lastScanAt: string | null;
  lastScanStatus: string | null;
  lastScanEvents: number | null;
  lastScanError: string | null;
  generatedAt: string;
  statusAgeMs: number;
  statusStale: boolean;
  db: {
    poolTotal: number;
    poolIdle: number;
    poolWaiting: number;
    poolCheckedOut: number;
  };
}

let rpodStatusCache: { at: number; value: RpodStatusPayload } | null = null;
let rpodStatusInflight: Promise<RpodStatusPayload> | null = null;

function budgetFields(b: SpacetrackBudget | null): Pick<RpodStatusPayload, "satcatLastAttemptMs" | "satcatLastSuccessMs" | "satcatLastRequestMs" | "satcatLastFile" | "standDown"> {
  return {
    satcatLastAttemptMs: b?.satcatLastAttemptMs ?? null,
    satcatLastSuccessMs: b?.satcatLastSuccessMs ?? null,
    satcatLastRequestMs: b?.satcatLastRequestMs ?? null,
    satcatLastFile: b?.satcatLastFile ?? null,
    standDown: b?.standDown ?? null,
  };
}

function poolHealth(): RpodStatusPayload["db"] {
  return {
    poolTotal: pool.totalCount,
    poolIdle: pool.idleCount,
    poolWaiting: pool.waitingCount,
    poolCheckedOut: pool.totalCount - pool.idleCount,
  };
}

function withStatusMeta(payload: RpodStatusPayload, cachedAt: number, stale: boolean): RpodStatusPayload {
  return {
    ...payload,
    generatedAt: new Date(cachedAt).toISOString(),
    statusAgeMs: Math.max(0, Date.now() - cachedAt),
    statusStale: stale,
    db: poolHealth(),
  };
}

async function loadRpodStatus(): Promise<RpodStatusPayload> {
  const [archive, lastScanRows, activeRows, budget] = await Promise.all([
    getArchiveStatus(),
    db.select({ finishedAt: obcSyncLog.finishedAt, status: obcSyncLog.status, rowCount: obcSyncLog.rowCount, error: obcSyncLog.error })
      .from(obcSyncLog)
      .where(eq(obcSyncLog.source, "rpod-scan"))
      .orderBy(desc(obcSyncLog.finishedAt))
      .limit(1),
    db
      .select({ active: sql<number>`count(*)::int` })
      .from(rpodEvents)
      .where(eq(rpodEvents.status, "active")),
    readSpacetrackBudget().catch((err: unknown) => {
      logger.warn({ err, ...dbErrorFields(err) }, "GET /api/rpod/status: spacetrack budget unavailable");
      return null;
    }),
  ]);
  return {
    archive,
    activeEvents: activeRows[0]?.active ?? 0,
    buildCommit: buildCommit(),
    spacetrackEnabled: isSpacetrackEnabled(),
    ...budgetFields(budget),
    ...formatRpodScanStatus(lastScanRows[0]),
    generatedAt: new Date().toISOString(),
    statusAgeMs: 0,
    statusStale: false,
    db: poolHealth(),
  };
}

function withStatusDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`rpod status exceeded ${ms}ms`)), ms);
    timer.unref?.();
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

router.get("/rpod/status", async (_req, res): Promise<void> => {
  if (rpodStatusCache && Date.now() - rpodStatusCache.at < RPOD_STATUS_CACHE_MS) {
    res.json(withStatusMeta(rpodStatusCache.value, rpodStatusCache.at, false));
    return;
  }
  if (!rpodStatusInflight) {
    rpodStatusInflight = loadRpodStatus()
      .then((value) => {
        rpodStatusCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        rpodStatusInflight = null;
      });
  }
  try {
    const payload = await withStatusDeadline(rpodStatusInflight, RPOD_STATUS_DEADLINE_MS);
    const cachedAt = rpodStatusCache?.at ?? Date.now();
    res.json(withStatusMeta(payload, cachedAt, false));
  } catch (err) {
    logger.warn({ err, ...dbErrorFields(err) }, "GET /api/rpod/status failed or timed out");
    if (rpodStatusCache) {
      const age = Date.now() - rpodStatusCache.at;
      res.json(withStatusMeta(rpodStatusCache.value, rpodStatusCache.at, age >= RPOD_STATUS_STALE_MS));
      return;
    }
    res.status(503).json({ error: "status_unavailable" });
  }
});

export default router;
