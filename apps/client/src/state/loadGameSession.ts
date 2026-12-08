import { fetchXAuthSession } from "../api/auth";
import { loadArenaCatalogLoadouts } from "./arenaCatalogLoadoutStorage";
import { loadArenaLoadouts } from "./arenaLoadoutStorage";
import { useHudStore } from "./hudStore";
import { selectPlayerStorage } from "./playerStorage";
import { useRpgStore } from "./rpgStore";

export async function loadGameSession() {
  const session = await fetchXAuthSession();
  if (session.authenticated && session.user && selectPlayerStorage(session.user)) {
    await useRpgStore.persist.rehydrate();
    useHudStore.setState({
      arenaLoadouts: loadArenaLoadouts(),
      arenaCatalogLoadouts: loadArenaCatalogLoadouts()
    });
  }
  return session;
}
