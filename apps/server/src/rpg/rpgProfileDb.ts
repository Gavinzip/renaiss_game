import {
  ARENA_LOADOUT_SLOTS,
  ARENA_SKILL_CATALOG,
  CLASS_ORDER,
  RPG_STARTER_PETS,
  createEmptyArenaCatalogLoadouts,
  getArenaCatalogSkillsForClass,
  getRpgMoveById,
  type ArenaCatalogLoadout,
  type ArenaCatalogLoadouts,
  type ArenaCatalogSkill,
  type ArenaCatalogSkillId,
  type ClassId,
  type RpgElement
} from "@renaiss-game/shared";
import { profileDatabase as db } from "../db/profileDatabase";
import { drawWeightedArenaSkill } from "./arenaSkillDrawPolicy";
import type { RpgWalletCollectible } from "./walletCards";

const ARENA_SKILL_DRAW_MIN_INTERVAL_MS = 5_500;
export const ARENA_SKILL_DRAW_LIMIT = 40;

interface BindingRow {
  card_id: string;
  move_id: string;
}

interface PetLoadoutRow {
  pet_id: string;
  card_id: string;
}

interface CardRow {
  card_json: string;
}

interface StoredCardRow {
  card_json: string;
  last_seen_at: number | string;
}

interface ArenaSkillUnlockRow {
  skill_id: string;
}

interface ArenaSkillDrawStateRow {
  last_draw_at: number | string;
}

interface ArenaCatalogLoadoutRow {
  class_id: ClassId;
  skill_q: ArenaCatalogSkillId | null;
  skill_e: ArenaCatalogSkillId | null;
  skill_r: ArenaCatalogSkillId | null;
}

function now() {
  return Date.now();
}

export function normalizeRpgWalletAddress(walletAddress: unknown) {
  return String(walletAddress || "").trim().toLowerCase();
}

export function rpgProfileDbPath() {
  return db.label;
}

export function rpgProfileStorageInfo() {
  return db.health();
}

export function arenaProgressionOwnerKey(provider: "x" | "dev", userId: string) {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) throw new Error("Arena progression requires a non-empty authenticated user id.");
  return `arena-v3:${provider}:${normalizedUserId}`;
}

export async function getArenaUnlockedSkillIds(ownerKey: string, query = db.query): Promise<ArenaCatalogSkillId[]> {
  const rows = await query<ArenaSkillUnlockRow>(`
    SELECT skill_id
    FROM arena_skill_unlocks
    WHERE owner_key = $1
    ORDER BY unlocked_at ASC, skill_id ASC
  `, ownerKey);
  return rows.map((row) => row.skill_id as ArenaCatalogSkillId);
}

export async function getArenaSkillDrawAllowance(ownerKey: string, query = db.query) {
  const drawsUsed = (await getArenaUnlockedSkillIds(ownerKey, query)).length;
  return {
    drawLimit: ARENA_SKILL_DRAW_LIMIT,
    drawsRemaining: Math.max(0, ARENA_SKILL_DRAW_LIMIT - drawsUsed)
  };
}

export async function getArenaCatalogLoadouts(ownerKey: string): Promise<ArenaCatalogLoadouts> {
  const loadouts = createEmptyArenaCatalogLoadouts();
  const rows = await db.query<ArenaCatalogLoadoutRow>(`
    SELECT class_id, skill_q, skill_e, skill_r
    FROM arena_catalog_loadouts
    WHERE owner_key = $1
  `, ownerKey);
  for (const row of rows) {
    if (!CLASS_ORDER.includes(row.class_id)) continue;
    loadouts[row.class_id] = {
      skillQ: row.skill_q,
      skillE: row.skill_e,
      skillR: row.skill_r
    };
  }
  return loadouts;
}

export async function saveArenaCatalogLoadout(
  ownerKey: string,
  classId: ClassId,
  loadout: ArenaCatalogLoadout
) {
  await db.query(`
    INSERT INTO arena_catalog_loadouts (
      owner_key, class_id, skill_q, skill_e, skill_r, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT(owner_key, class_id) DO UPDATE SET
      skill_q = excluded.skill_q,
      skill_e = excluded.skill_e,
      skill_r = excluded.skill_r,
      updated_at = excluded.updated_at
  `,
    ownerKey,
    classId,
    loadout.skillQ,
    loadout.skillE,
    loadout.skillR,
    now()
  );
  return (await getArenaCatalogLoadouts(ownerKey))[classId];
}

export async function drawArenaSkill(ownerKey: string, classId: ClassId) {
  return db.transaction(ownerKey, async (query) => {
    const unlockedSkillIds = await getArenaUnlockedSkillIds(ownerKey, query);
    const owned = new Set(unlockedSkillIds);
    const candidates = getArenaCatalogSkillsForClass(classId).filter((skill) => !owned.has(skill.id));
    const drawLimitReached = owned.size >= ARENA_SKILL_DRAW_LIMIT;
    const classComplete = !drawLimitReached && candidates.length === 0;
    let skill: ArenaCatalogSkill | null = null;
    let retryAfterMs = 0;

    if (!drawLimitReached && !classComplete) {
      const [drawState] = await query<ArenaSkillDrawStateRow>(
        "SELECT last_draw_at FROM arena_skill_draw_state WHERE owner_key = $1", ownerKey
      );
      const timestamp = now();
      retryAfterMs = Math.max(0, ARENA_SKILL_DRAW_MIN_INTERVAL_MS - (timestamp - Number(drawState?.last_draw_at ?? 0)));
      if (!retryAfterMs) {
        skill = drawWeightedArenaSkill(candidates);
        if (skill) {
          await query(
            "INSERT INTO arena_skill_unlocks (owner_key, skill_id, class_id, unlocked_at) VALUES ($1, $2, $3, $4)",
            ownerKey, skill.id, classId, timestamp
          );
          await query(`
            INSERT INTO arena_skill_draw_state (owner_key, last_draw_at) VALUES ($1, $2)
            ON CONFLICT(owner_key) DO UPDATE SET last_draw_at = excluded.last_draw_at
          `, ownerKey, timestamp);
        }
      }
    }

    const unlocked = skill ? await getArenaUnlockedSkillIds(ownerKey, query) : unlockedSkillIds;
    return {
      skill,
      unlockedSkillIds: unlocked,
      classComplete,
      drawLimitReached,
      drawLimit: ARENA_SKILL_DRAW_LIMIT,
      drawsRemaining: Math.max(0, ARENA_SKILL_DRAW_LIMIT - unlocked.length),
      retryAfterMs
    };
  });
}

export async function unlockAllArenaSkills(ownerKey: string) {
  return db.transaction(ownerKey, async (query) => {
    const timestamp = now();
    const skills = ARENA_SKILL_CATALOG.filter((skill) => !skill.core);
    for (const [index, skill] of skills.entries()) {
      await query(
        "INSERT INTO arena_skill_unlocks (owner_key, skill_id, class_id, unlocked_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        ownerKey, skill.id, skill.classId, timestamp + index
      );
    }
    const unlockedSkillIds = await getArenaUnlockedSkillIds(ownerKey, query);
    return {
      unlockedSkillIds,
      drawLimit: ARENA_SKILL_DRAW_LIMIT,
      drawsRemaining: Math.max(0, ARENA_SKILL_DRAW_LIMIT - unlockedSkillIds.length)
    };
  });
}

export async function isArenaCatalogLoadoutUnlocked(
  ownerKey: string,
  loadout: ArenaCatalogLoadout
) {
  const owned = new Set(await getArenaUnlockedSkillIds(ownerKey));
  return ARENA_LOADOUT_SLOTS.every((slot) => {
    const skillId = loadout[slot];
    return typeof skillId === "string" && owned.has(skillId);
  });
}

export async function isArenaCatalogLoadoutSelectionUnlocked(
  ownerKey: string,
  loadout: ArenaCatalogLoadout
) {
  const owned = new Set(await getArenaUnlockedSkillIds(ownerKey));
  return ARENA_LOADOUT_SLOTS.every((slot) => {
    const skillId = loadout[slot];
    return skillId === null || owned.has(skillId);
  });
}

export function walletCardKey(card: Pick<RpgWalletCollectible, "tokenId" | "id">) {
  return card.tokenId || card.id;
}

export async function ensureRpgProfile(walletAddress: string, playerName = "GUEST_2AC1", query = db.query) {
  const wallet = normalizeRpgWalletAddress(walletAddress);
  const timestamp = now();
  await query(`
    INSERT INTO rpg_profiles (wallet_address, player_name, created_at, updated_at)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT(wallet_address) DO UPDATE SET updated_at = excluded.updated_at
  `, wallet, playerName, timestamp, timestamp);
}

export async function persistRpgWalletCards(walletAddress: string, cards: readonly RpgWalletCollectible[]) {
  const wallet = normalizeRpgWalletAddress(walletAddress);
  const timestamp = now();
  const cardUpsert = `
    INSERT INTO rpg_wallet_cards (
      wallet_address,
      card_id,
      token_id,
      name,
      pokemon_name,
      set_name,
      card_number,
      year,
      language,
      fmv_usd,
      image_url,
      card_json,
      first_seen_at,
      last_seen_at
    )
    VALUES __CARD_VALUES__
    ON CONFLICT(wallet_address, card_id) DO UPDATE SET
      token_id = excluded.token_id,
      name = excluded.name,
      pokemon_name = excluded.pokemon_name,
      set_name = excluded.set_name,
      card_number = excluded.card_number,
      year = excluded.year,
      language = excluded.language,
      fmv_usd = excluded.fmv_usd,
      image_url = excluded.image_url,
      card_json = excluded.card_json,
      last_seen_at = excluded.last_seen_at
  `;

  await db.transaction(wallet, async (query) => {
    await ensureRpgProfile(wallet, "GUEST_2AC1", query);
    const byId = new Map<string, RpgWalletCollectible>();
    for (const card of cards) {
      const cardId = walletCardKey(card);
      if (cardId) byId.set(cardId, card);
    }
    const entries = [...byId];
    const batchSize = 100;
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      const params = entries.slice(offset, offset + batchSize).map(([cardId, card]) => [
        wallet, cardId, card.tokenId, card.name, card.pokemonName, card.setName, card.cardNumber,
        card.year, card.language, card.fmvUSD, card.imageUrl, JSON.stringify(card), timestamp, timestamp
      ]);
      const values = params.map((row, index) =>
        "(" + row.map((_, column) => "$" + (index * row.length + column + 1)).join(", ") + ")"
      );
      await query(cardUpsert.replace("__CARD_VALUES__", values.join(", ")), ...params.flat());
    }
  });
}

export async function getStoredRpgWalletCard(walletAddress: string, cardId: string) {
  const wallet = normalizeRpgWalletAddress(walletAddress);
  const row = (await db.query<CardRow>("SELECT card_json FROM rpg_wallet_cards WHERE wallet_address = $1 AND card_id = $2", wallet, cardId))[0];
  if (!row?.card_json) return null;
  try {
    return JSON.parse(row.card_json) as RpgWalletCollectible;
  } catch {
    return null;
  }
}

export async function getStoredRpgWalletCards(walletAddress: string) {
  const wallet = normalizeRpgWalletAddress(walletAddress);
  const rows = await db.query<StoredCardRow>(`
    SELECT card_json, last_seen_at
    FROM rpg_wallet_cards
    WHERE wallet_address = $1
    ORDER BY fmv_usd DESC, LOWER(name) ASC
  `, wallet);
  const cards: RpgWalletCollectible[] = [];
  let lastSeenAt = 0;
  for (const row of rows) {
    try {
      cards.push(JSON.parse(row.card_json) as RpgWalletCollectible);
      lastSeenAt = Math.max(lastSeenAt, Number(row.last_seen_at) || 0);
    } catch {
      // Ignore corrupt rows so one bad stored card cannot break the wallet panel.
    }
  }
  return { cards, lastSeenAt };
}

export async function getRpgCardSkillBindings(ownerKey: string, walletAddress: string, query = db.query) {
  const wallet = normalizeRpgWalletAddress(walletAddress);
  const rows = await query<BindingRow>("SELECT card_id, move_id FROM rpg_player_card_skill_bindings WHERE owner_key = $1 AND wallet_address = $2", ownerKey, wallet);
  const bindings: Record<string, string> = {};
  for (const row of rows) {
    if (getRpgMoveById(row.move_id)) bindings[row.card_id] = row.move_id;
  }
  return bindings;
}

export async function getRpgPetCardLoadouts(ownerKey: string, walletAddress: string, query = db.query) {
  const wallet = normalizeRpgWalletAddress(walletAddress);
  const bindings = await getRpgCardSkillBindings(ownerKey, wallet, query);
  const rows = await query<PetLoadoutRow>(`
    SELECT pet_id, card_id
    FROM rpg_player_pet_card_loadouts
    WHERE owner_key = $1 AND wallet_address = $2
    ORDER BY pet_id, slot_index
  `, ownerKey, wallet);
  const loadouts: Record<string, string[]> = {};
  for (const pet of RPG_STARTER_PETS) {
    loadouts[pet.id] = [];
  }
  for (const row of rows) {
    const pet = RPG_STARTER_PETS.find((candidate) => candidate.id === row.pet_id);
    const move = getRpgMoveById(bindings[row.card_id]);
    if (!pet || !move || move.element !== pet.element) continue;
    loadouts[pet.id] = [...(loadouts[pet.id] ?? []), row.card_id].slice(0, 5);
  }
  return loadouts;
}

export async function bindRpgWalletCardSkill(ownerKey: string, walletAddress: string, cardId: string, moveId: string, ticketId: string) {
  const wallet = normalizeRpgWalletAddress(walletAddress);
  const timestamp = now();
  const inserted = await db.query(`
    INSERT INTO rpg_player_card_skill_bindings (owner_key, wallet_address, card_id, move_id, ticket_id, created_at)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT(owner_key, wallet_address, card_id) DO NOTHING RETURNING card_id
  `, ownerKey, wallet, cardId, moveId, ticketId, timestamp);
  return { alreadyBound: inserted.length === 0, cardSkillBindings: await getRpgCardSkillBindings(ownerKey, wallet) };
}

export async function equipRpgCardToPet(ownerKey: string, walletAddress: string, petId: string, cardId: string, expectedElement: RpgElement, maxCards = 5) {
  const wallet = normalizeRpgWalletAddress(walletAddress);
  const pet = RPG_STARTER_PETS.find((candidate) => candidate.id === petId);
  if (!pet) throw new Error("unknown_pet");
  if (pet.element !== expectedElement) throw new Error("wrong_pet_element");

  return db.transaction(`rpg:${ownerKey}:${wallet}`, async (query) => {
    const timestamp = now();
    const rows = await query<{ card_id: string }>(`
      SELECT card_id
      FROM rpg_player_pet_card_loadouts
      WHERE owner_key = $1 AND wallet_address = $2 AND pet_id = $3
      ORDER BY slot_index
    `, ownerKey, wallet, pet.id);
    const next = rows.map((row) => row.card_id).filter((id) => id !== cardId);
    next.push(cardId);

    await query("DELETE FROM rpg_player_pet_card_loadouts WHERE owner_key = $1 AND wallet_address = $2 AND card_id = $3", ownerKey, wallet, cardId);
    await query("DELETE FROM rpg_player_pet_card_loadouts WHERE owner_key = $1 AND wallet_address = $2 AND pet_id = $3", ownerKey, wallet, pet.id);
    for (const [index, id] of next.slice(-maxCards).entries()) {
      await query(`
        INSERT INTO rpg_player_pet_card_loadouts (owner_key, wallet_address, pet_id, card_id, slot_index, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, ownerKey, wallet, pet.id, id, index, timestamp);
    }
    return getRpgPetCardLoadouts(ownerKey, wallet, query);
  });
}

export async function unequipRpgCardFromPet(ownerKey: string, walletAddress: string, petId: string, cardId: string) {
  const wallet = normalizeRpgWalletAddress(walletAddress);
  return db.transaction(`rpg:${ownerKey}:${wallet}`, async (query) => {
    await query("DELETE FROM rpg_player_pet_card_loadouts WHERE owner_key = $1 AND wallet_address = $2 AND pet_id = $3 AND card_id = $4", ownerKey, wallet, petId, cardId);
    return getRpgPetCardLoadouts(ownerKey, wallet, query);
  });
}
