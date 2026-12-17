import {
  pgTable,
  text,
  integer,
  real,
  boolean,
  timestamp,
  serial,
  uniqueIndex,
  index,
  jsonb,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * OBC catalogue — the Bureau's merged satellite catalog.
 * One row per known object, merged from GCAT (physical data, ownership)
 * and space-track.org (recency, decay). Keyed by a stable text key:
 * GCAT JCAT id when known (e.g. "S00001"), otherwise "ST<norad>" for
 * objects space-track knows but GCAT has not cataloged yet.
 */
export const obcObjects = pgTable(
  "obc_objects",
  {
    key: text("key").primaryKey(),
    jcat: text("jcat"),
    norad: integer("norad"), // NORAD catalog number; int is Alpha-5-safe (>= 100000 fine)
    intlDes: text("intl_des"), // international designator e.g. "2026-160A"
    name: text("name").notNull(),
    plName: text("pl_name"),
    ldate: text("ldate"), // ISO "YYYY-MM-DD"
    lv: text("lv"),
    lvFamily: text("lv_family"),
    site: text("site"),
    owner: text("owner"),
    state: text("state"),
    objectClass: text("object_class"), // P/R/D/C...
    objType: text("obj_type"),
    opOrbit: text("op_orbit"),
    satState: text("sat_state"), // GCAT status: O/OX/D/R...
    massKg: real("mass_kg"),
    massEstimated: boolean("mass_estimated").notNull().default(false),
    massEstMethod: text("mass_est_method"), // e.g. "name-family:STARLINK", "type-median:R"
    apogeeKm: real("apogee_km"),
    perigeeKm: real("perigee_km"),
    incDeg: real("inc_deg"),
    decayDate: text("decay_date"),
    inGcat: boolean("in_gcat").notNull().default(false),
    inSpacetrack: boolean("in_spacetrack").notNull().default(false),
    // ── Gunter's Space Page annotations (gap-fill only; never overrides
    //    GCAT/space-track identity or physics fields). Matched by COSPAR id
    //    (intl_des). Enough is stored to reproduce Gunter's own citation
    //    format: Krebs, Gunter D. "<title>". Gunter's Space Page. Retrieved
    //    <date>, from <url>.
    gunterType: text("gunter_type"),          // "Type / Application", e.g. "Communication"
    gunterNation: text("gunter_nation"),      // "Nation" fact, e.g. "USA"
    gunterOperator: text("gunter_operator"),  // "Operator" fact, e.g. "SpaceX"
    gunterContractors: text("gunter_contractors"), // "Contractors" fact (comma-joined)
    gunterUrl: text("gunter_url"),            // full dossier URL on space.skyrocket.de
    gunterTitle: text("gunter_title"),        // dossier page title, for citations
    gunterRetrievedAt: timestamp("gunter_retrieved_at"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("obc_objects_norad_idx").on(t.norad),
    index("obc_objects_class_idx").on(t.objectClass),
  ],
);

/** GCAT launch table mirror — needed for cadence analytics without live fetches. */
export const obcLaunches = pgTable("obc_launches", {
  launchTag: text("launch_tag").primaryKey(),
  lv: text("lv"),
  lvFamily: text("lv_family"),
  site: text("site"),
  ldate: text("ldate"),
  orbital: boolean("orbital").notNull().default(false),
});

/** One row per source per sync attempt. */
export const obcSyncLog = pgTable(
  "obc_sync_log",
  {
    id: serial("id").primaryKey(),
    source: text("source").notNull(), // "gcat" | "spacetrack" | "merge"
    status: text("status").notNull(), // "success" | "error"
    rowCount: integer("row_count"),
    error: text("error"),
    startedAt: timestamp("started_at").notNull(),
    finishedAt: timestamp("finished_at").notNull().defaultNow(),
  },
  (t) => [index("obc_sync_log_source_idx").on(t.source, t.finishedAt)],
);

/**
 * Gunter's Space Page crawl state — one row per page we know about.
 * kind "chron" rows are yearly chronology indexes (discovery only);
 * kind "dossier" rows are doc_sdat satellite pages carrying the facts
 * table and per-satellite COSPAR list used for fusion.
 */
export const obcGunterPages = pgTable(
  "obc_gunter_pages",
  {
    url: text("url").primaryKey(),
    kind: text("kind").notNull(),              // "chron" | "dossier"
    status: text("status").notNull().default("pending"), // "pending" | "ok" | "error"
    title: text("title"),
    gunterType: text("gunter_type"),           // "Type / Application"
    nation: text("nation"),
    operator: text("operator"),
    contractors: text("contractors"),
    cosparIds: jsonb("cospar_ids").$type<string[]>(), // COSPAR ids listed on the page
    // Launch tags (e.g. "2020-086") seen next to this dossier's links on the
    // chronology pages — a pre-fetch join hint to obc_objects used to
    // prioritize the pending crawl queue toward heavy/active satellites.
    launchTags: jsonb("launch_tags").$type<string[]>(),
    // Crawl-queue priority for pending dossiers: max over hinted objects of
    // massKg plus a large bonus for operational satState (O/OX). Recomputed
    // each run; 0 = no hint / no match.
    priority: real("priority").notNull().default(0),
    error: text("error"),
    discoveredAt: timestamp("discovered_at").notNull().defaultNow(),
    retrievedAt: timestamp("retrieved_at"),
  },
  (t) => [index("obc_gunter_pages_status_idx").on(t.kind, t.status)],
);

/**
 * TLE history archive — sampled element sets from space-track (gp for the
 * recent feed, gp_history for the backward-walking backfill). Sampling keeps
 * a bounded number of elsets per object per day, so epoch-range queries stay
 * fast over years of history. Both raw TLE lines and parsed mean elements
 * are stored so screening never needs to re-parse.
 */
export const obcTleHistory = pgTable(
  "obc_tle_history",
  {
    id: serial("id").primaryKey(),
    norad: integer("norad").notNull(),
    epoch: timestamp("epoch").notNull(),
    line1: text("line1").notNull(),
    line2: text("line2").notNull(),
    incDeg: real("inc_deg").notNull(),
    raanDeg: real("raan_deg").notNull(),
    eccentricity: real("eccentricity").notNull(),
    argPerigeeDeg: real("arg_perigee_deg").notNull(),
    meanAnomalyDeg: real("mean_anomaly_deg").notNull(),
    meanMotionRevPerDay: real("mean_motion_rev_per_day").notNull(),
    bstar: real("bstar"),
    source: text("source").notNull(), // "recent" | "backfill"
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("obc_tle_history_norad_epoch_uq").on(t.norad, t.epoch),
    index("obc_tle_history_epoch_idx").on(t.epoch),
    index("obc_tle_history_norad_idx").on(t.norad, t.epoch),
  ],
);

/**
 * Newest archived elset per NORAD. One row, not a scan of obc_tle_history.
 *
 * The RPOD scan wants the latest elset inside a 3-day window. Doing that
 * with LIMIT 1 per catalogued object is an index seek plus a heap fetch of
 * the TLE text, ~30k times, against a ~19M-row heap. On a small hosted
 * Postgres that read (and the coarse-thin window next to it) saturates the
 * server until new handshakes die at the 10s connection timeout. The scan
 * reads this table and must not fall back to that per-norad probe when the
 * backfill is only partly done.
 *
 * Ingest and the one-time backfill keep this table pointed at the absolute
 * newest epoch. The scan still applies the epoch window. Objects whose
 * newest epoch is past the window fall back to one history seek on
 * (norad, epoch), not a scan of obc_tle_history_epoch_idx.
 *
 * (epoch, norad) serves that future-dated list as an index-only range.
 * A single-column epoch index cannot return norad without fetching the
 * TLE text, and the 3-day window matches most rows, so the wide read is a
 * sequential scan of this table. The index is created with the empty table
 * by `drizzle-kit push` (scripts/post-merge.sh) and by ensureLatestElsetTable.
 * Push runs inside a transaction, which cannot run CREATE INDEX CONCURRENTLY;
 * an index build on this small table does not lock obc_tle_history.
 * Hand-run SQL: lib/db/sql/obc_latest_elset.sql.
 */
export const obcLatestElset = pgTable(
  "obc_latest_elset",
  {
    norad: integer("norad").primaryKey(),
    epoch: timestamp("epoch").notNull(),
    line1: text("line1").notNull(),
    line2: text("line2").notNull(),
    incDeg: real("inc_deg").notNull(),
    raanDeg: real("raan_deg").notNull(),
    eccentricity: real("eccentricity").notNull(),
    argPerigeeDeg: real("arg_perigee_deg").notNull(),
    meanAnomalyDeg: real("mean_anomaly_deg").notNull(),
    meanMotionRevPerDay: real("mean_motion_rev_per_day").notNull(),
  },
  (t) => [index("obc_latest_elset_epoch_norad_idx").on(t.epoch, t.norad)],
);

/** Small key/value state store for background workers (cursors, watermarks). */
/**
 * Latest SpaceX public ephemeris pointer per satellite.
 * The manifest is indexed here; the file body is fetched only when
 * someone asks for visibilities, and only the newest file for that sat.
 */
export const obcStarlinkEphem = pgTable("obc_starlink_ephem", {
  name: text("name").primaryKey(),
  filename: text("filename").notNull(),
  seq: integer("seq").notNull(),
  recency: integer("recency").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/**
 * Locally stored space-track SATCAT (one row per NORAD id). Filled only by the
 * daily 17:42 UTC incremental job; the catalog merge reads it from here.
 */
export const obcSpacetrackSatcat = pgTable("obc_spacetrack_satcat", {
  norad: integer("norad").primaryKey(),
  file: integer("file"),
  row: jsonb("row").$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const obcWorkerState = pgTable("obc_worker_state", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/**
 * RPOD (rendezvous & proximity operations) events flagged by the screener.
 * An event is a CLUSTER of close-approach pairs, so it can involve more than
 * two spacecraft (members live in rpod_event_members).
 */
export const rpodEvents = pgTable(
  "rpod_events",
  {
    id: serial("id").primaryKey(),
    status: text("status").notNull().default("active"), // "active" | "stale" | "ended"
    /**
     * "conjunction": a discrete predicted close approach (bubble closes).
     * "coplanar": long-duration co-aligned shadowing — same plane and shell,
     * slowly drifting in phase; these encounters last weeks or months.
     * "station-keeping": red-versus-blue pair holding a steady along-track
     * offset beyond the conjunction and coplanar range gates.
     */
    kind: text("kind").notNull().default("conjunction"),
    windowStart: timestamp("window_start").notNull(),
    windowEnd: timestamp("window_end").notNull(),
    tca: timestamp("tca").notNull(), // time of (predicted) closest approach
    minRangeKm: real("min_range_km").notNull(),
    relVelKmS: real("rel_vel_km_s").notNull(),
    memberCount: integer("member_count").notNull().default(2),
    widenedScan: boolean("widened_scan").notNull().default(false),
    screeningMeta: jsonb("screening_meta").$type<Record<string, unknown>>(),
    firstDetectedAt: timestamp("first_detected_at").notNull().defaultNow(),
    /** Last scan that re-detected this event (drives coplanar retirement). */
    lastSeenAt: timestamp("last_seen_at").notNull().defaultNow(),
    /** When the event transitioned to "ended" (pair drifted apart). */
    endedAt: timestamp("ended_at"),
    /** Times this case was reopened after ending (same pair closed ranks again). */
    reopenCount: integer("reopen_count").notNull().default(0),
    /** Most recent reopen (null if the case has never been reopened). */
    lastReopenedAt: timestamp("last_reopened_at"),
    /**
     * Completed shadowing spells, recorded at reopen time: each entry is the
     * interval the pair was on file before drifting apart and closing ranks
     * again. The CURRENT spell is implicit (lastReopenedAt ?? firstDetectedAt
     * → lastSeenAt/endedAt). ISO-8601 strings.
     */
    closedSpells: jsonb("closed_spells")
      .$type<{ start: string; lastSeenAt: string; endedAt: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** How many scans have re-detected this case. Persistence alerts need ≥2. */
    scanCount: integer("scan_count").notNull().default(1),
    /** Min range on the first detection. Escalation compares against this and maxRangeKm. */
    firstMinRangeKm: real("first_min_range_km"),
    /** Largest min-range this case has shown. Escalation uses max(first, max), not the previous scan. */
    maxRangeKm: real("max_range_km"),
    /** Latest elset epoch (ms) per NORAD, so the next scan can require a newer elset. */
    lastElsetEpochs: jsonb("last_elset_epochs").$type<Record<string, number>>(),
    /** Near-identical elsets on two objects — a suspected catalog cross-tag, not a rendezvous. */
    suspectedCrossTag: boolean("suspected_cross_tag").notNull().default(false),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("rpod_events_tca_idx").on(t.tca), index("rpod_events_status_idx").on(t.status, t.tca)],
);

export const rpodEventMembers = pgTable(
  "rpod_event_members",
  {
    id: serial("id").primaryKey(),
    eventId: integer("event_id").notNull().references(() => rpodEvents.id, { onDelete: "cascade" }),
    norad: integer("norad").notNull(),
    /** Min pairwise range (km) this member reached vs any other member. */
    minRangeKm: real("min_range_km"),
    relVelKmS: real("rel_vel_km_s"),
  },
  (t) => [
    uniqueIndex("rpod_event_members_uq").on(t.eventId, t.norad),
    index("rpod_event_members_norad_idx").on(t.norad),
  ],
);

/**
 * Blue-on-blue pairs that should be allowed to alert while an exercise is
 * running. Set `norad` alone to flag one object against anyone, or both
 * `norad` and `noradB` to flag a specific pair. `expiresAt` null means open.
 */
export const rpodExerciseFlags = pgTable(
  "rpod_exercise_flags",
  {
    id: serial("id").primaryKey(),
    norad: integer("norad"),
    noradB: integer("norad_b"),
    note: text("note"),
    source: text("source"),
    expiresAt: timestamp("expires_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("rpod_exercise_flags_norad_idx").on(t.norad)],
);

export type RpodExerciseFlagRow = typeof rpodExerciseFlags.$inferSelect;

/**
 * Would-be RPOD X citations waiting on a human (or already posted).
 * The scan writes one row per milestone (new case or escalation) instead of
 * posting. Status moves pending → approved → posted, or pending → rejected.
 * `ledgerKey` is +eventId for the opening citation and -eventId for the
 * one escalation follow-up, so a milestone is queued at most once.
 */
export const rpodAlertQueue = pgTable(
  "rpod_alert_queue",
  {
    id: serial("id").primaryKey(),
    eventId: integer("event_id").notNull(),
    /** NORAD catalog numbers cited, ascending. */
    objects: jsonb("objects").$type<number[]>().notNull(),
    text: text("text").notNull(),
    score: real("score").notNull().default(0),
    /** "pending" | "approved" | "rejected" | "posted" */
    status: text("status").notNull().default("pending"),
    ledgerKey: integer("ledger_key").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    postedAt: timestamp("posted_at"),
    tweetId: text("tweet_id"),
  },
  (t) => [
    uniqueIndex("rpod_alert_queue_ledger_uq").on(t.ledgerKey),
    index("rpod_alert_queue_status_idx").on(t.status, t.createdAt),
  ],
);

export type RpodAlertQueueRow = typeof rpodAlertQueue.$inferSelect;

export type ObcLatestElsetRow = typeof obcLatestElset.$inferSelect;
export type ObcTleHistoryRow = typeof obcTleHistory.$inferSelect;
export type InsertObcTleHistory = typeof obcTleHistory.$inferInsert;
export type RpodEventRow = typeof rpodEvents.$inferSelect;
export type RpodEventMemberRow = typeof rpodEventMembers.$inferSelect;

export const insertObcObjectSchema = createInsertSchema(obcObjects);
export type InsertObcObject = z.infer<typeof insertObcObjectSchema>;
export type ObcObject = typeof obcObjects.$inferSelect;
export type ObcLaunch = typeof obcLaunches.$inferSelect;
export type ObcSyncLogRow = typeof obcSyncLog.$inferSelect;
export type ObcGunterPage = typeof obcGunterPages.$inferSelect;
