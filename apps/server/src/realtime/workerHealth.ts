import { profileDatabase } from "../db/profileDatabase";

const MAX_HEARTBEAT_AGE_MS = 15_000;

export async function readWorkerHealth() {
  const [row] = await profileDatabase.query<{ state_json: string }>(
    "SELECT state_json FROM game_worker_health WHERE id = 'arena' AND updated_at > $1",
    Date.now() - MAX_HEARTBEAT_AGE_MS
  );
  return row ? JSON.parse(row.state_json) as object : null;
}

export async function updateWorkerHealth(state: object) {
  await profileDatabase.query(
    `INSERT INTO game_worker_health (id, state_json, updated_at) VALUES ('arena', $1, $2)
     ON CONFLICT (id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
    JSON.stringify(state), Date.now()
  );
}
