import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import pg from "pg";
import { WebSocket, type RawData } from "ws";

export const WORKER_CHANNEL = "renaiss_game_worker_v1";
export const MAX_RELAY_FRAME = 1_000_000;
const FRAGMENT_SIZE = 6_000;
const MAX_PENDING = 256;
const MAX_INCOMPLETE = 64;
const GATEWAY_CHANNEL_PATTERN = /^renaiss_gateway_[a-f0-9]{32}$/;

export type Message =
  | { kind: "open"; id: string; gateway: string; origin: string; cookie?: string }
  | { kind: "heartbeat"; gateway: string }
  | { kind: "data"; id: string; data: string; binary: boolean }
  | { kind: "close"; id: string };

interface Notification {
  destination: string;
  payloads: string[];
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface Fragment {
  parts: string[];
  received: number;
  createdAt: number;
}

export function isGatewayChannel(channel: string) {
  return GATEWAY_CHANNEL_PATTERN.test(channel);
}

export function gatewayChannel() {
  return `renaiss_gateway_${randomUUID().replaceAll("-", "")}`;
}

export function socketFrame(id: string, data: RawData, binary: boolean): Message {
  const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
  return { kind: "data", id, data: buffer.toString(binary ? "base64" : "utf8"), binary };
}

export function forwardFrame(socket: WebSocket, message: Extract<Message, { kind: "data" }>) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > MAX_RELAY_FRAME) {
    socket.close(1013, "Connection overloaded");
    return;
  }
  socket.send(message.binary ? Buffer.from(message.data, "base64") : message.data, { binary: message.binary });
}

export async function openPostgresSocketRelay(
  channel: string,
  onMessage: (message: Message) => void,
  onFailure: (error: Error) => void,
  authoritativeWorker = false
) {
  const connectionString = process.env.GAME_RELAY_DATABASE_URL?.trim();
  const secret = process.env.GAME_RELAY_SECRET?.trim();
  if (!connectionString || !secret || secret.length < 32) throw new Error("Game socket relay is not configured.");
  if (new URL(connectionString).hostname.includes("-pooler")) throw new Error("Game socket relay requires a direct Postgres connection.");
  if (channel !== WORKER_CHANNEL && !isGatewayChannel(channel)) throw new Error("Invalid relay channel.");
  const key = createHash("sha256").update(secret).digest();
  const client = new pg.Client({ connectionString, keepAlive: true, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 });
  const incomplete = new Map<string, Fragment>();
  const queue: Notification[] = [];
  let pending = 0;
  let flushing = false;
  let closed = false;
  const fail = (error: Error) => {
    if (closed) return;
    closed = true;
    for (const frame of queue.splice(0)) frame.reject(error);
    void client.end().catch(() => undefined);
    onFailure(error);
  };
  client.on("error", fail);
  client.on("end", () => fail(new Error("Game relay connection closed.")));
  client.on("notification", ({ payload }) => {
    if (!payload) return;
    try {
      const [id, indexText, totalText, data] = payload.split(":");
      const index = Number(indexText);
      const total = Number(totalText);
      if (!id || !data || !Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 0 || index >= total || total > 320) return;
      for (const [key, part] of incomplete) {
        if (Date.now() - part.createdAt > 10_000) incomplete.delete(key);
      }
      const part = incomplete.get(id) ?? { parts: Array<string>(total), received: 0, createdAt: Date.now() };
      if (part.parts.length !== total || part.parts[index] !== undefined) return;
      part.parts[index] = data;
      part.received += 1;
      if (part.received !== total) {
        if (incomplete.size < MAX_INCOMPLETE || incomplete.has(id)) incomplete.set(id, part);
        return;
      }
      incomplete.delete(id);
      const packet = Buffer.from(part.parts.join(""), "base64url");
      const decipher = createDecipheriv("aes-256-gcm", key, packet.subarray(0, 12));
      decipher.setAAD(Buffer.from(channel));
      decipher.setAuthTag(packet.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(packet.subarray(28)), decipher.final()]);
      onMessage(JSON.parse(inflateRawSync(plain, { maxOutputLength: 2 * MAX_RELAY_FRAME }).toString("utf8")) as Message);
    } catch (error) {
      console.warn("Invalid game relay packet", error instanceof Error ? error.name : "unknown_error");
    }
  });

  try {
    await client.connect();
    if (authoritativeWorker) {
      const result = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", [WORKER_CHANNEL]
      );
      if (!result.rows[0]?.locked) throw new Error("Another authoritative Arena worker owns this database.");
    }
    // Channel names are generated by the server and validated above.
    await client.query(`LISTEN "${channel}"`);
  } catch (error) {
    closed = true;
    await client.end().catch(() => undefined);
    throw error;
  }

  function flush() {
    if (flushing || closed) return;
    flushing = true;
    queueMicrotask(async () => {
      try {
        while (!closed && queue.length) {
          const batch = queue.splice(0);
          const destinations = batch.flatMap(({ destination, payloads }) => payloads.map(() => destination));
          const payloads = batch.flatMap(({ payloads }) => payloads);
          try {
            await client.query(
              "SELECT pg_notify(channel, payload) FROM unnest($1::text[], $2::text[]) AS frames(channel, payload)",
              [destinations, payloads]
            );
            for (const frame of batch) frame.resolve();
          } catch (error) {
            for (const frame of batch) frame.reject(error);
            fail(error as Error);
          }
        }
      } finally {
        flushing = false;
      }
    });
  }

  return {
    async send(destination: string, message: Message) {
      if (closed || pending >= MAX_PENDING) throw new Error("Game socket relay is unavailable or overloaded.");
      if (destination !== WORKER_CHANNEL && !isGatewayChannel(destination)) throw new Error("Invalid relay destination.");
      pending += 1;
      try {
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(Buffer.from(destination));
        const body = deflateRawSync(Buffer.from(JSON.stringify(message)), { level: 1 });
        const encrypted = Buffer.concat([cipher.update(body), cipher.final()]);
        const packet = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url");
        const count = Math.ceil(packet.length / FRAGMENT_SIZE);
        const payloads = Array.from({ length: count }, (_, index) =>
          `${nonce.toString("hex")}:${index}:${count}:${packet.slice(index * FRAGMENT_SIZE, (index + 1) * FRAGMENT_SIZE)}`
        );
        await new Promise<void>((resolve, reject) => {
          queue.push({ destination, payloads, resolve, reject });
          flush();
        });
      } catch (error) {
        fail(error as Error);
        throw error;
      } finally {
        pending -= 1;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const frame of queue.splice(0)) frame.reject(new Error("Game socket relay closed."));
      await client.end();
    }
  };
}

export type PostgresSocketRelay = Awaited<ReturnType<typeof openPostgresSocketRelay>>;
