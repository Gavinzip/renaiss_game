import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { loadServerEnv } from "../env";
import {
  ensureParentDirectory,
  renaissGameStorageInfo,
  resolveRpgProfileDbPath,
  warnIfProductionDataVolumeMissing
} from "../storagePaths";
import { profileSchema } from "./profileSchema";

type SqlValue = string | number | null;
type ProfileQuery = <Row extends object>(sql: string, ...params: SqlValue[]) => Promise<Row[]>;

interface ProfileDatabase {
  query: ProfileQuery;
  transaction<T>(key: string, work: (query: ProfileQuery) => Promise<T>): Promise<T>;
  label: string;
  health(): Promise<object>;
}

loadServerEnv();

function createSqliteDatabase(): ProfileDatabase {
  const dbPath = resolveRpgProfileDbPath();
  ensureParentDirectory(dbPath);
  warnIfProductionDataVolumeMissing(dbPath);
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(profileSchema);

  let queued = Promise.resolve();
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = queued.then(work);
    queued = result.then(() => undefined, () => undefined);
    return result;
  }
  const execute: ProfileQuery = async <Row extends object>(sql: string, ...params: SqlValue[]) =>
    db.prepare(sql.replace(/\$\d+/g, "?")).all(...params) as unknown as Row[];

  return {
    query: (sql, ...params) => serialize(() => execute(sql, ...params)),
    transaction: (_key, work) => serialize(async () => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const value = await work(execute);
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }),
    label: dbPath,
    health: async () => ({ engine: "sqlite", ...renaissGameStorageInfo(dbPath) })
  };
}

function createPostgresDatabase(connectionString: string): ProfileDatabase {
  const pool = new pg.Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    allowExitOnIdle: true
  });
  pool.on("error", (error: Error) => console.error("Idle profile database connection failed", error.message));

  const query: ProfileQuery = async (sql, ...params) => (await pool.query(sql, params)).rows;
  return {
    query,
    async transaction(key, work) {
      const client = await pool.connect();
      let discard: Error | undefined;
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
        const value = await work(async (sql, ...params) => (await client.query(sql, params)).rows);
        await client.query("COMMIT");
        return value;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          discard = rollbackError as Error;
        }
        throw error;
      } finally {
        client.release(discard);
      }
    },
    label: "postgres",
    async health() {
      await query("SELECT wallet_address FROM rpg_profiles LIMIT 0");
      return { engine: "postgres", ready: true };
    }
  };
}

const connectionString = process.env.DATABASE_URL?.trim();
if ((process.env.VERCEL === "1" || process.env.RENAISS_GAME_DAEMON === "1") && !connectionString) {
  throw new Error("DATABASE_URL must be configured for Vercel.");
}

export const profileDatabase = connectionString ? createPostgresDatabase(connectionString) : createSqliteDatabase();
