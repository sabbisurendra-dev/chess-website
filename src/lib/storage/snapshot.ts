import type {
  AnalyzedPly,
  ChessComProfile,
  ChessComStats,
  SnapshotFilePayload,
  SnapshotMeta,
  StoredGame,
} from "@/types/chess";
import { clampEvalCp, computeEffectiveCpLoss, STUDY_DROP_THRESHOLD_CP } from "@/lib/chess/classifier";

export const DEFAULT_SNAPSHOT_USERNAME = "ssaabbbbii";
export const SNAPSHOT_SCHEMA_VERSION = 1;
const DELTA_CHUNK_SIZE = 200;

function compactPlyForSnapshot(ply: AnalyzedPly): AnalyzedPly {
  return {
    ply: ply.ply,
    moveSan: ply.moveSan,
    moveUci: ply.moveUci,
    fenBefore: ply.fenBefore,
    fenAfter: ply.fenAfter,
    evalBeforeCp: ply.evalBeforeCp,
    evalAfterCp: ply.evalAfterCp,
    ...(ply.mateBefore != null ? { mateBefore: ply.mateBefore } : {}),
    ...(ply.mateAfter != null ? { mateAfter: ply.mateAfter } : {}),
    bestMoveUci: ply.bestMoveUci,
    bestMoveSan: ply.bestMoveSan,
    pvSan: (ply.pvSan || []).slice(0, 5),
    ...(ply.refutationPvSan && ply.refutationPvSan.length > 0
      ? { refutationPvSan: ply.refutationPvSan.slice(0, 4) }
      : {}),
    cpLoss: Math.min(1000, Math.max(0, Math.round(ply.cpLoss || 0))),
    classification: ply.classification,
    coachExplanation: ply.coachExplanation || ply.shortSummary || "",
    ...(ply.isForced ? { isForced: true } : {}),
    ...(ply.clockRemainingSec != null ? { clockRemainingSec: ply.clockRemainingSec } : {}),
    phase: ply.phase,
    ...(ply.motif ? { motif: ply.motif } : {}),
  };
}

/**
 * Strips bulky PGN text and non-mistake plies while keeping ALL user plies with >= -1.5 eval drop
 * so the full multi-year pre-analyzed archive fits comfortably in a fast compressed snapshot.
 */
export function compactGameForSnapshot(g: StoredGame): StoredGame {
  const sourcePlies =
    g.reviewMoves && g.reviewMoves.length > 0
      ? g.reviewMoves
      : g.studyMistakes && g.studyMistakes.length > 0
        ? g.studyMistakes
        : g.openingReviewMoves || [];

  const studyMistakes: AnalyzedPly[] = [];
  for (const ply of sourcePlies) {
    const moverColor = ply.ply % 2 === 1 ? "white" : "black";
    if (moverColor !== g.userColor) continue;
    if (!ply.bestMoveUci || ply.bestMoveUci === ply.moveUci) continue;
    const { cpLoss } = computeEffectiveCpLoss({
      moverColor,
      evalBeforeCp: ply.evalBeforeCp,
      evalAfterCp: ply.evalAfterCp,
      mateBefore: ply.mateBefore,
      mateAfter: ply.mateAfter,
    });
    if (cpLoss < STUDY_DROP_THRESHOLD_CP) continue;
    studyMistakes.push(compactPlyForSnapshot({ ...ply, cpLoss }));
  }

  return {
    id: g.id,
    username: g.username,
    url: g.url,
    pgn: "",
    endTime: g.endTime,
    yearMonth: g.yearMonth,
    timeClass: g.timeClass,
    timeControl: g.timeControl,
    rated: g.rated,
    rules: g.rules,
    userColor: g.userColor,
    userRating: g.userRating,
    opponentName: g.opponentName,
    opponentRating: g.opponentRating,
    result: g.result,
    termination: g.termination,
    ecoSlug: g.ecoSlug,
    ecoName: g.ecoName,
    openingMovesKey: g.openingMovesKey,
    movesSan: g.movesSan,
    clocksSec: g.clocksSec || [],
    ...(g.analyzed ? { analyzed: true } : {}),
    ...(g.openingScanned || g.analyzed ? { openingScanned: true } : {}),
    ...(g.analyzed || g.studyMistakes !== undefined ? { studyMistakes } : {}),
    ...(g.reviewDepth != null ? { reviewDepth: g.reviewDepth } : {}),
    ...(g.whiteAccuracy != null ? { whiteAccuracy: g.whiteAccuracy } : {}),
    ...(g.blackAccuracy != null ? { blackAccuracy: g.blackAccuracy } : {}),
    ...(g.userAccuracy != null ? { userAccuracy: g.userAccuracy } : {}),
    ...(g.estimatedWhiteElo != null ? { estimatedWhiteElo: g.estimatedWhiteElo } : {}),
    ...(g.estimatedBlackElo != null ? { estimatedBlackElo: g.estimatedBlackElo } : {}),
    ...(typeof g.maxUserEvalCp === "number" ? { maxUserEvalCp: clampEvalCp(g.maxUserEvalCp) } : {}),
    ...(typeof g.minUserEvalCp === "number" ? { minUserEvalCp: clampEvalCp(g.minUserEvalCp) } : {}),
    ...(g.counts ? { counts: g.counts } : {}),
  };
}

export function hydrateSnapshotGame(g: StoredGame): StoredGame {
  if (!g.studyMistakes || g.studyMistakes.length === 0) return g;
  return {
    ...g,
    studyMistakes: g.studyMistakes.map((m) => ({
      ...m,
      shortSummary: m.shortSummary || m.coachExplanation,
    })),
  };
}

function gameAnalysisRank(g: StoredGame): number {
  let score = 0;
  if (g.analyzed) score += 100;
  if (g.reviewMoves && g.reviewMoves.length > 0) score += 50;
  if (g.studyMistakes !== undefined) score += 25;
  if (g.openingScanned) score += 10;
  if (g.reviewDepth) score += Math.min(24, g.reviewDepth);
  return score;
}

export function mergeGamesById(existing: StoredGame[], incoming: StoredGame[]): StoredGame[] {
  const byId = new Map<string, StoredGame>();
  for (const g of existing) {
    byId.set(g.id, g);
  }
  for (const g of incoming) {
    const prev = byId.get(g.id);
    if (!prev) {
      byId.set(g.id, g);
      continue;
    }
    const prevRank = gameAnalysisRank(prev);
    const nextRank = gameAnalysisRank(g);
    if (nextRank > prevRank) {
      byId.set(g.id, {
        ...prev,
        ...g,
        pgn: g.pgn || prev.pgn || "",
        studyMistakes:
          g.studyMistakes !== undefined ? g.studyMistakes : prev.studyMistakes,
        counts: g.counts || prev.counts,
      });
    } else if (nextRank === prevRank && g.studyMistakes !== undefined) {
      byId.set(g.id, {
        ...prev,
        ...g,
        pgn: g.pgn || prev.pgn || "",
      });
    }
  }
  return [...byId.values()].sort((a, b) => b.endTime - a.endTime);
}

export function sliceGamesByWindow(
  allGames: StoredGame[],
  nowSec = Math.floor(Date.now() / 1000)
): { all: StoredGame[]; "90d": StoredGame[]; "30d": StoredGame[] } {
  const cutoff90 = nowSec - 90 * 86400;
  const cutoff30 = nowSec - 30 * 86400;
  return {
    all: allGames,
    "90d": allGames.filter((g) => g.endTime >= cutoff90),
    "30d": allGames.filter((g) => g.endTime >= cutoff30),
  };
}

export async function fetchSnapshotMeta(username: string): Promise<SnapshotMeta | null> {
  const clean = username.trim().toLowerCase();
  if (clean !== DEFAULT_SNAPSHOT_USERNAME) return null;
  try {
    const res = await fetch(
      `/api/snapshot?username=${encodeURIComponent(clean)}&scope=meta`,
      { cache: "no-store" }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as SnapshotMeta;
    if (!data || !data.files?.all || !data.updatedAt) return null;
    return data;
  } catch {
    return null;
  }
}

export async function fetchSnapshotGames(fileUrl: string): Promise<SnapshotFilePayload> {
  const res = await fetch(fileUrl, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`Failed to fetch saved snapshot (${res.status})`);
  }

  const buffer = await res.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

  let jsonText: string;
  if (isGzip && typeof DecompressionStream !== "undefined") {
    const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
    jsonText = await new Response(stream).text();
  } else {
    jsonText = new TextDecoder().decode(bytes);
  }

  const payload = JSON.parse(jsonText) as SnapshotFilePayload;
  return {
    ...payload,
    games: Array.isArray(payload.games) ? payload.games.map(hydrateSnapshotGame) : [],
  };
}

export async function saveSnapshotDelta(params: {
  username: string;
  games: StoredGame[];
  syncedMonths: string[];
  totalArchivesAvailable: number;
  profile?: ChessComProfile;
  stats?: ChessComStats;
}): Promise<SnapshotMeta | null> {
  const clean = params.username.trim().toLowerCase();
  if (clean !== DEFAULT_SNAPSHOT_USERNAME) return null;

  const compacted = params.games.map(compactGameForSnapshot);
  const chunks: StoredGame[][] = [];
  if (compacted.length === 0) {
    chunks.push([]);
  } else {
    for (let i = 0; i < compacted.length; i += DELTA_CHUNK_SIZE) {
      chunks.push(compacted.slice(i, i + DELTA_CHUNK_SIZE));
    }
  }

  let latestMeta: SnapshotMeta | null = null;
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const res = await fetch("/api/snapshot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: clean,
        games: chunks[i],
        syncedMonths: params.syncedMonths,
        totalArchivesAvailable: params.totalArchivesAvailable,
        ...(isLast && params.profile ? { profile: params.profile } : {}),
        ...(isLast && params.stats ? { stats: params.stats } : {}),
      }),
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.error || `Failed to save snapshot (${res.status})`);
    }
    latestMeta = (await res.json()) as SnapshotMeta;
  }

  return latestMeta;
}
