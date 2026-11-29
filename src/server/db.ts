import "server-only";
import { MIGRATIONS } from "./migrations";

/**
 * Database access layer.
 *
 * - With DATABASE_URL set: PostgreSQL via node-postgres (production).
 * - Without it: PGlite (embedded PostgreSQL compiled to WASM). Data persists under
 *   PGLITE_DIR (default ./.data/pglite) locally; on Vercel it runs in memory and is
 *   re-seeded on every cold start (clearly labelled "Ephemeral demo database" in the UI).
 *
 * Everything above this file speaks plain parameterised SQL against PostgreSQL.
 */

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
}

interface Driver {
  kind: "postgres" | "pglite";
  persistent: boolean;
  query(sql: string, params?: unknown[]): Promise<unknown[]>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (c: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const wrap = (run: (sql: string, params?: unknown[]) => Promise<unknown[]>): Queryable => ({
  query: async <T,>(sql: string, params?: unknown[]) => (await run(sql, params)) as T[],
  one: async <T,>(sql: string, params?: unknown[]) => ((await run(sql, params))[0] as T) ?? null,
});

// Return DATE as 'YYYY-MM-DD' strings, NUMERIC/BIGINT as numbers.
const passthrough = (v: string) => v;
const toNum = (v: string) => (v === null ? null : Number(v));

async function makePg(url: string): Promise<Driver> {
  const pg = await import("pg");
  pg.types.setTypeParser(1082, passthrough);
  pg.types.setTypeParser(1700, toNum as never);
  pg.types.setTypeParser(20, toNum as never);
  const pool = new pg.Pool({
    connectionString: url,
    max: Number(process.env.DATABASE_POOL_MAX ?? 5),
    ssl: process.env.DATABASE_SSL === "false" ? undefined : url.includes("localhost") ? undefined : { rejectUnauthorized: false },
  });
  return {
    kind: "postgres",
    persistent: true,
    async query(sql, params) {
      return (await pool.query(sql, params as unknown[])).rows;
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const res = await fn(wrap(async (s, p) => (await client.query(s, p as unknown[])).rows));
        await client.query("COMMIT");
        return res;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function makePglite(dir: string): Promise<Driver> {
  const { PGlite, types } = await import("@electric-sql/pglite");
  const db = await PGlite.create(dir, {
    parsers: {
      [types.DATE]: passthrough,
      [types.NUMERIC]: toNum,
      [types.INT8]: toNum,
    },
  });
  // PGlite is single-connection: serialise transactions so they never interleave.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T,>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
  let inTx = false;
  return {
    kind: "pglite",
    persistent: !dir.startsWith("memory://"),
    async query(sql, params) {
      if (inTx) return (await db.query(sql, params)).rows; // called from inside a tx callback
      return serial(async () => (await db.query(sql, params)).rows);
    },
    async exec(sql) {
      await serial(() => db.exec(sql));
    },
    async transaction(fn) {
      return serial(() =>
        db.transaction(async (tx) => {
          inTx = true;
          try {
            return await fn(wrap(async (s, p) => (await tx.query(s, p)).rows));
          } finally {
            inTx = false;
          }
        }),
      );
    },
    close: () => db.close(),
  };
}

type State = { driver: Driver; ready: Promise<void> };
const g = globalThis as unknown as { __risDb?: State };

function defaultPgliteDir() {
  if (process.env.PGLITE_DIR) return process.env.PGLITE_DIR;
  if (process.env.VERCEL || process.env.NODE_ENV === "test") return "memory://";
  return "./.data/pglite";
}

async function init(): Promise<Driver> {
  const url = process.env.DATABASE_URL;
  const driver = url ? await makePg(url) : await makePglite(defaultPgliteDir());
  await migrate(driver);
  if (process.env.SEED_ON_EMPTY !== "false") {
    const [row] = (await driver.query("SELECT count(*)::int AS n FROM hospitals")) as { n: number }[];
    if (row.n === 0) {
      const { seedDemoData } = await import("./seed");
      await seedDemoData(wrapDriver(driver));
    }
  }
  return driver;
}

let driverPromise: Promise<Driver> | undefined;
function getDriver(): Promise<Driver> {
  if (!driverPromise) {
    driverPromise = init().catch((e) => {
      driverPromise = undefined; // allow retry on next request
      throw e;
    });
  }
  return driverPromise;
}
void g;

export async function migrate(driver: Driver) {
  await driver.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const done = new Set(((await driver.query("SELECT id FROM schema_migrations")) as { id: string }[]).map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    if (!/^[a-z0-9_]+$/.test(m.id)) throw new Error(`Invalid migration id ${m.id}`);
    // Multi-statement SQL runs through the simple-query protocol, atomically.
    await driver.exec(`BEGIN;\n${m.sql}\nINSERT INTO schema_migrations (id) VALUES ('${m.id}');\nCOMMIT;`);
  }
}

function wrapDriver(d: Driver): Queryable & { tx: Driver["transaction"] } {
  return { ...wrap((s, p) => d.query(s, p)), tx: (fn) => d.transaction(fn) };
}

/** Run a query outside a transaction. */
export async function query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
  return (await (await getDriver()).query(sql, params)) as T[];
}
export async function one<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
  return ((await query<T>(sql, params))[0] as T) ?? null;
}
/** Run `fn` in a single database transaction. Throwing rolls everything back. */
export async function tx<T>(fn: (c: Queryable) => Promise<T>): Promise<T> {
  return (await getDriver()).transaction(fn);
}
/** A Queryable bound to the shared connection (non-transactional). */
export const db: Queryable = { query, one };

export async function dbInfo() {
  const d = await getDriver();
  return { kind: d.kind, persistent: d.persistent };
}

/** Used by tests and the admin "reset demo data" action. */
export async function resetDatabase() {
  const d = await getDriver();
  await d.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(d);
  const { seedDemoData } = await import("./seed");
  await seedDemoData(wrapDriver(d));
}

export async function closeDb() {
  if (driverPromise) {
    const d = await driverPromise;
    driverPromise = undefined;
    await d.close();
  }
}
