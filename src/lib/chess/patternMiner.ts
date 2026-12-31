import { Chess } from "chess.js";
import type {
  OpeningSummary,
  PatternFamily,
  PersonalBlunderPuzzle,
  PlayerColor,
  RepertoireNode,
  StoredGame,
} from "@/types/chess";
import { classifyBlunderMotif } from "./coach";
import { normalizeFen, START_FEN } from "./fen";

export interface OpeningLeak {
  ecoSlug: string;
  ecoName: string;
  userColor: PlayerColor;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  winRate: number;
  leakScore: number; // higher = more urgent to fix (frequent + low score)
  sampleMoves: string;
  recentGameId: string;
}

export interface TreeMoveStat {
  san: string;
  uci: string;
  nextNormFen: string;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  winRate: number;
  avgOpponentRating: number;
}

export interface PhaseClockDiagnostics {
  totalGames: number;
  analyzedGames: number;
  avgAccuracy: number | null;
  timeTroubleLosses: number; // lost with < 20s left on clock
  quickLossesUnder20Moves: number;
  winsByColor: {
    white: { games: number; wins: number; draws: number; losses: number; winRate: number };
    black: { games: number; wins: number; draws: number; losses: number; winRate: number };
  };
  byTimeClass: Record<string, { games: number; wins: number; draws: number; losses: number; winRate: number }>;
  blundersByPhase: { opening: number; middlegame: number; endgame: number };
  recurringPatterns: string[];
}

export function detectOpeningLeaks(games: StoredGame[], minGames = 2): OpeningLeak[] {
  const buckets = new Map<
    string,
    {
      ecoSlug: string;
      ecoName: string;
      userColor: PlayerColor;
      games: number;
      wins: number;
      draws: number;
      losses: number;
      sampleMoves: string;
      recentGameId: string;
      recentTime: number;
    }
  >();

  for (const g of games) {
    const key = `${g.userColor}:${g.ecoName}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        ecoSlug: g.ecoSlug,
        ecoName: g.ecoName,
        userColor: g.userColor,
        games: 0,
        wins: 0,
        draws: 0,
        losses: 0,
        sampleMoves: g.openingMovesKey,
        recentGameId: g.id,
        recentTime: g.endTime,
      };
      buckets.set(key, b);
    }
    b.games++;
    if (g.result === "win") b.wins++;
    else if (g.result === "draw") b.draws++;
    else b.losses++;

    if (g.endTime > b.recentTime) {
      b.recentTime = g.endTime;
      b.recentGameId = g.id;
    }
  }

  const leaks: OpeningLeak[] = [];
  for (const b of buckets.values()) {
    if (b.games < minGames) continue;
    const score = (b.wins + b.draws * 0.5) / b.games;
    const winRate = Math.round(score * 100);
    // Leak score favors openings played often with < 50% score
    const deficit = Math.max(0, 0.52 - score);
    const leakScore = Math.round(deficit * Math.sqrt(b.games) * 1000) / 10;
    leaks.push({
      ecoSlug: b.ecoSlug,
      ecoName: b.ecoName,
      userColor: b.userColor,
      games: b.games,
      wins: b.wins,
      draws: b.draws,
      losses: b.losses,
      winRate,
      leakScore,
      sampleMoves: b.sampleMoves,
      recentGameId: b.recentGameId,
    });
  }

  return leaks.sort((a, b) => b.leakScore - a.leakScore || b.games - a.games);
}

/**
 * OpeningTree-style personal position explorer across synced Chess.com games.
 */
export function buildPersonalTreeAtFen(
  games: StoredGame[],
  targetFen: string,
  colorFilter?: PlayerColor | "all",
  maxPlies = 16
): { totalReached: number; moves: TreeMoveStat[] } {
  const targetNorm = normalizeFen(targetFen || START_FEN);
  const stats = new Map<
    string,
    {
      san: string;
      uci: string;
      nextNormFen: string;
      games: number;
      wins: number;
      draws: number;
      losses: number;
      oppRatingSum: number;
    }
  >();

  let totalReached = 0;

  // Performance cap: scan up to 600 most recent matching games synchronously for instant UI
  const filtered = games
    .filter((g) => (colorFilter && colorFilter !== "all" ? g.userColor === colorFilter : true))
    .slice(0, 600);

  for (const g of filtered) {
    const chess = new Chess();
    if (targetNorm === normalizeFen(START_FEN)) {
      totalReached++;
      const firstSan = g.movesSan[0];
      if (!firstSan) continue;
      const mv = chess.move(firstSan);
      if (!mv) continue;
      const uci = `${mv.from}${mv.to}${mv.promotion || ""}`;
      recordMove(stats, mv.san, uci, normalizeFen(chess.fen()), g);
      continue;
    }

    for (let i = 0; i < Math.min(g.movesSan.length, maxPlies); i++) {
      const mv = chess.move(g.movesSan[i]);
      if (!mv) break;
      if (normalizeFen(chess.fen()) === targetNorm) {
        totalReached++;
        const nextSan = g.movesSan[i + 1];
        if (!nextSan) break;
        const nextMv = chess.move(nextSan);
        if (!nextMv) break;
        const uci = `${nextMv.from}${nextMv.to}${nextMv.promotion || ""}`;
        recordMove(stats, nextMv.san, uci, normalizeFen(chess.fen()), g);
        break;
      }
    }
  }

  const moves: TreeMoveStat[] = [...stats.values()]
    .map((s) => ({
      san: s.san,
      uci: s.uci,
      nextNormFen: s.nextNormFen,
      games: s.games,
      wins: s.wins,
      draws: s.draws,
      losses: s.losses,
      winRate: Math.round(((s.wins + s.draws * 0.5) / s.games) * 100),
      avgOpponentRating: Math.round(s.oppRatingSum / s.games),
    }))
    .sort((a, b) => b.games - a.games);

  return { totalReached, moves };
}

function recordMove(
  stats: Map<
    string,
    {
      san: string;
      uci: string;
      nextNormFen: string;
      games: number;
      wins: number;
      draws: number;
      losses: number;
      oppRatingSum: number;
    }
  >,
  san: string,
  uci: string,
  nextNormFen: string,
  g: StoredGame
) {
  let entry = stats.get(uci);
  if (!entry) {
    entry = {
      san,
      uci,
      nextNormFen,
      games: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      oppRatingSum: 0,
    };
    stats.set(uci, entry);
  }
  entry.games++;
  entry.oppRatingSum += g.opponentRating || 0;
  if (g.result === "win") entry.wins++;
  else if (g.result === "draw") entry.draws++;
  else entry.losses++;
}

export function analyzePhaseAndClock(games: StoredGame[]): PhaseClockDiagnostics {
  const white = { games: 0, wins: 0, draws: 0, losses: 0, winRate: 0 };
  const black = { games: 0, wins: 0, draws: 0, losses: 0, winRate: 0 };
  const byTimeClass: PhaseClockDiagnostics["byTimeClass"] = {};
  const blundersByPhase = { opening: 0, middlegame: 0, endgame: 0 };

  let timeTroubleLosses = 0;
  let quickLossesUnder20Moves = 0;
  let analyzedGames = 0;
  let accSum = 0;

  for (const g of games) {
    const colorBucket = g.userColor === "white" ? white : black;
    colorBucket.games++;
    if (g.result === "win") colorBucket.wins++;
    else if (g.result === "draw") colorBucket.draws++;
    else colorBucket.losses++;

    if (!byTimeClass[g.timeClass]) {
      byTimeClass[g.timeClass] = { games: 0, wins: 0, draws: 0, losses: 0, winRate: 0 };
    }
    const tc = byTimeClass[g.timeClass];
    tc.games++;
    if (g.result === "win") tc.wins++;
    else if (g.result === "draw") tc.draws++;
    else tc.losses++;

    if (g.result === "loss") {
      if (g.movesSan.length <= 40) quickLossesUnder20Moves++;
      const userClocks = g.clocksSec.filter((_, idx) =>
        g.userColor === "white" ? idx % 2 === 0 : idx % 2 === 1
      );
      const lastClock = userClocks[userClocks.length - 1];
      if (lastClock != null && lastClock >= 0 && lastClock < 20) {
        timeTroubleLosses++;
      }
    }

    if (g.analyzed && g.userAccuracy != null) {
      analyzedGames++;
      accSum += g.userAccuracy;
      for (const ply of g.reviewMoves || []) {
        const plyColor: PlayerColor = ply.ply % 2 === 1 ? "white" : "black";
        if (plyColor === g.userColor && (ply.classification === "blunder" || ply.classification === "mistake")) {
          blundersByPhase[ply.phase]++;
        }
      }
    }
  }

  white.winRate = white.games ? Math.round(((white.wins + white.draws * 0.5) / white.games) * 100) : 0;
  black.winRate = black.games ? Math.round(((black.wins + black.draws * 0.5) / black.games) * 100) : 0;
  for (const tc of Object.values(byTimeClass)) {
    tc.winRate = tc.games ? Math.round(((tc.wins + tc.draws * 0.5) / tc.games) * 100) : 0;
  }

  const recurringPatterns: string[] = [];
  if (games.length > 0) {
    if (white.games > 0 && black.games > 0 && white.winRate - black.winRate >= 8) {
      recurringPatterns.push(
        `Stronger as White (${white.winRate}% score) than Black (${black.winRate}%). Sharpening your ...f5 counter-gambits and King's Indian replies against 1.d4/1.c4 offers immediate Elo gain.`
      );
    } else if (black.games > 0 && white.games > 0 && black.winRate - white.winRate >= 8) {
      recurringPatterns.push(
        `Stronger as Black (${black.winRate}%) than White (${white.winRate}%). Consolidating your 1.e4 Nc3+f4 (Vienna + Grand Prix) move orders will boost White conversion.`
      );
    }

    if (timeTroubleLosses > 0) {
      const pct = Math.round((timeTroubleLosses / Math.max(1, white.losses + black.losses)) * 100);
      recurringPatterns.push(
        `${timeTroubleLosses} losses (${pct}% of losses) occurred with under 20 seconds left on the clock — daily opening drills will save critical opening minutes.`
      );
    }

    if (quickLossesUnder20Moves > 0) {
      recurringPatterns.push(
        `${quickLossesUnder20Moves} games ended in losses within 20 moves — review those games in Stockfish & save opponent traps into your Opening Prep.`
      );
    }
  }

  return {
    totalGames: games.length,
    analyzedGames,
    avgAccuracy: analyzedGames > 0 ? Math.round((accSum / analyzedGames) * 10) / 10 : null,
    timeTroubleLosses,
    quickLossesUnder20Moves,
    winsByColor: { white, black },
    byTimeClass,
    blundersByPhase,
    recurringPatterns,
  };
}

export interface FrequencyBucket {
  games: number;
  wins: number;
  draws: number;
  losses: number;
  winRate: number;
}

export interface UserPlayedOpeningStat extends FrequencyBucket {
  ecoName: string;
  ecoSlug: string;
  userColor: PlayerColor;
  sampleMoves: string[];
  recentGameId: string;
}

/**
 * Checks whether a game qualifies as a "Thrown Win" (reached >= thresholdCp from user's POV, then lost).
 */
export function getGameMaxUserEvalCp(g: StoredGame): number | null {
  if (typeof g.maxUserEvalCp === "number") return g.maxUserEvalCp;
  if (!g.reviewMoves || g.reviewMoves.length === 0) return null;
  let best = -10000;
  for (const ply of g.reviewMoves) {
    const pov = g.userColor === "white" ? ply.evalAfterCp : -ply.evalAfterCp;
    if (pov > best) best = pov;
  }
  return best === -10000 ? null : best;
}

export function isThrownWin(g: StoredGame, thresholdCp = 300): boolean {
  if (g.result !== "loss") return false;
  const maxCp = getGameMaxUserEvalCp(g);
  return maxCp != null && maxCp >= thresholdCp;
}

const OPENING_MATCH_TOKENS: Record<string, string[]> = {
  "vienna-gambit": ["vienna gambit", "vienna game"],
  "vienna-bc4": ["vienna game", "bishop's opening", "vienna"],
  "grand-prix-attack": ["grand prix", "closed sicilian", "sicilian"],
  "caro-kann-two-knights": ["caro-kann", "two knights"],
  "latvian-gambit": ["latvian"],
  "rousseau-gambit": ["rousseau", "italian"],
  "jaenisch-schliemann": ["schliemann", "jaenisch", "ruy lopez"],
  "kings-indian-defense": ["king's indian", "kings indian", "pirc"],
  "kid-setup-vs-english": ["english", "king's indian"],
  "f5-vs-english": ["english", "dutch"],
};

function gameMatchesOpening(g: StoredGame, op: OpeningSummary): boolean {
  if (g.userColor !== op.color) return false;

  // 1. Exact move prefix match (first 4-6 plies)
  const prefixLen = Math.min(op.startMovesSan.length, 6);
  if (prefixLen >= 3 && g.movesSan.length >= prefixLen) {
    let allMatch = true;
    for (let i = 0; i < prefixLen; i++) {
      if (g.movesSan[i] !== op.startMovesSan[i]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return true;
  }

  // 2. ECO name token match
  const ecoLower = `${g.ecoName} ${g.ecoSlug}`.toLowerCase();
  const tokens = OPENING_MATCH_TOKENS[op.id];
  if (tokens) {
    if (op.id === "grand-prix-attack") {
      return (
        ecoLower.includes("grand prix") ||
        (g.movesSan[0] === "e4" && g.movesSan[1] === "c5" && g.movesSan[2] === "Nc3")
      );
    }
    if (op.id === "vienna-gambit" || op.id === "vienna-bc4") {
      return (
        ecoLower.includes("vienna") ||
        (g.movesSan[0] === "e4" && g.movesSan[1] === "e5" && g.movesSan[2] === "Nc3")
      );
    }
    return tokens.some((t) => ecoLower.includes(t));
  }

  const nameFirst = op.name.toLowerCase().split("—")[0]?.trim();
  return Boolean(nameFirst && nameFirst.length >= 4 && ecoLower.includes(nameFirst));
}

export function computeOpeningFrequencies(
  games: StoredGame[],
  families: PatternFamily[],
  openings: OpeningSummary[]
): {
  byOpeningId: Record<string, FrequencyBucket>;
  byFamilyId: Record<string, FrequencyBucket>;
  userMostPlayed: UserPlayedOpeningStat[];
} {
  const byOpeningId: Record<string, FrequencyBucket> = {};
  const byFamilyId: Record<string, FrequencyBucket> = {};

  for (const op of openings) {
    byOpeningId[op.id] = { games: 0, wins: 0, draws: 0, losses: 0, winRate: 0 };
  }
  for (const fam of families) {
    byFamilyId[fam.id] = { games: 0, wins: 0, draws: 0, losses: 0, winRate: 0 };
  }

  for (const g of games) {
    const matchedFamilies = new Set<string>();
    for (const op of openings) {
      if (gameMatchesOpening(g, op)) {
        const b = byOpeningId[op.id];
        b.games++;
        if (g.result === "win") b.wins++;
        else if (g.result === "draw") b.draws++;
        else b.losses++;
        matchedFamilies.add(op.familyId);
      }
    }
    for (const famId of matchedFamilies) {
      const fb = byFamilyId[famId];
      if (!fb) continue;
      fb.games++;
      if (g.result === "win") fb.wins++;
      else if (g.result === "draw") fb.draws++;
      else fb.losses++;
    }
  }

  for (const b of Object.values(byOpeningId)) {
    b.winRate = b.games ? Math.round(((b.wins + b.draws * 0.5) / b.games) * 100) : 0;
  }
  for (const fb of Object.values(byFamilyId)) {
    fb.winRate = fb.games ? Math.round(((fb.wins + fb.draws * 0.5) / fb.games) * 100) : 0;
  }

  // Group all played games by userColor + ecoName for "Most Played in Your Games"
  const playedMap = new Map<
    string,
    {
      ecoName: string;
      ecoSlug: string;
      userColor: PlayerColor;
      games: number;
      wins: number;
      draws: number;
      losses: number;
      sampleMoves: string[];
      recentGameId: string;
      recentTime: number;
    }
  >();

  for (const g of games) {
    const key = `${g.userColor}:${g.ecoName}`;
    let cur = playedMap.get(key);
    if (!cur) {
      cur = {
        ecoName: g.ecoName,
        ecoSlug: g.ecoSlug,
        userColor: g.userColor,
        games: 0,
        wins: 0,
        draws: 0,
        losses: 0,
        sampleMoves: g.movesSan.slice(0, 8),
        recentGameId: g.id,
        recentTime: g.endTime,
      };
      playedMap.set(key, cur);
    }
    cur.games++;
    if (g.result === "win") cur.wins++;
    else if (g.result === "draw") cur.draws++;
    else cur.losses++;
    if (g.endTime > cur.recentTime) {
      cur.recentTime = g.endTime;
      cur.recentGameId = g.id;
      cur.sampleMoves = g.movesSan.slice(0, 8);
    }
  }

  const userMostPlayed: UserPlayedOpeningStat[] = [...playedMap.values()]
    .map((p) => ({
      ecoName: p.ecoName,
      ecoSlug: p.ecoSlug,
      userColor: p.userColor,
      games: p.games,
      wins: p.wins,
      draws: p.draws,
      losses: p.losses,
      winRate: Math.round(((p.wins + p.draws * 0.5) / p.games) * 100),
      sampleMoves: p.sampleMoves,
      recentGameId: p.recentGameId,
    }))
    .sort((a, b) => b.games - a.games || b.winRate - a.winRate);

  return { byOpeningId, byFamilyId, userMostPlayed };
}

export interface OpeningEvalDropLeak {
  key: string;
  normFenBefore: string;
  fenBefore: string;
  moveNumber: number;
  userColor: PlayerColor;
  movesBeforeSan: string[];
  playedMoveSan: string;
  playedMoveUci: string;
  bestMoveSan: string;
  bestMoveUci: string;
  pvSan: string[];
  refutationPvSan: string[];
  occurrences: number;
  avgDropCp: number;
  maxDropCp: number;
  motif: string;
  openingName: string;
  familyId: string | null;
  isRepertoireDeviation: boolean;
  expectedPrepMoves: string[];
  sampleGameId: string;
  sampleGameUrl: string;
  samplePly: number;
  gameIds: string[];
  coachSummary: string;
}

export function detectOpeningEvalDrops(
  games: StoredGame[],
  repertoireNodes: Map<string, RepertoireNode>,
  options?: { maxMove?: number; minDropCp?: number; families?: PatternFamily[]; openings?: OpeningSummary[] }
): OpeningEvalDropLeak[] {
  const maxPly = (options?.maxMove ?? 10) * 2;
  const minDropCp = options?.minDropCp ?? 150;
  const openings = options?.openings || [];

  const buckets = new Map<
    string,
    {
      normFenBefore: string;
      fenBefore: string;
      moveNumber: number;
      userColor: PlayerColor;
      movesBeforeSan: string[];
      playedMoveSan: string;
      playedMoveUci: string;
      bestMoveSan: string;
      bestMoveUci: string;
      pvSan: string[];
      refutationPvSan: string[];
      dropSum: number;
      maxDropCp: number;
      occurrences: number;
      motif: string;
      openingName: string;
      familyId: string | null;
      isRepertoireDeviation: boolean;
      expectedPrepMoves: string[];
      sampleGameId: string;
      sampleGameUrl: string;
      samplePly: number;
      sampleTime: number;
      gameIds: string[];
      coachSummary: string;
    }
  >();

  for (const g of games) {
    const sourcePlies = g.reviewMoves && g.reviewMoves.length > 0 ? g.reviewMoves : g.openingReviewMoves;
    if (!sourcePlies || sourcePlies.length === 0) continue;

    let matchedFamilyId: string | null = null;
    for (const op of openings) {
      if (gameMatchesOpening(g, op)) {
        matchedFamilyId = op.familyId;
        break;
      }
    }

    for (const ply of sourcePlies) {
      if (ply.ply > maxPly) continue;
      const moverColor: PlayerColor = ply.ply % 2 === 1 ? "white" : "black";
      if (moverColor !== g.userColor) continue;

      const signedDrop =
        moverColor === "white"
          ? ply.evalBeforeCp - ply.evalAfterCp
          : ply.evalAfterCp - ply.evalBeforeCp;
      const dropCp = Math.max(ply.cpLoss || 0, signedDrop);

      if (dropCp < minDropCp) continue;
      if (!ply.bestMoveUci || ply.bestMoveUci === ply.moveUci) continue;

      const normFenBefore = normalizeFen(ply.fenBefore);
      const repNode = repertoireNodes.get(normFenBefore);
      const repEdgesForColor = repNode
        ? repNode.edges.filter((e) => {
            const matchedOp = openings.find((o) => o.id === e.openingId);
            return matchedOp ? matchedOp.color === g.userColor : true;
          })
        : [];
      const isRepMatch = repEdgesForColor.some(
        (e) => e.uci === ply.moveUci || e.san === ply.moveSan
      );
      const isRepertoireDeviation = repEdgesForColor.length > 0 && !isRepMatch;
      const expectedPrepMoves = [...new Set(repEdgesForColor.map((e) => e.san))];

      const key = `${normFenBefore}::${ply.moveSan}`;
      const existing = buckets.get(key);
      if (existing) {
        existing.occurrences++;
        existing.dropSum += dropCp;
        if (dropCp > existing.maxDropCp) {
          existing.maxDropCp = dropCp;
        }
        if (!existing.gameIds.includes(g.id)) {
          existing.gameIds.push(g.id);
        }
        if (g.endTime > existing.sampleTime) {
          existing.sampleTime = g.endTime;
          existing.sampleGameId = g.id;
          existing.sampleGameUrl = g.url;
          existing.samplePly = ply.ply;
        }
        if (isRepertoireDeviation) {
          existing.isRepertoireDeviation = true;
          existing.expectedPrepMoves = expectedPrepMoves;
        }
        if (!existing.familyId && matchedFamilyId) {
          existing.familyId = matchedFamilyId;
        }
      } else {
        const moveNumber = Math.ceil(ply.ply / 2);
        const motif = classifyBlunderMotif({
          fenBefore: ply.fenBefore,
          fenAfter: ply.fenAfter,
          moveUci: ply.moveUci,
          bestMoveUci: ply.bestMoveUci,
          pvSan: ply.pvSan || [],
          refutationPvSan: ply.refutationPvSan || [],
          moverColor,
          phase: ply.phase || "opening",
        });

        const famFromEdge = repEdgesForColor[0]?.familyId || null;
        buckets.set(key, {
          normFenBefore,
          fenBefore: ply.fenBefore,
          moveNumber,
          userColor: g.userColor,
          movesBeforeSan: g.movesSan.slice(0, Math.max(0, ply.ply - 1)),
          playedMoveSan: ply.moveSan,
          playedMoveUci: ply.moveUci,
          bestMoveSan: ply.bestMoveSan || ply.bestMoveUci,
          bestMoveUci: ply.bestMoveUci,
          pvSan: ply.pvSan || [],
          refutationPvSan: ply.refutationPvSan || [],
          dropSum: dropCp,
          maxDropCp: dropCp,
          occurrences: 1,
          motif,
          openingName: repEdgesForColor[0]?.openingName || g.ecoName,
          familyId: famFromEdge || matchedFamilyId,
          isRepertoireDeviation,
          expectedPrepMoves,
          sampleGameId: g.id,
          sampleGameUrl: g.url,
          samplePly: ply.ply,
          sampleTime: g.endTime,
          gameIds: [g.id],
          coachSummary: ply.shortSummary || ply.coachExplanation || `Better was ${ply.bestMoveSan}.`,
        });
      }
    }
  }

  return [...buckets.entries()]
    .map(([key, b]) => ({
      key,
      normFenBefore: b.normFenBefore,
      fenBefore: b.fenBefore,
      moveNumber: b.moveNumber,
      userColor: b.userColor,
      movesBeforeSan: b.movesBeforeSan,
      playedMoveSan: b.playedMoveSan,
      playedMoveUci: b.playedMoveUci,
      bestMoveSan: b.bestMoveSan,
      bestMoveUci: b.bestMoveUci,
      pvSan: b.pvSan,
      refutationPvSan: b.refutationPvSan,
      occurrences: b.occurrences,
      avgDropCp: Math.round(b.dropSum / b.occurrences),
      maxDropCp: Math.round(b.maxDropCp),
      motif: b.motif,
      openingName: b.openingName,
      familyId: b.familyId,
      isRepertoireDeviation: b.isRepertoireDeviation,
      expectedPrepMoves: b.expectedPrepMoves,
      sampleGameId: b.sampleGameId,
      sampleGameUrl: b.sampleGameUrl,
      samplePly: b.samplePly,
      gameIds: b.gameIds,
      coachSummary: b.coachSummary,
    }))
    .sort((a, b) => b.occurrences * b.avgDropCp - a.occurrences * a.avgDropCp);
}

export interface PersonalMistakeInstance {
  id: string;
  gameId: string;
  gameUrl: string;
  playedAt: number;
  ply: number;
  moveNumber: number;
  userColor: PlayerColor;
  fenBefore: string;
  fenAfter: string;
  playedMoveSan: string;
  playedMoveUci: string;
  bestMoveSan: string;
  bestMoveUci: string;
  pvSan: string[];
  refutationPvSan: string[];
  cpLoss: number;
  motif: string;
  phase: "opening" | "middlegame" | "endgame";
  openingName: string;
  coachExplanation: string;
  solvedCount: number;
  failedCount: number;
}

export interface TacticalMotifBucket {
  motif: string;
  count: number;
  sharePct: number;
  avgCpLoss: number;
  solvedCount: number;
  sampleInstanceId: string;
}

export function mineTacticalMotifs(
  games: StoredGame[],
  storedBlunders: PersonalBlunderPuzzle[] = []
): {
  buckets: TacticalMotifBucket[];
  instances: PersonalMistakeInstance[];
  totalMistakes: number;
  scannedGamesCount: number;
} {
  const storedById = new Map(storedBlunders.map((b) => [b.id, b]));
  const instancesMap = new Map<string, PersonalMistakeInstance>();
  let scannedGamesCount = 0;

  for (const g of games) {
    const sourcePlies = g.reviewMoves && g.reviewMoves.length > 0 ? g.reviewMoves : g.openingReviewMoves;
    if (!sourcePlies || sourcePlies.length === 0) continue;
    scannedGamesCount++;

    for (const ply of sourcePlies) {
      const moverColor: PlayerColor = ply.ply % 2 === 1 ? "white" : "black";
      if (moverColor !== g.userColor) continue;

      const isSerious =
        ply.classification === "blunder" ||
        ply.classification === "mistake" ||
        ply.classification === "miss" ||
        ply.cpLoss >= 140;
      if (!isSerious) continue;
      if (ply.cpLoss < 140) continue;
      if (!ply.bestMoveUci || ply.bestMoveUci === ply.moveUci) continue;

      const id = `${g.id}-ply-${ply.ply}`;
      const stored = storedById.get(id);
      const motif = classifyBlunderMotif({
        fenBefore: ply.fenBefore,
        fenAfter: ply.fenAfter,
        moveUci: ply.moveUci,
        bestMoveUci: ply.bestMoveUci,
        pvSan: ply.pvSan || [],
        refutationPvSan: ply.refutationPvSan || [],
        moverColor,
        phase: ply.phase,
      });

      instancesMap.set(id, {
        id,
        gameId: g.id,
        gameUrl: g.url,
        playedAt: g.endTime,
        ply: ply.ply,
        moveNumber: Math.ceil(ply.ply / 2),
        userColor: g.userColor,
        fenBefore: ply.fenBefore,
        fenAfter: ply.fenAfter,
        playedMoveSan: ply.moveSan,
        playedMoveUci: ply.moveUci,
        bestMoveSan: ply.bestMoveSan || ply.bestMoveUci,
        bestMoveUci: ply.bestMoveUci,
        pvSan: ply.pvSan || [],
        refutationPvSan: ply.refutationPvSan || [],
        cpLoss: Math.round(ply.cpLoss),
        motif,
        phase: ply.phase,
        openingName: g.ecoName,
        coachExplanation: ply.shortSummary || ply.coachExplanation || `Better was ${ply.bestMoveSan}.`,
        solvedCount: stored?.solvedCount || 0,
        failedCount: stored?.failedCount || 0,
      });
    }
  }

  // Fallback for any stored blunders whose parent game is outside the filtered subset? Only include if game is in games
  const gameIds = new Set(games.map((g) => g.id));
  for (const b of storedBlunders) {
    if (!gameIds.has(b.gameId)) continue;
    if (instancesMap.has(b.id)) continue;
    const plyNum = Number(b.id.split("-ply-")[1] || "1");
    instancesMap.set(b.id, {
      id: b.id,
      gameId: b.gameId,
      gameUrl: b.gameUrl,
      playedAt: b.playedAt,
      ply: plyNum,
      moveNumber: Math.ceil(plyNum / 2),
      userColor: b.userColor,
      fenBefore: b.fen,
      fenAfter: "",
      playedMoveSan: b.playedMoveSan,
      playedMoveUci: "",
      bestMoveSan: b.bestMoveSan,
      bestMoveUci: b.bestMoveUci,
      pvSan: b.pvSan || [],
      refutationPvSan: [],
      cpLoss: Math.round(b.cpLoss),
      motif: classifyBlunderMotif({
        fenBefore: b.fen,
        bestMoveUci: b.bestMoveUci,
        pvSan: b.pvSan || [],
        moverColor: b.userColor,
        phase: plyNum <= 20 ? "opening" : "middlegame",
      }),
      phase: plyNum <= 20 ? "opening" : "middlegame",
      openingName: b.openingName,
      coachExplanation: b.coachExplanation,
      solvedCount: b.solvedCount,
      failedCount: b.failedCount,
    });
  }

  const instances = [...instancesMap.values()].sort((a, b) => b.cpLoss - a.cpLoss || b.playedAt - a.playedAt);
  const totalMistakes = instances.length;

  const grouped = new Map<
    string,
    { count: number; cpSum: number; solvedCount: number; sampleInstanceId: string; maxCp: number }
  >();
  for (const inst of instances) {
    const cur = grouped.get(inst.motif);
    if (!cur) {
      grouped.set(inst.motif, {
        count: 1,
        cpSum: inst.cpLoss,
        solvedCount: inst.solvedCount > 0 ? 1 : 0,
        sampleInstanceId: inst.id,
        maxCp: inst.cpLoss,
      });
    } else {
      cur.count++;
      cur.cpSum += inst.cpLoss;
      if (inst.solvedCount > 0) cur.solvedCount++;
      if (inst.cpLoss > cur.maxCp) {
        cur.maxCp = inst.cpLoss;
        cur.sampleInstanceId = inst.id;
      }
    }
  }

  const buckets: TacticalMotifBucket[] = [...grouped.entries()]
    .map(([motif, s]) => ({
      motif,
      count: s.count,
      sharePct: totalMistakes ? Math.round((s.count / totalMistakes) * 100) : 0,
      avgCpLoss: Math.round(s.cpSum / s.count),
      solvedCount: s.solvedCount,
      sampleInstanceId: s.sampleInstanceId,
    }))
    .sort((a, b) => b.count - a.count || b.avgCpLoss - a.avgCpLoss);

  return { buckets, instances, totalMistakes, scannedGamesCount };
}

export interface BehavioralHabitReport extends PhaseClockDiagnostics {
  thrownWins: { game: StoredGame; maxUserEvalCp: number }[];
  timeTroubleGames: StoredGame[];
  timeTroubleByClass: Record<string, { losses: number; timeTrouble: number }>;
  quickLossGames: StoredGame[];
  tiltLossCount: number;
  tiltGames: StoredGame[];
  phaseMistakes: { opening: number; middlegame: number; endgame: number };
  colorSplit: {
    white: { games: number; wins: number; draws: number; losses: number; winRate: number };
    black: { games: number; wins: number; draws: number; losses: number; winRate: number };
  };
  longGameStats: { games: number; wins: number; draws: number; losses: number; winRate: number };
  overallWinRate: number;
}

export function analyzeBehavioralHabits(games: StoredGame[]): BehavioralHabitReport {
  const base = analyzePhaseAndClock(games);
  const thrownWins: { game: StoredGame; maxUserEvalCp: number }[] = [];
  const timeTroubleGames: StoredGame[] = [];
  const timeTroubleByClass: Record<string, { losses: number; timeTrouble: number }> = {};
  const quickLossGames: StoredGame[] = [];
  const phaseMistakes = { opening: 0, middlegame: 0, endgame: 0 };

  let totalWins = 0;
  let totalDraws = 0;
  let longGames = 0;
  let longWins = 0;
  let longDraws = 0;
  let longLosses = 0;

  for (const g of games) {
    if (g.result === "win") totalWins++;
    else if (g.result === "draw") totalDraws++;

    if (g.movesSan.length >= 80) {
      longGames++;
      if (g.result === "win") longWins++;
      else if (g.result === "draw") longDraws++;
      else longLosses++;
    }

    if (isThrownWin(g, 300)) {
      thrownWins.push({ game: g, maxUserEvalCp: getGameMaxUserEvalCp(g) || 300 });
    }

    if (g.result === "loss") {
      if (!timeTroubleByClass[g.timeClass]) {
        timeTroubleByClass[g.timeClass] = { losses: 0, timeTrouble: 0 };
      }
      timeTroubleByClass[g.timeClass].losses++;

      if (g.movesSan.length <= 40) {
        quickLossGames.push(g);
      }

      const userClocks = g.clocksSec.filter((_, idx) =>
        g.userColor === "white" ? idx % 2 === 0 : idx % 2 === 1
      );
      const lastClock = userClocks[userClocks.length - 1];
      if (lastClock != null && lastClock >= 0 && lastClock < 20) {
        timeTroubleGames.push(g);
        timeTroubleByClass[g.timeClass].timeTrouble++;
      }
    }

    const sourcePlies = g.reviewMoves && g.reviewMoves.length > 0 ? g.reviewMoves : g.openingReviewMoves;
    if (sourcePlies && sourcePlies.length > 0) {
      for (const ply of sourcePlies) {
        const moverColor: PlayerColor = ply.ply % 2 === 1 ? "white" : "black";
        if (
          moverColor === g.userColor &&
          (ply.classification === "blunder" || ply.classification === "mistake" || ply.classification === "miss")
        ) {
          if (ply.ply <= 20) phaseMistakes.opening++;
          else if (ply.phase === "endgame") phaseMistakes.endgame++;
          else phaseMistakes.middlegame++;
        }
      }
    }
  }

  // Tilt streak detection: loss ending within 6 minutes (360s) of a prior loss
  const chronological = [...games].sort((a, b) => a.endTime - b.endTime);
  const tiltGames: StoredGame[] = [];
  for (let i = 1; i < chronological.length; i++) {
    const prev = chronological[i - 1];
    const cur = chronological[i];
    if (prev.result === "loss" && cur.result === "loss" && cur.endTime - prev.endTime <= 360) {
      tiltGames.push(cur);
    }
  }

  thrownWins.sort((a, b) => b.maxUserEvalCp - a.maxUserEvalCp);
  quickLossGames.sort((a, b) => b.endTime - a.endTime);
  timeTroubleGames.sort((a, b) => b.endTime - a.endTime);
  tiltGames.sort((a, b) => b.endTime - a.endTime);

  const overallWinRate = games.length
    ? Math.round(((totalWins + totalDraws * 0.5) / games.length) * 100)
    : 0;
  const longGameWinRate = longGames
    ? Math.round(((longWins + longDraws * 0.5) / longGames) * 100)
    : 0;

  return {
    ...base,
    thrownWins,
    timeTroubleGames,
    timeTroubleByClass,
    quickLossGames,
    tiltLossCount: tiltGames.length,
    tiltGames,
    phaseMistakes,
    colorSplit: base.winsByColor,
    longGameStats: {
      games: longGames,
      wins: longWins,
      draws: longDraws,
      losses: longLosses,
      winRate: longGameWinRate,
    },
    overallWinRate,
  };
}

export interface ScoutingInsightItem {
  id: string;
  title: string;
  metric: string;
  detail: string;
  href: string;
  cta: string;
}

export interface ScoutingReportData {
  totalGames: number;
  scannedGamesCount: number;
  openingScannedCount: number;
  overallWinRate: number;
  strengths: ScoutingInsightItem[];
  weaknesses: ScoutingInsightItem[];
  topMotifs: TacticalMotifBucket[];
  topOpeningDrops: OpeningEvalDropLeak[];
  totalOpeningDropsCount: number;
  habits: BehavioralHabitReport;
  weeklyPriorities: ScoutingInsightItem[];
}

export function buildScoutingReport(
  games: StoredGame[],
  families: PatternFamily[],
  openings: OpeningSummary[],
  repertoireNodes: Map<string, RepertoireNode>,
  storedBlunders: PersonalBlunderPuzzle[] = []
): ScoutingReportData {
  const habits = analyzeBehavioralHabits(games);
  const openingDrops = detectOpeningEvalDrops(games, repertoireNodes, {
    maxMove: 10,
    minDropCp: 150,
    families,
    openings,
  });
  const motifData = mineTacticalMotifs(games, storedBlunders);
  const freqs = computeOpeningFrequencies(games, families, openings);
  const minMeaningfulGames =
    games.length >= 200
      ? Math.max(8, Math.round(games.length * 0.02))
      : games.length >= 50
        ? 5
        : 3;
  const leaks = detectOpeningLeaks(games, minMeaningfulGames);
  const fallbackLeaks = leaks.length > 0 ? leaks : detectOpeningLeaks(games, 3);

  const openingScannedCount = games.filter(
    (g) => g.analyzed || g.openingScanned || (g.openingReviewMoves?.length || 0) > 0
  ).length;

  const strengths: ScoutingInsightItem[] = [];
  const weaknesses: ScoutingInsightItem[] = [];

  // Frequency-weighted best-performing openings (so 4-game anomalies never outrank core lines)
  const qualifyingBest = freqs.userMostPlayed.filter(
    (o) => o.games >= minMeaningfulGames && o.winRate >= 52
  );
  const bestPool =
    qualifyingBest.length > 0
      ? qualifyingBest
      : freqs.userMostPlayed.filter((o) => o.games >= 3 && o.winRate >= 52);
  const bestOpenings = bestPool.sort(
    (a, b) =>
      (b.winRate - 50) * Math.sqrt(b.games) - (a.winRate - 50) * Math.sqrt(a.games) ||
      b.games - a.games
  );

  for (const o of bestOpenings.slice(0, 2)) {
    strengths.push({
      id: `best-opening-${o.userColor}-${o.ecoSlug}`,
      title: o.ecoName,
      metric: `${o.winRate}% win`,
      detail: `${o.games} games as ${o.userColor === "white" ? "White" : "Black"} (${o.wins}W-${o.draws}D-${o.losses}L)`,
      href: `/openings?color=${o.userColor}`,
      cta: "View in Lab →",
    });
  }

  // Strongest color
  const w = habits.colorSplit.white;
  const b = habits.colorSplit.black;
  if (w.games >= 3 && b.games >= 3) {
    if (w.winRate >= b.winRate) {
      strengths.push({
        id: "strong-color",
        title: "Stronger with White pieces",
        metric: `${w.winRate}% vs ${b.winRate}%`,
        detail: `Scoring ${w.winRate - b.winRate}% higher with White across ${w.games} games.`,
        href: "/openings?color=white",
        cta: "White lines →",
      });
    } else {
      strengths.push({
        id: "strong-color",
        title: "Stronger with Black pieces",
        metric: `${b.winRate}% vs ${w.winRate}%`,
        detail: `Scoring ${b.winRate - w.winRate}% higher with Black across ${b.games} games.`,
        href: "/openings?color=black",
        cta: "Black lines →",
      });
    }
  }

  // Endgame / long game strength
  if (habits.longGameStats.games >= 3 && habits.longGameStats.winRate >= 50) {
    strengths.push({
      id: "long-games",
      title: "Converts long games (40+ moves)",
      metric: `${habits.longGameStats.winRate}% score`,
      detail: `${habits.longGameStats.wins}W-${habits.longGameStats.draws}D-${habits.longGameStats.losses}L in deep middlegames and endgames.`,
      href: "/mistakes?view=habits",
      cta: "Phase profile →",
    });
  } else if (habits.timeTroubleGames.length === 0 && games.length >= 5) {
    strengths.push({
      id: "clock-control",
      title: "Clean clock discipline",
      metric: "0 time losses",
      detail: "No losses recorded with under 20 seconds left on the clock.",
      href: "/mistakes?view=habits",
      cta: "Habits →",
    });
  }

  // Best time control
  const bestTc = Object.entries(habits.byTimeClass)
    .filter(([, s]) => s.games >= Math.min(minMeaningfulGames, 5) && s.winRate >= 50)
    .sort(
      ([, a], [, b]) =>
        (b.winRate - 50) * Math.sqrt(b.games) - (a.winRate - 50) * Math.sqrt(a.games) ||
        b.games - a.games
    )[0];
  if (bestTc && strengths.length < 4) {
    strengths.push({
      id: "best-tc",
      title: `Top format: ${bestTc[0][0].toUpperCase()}${bestTc[0].slice(1)}`,
      metric: `${bestTc[1].winRate}% score`,
      detail: `${bestTc[1].games} games (${bestTc[1].wins}W-${bestTc[1].draws}D-${bestTc[1].losses}L).`,
      href: "/mistakes?view=habits",
      cta: "See habits →",
    });
  }

  // Weaknesses (frequency-weighted opening leaks + -1.5+ eval drops + tactical motifs)
  if (openingDrops.length > 0) {
    const topDrop = openingDrops[0];
    const encodedMoves = encodeURIComponent(topDrop.movesBeforeSan.join(","));
    weaknesses.push({
      id: "top-opening-drop",
      title: `Move ${topDrop.moveNumber} leak in ${topDrop.openingName}`,
      metric: `-${(topDrop.avgDropCp / 100).toFixed(1)} eval`,
      detail: `Played ${topDrop.playedMoveSan} (${topDrop.occurrences}×) instead of ${topDrop.bestMoveSan}.`,
      href: `/openings?color=${topDrop.userColor}&fen=${encodeURIComponent(topDrop.fenBefore)}&moves=${encodedMoves}`,
      cta: "Fix in Lab →",
    });
  }
  if (fallbackLeaks[0] && weaknesses.length < 4) {
    const l = fallbackLeaks[0];
    weaknesses.push({
      id: `top-winrate-leak-${l.userColor}-${l.ecoSlug}`,
      title: l.ecoName,
      metric: `${l.winRate}% win`,
      detail: `${l.games} games as ${l.userColor} (${l.wins}W-${l.draws}D-${l.losses}L).`,
      href: `/openings?color=${l.userColor}`,
      cta: "Inspect line →",
    });
  }

  if (motifData.buckets[0]) {
    const topMotif = motifData.buckets[0];
    weaknesses.push({
      id: "top-motif",
      title: topMotif.motif,
      metric: `${topMotif.count} mistakes`,
      detail: `${topMotif.sharePct}% of scanned blunders · avg -${(topMotif.avgCpLoss / 100).toFixed(1)} drop.`,
      href: `/mistakes?motif=${encodeURIComponent(topMotif.motif)}`,
      cta: "Drill motif →",
    });
  }

  if (w.games >= 3 && b.games >= 3 && Math.abs(w.winRate - b.winRate) >= 8) {
    const weakColor = w.winRate < b.winRate ? "white" : "black";
    const weakStat = weakColor === "white" ? w : b;
    const diff = Math.abs(w.winRate - b.winRate);
    weaknesses.push({
      id: "color-gap",
      title: `${weakColor === "white" ? "White" : "Black"} repertoire lags by ${diff}%`,
      metric: `${weakStat.winRate}% win`,
      detail: `Review early deviations as ${weakColor} across ${weakStat.games} games.`,
      href: `/openings?color=${weakColor}`,
      cta: "Open Lab →",
    });
  }

  if (habits.thrownWins.length > 0 && weaknesses.length < 4) {
    weaknesses.push({
      id: "thrown-wins",
      title: "Thrown winning positions",
      metric: `${habits.thrownWins.length} games`,
      detail: "Reached +3.0 or better before losing the game.",
      href: "/mistakes?view=habits",
      cta: "Review habits →",
    });
  } else if (habits.timeTroubleGames.length > 0 && weaknesses.length < 4) {
    weaknesses.push({
      id: "time-trouble",
      title: "Time-trouble losses (< 20s)",
      metric: `${habits.timeTroubleGames.length} losses`,
      detail: "Faster recall on moves 1–10 will save clock pressure.",
      href: "/mistakes?view=habits",
      cta: "Review habits →",
    });
  } else if (habits.quickLossGames.length > 0 && weaknesses.length < 4) {
    weaknesses.push({
      id: "quick-losses",
      title: "Quick losses (≤ 20 moves)",
      metric: `${habits.quickLossGames.length} games`,
      detail: "Early tactical slips or opening traps decided these quickly.",
      href: "/mistakes?view=habits",
      cta: "Review habits →",
    });
  }

  const weeklyPriorities = weaknesses.slice(0, 3);

  return {
    totalGames: games.length,
    scannedGamesCount: motifData.scannedGamesCount,
    openingScannedCount,
    overallWinRate: habits.overallWinRate,
    strengths: strengths.slice(0, 4),
    weaknesses: weaknesses.slice(0, 4),
    topMotifs: motifData.buckets.slice(0, 5),
    topOpeningDrops: openingDrops.slice(0, 5),
    totalOpeningDropsCount: openingDrops.length,
    habits,
    weeklyPriorities,
  };
}
