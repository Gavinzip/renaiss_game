import { CLASS_ORDER, isArenaCatalogLoadout, type ClassId } from "@renaiss-game/shared";
import type { Express } from "express";
import { resolveHttpAuthUser } from "../auth/xAuth";
import {
  arenaProgressionOwnerKey, drawArenaSkill, getArenaCatalogLoadouts, getArenaSkillDrawAllowance,
  getArenaUnlockedSkillIds, isArenaCatalogLoadoutSelectionUnlocked, saveArenaCatalogLoadout,
  unlockAllArenaSkills
} from "../rpg/rpgProfileDb";
import { asyncRoute } from "./asyncRoute";
import { isAllowedGameOrigin } from "./corsPolicy";

export function installArenaProgressionRoutes(app: Express) {
  app.get("/api/arena/skill-collection", asyncRoute(async (req, res) => {
    const user = resolveHttpAuthUser(req);
    if (!user) {
      res.status(401).json({ success: false, reason: "arena_auth_required" });
      return;
    }
    const ownerKey = arenaProgressionOwnerKey(user.provider, user.id);
    const allowance = await getArenaSkillDrawAllowance(ownerKey);
    res.json({
      success: true,
      unlockedSkillIds: await getArenaUnlockedSkillIds(ownerKey),
      catalogLoadouts: await getArenaCatalogLoadouts(ownerKey),
      ...allowance
    });
  }));

  app.post("/api/arena/catalog-loadout", asyncRoute(async (req, res) => {
    const requestOrigin = req.get("origin");
    if (!requestOrigin || !isAllowedGameOrigin(requestOrigin)) {
      res.status(403).json({ success: false, reason: "arena_catalog_loadout_origin_required" });
      return;
    }
    const user = resolveHttpAuthUser(req);
    if (!user) {
      res.status(401).json({ success: false, reason: "arena_auth_required" });
      return;
    }
    if (!isClassId(req.body?.classId) || !isArenaCatalogLoadout(req.body.classId, req.body?.loadout)) {
      res.status(400).json({ success: false, reason: "invalid_arena_catalog_loadout" });
      return;
    }
    const ownerKey = arenaProgressionOwnerKey(user.provider, user.id);
    if (!(await isArenaCatalogLoadoutSelectionUnlocked(ownerKey, req.body.loadout))) {
      res.status(403).json({ success: false, reason: "arena_catalog_loadout_contains_locked_skill" });
      return;
    }
    res.json({
      success: true,
      classId: req.body.classId,
      loadout: await saveArenaCatalogLoadout(ownerKey, req.body.classId, req.body.loadout)
    });
  }));

  app.post("/api/arena/skill-draw", asyncRoute(async (req, res) => {
    const requestOrigin = req.get("origin");
    if (!requestOrigin || !isAllowedGameOrigin(requestOrigin)) {
      res.status(403).json({ success: false, reason: "arena_skill_draw_origin_required" });
      return;
    }
    const user = resolveHttpAuthUser(req);
    if (!user) {
      res.status(401).json({ success: false, reason: "arena_auth_required" });
      return;
    }
    if (!isClassId(req.body?.classId)) {
      res.status(400).json({ success: false, reason: "invalid_arena_class" });
      return;
    }
    const ownerKey = arenaProgressionOwnerKey(user.provider, user.id);
    const result = await drawArenaSkill(ownerKey, req.body.classId);
    if (result.retryAfterMs > 0) {
      res.status(429).json({
        success: false,
        reason: "arena_skill_draw_cooldown",
        retryAfterMs: result.retryAfterMs,
        unlockedSkillIds: result.unlockedSkillIds
      });
      return;
    }
    res.json({
      success: true,
      ...result,
      catalogLoadouts: await getArenaCatalogLoadouts(ownerKey)
    });
  }));

  app.post("/api/arena/skill-unlock-all", asyncRoute(async (req, res) => {
    const requestOrigin = req.get("origin");
    if (!requestOrigin || !isAllowedGameOrigin(requestOrigin)) {
      res.status(403).json({ success: false, reason: "arena_skill_unlock_origin_required" });
      return;
    }
    const user = resolveHttpAuthUser(req);
    if (!user) {
      res.status(401).json({ success: false, reason: "arena_auth_required" });
      return;
    }
    const ownerKey = arenaProgressionOwnerKey(user.provider, user.id);
    res.json({
      success: true,
      ...(await unlockAllArenaSkills(ownerKey)),
      catalogLoadouts: await getArenaCatalogLoadouts(ownerKey)
    });
  }));
}

function isClassId(value: unknown): value is ClassId {
  return typeof value === "string" && CLASS_ORDER.includes(value as ClassId);
}
