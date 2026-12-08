import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { resolveArenaSocketAuthUser } from "../auth/xAuth";
import { isAllowedGameOrigin } from "../http/corsPolicy";
import {
  MAX_RELAY_FRAME, WORKER_CHANNEL, forwardFrame, gatewayChannel, openPostgresSocketRelay,
  socketFrame, type Message, type PostgresSocketRelay
} from "./postgresSocketRelay";

const HEARTBEAT_INTERVAL_MS = 5_000;
const OPEN_TIMEOUT_MS = 5_000;
const MAX_CLIENTS_PER_GATEWAY = 100;

export function attachSocketGateway(server: Server) {
  const channel = gatewayChannel();
  const sockets = new Map<string, { socket: WebSocket; connected: () => void }>();
  const gateway = new WebSocketServer({ noServer: true, maxPayload: MAX_RELAY_FRAME });
  let connection: Promise<PostgresSocketRelay> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  function stopIdleRelay() {
    if (sockets.size || !connection) return;
    clearInterval(heartbeat);
    heartbeat = undefined;
    const idleConnection = connection;
    connection = undefined;
    void idleConnection.then((relay) => relay.close()).catch(() => undefined);
  }

  function receive(message: Message) {
    if (message.kind === "open" || message.kind === "heartbeat") return;
    const peer = sockets.get(message.id);
    if (!peer) return;
    if (message.kind === "data") {
      peer.connected();
      forwardFrame(peer.socket, message);
    } else {
      peer.socket.close(1012, "Game worker connection closed");
    }
  }

  function connect() {
    connection ??= openPostgresSocketRelay(channel, receive, (error) => {
      console.error("Game socket gateway disconnected", error.message);
      for (const { socket } of sockets.values()) socket.close(1012, "Game gateway disconnected");
    });
    return connection;
  }

  server.on("upgrade", (request, transport, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const origin = request.headers.origin ?? "";
    if (url.pathname !== "/socket.io/" || url.searchParams.get("EIO") !== "4" ||
        url.searchParams.get("transport") !== "websocket" || url.searchParams.has("sid") ||
        !isAllowedGameOrigin(origin) || !resolveArenaSocketAuthUser(request, undefined) || sockets.size >= MAX_CLIENTS_PER_GATEWAY) {
      transport.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }

    gateway.handleUpgrade(request, transport, head, (socket) => {
      const id = randomUUID();
      const openTimeout = setTimeout(() => {
        if (socket.readyState === socket.OPEN) socket.close(1013, "Game worker unavailable");
      }, OPEN_TIMEOUT_MS);
      let opened = false;
      sockets.set(id, {
        socket,
        connected() {
          opened = true;
          clearTimeout(openTimeout);
        }
      });
      socket.once("error", () => socket.terminate());
      socket.once("close", () => {
        clearTimeout(openTimeout);
        sockets.delete(id);
        if (connection) {
          void connection.then((relay) => relay.send(WORKER_CHANNEL, { kind: "close", id }))
            .catch(() => undefined)
            .finally(stopIdleRelay);
        }
      });
      const cookie = request.headers.cookie?.split(";").map((value) => value.trim())
        .find((value) => value.startsWith("renaiss_x_session="));
      const ready = connect().then(async (relay) => {
        await relay.send(WORKER_CHANNEL, { kind: "open", id, gateway: channel, origin, cookie });
        if (!sockets.has(id)) return relay;
        heartbeat ??= setInterval(() => {
          void relay.send(WORKER_CHANNEL, { kind: "heartbeat", gateway: channel }).catch(() => {
            for (const { socket: live } of sockets.values()) live.close(1012, "Game relay heartbeat failed");
          });
        }, HEARTBEAT_INTERVAL_MS).unref();
        return relay;
      });
      socket.on("message", (data, binary) => {
        if (!opened) return socket.close(1008, "Game worker handshake incomplete");
        void ready.then((relay) => relay.send(WORKER_CHANNEL, socketFrame(id, data, binary)))
          .catch(() => socket.close(1013, "Game worker unavailable"));
      });
      void ready.catch(() => socket.close(1013, "Game worker unavailable"));
    });
  });
}
