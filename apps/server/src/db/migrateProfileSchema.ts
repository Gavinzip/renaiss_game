import pg from "pg";
import { loadServerEnv } from "../env";
import { profileSchema } from "./profileSchema";

loadServerEnv();

const connectionString = process.env.RENAISS_MIGRATION_DATABASE_URL?.trim();
if (!connectionString || new URL(connectionString).hostname.includes("-pooler")) {
  throw new Error("A direct Postgres URL is required in RENAISS_MIGRATION_DATABASE_URL.");
}
const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('renaiss_profile_schema', 0))");
  await client.query(profileSchema);
  await client.query("COMMIT");
  console.log("Renaiss profile schema ready.");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
