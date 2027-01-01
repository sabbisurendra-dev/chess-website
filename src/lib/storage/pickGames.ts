import type { StoredGame } from "@/types/chess";

/** Prefer the fuller source (in-memory snapshot vs. partially-written IndexedDB). */
export function pickGames(dbGames: StoredGame[], memoryGames: StoredGame[], username: string): StoredGame[] {
  const mem = memoryGames.filter((g) => g.username.toLowerCase() === username);
  return mem.length > dbGames.length ? mem : dbGames;
}
