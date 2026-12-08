import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { ARENA_CONTENT_MANIFEST_V1_SOURCE_SHA256, ARENA_PROTOCOL_V1_SCHEMA_SHA256, CLASS_ORDER, MAP_PROP_TYPES, WORLD, isArenaCatalogLoadout, isArenaCatalogLoadoutCompatibleWithTurretKind, isArenaGameMode, isArenaLoadout, isEngineerTurretKind, type AssetsReadyRequest, type ClassId, type Collider, type ClassSwitchRequest, type JoinRequest, type MapProp, type MatchAssetManifest, type MatchPrepareRequest, type RpgVersusJoinRequest, type RpgVersusRematchRequest, type RpgVersusSubmitActions } from "@renaiss-game/shared";
import { loadServerEnv } from "./env";
import { GameRoom } from "./game/GameRoom";
import { ArenaMatchRegistry } from "./game/ArenaMatchRegistry";
import { ArenaInputGuard } from "./game/arenaInputGuard";
import { buildMatchAssetManifest, requiredPackHashes } from "./game/arenaContentReadiness";
import { RpgBattleRoomManager } from "./rpg/RpgBattleRoom";
import { resolveArenaSocketAuthUser } from "./auth/xAuth";
import { createGameHttpApp } from "./http/application";
import { resolveCorsOrigin } from "./http/corsPolicy";
import { arenaProgressionOwnerKey, isArenaCatalogLoadoutUnlocked } from "./rpg/rpgProfileDb";

loadServerEnv();

const port = Number(process.env.PORT ?? 8787);
const app = createGameHttpApp(readAuthoritativeGameHealth);
const httpServer = createServer(app);
const arenaMatches = new ArenaMatchRegistry();
const arenaInputGuard = new ArenaInputGuard();
const rpgRooms = new RpgBattleRoomManager();
const previewRooms = new Map<string, GameRoom>();
const socketRooms = new Map<string, GameRoom>();
const readyGatedSockets = new Set<string>();
const pendingReadiness = new Map<string, PendingReadiness>();
const pendingReadinessByRoom = new Map<GameRoom, string>();
const arenaSessions = new Map<string, ArenaSession>();
const arenaSessionTokenBySocket = new Map<string, string>();
const VALID_PROP_TYPES = new Set<string>(MAP_PROP_TYPES);
const MAX_PREVIEW_PROPS = 220;
const RPG_ROOM_SWEEP_MS = 30_000;
const ARENA_READINESS_TTL_MS = 45_000;
const ARENA_RECONNECT_GRACE_MS = 20_000;

interface PendingReadiness {
  readinessId: string;
  joiningSocketId: string;
  request: JoinRequest;
  room: GameRoom;
  manifest: MatchAssetManifest;
  participantSocketIds: Set<string>;
  acknowledgedSocketIds: Set<string>;
  reconnectSessionToken: string | null;
  authUserId: string;
}

interface ArenaSession {
  token: string;
  room: GameRoom;
  playerId: string;
  socketId: string | null;
  expiresAt: number | null;
  authUserId: string;
}

export function readAuthoritativeGameHealth() {
  const freeForAll = arenaMatches.totals("free_for_all");
  const team = arenaMatches.totals("team_3v3");
  return {
    players: freeForAll.players,
    bots: freeForAll.bots,
    teamPlayers: team.players,
    teamBots: team.bots,
    arenaMatches: {
      freeForAllRooms: freeForAll.rooms,
      teamRooms: team.rooms,
      active: arenaMatches.summaries()
    },
    previewRooms: previewRooms.size,
    previewPlayers: [...previewRooms.values()].reduce((count, room) => count + room.playerCount(), 0),
    arenaReadiness: {
      readyGatedPlayers: readyGatedSockets.size,
      pendingJoins: pendingReadiness.size,
      reconnectingPlayers: [...arenaSessions.values()].filter(
        (session) => session.expiresAt !== null
      ).length,
      inputSecurity: arenaInputGuard.metrics()
    },
    rpgRooms: rpgRooms.roomCount(),
    rpgPlayers: rpgRooms.playerCount()
  };
}

const io = new Server(httpServer, {
  cors: {
    origin: resolveCorsOrigin,
    credentials: true
  }
});

io.on("connection", (socket) => {
  const arenaAuthUser = resolveArenaSocketAuthUser(socket.request, socket.handshake.auth);

  socket.on("arena_latency_probe", (acknowledge?: () => void) => {
    if (arenaAuthUser && typeof acknowledge === "function") acknowledge();
  });

  socket.on("prepare_match", async (request: Partial<MatchPrepareRequest> = {}) => {
    if (!arenaAuthUser) {
      socket.emit("assets_ready_error", { message: "Arena authentication is required." });
      return;
    }
    if (!isValidArenaJoinRequest(request.join)) {
      socket.emit("assets_ready_error", { message: "Invalid arena loadout." });
      return;
    }
    const ownerKey = arenaProgressionOwnerKey(arenaAuthUser.provider, arenaAuthUser.id);
    let unlocked: boolean;
    try {
      unlocked = await isArenaCatalogLoadoutUnlocked(ownerKey, request.join.catalogLoadout);
    } catch (error) {
      console.error("Arena loadout lookup failed", error);
      socket.emit("assets_ready_error", { message: "Arena progression is temporarily unavailable." });
      return;
    }
    if (!socket.connected) return;
    if (!unlocked) {
      socket.emit("assets_ready_error", { message: "Arena loadout contains a locked or empty skill." });
      return;
    }
    if (request.protocolSchemaHash !== ARENA_PROTOCOL_V1_SCHEMA_SHA256) {
      socket.emit("assets_ready_error", { message: "Arena Protocol v1 schema hash mismatch." });
      return;
    }
    if (typeof request.clientBuildId !== "string" || !request.clientBuildId.trim()) {
      socket.emit("assets_ready_error", { message: "Arena client build ID is required." });
      return;
    }
    if (
      request.clientBuildId.startsWith("web-") &&
      request.clientBuildId !== `web-${ARENA_CONTENT_MANIFEST_V1_SOURCE_SHA256}`
    ) {
      socket.emit("assets_ready_error", { message: "Arena Web content revision mismatch." });
      return;
    }
    if (socketRooms.has(socket.id) || findPendingReadinessForSocket(socket.id)) {
      socket.emit("assets_ready_error", { message: "Arena socket already joined or is preparing a match." });
      return;
    }

    const reconnectSessionToken = normalizeArenaSessionToken(request.sessionToken);
    if (request.sessionToken !== undefined && !reconnectSessionToken) {
      socket.emit("assets_ready_error", { message: "Arena reconnect session token is invalid." });
      return;
    }
    const reconnectSession = reconnectSessionToken
      ? getReconnectableArenaSession(reconnectSessionToken, arenaAuthUser.id)
      : null;
    if (reconnectSessionToken && !reconnectSession) {
      socket.emit("assets_ready_error", {
        message: "Arena reconnect session expired or is already active."
      });
      return;
    }
    const authenticatedJoin: JoinRequest = {
      ...request.join,
      name: arenaAuthUser.provider === "x"
        ? arenaAuthUser.username.trim().slice(0, 14).toUpperCase()
        : request.join.name
    };
    const room = reconnectSession?.room ?? roomForJoin(socket.id, authenticatedJoin);
    if (!room) {
      socket.emit("assets_ready_error", { message: "Invalid map draft payload." });
      return;
    }
    if (pendingReadinessByRoom.has(room)) {
      socket.emit("assets_ready_error", { message: "Another player is already passing the room readiness gate." });
      return;
    }

    const readinessId = randomUUID();
    const manifest = buildMatchAssetManifest(
      readinessId,
      Date.now() + ARENA_READINESS_TTL_MS,
      room.contentRequirementsFor(request.join)
    );
    const participantSocketIds = new Set<string>([socket.id]);
    for (const participantId of readyGatedSockets) {
      if (socketRooms.get(participantId) === room && io.sockets.sockets.has(participantId)) {
        participantSocketIds.add(participantId);
      }
    }
    const pending: PendingReadiness = {
      readinessId,
      joiningSocketId: socket.id,
      request: authenticatedJoin,
      room,
      manifest,
      participantSocketIds,
      acknowledgedSocketIds: new Set(),
      reconnectSessionToken,
      authUserId: arenaAuthUser.id
    };
    pendingReadiness.set(readinessId, pending);
    pendingReadinessByRoom.set(room, readinessId);
    for (const participantId of participantSocketIds) {
      io.sockets.sockets.get(participantId)?.emit("match_assets", manifest);
    }
  });

  socket.on("assets_ready", (request: Partial<AssetsReadyRequest> = {}) => {
    const readinessId = typeof request.readinessId === "string" ? request.readinessId : "";
    const pending = pendingReadiness.get(readinessId);
    if (!pending || !pending.participantSocketIds.has(socket.id)) {
      socket.emit("assets_ready_error", { message: "Unknown or unauthorized Arena readiness ticket." });
      return;
    }
    if (pending.manifest.expiresAt <= Date.now()) {
      failReadiness(pending, "Arena readiness ticket expired before all clients became ready.");
      return;
    }
    if (request.protocolSchemaHash !== ARENA_PROTOCOL_V1_SCHEMA_SHA256) {
      socket.emit("assets_ready_error", { message: "Arena Protocol v1 schema hash mismatch." });
      return;
    }
    const stages = request.stages;
    if (!stages?.downloaded || !stages.decoded || !stages.gpuUploaded || !stages.shadersWarmed) {
      socket.emit("assets_ready_error", {
        message: "Arena assets_ready requires download, decode, GPU upload, and shader warmup."
      });
      return;
    }
    if (!Array.isArray(request.readyPackHashes) ||
        !sameStrings(request.readyPackHashes, requiredPackHashes(pending.manifest))) {
      socket.emit("assets_ready_error", { message: "Arena required content hashes do not match the server manifest." });
      return;
    }
    if (typeof request.downloadedBytes !== "number" ||
        !Number.isSafeInteger(request.downloadedBytes) || request.downloadedBytes < 0) {
      socket.emit("assets_ready_error", { message: "Arena downloaded byte telemetry is invalid." });
      return;
    }
    pending.acknowledgedSocketIds.add(socket.id);
    tryFinalizeReadiness(pending);
  });

  socket.on("join", (request: JoinRequest) => {
    void request;
    socket.emit("join_error", {
      message: "Legacy Arena join is disabled. Use prepare_match and assets_ready."
    });
  });

  socket.on("input", (input: unknown) => {
    const room = roomForSocket(socket.id);
    const acceptedInput = arenaInputGuard.accept(socket.id, input, Boolean(room));
    if (room && acceptedInput) room.setHumanInput(socket.id, acceptedInput);
  });

  socket.on("switch_class", async (request: Partial<ClassSwitchRequest> = {}) => {
    if (
      !isClassId(request.classId) ||
      !isArenaLoadout(request.loadout) ||
      !isArenaCatalogLoadout(request.classId, request.catalogLoadout) ||
      (request.engineerTurretKind !== undefined &&
        !isEngineerTurretKind(request.engineerTurretKind)) ||
      !isArenaCatalogLoadoutCompatibleWithTurretKind(
        request.classId,
        request.catalogLoadout ?? { skillQ: null, skillE: null, skillR: null },
        request.engineerTurretKind ?? "mechanical"
      )
    ) {
      socket.emit("switch_class_error", { message: "Invalid class or loadout selection." });
      return;
    }
    const room = roomForSocket(socket.id);
    if (!arenaAuthUser || !room) {
      socket.emit("switch_class_error", { message: "Arena authentication and an active match are required." });
      return;
    }
    const ownerKey = arenaProgressionOwnerKey(arenaAuthUser.provider, arenaAuthUser.id);
    let unlocked: boolean;
    try {
      unlocked = await isArenaCatalogLoadoutUnlocked(ownerKey, request.catalogLoadout);
    } catch (error) {
      console.error("Arena loadout lookup failed", error);
      socket.emit("switch_class_error", { message: "Arena progression is temporarily unavailable." });
      return;
    }
    if (!socket.connected) return;
    if (!unlocked) {
      socket.emit("switch_class_error", { message: "Class loadout contains a locked or empty skill." });
      return;
    }
    const switched = room.switchHumanClass(
      socket.id,
      request.classId,
      request.loadout,
      request.catalogLoadout,
      request.engineerTurretKind
    );
    if (!switched) {
      socket.emit("switch_class_error", { message: "Class can only be changed while knocked out." });
    }
  });

  socket.on("rpg_create_room", (request: Partial<RpgVersusJoinRequest> = {}) => {
    try {
      const sessionId = rpgPlayerSessionId(request.sessionId, arenaAuthUser);
      if (!sessionId) {
        socket.emit("rpg_error", { message: "Missing RPG session. Please reopen the gym room." });
        return;
      }
      const accepted = rpgRooms.createRoom(socket.id, sessionId, request.playerName ?? "GUEST_2AC1", request.roster);
      socket.emit("rpg_joined", accepted);
      emitRpgRoomState(socket.id);
    } catch (error) {
      socket.emit("rpg_error", { message: error instanceof Error ? error.message : "Unable to create RPG room." });
    }
  });

  socket.on("rpg_join_room", (request: Partial<RpgVersusJoinRequest> = {}) => {
    const sessionId = rpgPlayerSessionId(request.sessionId, arenaAuthUser);
    if (!sessionId) {
      socket.emit("rpg_error", { message: "Missing RPG session. Please reopen the gym room." });
      return;
    }
    const accepted = rpgRooms.joinRoom(socket.id, sessionId, request.roomCode ?? "", request.playerName ?? "GUEST_2AC1", request.roster);
    if (!accepted) {
      socket.emit("rpg_error", { message: "RPG room not found, full, or missing a valid three-pet roster." });
      return;
    }
    socket.emit("rpg_joined", accepted);
    emitRpgRoomState(socket.id);
  });

  socket.on("rpg_submit_actions", (request: RpgVersusSubmitActions) => {
    if (!request || !Array.isArray(request.actions)) {
      socket.emit("rpg_error", { message: "Invalid RPG action payload." });
      return;
    }
    rpgRooms.submit(socket.id, request.actions);
    emitRpgRoomState(socket.id);
  });

  socket.on("rpg_request_rematch", (request: RpgVersusRematchRequest) => {
    if (!request?.roomCode) {
      socket.emit("rpg_error", { message: "Invalid RPG rematch payload." });
      return;
    }
    rpgRooms.requestRematch(socket.id);
    emitRpgRoomState(socket.id);
  });

  socket.on("rpg_leave", () => {
    const relatedSocketIds = rpgRooms.socketIdsFor(socket.id);
    rpgRooms.leave(socket.id);
    for (const relatedSocketId of relatedSocketIds) {
      if (relatedSocketId !== socket.id) emitRpgState(relatedSocketId);
    }
  });

  socket.on("disconnect", () => {
    const room = roomForSocket(socket.id);
    const relatedSocketIds = rpgRooms.socketIdsFor(socket.id);
    const sessionToken = arenaSessionTokenBySocket.get(socket.id);
    const session = sessionToken ? arenaSessions.get(sessionToken) : null;
    if (room && session && session.room === room) {
      const detachedPlayerId = room.detachHuman(socket.id);
      if (detachedPlayerId === session.playerId) {
        session.socketId = null;
        session.expiresAt = Date.now() + ARENA_RECONNECT_GRACE_MS;
      } else {
        room.removeHuman(socket.id);
        arenaSessions.delete(session.token);
      }
      arenaSessionTokenBySocket.delete(socket.id);
    } else if (room) {
      room.removeHuman(socket.id);
    }
    socketRooms.delete(socket.id);
    arenaInputGuard.disconnect(socket.id);
    readyGatedSockets.delete(socket.id);
    handleReadinessDisconnect(socket.id);
    previewRooms.delete(socket.id);
    rpgRooms.disconnect(socket.id);
    for (const relatedSocketId of relatedSocketIds) {
      if (relatedSocketId !== socket.id) emitRpgState(relatedSocketId);
    }
  });
});

setInterval(() => {
  for (const room of activeRooms()) {
    room.update(1000 / WORLD.tickRate);
  }
}, 1000 / WORLD.tickRate);

setInterval(() => {
  for (const socket of io.sockets.sockets.values()) {
    const room = socketRooms.get(socket.id);
    if (room) socket.emit("state", room.snapshotFor(socket.id));
  }
}, 1000 / WORLD.broadcastRate);

setInterval(() => {
  rpgRooms.pruneStaleRooms();
}, RPG_ROOM_SWEEP_MS);

setInterval(() => {
  const now = Date.now();
  for (const pending of pendingReadiness.values()) {
    if (pending.manifest.expiresAt <= now) {
      failReadiness(pending, "Arena readiness ticket expired before all clients became ready.");
    }
  }
  for (const session of [...arenaSessions.values()]) {
    if (session.expiresAt === null || session.expiresAt > now) continue;
    session.room.removeHumanByPlayerId(session.playerId);
    arenaSessions.delete(session.token);
    releaseArenaRoomIfEmpty(session.room);
  }
}, 1_000);

export function startGameServer(host?: string) {
  return new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      console.log(`Renaiss Arena server listening on http://localhost:${port}`);
      resolve();
    });
  });
}

if (process.env.RENAISS_GAME_DAEMON !== "1") await startGameServer();

function tryFinalizeReadiness(pending: PendingReadiness) {
  for (const participantId of pending.participantSocketIds) {
    if (!pending.acknowledgedSocketIds.has(participantId)) return;
  }
  const joiningSocket = io.sockets.sockets.get(pending.joiningSocketId);
  if (!joiningSocket || socketRooms.has(pending.joiningSocketId)) {
    failReadiness(pending, "Arena joining socket disconnected or entered another room.");
    return;
  }

  socketRooms.set(pending.joiningSocketId, pending.room);
  let accepted;
  if (pending.reconnectSessionToken) {
    const session = getReconnectableArenaSession(
      pending.reconnectSessionToken,
      pending.authUserId
    );
    accepted = session
      ? pending.room.reconnectHuman(
          pending.joiningSocketId,
          session.playerId,
          session.token
        )
      : null;
    if (!accepted || !session) {
      socketRooms.delete(pending.joiningSocketId);
      failReadiness(pending, "Arena reconnect session expired before assets became ready.");
      return;
    }
    session.socketId = pending.joiningSocketId;
    session.expiresAt = null;
    arenaSessionTokenBySocket.set(pending.joiningSocketId, session.token);
  } else {
    if (!pending.room.hasHumanCapacity()) {
      socketRooms.delete(pending.joiningSocketId);
      failReadiness(pending, "Arena match reached capacity before spawn.");
      return;
    }
    const sessionToken = randomUUID();
    accepted = pending.room.addHuman(
      pending.joiningSocketId,
      pending.request,
      sessionToken
    );
    registerArenaSession(
      sessionToken,
      pending.room,
      accepted.playerId,
      pending.joiningSocketId,
      pending.authUserId
    );
  }
  readyGatedSockets.add(pending.joiningSocketId);
  joiningSocket.emit("joined", accepted);
  clearReadiness(pending);
}

function failReadiness(pending: PendingReadiness, message: string) {
  for (const participantId of pending.participantSocketIds) {
    io.sockets.sockets.get(participantId)?.emit("assets_ready_error", { message });
  }
  if (previewRooms.get(pending.joiningSocketId) === pending.room) {
    previewRooms.delete(pending.joiningSocketId);
  }
  clearReadiness(pending);
  releaseArenaRoomIfEmpty(pending.room);
}

function clearReadiness(pending: PendingReadiness) {
  pendingReadiness.delete(pending.readinessId);
  if (pendingReadinessByRoom.get(pending.room) === pending.readinessId) {
    pendingReadinessByRoom.delete(pending.room);
  }
}

function registerArenaSession(
  token: string,
  room: GameRoom,
  playerId: string,
  socketId: string,
  authUserId: string
) {
  arenaSessions.set(token, {
    token,
    room,
    playerId,
    socketId,
    expiresAt: null,
    authUserId
  });
  arenaSessionTokenBySocket.set(socketId, token);
}

function normalizeArenaSessionToken(value: unknown) {
  if (typeof value !== "string") return null;
  const token = value.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token)
    ? token
    : null;
}

function getReconnectableArenaSession(token: string, authUserId: string) {
  const session = arenaSessions.get(token);
  if (
    !session ||
    session.authUserId !== authUserId ||
    session.socketId !== null ||
    session.expiresAt === null
  ) return null;
  if (session.expiresAt <= Date.now()) {
    session.room.removeHumanByPlayerId(session.playerId);
    arenaSessions.delete(token);
    releaseArenaRoomIfEmpty(session.room);
    return null;
  }
  return session;
}

function releaseArenaRoomIfEmpty(room: GameRoom) {
  if (room.playerCount() > 0) return;
  for (const [socketId, previewRoom] of previewRooms) {
    if (previewRoom === room) previewRooms.delete(socketId);
  }
  arenaMatches.releaseIfEmpty(room);
}

function handleReadinessDisconnect(socketId: string) {
  for (const pending of [...pendingReadiness.values()]) {
    if (!pending.participantSocketIds.has(socketId)) continue;
    if (pending.joiningSocketId === socketId) {
      failReadiness(pending, "Joining player disconnected during the Arena readiness gate.");
      continue;
    }
    pending.participantSocketIds.delete(socketId);
    pending.acknowledgedSocketIds.delete(socketId);
    tryFinalizeReadiness(pending);
  }
}

function findPendingReadinessForSocket(socketId: string) {
  return [...pendingReadiness.values()].find((pending) =>
    pending.participantSocketIds.has(socketId)
  );
}

function sameStrings(actual: readonly string[], expected: readonly string[]) {
  if (actual.length !== expected.length || new Set(actual).size !== actual.length) return false;
  const sorted = [...actual].sort();
  return sorted.every((value, index) => value === expected[index]);
}

function isValidArenaJoinRequest(request: Partial<JoinRequest> | null | undefined): request is JoinRequest {
  return !!request &&
    isClassId(request.classId) &&
    isArenaLoadout(request.loadout) &&
    isArenaCatalogLoadout(request.classId, request.catalogLoadout) &&
    isArenaCatalogLoadoutCompatibleWithTurretKind(
      request.classId,
      request.catalogLoadout,
      request.engineerTurretKind ?? "mechanical"
    ) &&
    (request.mode === undefined || isArenaGameMode(request.mode)) &&
    (request.engineerTurretKind === undefined ||
      isEngineerTurretKind(request.engineerTurretKind));
}

function roomForJoin(socketId: string, request: JoinRequest) {
  const noBots = request.review?.noBots === true;
  const fixedSpawn = request.review?.fixedSpawn === true;
  const invulnerableHumans = request.review?.invulnerable === true;
  const freezeBots = request.review?.freezeBots === true;
  const invulnerableBots = request.review?.invulnerableBots === true;
  const reviewBotCount = sanitizeReviewBotCount(request.review?.botCount);
  const reviewBotHealth = sanitizeReviewBotHealth(request.review?.botHealth);
  const fixedSpawnPoint = fixedSpawn && request.review?.spawnPoint ? sanitizeReviewSpawnPoint(request.review.spawnPoint) : undefined;
  const fixedBotSpawnPoint = request.review?.targetPoint
    ? sanitizeReviewSpawnPoint(request.review.targetPoint)
    : undefined;
  const mode = request.mode ?? "free_for_all";
  const requestedMapProps = request.mapDraft?.props;
  if (!request.mapDraft && !noBots && !fixedSpawn) {
    return arenaMatches.acquire(mode, new Set(pendingReadinessByRoom.keys()));
  }

  if (requestedMapProps !== undefined && !isValidMapDraftProps(requestedMapProps)) {
    return null;
  }

  const room = new GameRoom({
    mode,
    mapProps: requestedMapProps,
    noBots,
    fixedSpawn,
    invulnerableHumans,
    fixedSpawnPoint,
    freezeBots,
    invulnerableBots,
    reviewBotCount,
    reviewBotHealth,
    fixedBotSpawnPoint
  });
  previewRooms.set(socketId, room);
  return room;
}

function sanitizeReviewBotCount(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return undefined;
  }
  return Math.max(0, Math.min(8, value));
}

function sanitizeReviewBotHealth(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(1, Math.min(10000, value));
}

function roomForSocket(socketId: string) {
  return socketRooms.get(socketId) ?? null;
}

function activeRooms() {
  return [...new Set([...arenaMatches.rooms(), ...previewRooms.values()])];
}

function isValidMapDraftProps(value: unknown): value is MapProp[] {
  return Array.isArray(value) && value.length <= MAX_PREVIEW_PROPS && value.every(isValidMapProp);
}

function isValidMapProp(value: unknown): value is MapProp {
  if (!value || typeof value !== "object") {
    return false;
  }

  const prop = value as Partial<MapProp>;
  return (
    typeof prop.id === "string" &&
    typeof prop.type === "string" &&
    VALID_PROP_TYPES.has(prop.type) &&
    isFiniteNumber(prop.x) &&
    isFiniteNumber(prop.y) &&
    isFiniteNumber(prop.width) &&
    isFiniteNumber(prop.height) &&
    isFiniteNumber(prop.depthOffset) &&
    (prop.collider === undefined || isValidCollider(prop.collider))
  );
}

function isValidCollider(value: unknown): value is Collider {
  if (!value || typeof value !== "object") {
    return false;
  }

  const collider = value as Partial<Collider>;
  if (collider.kind === "circle") {
    return isFiniteNumber(collider.x) && isFiniteNumber(collider.y) && isFiniteNumber(collider.radius);
  }

  if (collider.kind === "rect") {
    return isFiniteNumber(collider.x) && isFiniteNumber(collider.y) && isFiniteNumber(collider.width) && isFiniteNumber(collider.height);
  }

  return false;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function sanitizeReviewSpawnPoint(point: unknown) {
  if (!point || typeof point !== "object") {
    return undefined;
  }

  const candidate = point as Partial<{ x: unknown; y: unknown }>;
  if (!isFiniteNumber(candidate.x) || !isFiniteNumber(candidate.y)) {
    return undefined;
  }

  return {
    x: Math.max(0, Math.min(WORLD.width, candidate.x)),
    y: Math.max(0, Math.min(WORLD.height, candidate.y))
  };
}

function isClassId(value: unknown): value is ClassId {
  return typeof value === "string" && CLASS_ORDER.includes(value as ClassId);
}

function rpgPlayerSessionId(sessionId: unknown, user: ReturnType<typeof resolveArenaSocketAuthUser>) {
  if (!user || typeof sessionId !== "string") return null;
  const normalized = sessionId.trim().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  if (normalized.length < 16) return null;
  return createHash("sha256").update(JSON.stringify([user.provider, user.id, normalized])).digest("hex");
}

function emitRpgState(socketId: string) {
  const snapshot = rpgRooms.snapshotFor(socketId);
  if (!snapshot) return;
  io.to(socketId).emit("rpg_state", snapshot);
}

function emitRpgRoomState(socketId: string) {
  const socketIds = rpgRooms.socketIdsFor(socketId);
  if (socketIds.length === 0) {
    emitRpgState(socketId);
    return;
  }
  for (const relatedSocketId of socketIds) {
    emitRpgState(relatedSocketId);
  }
}
