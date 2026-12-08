import type { XAuthUser } from "../api/auth";

let owner: string | null = null;

export function selectPlayerStorage(user: XAuthUser) {
  const next = `${user.provider}:${encodeURIComponent(user.id)}`;
  if (owner === next) return false;
  if (owner !== null) {
    // Discard outstanding requests, sockets and in-memory state before changing identity.
    window.location.reload();
    throw new Error("Reloading the game for a different player.");
  }
  owner = next;
  return true;
}

export const playerStorage = {
  getItem(key: string) {
    return owner ? window.localStorage.getItem(`${key}:${owner}`) : null;
  },
  setItem(key: string, value: string) {
    if (!owner) throw new Error("Game progress requires an authenticated player.");
    window.localStorage.setItem(`${key}:${owner}`, value);
  },
  removeItem(key: string) {
    if (owner) window.localStorage.removeItem(`${key}:${owner}`);
  }
};
