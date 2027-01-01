import type { ChessComProfile, ChessComStats, PlayerColor, StoredGame } from "@/types/chess";
import { formatEcoSlug, parseGamePgn } from "@/lib/chess/pgn";
import { db, ensureSeeded } from "./db";

interface RawChessComGame {
  url: string;
  pgn?: string;
  time_control?: string;
  end_time: number;
  rated?: boolean;
  time_class?: string;
  rules?: string;
  eco?: string;
  white: {
    username: string;
    rating: number;
    result: string;
  };
  black: {
    username: string;
    rating: number;
    result: string;
  };
}

const WIN_RESULTS = new Set(["win"]);
const DRAW_RESULTS = new Set([
  "agreed",
  "repetition",
  "stalemate",
  "insufficient",
  "50move",
  "timevsinsufficient",
]);

function mapChessComGame(
  raw: RawChessComGame,
  targetUsername: string,
  yearMonth: string
): StoredGame | null {
  if (!raw.pgn || (raw.rules && raw.rules !== "chess")) return null;

  const targetLower = targetUsername.toLowerCase();
  const isWhite = raw.white?.username?.toLowerCase() === targetLower;
  const isBlack = raw.black?.username?.toLowerCase() === targetLower;
  if (!isWhite && !isBlack) return null;

  const userColor: PlayerColor = isWhite ? "white" : "black";
  const userSide = isWhite ? raw.white : raw.black;
  const oppSide = isWhite ? raw.black : raw.white;

  let result: "win" | "loss" | "draw" = "loss";
  if (WIN_RESULTS.has(userSide.result)) result = "win";
  else if (DRAW_RESULTS.has(userSide.result)) result = "draw";

  const parsed = parseGamePgn(raw.pgn);
  if (parsed.movesSan.length === 0) return null;

  const eco = formatEcoSlug(raw.eco || parsed.headers.ECOUrl, parsed.headers);
  const gameIdSegment = raw.url?.split("/").pop() || `${raw.end_time}-${oppSide.username}`;
  const timeClassRaw = (raw.time_class || "other").toLowerCase();
  const timeClass: StoredGame["timeClass"] =
    timeClassRaw === "rapid" ||
    timeClassRaw === "blitz" ||
    timeClassRaw === "bullet" ||
    timeClassRaw === "daily"
      ? timeClassRaw
      : "other";

  return {
    id: `${targetLower}-${gameIdSegment}`,
    username: targetLower,
    url: raw.url,
    pgn: raw.pgn,
    endTime: raw.end_time,
    yearMonth,
    timeClass,
    timeControl: raw.time_control || "",
    rated: Boolean(raw.rated),
    rules: raw.rules || "chess",
    userColor,
    userRating: userSide.rating || 0,
    opponentName: oppSide.username || "Opponent",
    opponentRating: oppSide.rating || 0,
    result,
    termination: parsed.headers.Termination || oppSide.result || userSide.result || "",
    ecoSlug: eco.slug,
    ecoName: eco.name,
    openingMovesKey: parsed.openingMovesKey,
    movesSan: parsed.movesSan,
    clocksSec: parsed.clocksSec,
  };
}

export interface SyncProgress {
  phase: "profile" | "archives" | "done";
  mode: "recent" | "full";
  completedMonths: number;
  totalMonths: number;
  totalArchivesAvailable: number;
  syncedMonthsCount: number;
  currentMonthLabel?: string;
  gamesAdded: number;
  gamesTotalForUser: number;
  statusText: string;
}

export async function fetchProfileSummary(username: string): Promise<{
  profile: ChessComProfile;
  stats: ChessComStats;
  archives: string[];
}> {
  const clean = username.trim().toLowerCase();
  const res = await fetch(`/api/chesscom/profile?username=${encodeURIComponent(clean)}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to load Chess.com profile (${res.status})`);
  }
  const data = await res.json();
  await db.profileCache.put({
    username: clean,
    profile: data.profile,
    stats: data.stats,
    archives: data.archives || [],
    updatedAt: Date.now(),
  });
  return data;
}

function getArchiveYearMonth(url: string): string {
  const parts = url.split("/");
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

/**
 * Selects archive URLs overlapping the full last 90 days (up to 4 calendar months so
 * day 1 of a new month still loads the complete 3-month window).
 */
function selectRecentArchiveUrls(reversedNewestFirst: string[]): string[] {
  const now = new Date();
  const cutoff = new Date(Date.now() - 90 * 86400 * 1000);
  const cutoffYm = `${cutoff.getUTCFullYear()}/${String(cutoff.getUTCMonth() + 1).padStart(2, "0")}`;
  const currentYm = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

  const inWindow = reversedNewestFirst.filter((u) => {
    const ym = getArchiveYearMonth(u);
    return ym >= cutoffYm && ym <= currentYm;
  });

  if (inWindow.length > 0) return inWindow;
  return reversedNewestFirst.slice(0, 3);
}

async function fetchArchiveWithRetry(
  url: string,
  signal?: AbortSignal
): Promise<Response | null> {
  const delays = [1200, 2500, 4000];
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (signal?.aborted) return null;
    const res = await fetch(url, { signal });
    if (res.ok || res.status === 404) return res;
    if ((res.status === 429 || res.status === 502 || res.status === 503) && attempt < delays.length) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delays[attempt]);
        if (signal) {
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true }
          );
        }
      });
      continue;
    }
    return res;
  }
  return null;
}

export async function syncChessComGames(params: {
  username: string;
  mode: "recent" | "full";
  recentMonthCount?: number;
  onProgress?: (p: SyncProgress) => void;
  onMonthSaved?: () => void;
  signal?: AbortSignal;
}): Promise<{ gamesTotal: number; gamesAdded: number; syncedMonthsCount: number; totalArchivesAvailable: number }> {
  await ensureSeeded();
  const username = params.username.trim().toLowerCase();
  const modeLabel = params.mode === "full" ? "Entire History" : "Last 3 Months";

  const existingTotalStart = await db.games.where("username").equals(username).count();
  const settingsStart = await db.settings.get("singleton");
  const alreadySynced = new Set(settingsStart?.syncedMonths || []);
  const countUserSynced = () =>
    [...alreadySynced].filter((m) => m.startsWith(`${username}:`)).length;

  params.onProgress?.({
    phase: "profile",
    mode: params.mode,
    completedMonths: 0,
    totalMonths: 0,
    totalArchivesAvailable: settingsStart?.totalArchivesAvailable || 0,
    syncedMonthsCount: countUserSynced(),
    gamesAdded: 0,
    gamesTotalForUser: existingTotalStart,
    statusText: `Checking Chess.com archives for @${username}...`,
  });

  const { archives } = await fetchProfileSummary(username);
  if (archives.length === 0) {
    return {
      gamesTotal: existingTotalStart,
      gamesAdded: 0,
      syncedMonthsCount: 0,
      totalArchivesAvailable: 0,
    };
  }

  // Persist archive total immediately so UI prompts know full history scope right away
  await db.settings.update("singleton", {
    chessComUsername: username,
    totalArchivesAvailable: archives.length,
  });

  // Archives come oldest -> newest from Chess.com; reverse so newest sync first!
  const reversed = [...archives].reverse();
  const targetUrls =
    params.mode === "full"
      ? reversed
      : params.recentMonthCount
        ? reversed.slice(0, params.recentMonthCount)
        : selectRecentArchiveUrls(reversed);

  const currentUtcMonth = `${new Date().getUTCFullYear()}/${String(
    new Date().getUTCMonth() + 1
  ).padStart(2, "0")}`;

  // Always re-fetch the latest/current month; skip historical months already cached
  const urlsToFetch = targetUrls.filter((u, idx) => {
    const ym = getArchiveYearMonth(u);
    if (idx === 0 || ym === currentUtcMonth) return true;
    return !alreadySynced.has(`${username}:${ym}`);
  });

  let gamesAdded = 0;
  let totalForUser = existingTotalStart;

  if (urlsToFetch.length === 0) {
    const finalSyncedCount = countUserSynced();
    params.onProgress?.({
      phase: "done",
      mode: params.mode,
      completedMonths: 0,
      totalMonths: 0,
      totalArchivesAvailable: archives.length,
      syncedMonthsCount: finalSyncedCount,
      gamesAdded: 0,
      gamesTotalForUser: totalForUser,
      statusText: `Up to date · ${totalForUser} games loaded (${finalSyncedCount}/${archives.length} months).`,
    });
    return {
      gamesTotal: totalForUser,
      gamesAdded: 0,
      syncedMonthsCount: finalSyncedCount,
      totalArchivesAvailable: archives.length,
    };
  }

  for (let i = 0; i < urlsToFetch.length; i++) {
    if (params.signal?.aborted) break;
    const url = urlsToFetch[i];
    const parts = url.split("/");
    const year = parts[parts.length - 2];
    const month = parts[parts.length - 1];
    const ym = `${year}/${month}`;

    params.onProgress?.({
      phase: "archives",
      mode: params.mode,
      completedMonths: i,
      totalMonths: urlsToFetch.length,
      totalArchivesAvailable: archives.length,
      syncedMonthsCount: countUserSynced(),
      currentMonthLabel: ym,
      gamesAdded,
      gamesTotalForUser: totalForUser,
      statusText: `Syncing ${modeLabel} · ${ym} (${i + 1}/${urlsToFetch.length} months) · ${totalForUser} games loaded`,
    });

    const apiUrl = `/api/chesscom/archive?username=${encodeURIComponent(username)}&year=${year}&month=${month}`;
    const res = await fetchArchiveWithRetry(apiUrl, params.signal);

    if (!res) break; // aborted
    if (!res.ok) {
      // Do NOT mark this month as synced so a future retry recovers it cleanly
      continue;
    }

    const payload = await res.json();
    const rawGames: RawChessComGame[] = payload.games || [];
    const mapped = rawGames
      .map((g) => mapChessComGame(g, username, ym))
      .filter((g): g is StoredGame => g !== null);

    if (mapped.length > 0) {
      // Preserve ALL existing Stockfish analysis fields when re-fetching overlapping months
      const existingRows = await db.games.bulkGet(mapped.map((m) => m.id));
      const existingById = new Map(
        existingRows.filter((r): r is StoredGame => Boolean(r)).map((r) => [r.id, r])
      );
      const merged = mapped.map((m) => {
        const prev = existingById.get(m.id);
        if (
          prev &&
          (prev.analyzed ||
            prev.openingScanned ||
            prev.studyMistakes !== undefined ||
            prev.openingReviewMoves?.length)
        ) {
          return {
            ...m,
            analyzed: prev.analyzed,
            openingScanned: prev.openingScanned,
            openingReviewMoves: prev.openingReviewMoves,
            studyMistakes: prev.studyMistakes,
            reviewDepth: prev.reviewDepth,
            whiteAccuracy: prev.whiteAccuracy,
            blackAccuracy: prev.blackAccuracy,
            userAccuracy: prev.userAccuracy,
            estimatedWhiteElo: prev.estimatedWhiteElo,
            estimatedBlackElo: prev.estimatedBlackElo,
            maxUserEvalCp: prev.maxUserEvalCp,
            minUserEvalCp: prev.minUserEvalCp,
            counts: prev.counts,
            reviewMoves: prev.reviewMoves,
          };
        }
        return m;
      });
      await db.games.bulkPut(merged);
      const newlyAdded = mapped.filter((m) => !existingById.has(m.id)).length;
      gamesAdded += newlyAdded;
    }

    // Mark synced and persist IMMEDIATELY so pausing/refreshing keeps every month completed
    alreadySynced.add(`${username}:${ym}`);
    totalForUser = await db.games.where("username").equals(username).count();

    await db.settings.update("singleton", {
      chessComUsername: username,
      lastSyncedAt: Date.now(),
      syncedMonths: [...alreadySynced],
      totalArchivesAvailable: archives.length,
    });

    params.onProgress?.({
      phase: "archives",
      mode: params.mode,
      completedMonths: i + 1,
      totalMonths: urlsToFetch.length,
      totalArchivesAvailable: archives.length,
      syncedMonthsCount: countUserSynced(),
      currentMonthLabel: ym,
      gamesAdded,
      gamesTotalForUser: totalForUser,
      statusText: `Syncing ${modeLabel} · ${ym} (${i + 1}/${urlsToFetch.length} months) · ${totalForUser} games loaded`,
    });
    params.onMonthSaved?.();

    if (i < urlsToFetch.length - 1) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  const finalSyncedCount = countUserSynced();
  totalForUser = await db.games.where("username").equals(username).count();

  params.onProgress?.({
    phase: "done",
    mode: params.mode,
    completedMonths: urlsToFetch.length,
    totalMonths: urlsToFetch.length,
    totalArchivesAvailable: archives.length,
    syncedMonthsCount: finalSyncedCount,
    gamesAdded,
    gamesTotalForUser: totalForUser,
    statusText: `Loaded ${totalForUser} games (${finalSyncedCount}/${archives.length} months).`,
  });

  return {
    gamesTotal: totalForUser,
    gamesAdded,
    syncedMonthsCount: finalSyncedCount,
    totalArchivesAvailable: archives.length,
  };
}
