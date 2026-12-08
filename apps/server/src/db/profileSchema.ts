export const profileSchema = `
  CREATE TABLE IF NOT EXISTS rpg_profiles (
    wallet_address TEXT PRIMARY KEY,
    player_name TEXT NOT NULL DEFAULT 'GUEST_2AC1',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rpg_wallet_cards (
    wallet_address TEXT NOT NULL,
    card_id TEXT NOT NULL,
    token_id TEXT NOT NULL,
    name TEXT NOT NULL,
    pokemon_name TEXT NOT NULL,
    set_name TEXT NOT NULL,
    card_number TEXT NOT NULL,
    year TEXT NOT NULL,
    language TEXT NOT NULL,
    fmv_usd DOUBLE PRECISION NOT NULL,
    image_url TEXT NOT NULL,
    card_json TEXT NOT NULL,
    first_seen_at BIGINT NOT NULL,
    last_seen_at BIGINT NOT NULL,
    PRIMARY KEY (wallet_address, card_id)
  );

  CREATE TABLE IF NOT EXISTS rpg_wallet_card_skill_bindings (
    wallet_address TEXT NOT NULL,
    card_id TEXT NOT NULL,
    move_id TEXT NOT NULL,
    ticket_id TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (wallet_address, card_id),
    FOREIGN KEY (wallet_address, card_id)
      REFERENCES rpg_wallet_cards(wallet_address, card_id)
      ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS rpg_pet_card_loadouts (
    wallet_address TEXT NOT NULL,
    pet_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    slot_index BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (wallet_address, pet_id, card_id),
    UNIQUE (wallet_address, pet_id, slot_index),
    FOREIGN KEY (wallet_address, card_id)
      REFERENCES rpg_wallet_cards(wallet_address, card_id)
      ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS arena_skill_unlocks (
    owner_key TEXT NOT NULL,
    skill_id TEXT NOT NULL,
    class_id TEXT NOT NULL,
    unlocked_at BIGINT NOT NULL,
    PRIMARY KEY (owner_key, skill_id)
  );

  CREATE INDEX IF NOT EXISTS arena_skill_unlocks_owner_class
    ON arena_skill_unlocks (owner_key, class_id, unlocked_at);

  CREATE TABLE IF NOT EXISTS arena_skill_draw_state (
    owner_key TEXT PRIMARY KEY,
    last_draw_at BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS arena_catalog_loadouts (
    owner_key TEXT NOT NULL,
    class_id TEXT NOT NULL,
    skill_q TEXT,
    skill_e TEXT,
    skill_r TEXT,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (owner_key, class_id)
  );
  CREATE TABLE IF NOT EXISTS rpg_player_card_skill_bindings (
    owner_key TEXT NOT NULL,
    wallet_address TEXT NOT NULL,
    card_id TEXT NOT NULL,
    move_id TEXT NOT NULL,
    ticket_id TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (owner_key, wallet_address, card_id),
    FOREIGN KEY (wallet_address, card_id)
      REFERENCES rpg_wallet_cards(wallet_address, card_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS rpg_player_pet_card_loadouts (
    owner_key TEXT NOT NULL,
    wallet_address TEXT NOT NULL,
    pet_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    slot_index INTEGER NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (owner_key, wallet_address, pet_id, card_id),
    UNIQUE (owner_key, wallet_address, pet_id, slot_index),
    FOREIGN KEY (owner_key, wallet_address, card_id)
      REFERENCES rpg_player_card_skill_bindings(owner_key, wallet_address, card_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS game_worker_health (
    id TEXT PRIMARY KEY,
    state_json TEXT NOT NULL,
    updated_at BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS x_oauth_states (
    state TEXT PRIMARY KEY,
    browser_token TEXT NOT NULL,
    code_verifier TEXT NOT NULL,
    return_to TEXT NOT NULL,
    expires_at BIGINT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS x_oauth_states_expiry ON x_oauth_states (expires_at);
`;
