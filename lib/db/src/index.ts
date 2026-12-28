import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;
export type DbPoolClient = pg.PoolClient;
type PoolClient = DbPoolClient;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Driver default is 10. Keep it explicit: the RPOD scan, TLE prune,
  // Gunter crawl, and Space-Track job each hold a session advisory-lock
  // client, and latest-elset / catalog / HTTP share the rest. Raising max
  // on a wedged host only opens more handshakes that then die at
  // connectionTimeoutMillis.
  max: 10,
  // Retire idle connections after 60 s so the driver beats Postgres's own
  // idle-connection timeout to the punch. Without this, Postgres terminates
  // long-idle sockets with "terminating connection due to administrator
  // command", which surfaces as an unhandled error on the next query.
  idleTimeoutMillis: 60_000,
  // Fail fast if the DB is temporarily unreachable rather than hanging an
  // entire worker tick waiting for a connection that will never arrive.
  // Left at 10s after the 2026-10-14 flaps: those handshakes died at the
  // timeout twice in a row, so a longer checkout would only stall every
  // worker on a database that is actually down. Cheap sync-log writes and
  // freshness reads retry instead (retryTransientConnection).
  //
  // pg-pool 3.13 builds "Connection terminated due to connection timeout"
  // with cause "Connection terminated unexpectedly" only in Pool.newClient,
  // when this handshake cap fires (stream.destroy() with no error). A full
  // pool is a different string ("timeout exceeded when trying to connect").
  // Raising this cap does not help a server that is wedged by a history
  // probe; it only delays every other worker. Keep the probe off the scan.
  connectionTimeoutMillis: 10_000,
  // Notice a proxy that already RST an idle socket. Pool max stays the
  // driver default (10). The hourly scan reuses its advisory-lock client
  // instead of dialing again after the CPU stretch.
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

// Idle clients in the pool emit 'error' when the server drops the socket
// (e.g. "Client network socket disconnected before secure TLS connection was
// established", ECONNRESET). Without a listener, that error event crashes the
// whole process. Log and move on — the pool discards the dead client and
// dials a fresh connection on the next query.
pool.on("error", (err) => {
  console.error(`[db] idle client error (recovering): ${err.message}`);
});

type AppDb = NodePgDatabase<typeof schema>;
const rootDb: AppDb = drizzle(pool, { schema });

/**
 * The shared pool. Sync-log writes use this even while a scan has bound a
 * single client, so a dead scan socket can still record lastScanAt.
 */
export const poolDb: AppDb = rootDb;

const dbBinding = new AsyncLocalStorage<{ db: AppDb; client: PoolClient }>();

/** The advisory-lock client for the current scan, or null on the shared pool. */
export function currentPoolClient(): PoolClient | null {
  return dbBinding.getStore()?.client ?? null;
}

/**
 * Run `fn` with `db` pointed at an already-checked-out client.
 * The hourly scan uses its lock session so persist does not open a new
 * handshake after idle pool clients have been retired.
 */
export function runWithDbClient<T>(client: PoolClient, fn: () => Promise<T>): Promise<T> {
  return dbBinding.run({ db: drizzle(client, { schema }), client }, fn);
}

/**
 * Run `fn` on the shared pool even when called from inside
 * `runWithDbClient`. AsyncLocalStorage otherwise carries the scan's lock
 * client into any background work the scan happens to start (and into every
 * promise continuation of that work), so a process-wide job such as the
 * catalog cache reload ends up queued on the scan's single socket.
 */
export function runOnSharedPool<T>(fn: () => T): T {
  return dbBinding.exit(fn);
}

/**
 * Point the active scan at a replacement lock client.
 * No-op outside `runWithDbClient` (TLE workers hold a lock but query the pool).
 * The store object is mutated so a query that starts after this returns sees
 * the new drizzle handle; callers must await reconnect before issuing one.
 */
export function rebindDbClient(client: PoolClient): void {
  const store = dbBinding.getStore();
  if (!store) return;
  store.client = client;
  store.db = drizzle(client, { schema });
}

export const db: AppDb = new Proxy(rootDb, {
  get(target, prop) {
    const current = dbBinding.getStore()?.db ?? target;
    const value = Reflect.get(current, prop, current) as unknown;
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(current) : value;
  },
});

export * from "./schema";
