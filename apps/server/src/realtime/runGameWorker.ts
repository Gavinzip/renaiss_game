import { WebSocket } from "ws";
import {
  MAX_RELAY_FRAME, WORKER_CHANNEL, forwardFrame, isGatewayChannel, openPostgresSocketRelay,
  socketFrame, type Message
} from "./postgresSocketRelay";
import { updateWorkerHealth } from "./workerHealth";

// Set this before the game module loads. The worker owns the one in-memory
// simulation and exposes its Socket.IO server on loopback only.
process.env.RENAISS_GAME_DAEMON = "1";
const port = Number(process.env.PORT ?? 8787);
const peers = new Map<string, { gateway: string; socket: WebSocket }>();
const gateways = new Map<string, number>();
const GATEWAY_TIMEOUT_MS = 15_000;
let stopping = false;
let closeRelay: (() => Promise<void>) | undefined;

process.once("SIGTERM", stop);
process.once("SIGINT", stop);

function onMessage(message: Message) {
  if (message.kind === "heartbeat" || message.kind === "open") {
    if (!isGatewayChannel(message.gateway)) return;
    gateways.set(message.gateway, Date.now());
    if (message.kind === "open" && !peers.has(message.id)) openPeer(message);
    return;
  }
  const peer = peers.get(message.id);
  if (!peer) return;
  if (message.kind === "data") forwardFrame(peer.socket, message);
  else peer.socket.close();
}

function openPeer(message: Extract<Message, { kind: "open" }>) {
  const { id, gateway, origin, cookie } = message;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`, {
    headers: { origin, ...(cookie ? { cookie } : {}) },
    handshakeTimeout: 3_000,
    maxPayload: MAX_RELAY_FRAME
  });
  peers.set(id, { gateway, socket });

  socket.on("message", (data, binary) => {
    void relay.send(gateway, socketFrame(id, data, binary))
      .catch(() => socket.close(1013, "Game worker relay overloaded"));
  });
  socket.on("error", () => socket.terminate());
  socket.once("close", () => {
    peers.delete(id);
    void relay.send(gateway, { kind: "close", id }).catch(() => undefined);
  });
}

function fail(error: unknown) {
  if (stopping) return;
  console.error("Authoritative game worker stopped", error instanceof Error ? error.message : "unknown error");
  process.exit(1);
}

const { startGameServer, readAuthoritativeGameHealth } = await import("../index");
await startGameServer("127.0.0.1");
const relay = await openPostgresSocketRelay(WORKER_CHANNEL, onMessage, fail, true);
closeRelay = relay.close;
await updateWorkerHealth(readAuthoritativeGameHealth());
let updatingHealth = false;
setInterval(() => {
  for (const [gateway, seenAt] of gateways) {
    if (Date.now() - seenAt <= GATEWAY_TIMEOUT_MS) continue;
    gateways.delete(gateway);
    for (const peer of peers.values()) {
      if (peer.gateway === gateway) peer.socket.close(1012, "Gateway expired");
    }
  }
  if (updatingHealth) return;
  updatingHealth = true;
  void updateWorkerHealth(readAuthoritativeGameHealth()).catch(fail).finally(() => { updatingHealth = false; });
}, 4_000).unref();

function stop() {
  if (stopping) return;
  stopping = true;
  for (const peer of peers.values()) peer.socket.close(1012, "Game worker restarting");
  if (!closeRelay) process.exit(0);
  void closeRelay().finally(() => process.exit(0));
}
