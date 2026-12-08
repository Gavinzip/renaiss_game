import cors from "cors";
import express, { type Express, type Request, type Response } from "express";
import { installXAuthRoutes } from "../auth/xAuth";
import { rpgProfileStorageInfo } from "../rpg/rpgProfileDb";
import { installArenaProgressionRoutes } from "./arenaProgressionRoutes";
import { allowedOriginList, resolveCorsOrigin } from "./corsPolicy";
import { installRpgProfileRoutes } from "./rpgProfileRoutes";

import { asyncRoute } from "./asyncRoute";

export function createGameHttpApp(readGameHealth: () => object | Promise<object | null>): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(cors({ origin: resolveCorsOrigin, credentials: true }));
  app.use(express.json({ limit: "1mb" }));
  installXAuthRoutes(app);
  installArenaProgressionRoutes(app);
  installRpgProfileRoutes(app);

  app.get("/health", asyncRoute(async (_req, res) => {
    const [game, storage] = await Promise.all([readGameHealth(), rpgProfileStorageInfo()]);
    res.status(game ? 200 : 503).json({
      ok: Boolean(game),
      ...game,
      storage,
      cors: { allowedOrigins: allowedOriginList() }
    });
  }));

  app.use((error: unknown, _req: Request, res: Response, next: (error: unknown) => void) => {
    if (res.headersSent) return next(error);
    console.error("Game API request failed", error);
    res.status(500).json({ success: false, reason: "game_api_unavailable" });
  });
  return app;
}
