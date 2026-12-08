import {
  RPG_ELEMENT_META, RPG_STARTER_PETS, drawRpgSkillTicket, getRpgMoveById, getRpgWalletCardElement
} from "@renaiss-game/shared";
import type { Express, Request, Response } from "express";
import { resolveHttpAuthUser } from "../auth/xAuth";
import { DEFAULT_RPG_WALLET_ADDRESS, DEFAULT_RPG_WALLET_CARDS } from "../rpg/defaultWalletCards";
import {
  arenaProgressionOwnerKey, bindRpgWalletCardSkill, equipRpgCardToPet, getRpgCardSkillBindings,
  getRpgPetCardLoadouts, getStoredRpgWalletCard, getStoredRpgWalletCards, normalizeRpgWalletAddress,
  persistRpgWalletCards, rpgProfileDbPath, unequipRpgCardFromPet
} from "../rpg/rpgProfileDb";
import { fetchWalletCollectibles, type RpgWalletCollectible } from "../rpg/walletCards";
import { asyncRoute } from "./asyncRoute";
import { isAllowedGameOrigin } from "./corsPolicy";

export function installRpgProfileRoutes(app: Express) {
  const preferSqliteWalletCards = process.env.RENAISS_RPG_WALLET_SQLITE_FIRST === "1";
  const allowDefaultWalletRefresh = process.env.RENAISS_RPG_REFRESH_DEFAULT_WALLET === "1";

  app.get("/api/rpg/wallet-cards/:walletAddress", asyncRoute(async (req, res) => {
    const user = resolveHttpAuthUser(req);
    const ownerKey = user && arenaProgressionOwnerKey(user.provider, user.id);
    const wallet = normalizeRpgWalletAddress(req.params.walletAddress);
    if (isDefaultRpgWallet(wallet) && (!allowDefaultWalletRefresh || req.query.refresh !== "1")) {
      await persistRpgWalletCards(wallet, DEFAULT_RPG_WALLET_CARDS);
      const stored = await getStoredRpgWalletCards(wallet);
      const cards = stored.cards.length > 0 ? stored.cards : [...DEFAULT_RPG_WALLET_CARDS];
      res.json({
        success: true,
        reason: "default_wallet_fixture_pinned",
        stale: false,
        staleReason: null,
        walletAddress: wallet,
        source: "default_wallet_fixture",
        fallbackUsed: false,
        cached: true,
        collectibleCount: cards.length,
        totalFMV: totalWalletFmv(cards),
        scannedRows: cards.length,
        collectibles: cards,
        profileDb: rpgProfileDbPath(),
        cachedAt: stored.lastSeenAt || Date.now(),
        ...await readPlayerEquipment(ownerKey, wallet)
      });
      return;
    }

    if (preferSqliteWalletCards) {
      const stored = await getStoredRpgWalletCards(wallet);
      if (stored.cards.length > 0) {
        res.json({
          success: true,
          reason: "wallet_collection_sqlite_preferred",
          stale: true,
          staleReason: "playtest_sqlite_wallet_source",
          walletAddress: wallet,
          source: "sqlite_wallet_cards_preferred",
          fallbackUsed: true,
          collectibleCount: stored.cards.length,
          totalFMV: Number(stored.cards.reduce((sum, card) => sum + card.fmvUSD, 0).toFixed(2)),
          scannedRows: stored.cards.length,
          collectibles: stored.cards,
          profileDb: rpgProfileDbPath(),
          cachedAt: stored.lastSeenAt,
          ...await readPlayerEquipment(ownerKey, wallet)
        });
        return;
      }
    }

    const result = await fetchWalletCollectibles(wallet, { force: req.query.refresh === "1" });
    if (result.success) {
      await persistRpgWalletCards(result.walletAddress, result.collectibles);
      res.json({
        ...result,
        profileDb: rpgProfileDbPath(),
        ...await readPlayerEquipment(ownerKey, result.walletAddress)
      });
      return;
    }

    const stored = await getStoredRpgWalletCards(wallet);
    if (stored.cards.length > 0) {
      res.json({
        success: true,
        reason: "wallet_collection_fetch_failed_using_profile_cache",
        stale: true,
        staleReason: result.error ?? result.reason ?? "wallet_collection_fetch_failed",
        walletAddress: wallet,
        source: "profile_wallet_cards_cache",
        fallbackUsed: true,
        collectibleCount: stored.cards.length,
        totalFMV: Number(stored.cards.reduce((sum, card) => sum + card.fmvUSD, 0).toFixed(2)),
        scannedRows: result.scannedRows,
        collectibles: stored.cards,
        profileDb: rpgProfileDbPath(),
        cachedAt: stored.lastSeenAt,
        ...await readPlayerEquipment(ownerKey, wallet)
      });
      return;
    }

    res.status(502).json({
      ...result,
      profileDb: rpgProfileDbPath(),
      cardSkillBindings: {},
      petCardLoadouts: {}
    });
  }));

  app.post("/api/rpg/wallet-cards/:walletAddress/draw", asyncRoute(async (req, res) => {
    const ownerKey = requireRpgOwner(req, res);
    if (!ownerKey) return;
    const wallet = normalizeRpgWalletAddress(req.params.walletAddress);
    if (isDefaultRpgWallet(wallet)) {
      await persistRpgWalletCards(wallet, DEFAULT_RPG_WALLET_CARDS);
    }

    const cardId = typeof req.body?.cardId === "string" ? req.body.cardId.trim() : "";
    if (!cardId) {
      res.status(400).json({ success: false, reason: "missing_card_id" });
      return;
    }

    const card = await getStoredRpgWalletCard(wallet, cardId);
    if (!card) {
      res.status(404).json({ success: false, reason: "card_not_synced", message: "Sync wallet cards before drawing this card." });
      return;
    }

    const existingMove = getRpgMoveById((await getRpgCardSkillBindings(ownerKey, wallet))[cardId]);
    if (existingMove) {
      res.json({
        success: true,
        alreadyBound: true,
        cardSkillBindings: await getRpgCardSkillBindings(ownerKey, wallet),
        petCardLoadouts: await getRpgPetCardLoadouts(ownerKey, wallet),
        entry: {
          id: `${cardId}-${existingMove.id}`,
          ticketId: walletCardTicketId(card),
          ticketLabel: walletCardTierLabel(card),
          createdAt: Date.now(),
          moves: [existingMove]
        }
      });
      return;
    }

    const storedCards = (await getStoredRpgWalletCards(wallet)).cards;
    const result = drawRpgSkillTicket(walletCardTicketId(card), { preferredElement: getRpgWalletCardElement(card, storedCards) });
    const move = result.moves[0];
    if (!move) {
      res.status(500).json({ success: false, reason: "empty_draw_result" });
      return;
    }

    const createdAt = Date.now();
    const { cardSkillBindings, alreadyBound } = await bindRpgWalletCardSkill(ownerKey, wallet, cardId, move.id, result.ticket.id);
    const persistedMove = getRpgMoveById(cardSkillBindings[cardId]);
    if (!persistedMove) throw new Error("Stored card skill is missing.");
    res.json({
      success: true,
      alreadyBound,
      cardSkillBindings,
      petCardLoadouts: await getRpgPetCardLoadouts(ownerKey, wallet),
      entry: {
        id: alreadyBound ? `${cardId}-${persistedMove.id}` : `${cardId}-${persistedMove.id}-${createdAt}`,
        ticketId: result.ticket.id,
        ticketLabel: result.ticket.label,
        createdAt,
        moves: [persistedMove]
      }
    });
  }));

  app.post("/api/rpg/pet-card-loadouts/:walletAddress/equip", asyncRoute(async (req, res) => {
    const ownerKey = requireRpgOwner(req, res);
    if (!ownerKey) return;
    const wallet = normalizeRpgWalletAddress(req.params.walletAddress);
    const petId = typeof req.body?.petId === "string" ? req.body.petId.trim() : "";
    const cardId = typeof req.body?.cardId === "string" ? req.body.cardId.trim() : "";
    const pet = RPG_STARTER_PETS.find((candidate) => candidate.id === petId);
    const move = getRpgMoveById((await getRpgCardSkillBindings(ownerKey, wallet))[cardId]);
    if (!pet || !cardId) {
      res.status(400).json({ success: false, reason: "invalid_pet_or_card" });
      return;
    }
    if (!move) {
      res.status(400).json({ success: false, reason: "card_skill_not_bound" });
      return;
    }
    if (move.element !== pet.element) {
      res.status(400).json({
        success: false,
        reason: "wrong_pet_element",
        message: `${move.name} 是${RPG_ELEMENT_META[move.element].label}屬性，只能裝到${RPG_ELEMENT_META[move.element].label}寵物。`
      });
      return;
    }
    res.json({ success: true, petCardLoadouts: await equipRpgCardToPet(ownerKey, wallet, pet.id, cardId, move.element) });
  }));

  app.post("/api/rpg/pet-card-loadouts/:walletAddress/unequip", asyncRoute(async (req, res) => {
    const ownerKey = requireRpgOwner(req, res);
    if (!ownerKey) return;
    const wallet = normalizeRpgWalletAddress(req.params.walletAddress);
    const petId = typeof req.body?.petId === "string" ? req.body.petId.trim() : "";
    const cardId = typeof req.body?.cardId === "string" ? req.body.cardId.trim() : "";
    if (!petId || !cardId) {
      res.status(400).json({ success: false, reason: "invalid_pet_or_card" });
      return;
    }
    res.json({ success: true, petCardLoadouts: await unequipRpgCardFromPet(ownerKey, wallet, petId, cardId) });
  }));
}

async function readPlayerEquipment(ownerKey: string | null, wallet: string) {
  if (!ownerKey) return { cardSkillBindings: {}, petCardLoadouts: {} };
  const [cardSkillBindings, petCardLoadouts] = await Promise.all([
    getRpgCardSkillBindings(ownerKey, wallet),
    getRpgPetCardLoadouts(ownerKey, wallet)
  ]);
  return { cardSkillBindings, petCardLoadouts };
}

function requireRpgOwner(req: Request, res: Response) {
  const origin = req.get("origin");
  if (!origin || !isAllowedGameOrigin(origin)) {
    res.status(403).json({ success: false, reason: "rpg_progression_origin_required" });
    return null;
  }
  const user = resolveHttpAuthUser(req);
  if (!user) {
    res.status(401).json({ success: false, reason: "rpg_auth_required" });
    return null;
  }
  return arenaProgressionOwnerKey(user.provider, user.id);
}

function walletCardTier(card: RpgWalletCollectible): "low" | "middle" | "high" {
  if (card.fmvUSD >= 500) return "high";
  if (card.fmvUSD >= 100) return "middle";
  return "low";
}

function walletCardTicketId(card: RpgWalletCollectible) {
  const tier = walletCardTier(card);
  if (tier === "high") return "ticket_ultimate_card";
  if (tier === "middle") return "ticket_intermediate_card";
  return "ticket_basic_card";
}

function walletCardTierLabel(card: RpgWalletCollectible) {
  const tier = walletCardTier(card);
  if (tier === "high") return "高階技能卡券";
  if (tier === "middle") return "中階技能卡券";
  return "初階技能卡券";
}

function isDefaultRpgWallet(walletAddress: string) {
  return normalizeRpgWalletAddress(walletAddress) === DEFAULT_RPG_WALLET_ADDRESS;
}

function totalWalletFmv(cards: readonly RpgWalletCollectible[]) {
  return Number(cards.reduce((sum, card) => sum + card.fmvUSD, 0).toFixed(2));
}
