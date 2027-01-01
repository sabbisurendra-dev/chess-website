import { Chess } from "chess.js";
import type {
  AnalyzedPly,
  OpeningSummary,
  PatternFamily,
  PersonalBlunderPuzzle,
  PlayerColor,
  RepertoireNode,
  StoredGame,
} from "@/types/chess";
import {
  computeEffectiveCpLoss,
  formatEvalDropLabel,
  STUDY_DROP_THRESHOLD_CP,
} from "./classifier";
import { classifyBlunderMotif } from "./coach";
import { normalizeFen, START_FEN } from "./fen";

export function getGameStudyPlies(g: StoredGame): AnalyzedPly[] {
  if (g.reviewMoves && g.reviewMoves.length > 0) return g.reviewMoves;
  if (g.studyMistakes && g.studyMistakes.length > 0) return g.studyMistakes;
  if (g.openingReviewMoves && g.openingReviewMoves.length > 0) return g.openingReviewMoves;
  return [];
}

export function isGameOpeningScanned(g: StoredGame): boolean {
  return Boolean(
    g.analyzed ||
      g.openingScanned ||
      g.studyMistakes !== undefined ||
      (g.openingReviewMoves?.length || 0) > 0 ||
      (g.reviewMoves?.length || 0) > 0
  );
}

export function isGameFullScanned(g: StoredGame): boolean {
  return Boolean(g.analyzed || g.studyMistakes !== undefined || (g.reviewMoves?.length || 0) > 0);
}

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

    if (isGameFullScanned(g) && g.userAccuracy != null) {
      analyzedGames++;
      accSum += g.userAccuracy;
      for (const ply of getGameStudyPlies(g)) {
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
  walkedIntoMate?: boolean;
  missedForcedMate?: boolean;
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
  const minDropCp = options?.minDropCp ?? STUDY_DROP_THRESHOLD_CP;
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
      walkedIntoMate: boolean;
      missedForcedMate: boolean;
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
    const sourcePlies = getGameStudyPlies(g);
    if (sourcePlies.length === 0) continue;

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

      const { cpLoss: dropCp, walkedIntoMate, missedForcedMate } = computeEffectiveCpLoss({
        moverColor,
        evalBeforeCp: ply.evalBeforeCp,
        evalAfterCp: ply.evalAfterCp,
        mateBefore: ply.mateBefore,
        mateAfter: ply.mateAfter,
      });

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
        if (walkedIntoMate) existing.walkedIntoMate = true;
        if (missedForcedMate) existing.missedForcedMate = true;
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
        const motif =
          ply.motif ||
          classifyBlunderMotif({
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
          walkedIntoMate,
          missedForcedMate,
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
      walkedIntoMate: b.walkedIntoMate,
      missedForcedMate: b.missedForcedMate,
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
    .sort(
      (a, b) =>
        b.occurrences * Math.min(b.avgDropCp, 600) - a.occurrences * Math.min(a.avgDropCp, 600)
    );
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
  walkedIntoMate?: boolean;
  missedForcedMate?: boolean;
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
  perGame: number;
  affectedGamesPct: number;
  sharePct: number;
  solvedPct: number;
  avgCpLoss: number;
  solvedCount: number;
  dominantPhase: "Opening" | "Middlegame" | "Endgame";
  colorLean: "Mostly White" | "Mostly Black" | "Both Colors";
  tags: string[];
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
    const sourcePlies = getGameStudyPlies(g);
    const hasBeenScanned = isGameFullScanned(g) || isGameOpeningScanned(g);
    if (!hasBeenScanned) continue;
    scannedGamesCount++;

    for (const ply of sourcePlies) {
      const moverColor: PlayerColor = ply.ply % 2 === 1 ? "white" : "black";
      if (moverColor !== g.userColor) continue;

      const { cpLoss, walkedIntoMate, missedForcedMate } = computeEffectiveCpLoss({
        moverColor,
        evalBeforeCp: ply.evalBeforeCp,
        evalAfterCp: ply.evalAfterCp,
        mateBefore: ply.mateBefore,
        mateAfter: ply.mateAfter,
      });

      if (cpLoss < STUDY_DROP_THRESHOLD_CP) continue;
      if (!ply.bestMoveUci || ply.bestMoveUci === ply.moveUci) continue;

      const id = `${g.id}-ply-${ply.ply}`;
      const stored = storedById.get(id);
      const motif = ply.motif || classifyBlunderMotif({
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
        cpLoss,
        walkedIntoMate,
        missedForcedMate,
        motif,
        phase: ply.phase,
        openingName: g.ecoName,
        coachExplanation: ply.shortSummary || ply.coachExplanation || `Better was ${ply.bestMoveSan}.`,
        solvedCount: stored?.solvedCount || 0,
        failedCount: stored?.failedCount || 0,
      });
    }
  }

  // Fallback for any stored blunders belonging to games inside the filtered subset
  const gameIds = new Set(games.map((g) => g.id));
  for (const b of storedBlunders) {
    if (!gameIds.has(b.gameId)) continue;
    if (instancesMap.has(b.id)) continue;
    const clampedCp = Math.min(1000, Math.max(0, Math.round(b.cpLoss || 0)));
    if (clampedCp < STUDY_DROP_THRESHOLD_CP) continue;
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
      cpLoss: clampedCp,
      motif: b.motif || classifyBlunderMotif({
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

  const instances = [...instancesMap.values()].sort(
    (a, b) => b.cpLoss - a.cpLoss || b.playedAt - a.playedAt
  );
  const totalMistakes = instances.length;
  const safeScannedGames = Math.max(1, scannedGamesCount);

  const grouped = new Map<
    string,
    {
      count: number;
      cpSum: number;
      solvedCount: number;
      sampleInstanceId: string;
      maxCp: number;
      gameIds: Set<string>;
      phases: { opening: number; middlegame: number; endgame: number };
      whiteCount: number;
      blackCount: number;
    }
  >();
  for (const inst of instances) {
    let cur = grouped.get(inst.motif);
    if (!cur) {
      cur = {
        count: 0,
        cpSum: 0,
        solvedCount: 0,
        sampleInstanceId: inst.id,
        maxCp: -1,
        gameIds: new Set<string>(),
        phases: { opening: 0, middlegame: 0, endgame: 0 },
        whiteCount: 0,
        blackCount: 0,
      };
      grouped.set(inst.motif, cur);
    }
    cur.count++;
    cur.cpSum += inst.cpLoss;
    cur.gameIds.add(inst.gameId);
    cur.phases[inst.phase]++;
    if (inst.userColor === "white") cur.whiteCount++;
    else cur.blackCount++;
    if (inst.solvedCount > 0) cur.solvedCount++;
    if (inst.cpLoss > cur.maxCp) {
      cur.maxCp = inst.cpLoss;
      cur.sampleInstanceId = inst.id;
    }
  }

  const buckets: TacticalMotifBucket[] = [...grouped.entries()]
    .map(([motif, s]) => {
      const sharePct = totalMistakes ? Math.round((s.count / totalMistakes) * 100) : 0;
      const perGame = Math.round((s.count / safeScannedGames) * 100) / 100;
      const affectedGamesPct = Math.round((s.gameIds.size / safeScannedGames) * 100);
      const solvedPct = s.count ? Math.round((s.solvedCount / s.count) * 100) : 0;
      const avgCpLoss = Math.round(s.cpSum / s.count);

      let dominantPhase: "Opening" | "Middlegame" | "Endgame" = "Middlegame";
      if (s.phases.opening >= s.phases.middlegame && s.phases.opening >= s.phases.endgame) {
        dominantPhase = "Opening";
      } else if (s.phases.endgame >= s.phases.middlegame && s.phases.endgame >= s.phases.opening) {
        dominantPhase = "Endgame";
      }

      const whiteRatio = s.count ? s.whiteCount / s.count : 0.5;
      const colorLean: "Mostly White" | "Mostly Black" | "Both Colors" =
        whiteRatio >= 0.62 ? "Mostly White" : whiteRatio <= 0.38 ? "Mostly Black" : "Both Colors";

      const tags: string[] = [dominantPhase, `${sharePct}% of errors`];
      if (colorLean !== "Both Colors") tags.push(colorLean);
      tags.push(`Avg ${formatEvalDropLabel(avgCpLoss)}`);

      return {
        motif,
        count: s.count,
        perGame,
        affectedGamesPct,
        sharePct,
        solvedPct,
        avgCpLoss,
        solvedCount: s.solvedCount,
        dominantPhase,
        colorLean,
        tags,
        sampleInstanceId: s.sampleInstanceId,
      };
    })
    .sort((a, b) => b.sharePct - a.sharePct || b.perGame - a.perGame || b.avgCpLoss - a.avgCpLoss);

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

    const sourcePlies = getGameStudyPlies(g);
    if (sourcePlies.length > 0) {
      for (const ply of sourcePlies) {
        const moverColor: PlayerColor = ply.ply % 2 === 1 ? "white" : "black";
        const { cpLoss } = computeEffectiveCpLoss({
          moverColor,
          evalBeforeCp: ply.evalBeforeCp,
          evalAfterCp: ply.evalAfterCp,
          mateBefore: ply.mateBefore,
          mateAfter: ply.mateAfter,
        });
        if (moverColor === g.userColor && cpLoss >= STUDY_DROP_THRESHOLD_CP) {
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
  tags: string[];
  href: string;
  cta: string;
}

export interface OpeningLeakGroup {
  key: string;
  openingName: string;
  userColor: PlayerColor;
  dropRatePct: number;
  avgMoveNumber: number;
  avgDropCp: number;
  topMotif: string;
  hasDeviation: boolean;
  tags: string[];
  sampleLeak: OpeningEvalDropLeak;
}

export interface ScoutingReportData {
  totalGames: number;
  scannedGamesCount: number;
  openingScannedCount: number;
  overallWinRate: number;
  openingDropGameRatePct: number;
  cleanOpeningPct: number;
  errorsPerGame: number;
  strengths: ScoutingInsightItem[];
  weaknesses: ScoutingInsightItem[];
  topMotifs: TacticalMotifBucket[];
  topOpeningDrops: OpeningEvalDropLeak[];
  topOpeningLeakGroups: OpeningLeakGroup[];
  totalOpeningDropsCount: number;
  habits: BehavioralHabitReport;
  habitRates: {
    thrownWinsPctOfLosses: number;
    timeTroublePctOfLosses: number;
    quickLossesPctOfLosses: number;
    tiltLossesPctOfLosses: number;
  };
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
    minDropCp: STUDY_DROP_THRESHOLD_CP,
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

  const openingScannedGames = games.filter((g) => isGameOpeningScanned(g));
  const openingScannedCount = openingScannedGames.length;
  const fullScannedCount = games.filter((g) => isGameFullScanned(g)).length;

  // Build bidirectional opening drop rates across all opening-scanned games (overall, by color, and by opening)
  const gameIdsWithOpeningDrop = new Set<string>();
  const whiteDropGameIds = new Set<string>();
  const blackDropGameIds = new Set<string>();
  const dropGameIdsByOpening = new Map<string, Set<string>>();
  const dropBucketsByOpening = new Map<
    string,
    {
      openingName: string;
      userColor: PlayerColor;
      moveSum: number;
      dropSum: number;
      occurrences: number;
      motifCounts: Map<string, number>;
      hasDeviation: boolean;
      sampleLeak: OpeningEvalDropLeak;
      bestScore: number;
      gameIds: Set<string>;
    }
  >();

  for (const leak of openingDrops) {
    const groupKey = `${leak.userColor}:${leak.openingName}`;
    let gSet = dropGameIdsByOpening.get(groupKey);
    if (!gSet) {
      gSet = new Set<string>();
      dropGameIdsByOpening.set(groupKey, gSet);
    }
    for (const gid of leak.gameIds) {
      gameIdsWithOpeningDrop.add(gid);
      gSet.add(gid);
      if (leak.userColor === "white") whiteDropGameIds.add(gid);
      else blackDropGameIds.add(gid);
    }

    const score = leak.occurrences * Math.min(leak.avgDropCp, 600);
    let grp = dropBucketsByOpening.get(groupKey);
    if (!grp) {
      grp = {
        openingName: leak.openingName,
        userColor: leak.userColor,
        moveSum: 0,
        dropSum: 0,
        occurrences: 0,
        motifCounts: new Map<string, number>(),
        hasDeviation: false,
        sampleLeak: leak,
        bestScore: score,
        gameIds: new Set<string>(),
      };
      dropBucketsByOpening.set(groupKey, grp);
    }
    grp.moveSum += leak.moveNumber * leak.occurrences;
    grp.dropSum += leak.avgDropCp * leak.occurrences;
    grp.occurrences += leak.occurrences;
    grp.motifCounts.set(leak.motif, (grp.motifCounts.get(leak.motif) || 0) + leak.occurrences);
    if (leak.isRepertoireDeviation) grp.hasDeviation = true;
    for (const gid of leak.gameIds) grp.gameIds.add(gid);
    if (score > grp.bestScore) {
      grp.bestScore = score;
      grp.sampleLeak = leak;
    }
  }

  const openingGamesScannedByKey = new Map<string, number>();
  const openingGamesScannedByEco = new Map<string, number>();
  let whiteOpeningScannedCount = 0;
  let blackOpeningScannedCount = 0;
  for (const g of openingScannedGames) {
    if (g.userColor === "white") whiteOpeningScannedCount++;
    else blackOpeningScannedCount++;
    const ecoKey = `${g.userColor}:${g.ecoName}`;
    openingGamesScannedByEco.set(ecoKey, (openingGamesScannedByEco.get(ecoKey) || 0) + 1);
    openingGamesScannedByKey.set(ecoKey, (openingGamesScannedByKey.get(ecoKey) || 0) + 1);
  }

  // Also map drop game counts by exact game.ecoName so Strengths/Weaknesses opening cards can show clean %
  const gameColorById = new Map(games.map((g) => [g.id, g]));
  const dropGamesByEcoKey = new Map<string, Set<string>>();
  for (const gid of gameIdsWithOpeningDrop) {
    const g = gameColorById.get(gid);
    if (!g) continue;
    const ecoKey = `${g.userColor}:${g.ecoName}`;
    let set = dropGamesByEcoKey.get(ecoKey);
    if (!set) {
      set = new Set<string>();
      dropGamesByEcoKey.set(ecoKey, set);
    }
    set.add(gid);
  }

  const allLeakGroups: OpeningLeakGroup[] = [...dropBucketsByOpening.entries()]
    .map(([key, grp]) => {
      const scannedForOpening =
        openingGamesScannedByKey.get(key) ||
        openingGamesScannedByEco.get(key) ||
        grp.gameIds.size;
      const dropRatePct = Math.min(
        100,
        Math.round((grp.gameIds.size / Math.max(1, scannedForOpening)) * 100)
      );
      const avgMoveNumber = Math.max(1, Math.round(grp.moveSum / Math.max(1, grp.occurrences)));
      const avgDropCp = Math.round(grp.dropSum / Math.max(1, grp.occurrences));
      const topMotif =
        [...grp.motifCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ||
        "Calculation / Positional Slip";
      const tags = [
        `~Move ${avgMoveNumber}`,
        topMotif,
        grp.hasDeviation ? "Prep Deviation" : "Unprepped",
      ];
      return {
        key,
        openingName: grp.openingName,
        userColor: grp.userColor,
        dropRatePct,
        avgMoveNumber,
        avgDropCp,
        topMotif,
        hasDeviation: grp.hasDeviation,
        tags,
        sampleLeak: grp.sampleLeak,
      };
    });

  const qualifyingGroups = allLeakGroups.filter(
    (g) => (openingGamesScannedByKey.get(g.key) || 0) >= Math.min(minMeaningfulGames, 5)
  );
  const groupPool =
    qualifyingGroups.length > 0
      ? qualifyingGroups
      : allLeakGroups.filter((g) => (openingGamesScannedByKey.get(g.key) || 0) >= 2);
  const topOpeningLeakGroups = (groupPool.length > 0 ? groupPool : allLeakGroups)
    .sort((a, b) => {
      const aScanned = openingGamesScannedByKey.get(a.key) || a.sampleLeak.occurrences;
      const bScanned = openingGamesScannedByKey.get(b.key) || b.sampleLeak.occurrences;
      const aImpact = a.dropRatePct * Math.sqrt(Math.max(1, aScanned));
      const bImpact = b.dropRatePct * Math.sqrt(Math.max(1, bScanned));
      return bImpact - aImpact || b.avgDropCp - a.avgDropCp;
    })
    .slice(0, 5);

  const openingDropGameRatePct =
    openingScannedCount > 0
      ? Math.round((gameIdsWithOpeningDrop.size / openingScannedCount) * 100)
      : 0;
  const cleanOpeningPct = openingScannedCount > 0 ? Math.max(0, 100 - openingDropGameRatePct) : 0;
  const whiteDropPct =
    whiteOpeningScannedCount > 0
      ? Math.round((whiteDropGameIds.size / whiteOpeningScannedCount) * 100)
      : 0;
  const blackDropPct =
    blackOpeningScannedCount > 0
      ? Math.round((blackDropGameIds.size / blackOpeningScannedCount) * 100)
      : 0;
  const errorsPerGame =
    motifData.scannedGamesCount > 0
      ? Math.round((motifData.totalMistakes / motifData.scannedGamesCount) * 100) / 100
      : 0;

  const w = habits.colorSplit.white;
  const b = habits.colorSplit.black;
  const totalLosses = Math.max(1, w.losses + b.losses);
  const analyzedLosses = Math.max(
    1,
    games.filter((g) => g.result === "loss" && isGameFullScanned(g)).length
  );

  const thrownWinsPctOfLosses =
    fullScannedCount > 0
      ? Math.min(100, Math.round((habits.thrownWins.length / analyzedLosses) * 100))
      : 0;
  const timeTroublePctOfLosses =
    games.length > 0
      ? Math.min(100, Math.round((habits.timeTroubleGames.length / totalLosses) * 100))
      : 0;
  const quickLossesPctOfLosses =
    games.length > 0
      ? Math.min(100, Math.round((habits.quickLossGames.length / totalLosses) * 100))
      : 0;
  const tiltLossesPctOfLosses =
    games.length > 0
      ? Math.min(100, Math.round((habits.tiltLossCount / totalLosses) * 100))
      : 0;

  const strengths: ScoutingInsightItem[] = [];
  const weaknesses: ScoutingInsightItem[] = [];

  // --- STRENGTHS (100% bidirectional metrics + tags) ---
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
    const colorLabel = o.userColor === "white" ? "White" : "Black";
    const diff = o.winRate - habits.overallWinRate;
    const wPct = Math.round((o.wins / Math.max(1, o.games)) * 100);
    const dPct = Math.round((o.draws / Math.max(1, o.games)) * 100);
    const lPct = Math.max(0, 100 - wPct - dPct);
    const ecoKey = `${o.userColor}:${o.ecoName}`;
    const scannedEco = openingGamesScannedByEco.get(ecoKey) || 0;
    const droppedEco = dropGamesByEcoKey.get(ecoKey)?.size || 0;
    const cleanEcoPct =
      scannedEco >= 3 ? Math.max(0, Math.round(((scannedEco - droppedEco) / scannedEco) * 100)) : null;

    const tags = [colorLabel];
    if (diff >= 1) tags.push(`+${diff}% vs avg`);
    if (cleanEcoPct != null) tags.push(`${cleanEcoPct}% clean opening`);

    strengths.push({
      id: `best-opening-${o.userColor}-${o.ecoSlug}`,
      title: o.ecoName,
      metric: `${o.winRate}% score`,
      detail: `${wPct}% W · ${dPct}% D · ${lPct}% L as ${colorLabel}.`,
      tags,
      href: `/openings?color=${o.userColor}`,
      cta: "View in Lab →",
    });
  }

  // Strongest color
  if (w.games >= 3 && b.games >= 3) {
    const whiteStronger = w.winRate >= b.winRate;
    const strongLabel = whiteStronger ? "White" : "Black";
    const strongRate = whiteStronger ? w.winRate : b.winRate;
    const weakRate = whiteStronger ? b.winRate : w.winRate;
    const edge = strongRate - weakRate;
    strengths.push({
      id: "strong-color",
      title: `Stronger with ${strongLabel} pieces`,
      metric: `${strongRate}% vs ${weakRate}%`,
      detail: `Consistent scoring edge when playing ${strongLabel} across this window.`,
      tags: [strongLabel, edge > 0 ? `+${edge}% edge` : "Balanced"],
      href: `/openings?color=${whiteStronger ? "white" : "black"}`,
      cta: `${strongLabel} lines →`,
    });
  }

  // Long-game conversion, clean opening discipline, or clean clock discipline
  if (habits.longGameStats.games >= 5 && habits.longGameStats.winRate >= 50) {
    const lg = habits.longGameStats;
    const wPct = Math.round((lg.wins / Math.max(1, lg.games)) * 100);
    const dPct = Math.round((lg.draws / Math.max(1, lg.games)) * 100);
    const lPct = Math.max(0, 100 - wPct - dPct);
    strengths.push({
      id: "long-games",
      title: "Converts long games (40+ moves)",
      metric: `${lg.winRate}% score`,
      detail: `${wPct}% W · ${dPct}% D · ${lPct}% L in deep middlegames and endgames.`,
      tags: ["Endgame Resilience", "40+ Moves"],
      href: "/mistakes?view=habits",
      cta: "Phase profile →",
    });
  } else if (openingScannedCount >= 5 && cleanOpeningPct >= 70) {
    strengths.push({
      id: "clean-openings",
      title: "Solid opening survival",
      metric: `${cleanOpeningPct}% clean`,
      detail: "Avoids -1.5+ evaluation drops through move 10 in most games.",
      tags: ["Moves 1–10", "-1.5+ Study"],
      href: "/openings",
      cta: "Opening Lab →",
    });
  } else if (w.losses + b.losses >= 5 && timeTroublePctOfLosses <= 10) {
    strengths.push({
      id: "clock-control",
      title: "Clean clock discipline",
      metric: `${timeTroublePctOfLosses}% time losses`,
      detail: "Share of losses occurring with under 20 seconds left on the clock.",
      tags: ["Clock Control", "Low Pressure"],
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
    const [tcKey, tcStat] = bestTc;
    const formatLabel = `${tcKey[0].toUpperCase()}${tcKey.slice(1)}`;
    const sharePct = Math.round((tcStat.games / Math.max(1, games.length)) * 100);
    const wPct = Math.round((tcStat.wins / Math.max(1, tcStat.games)) * 100);
    const dPct = Math.round((tcStat.draws / Math.max(1, tcStat.games)) * 100);
    const lPct = Math.max(0, 100 - wPct - dPct);
    strengths.push({
      id: "best-tc",
      title: `Top format: ${formatLabel}`,
      metric: `${tcStat.winRate}% score`,
      detail: `${wPct}% W · ${dPct}% D · ${lPct}% L in ${formatLabel}.`,
      tags: [formatLabel, `${sharePct}% of games`],
      href: "/mistakes?view=habits",
      cta: "See habits →",
    });
  }

  // --- WEAKNESSES (100% macro, bidirectional, tag-driven; NO single-move or one-way counters) ---
  if (motifData.buckets[0]) {
    const topMotif = motifData.buckets[0];
    weaknesses.push({
      id: "top-motif",
      title: topMotif.motif,
      metric: `${topMotif.perGame.toFixed(2)} / game`,
      detail: `Appears in ${topMotif.affectedGamesPct}% of games — drill this pattern to drive the per-game rate down.`,
      tags: topMotif.tags,
      href: `/mistakes?motif=${encodeURIComponent(topMotif.motif)}`,
      cta: "Drill motif →",
    });
  }

  if (fallbackLeaks[0] && weaknesses.length < 4) {
    const l = fallbackLeaks[0];
    const colorLabel = l.userColor === "white" ? "White" : "Black";
    const diff = Math.max(0, habits.overallWinRate - l.winRate);
    const wPct = Math.round((l.wins / Math.max(1, l.games)) * 100);
    const dPct = Math.round((l.draws / Math.max(1, l.games)) * 100);
    const lPct = Math.max(0, 100 - wPct - dPct);
    const ecoKey = `${l.userColor}:${l.ecoName}`;
    const scannedEco = openingGamesScannedByEco.get(ecoKey) || 0;
    const droppedEco = dropGamesByEcoKey.get(ecoKey)?.size || 0;
    const dropEcoPct =
      scannedEco >= 3 && droppedEco > 0
        ? Math.min(100, Math.round((droppedEco / scannedEco) * 100))
        : null;

    const tags = [colorLabel];
    if (diff >= 1) tags.push(`-${diff}% vs avg`);
    if (dropEcoPct != null) tags.push(`${dropEcoPct}% early drops`);

    weaknesses.push({
      id: `top-winrate-leak-${l.userColor}-${l.ecoSlug}`,
      title: l.ecoName,
      metric: `${l.winRate}% score`,
      detail: `${wPct}% W · ${dPct}% D · ${lPct}% L as ${colorLabel}.`,
      tags,
      href: `/openings?color=${l.userColor}`,
      cta: "Inspect line →",
    });
  }

  if (openingScannedCount > 0 && openingDropGameRatePct >= 10 && weaknesses.length < 4) {
    const skewColor: PlayerColor = whiteDropPct >= blackDropPct ? "white" : "black";
    const skewTag =
      whiteDropPct > blackDropPct + 4
        ? "Higher as White"
        : blackDropPct > whiteDropPct + 4
          ? "Higher as Black"
          : "White & Black";
    weaknesses.push({
      id: "early-opening-drops",
      title: "Early Opening Drops (Moves 1–10)",
      metric: `${openingDropGameRatePct}% of games`,
      detail: `White ${whiteDropPct}% · Black ${blackDropPct}% of games hit a -1.5+ eval drop by move 10.`,
      tags: ["Moves 1–10", "-1.5+ Study", skewTag],
      href: `/openings?color=${skewColor}`,
      cta: "Open Lab →",
    });
  }

  if (w.games >= 3 && b.games >= 3 && Math.abs(w.winRate - b.winRate) >= 6 && weaknesses.length < 4) {
    const weakColor: PlayerColor = w.winRate < b.winRate ? "white" : "black";
    const weakLabel = weakColor === "white" ? "White" : "Black";
    const strongLabel = weakColor === "white" ? "Black" : "White";
    const weakStat = weakColor === "white" ? w : b;
    const strongStat = weakColor === "white" ? b : w;
    const diff = Math.abs(w.winRate - b.winRate);
    weaknesses.push({
      id: "color-gap",
      title: `${weakLabel} repertoire lags`,
      metric: `${weakStat.winRate}% score`,
      detail: `Trails your ${strongLabel} score (${strongStat.winRate}%) — sharpen early responses.`,
      tags: [weakLabel, `-${diff}% vs ${strongLabel}`],
      href: `/openings?color=${weakColor}`,
      cta: "Open Lab →",
    });
  }

  if (weaknesses.length < 4) {
    const worstTcEntry = Object.entries(habits.timeTroubleByClass).sort(
      ([, a], [, b]) =>
        b.timeTrouble / Math.max(1, b.losses) - a.timeTrouble / Math.max(1, a.losses)
    )[0];
    const worstTcLabel = worstTcEntry
      ? `${worstTcEntry[0][0].toUpperCase()}${worstTcEntry[0].slice(1)}`
      : "Fast Games";

    const habitCandidates: { pct: number; item: ScoutingInsightItem }[] = [];
    if (fullScannedCount > 0 && thrownWinsPctOfLosses > 0) {
      habitCandidates.push({
        pct: thrownWinsPctOfLosses,
        item: {
          id: "thrown-wins",
          title: "Thrown winning positions",
          metric: `${thrownWinsPctOfLosses}% of losses`,
          detail: "Share of analyzed losses where you once held +3.0 or better.",
          tags: ["Conversion", "+3.0 → Lost"],
          href: "/mistakes?view=habits",
          cta: "Review habits →",
        },
      });
    }
    if (timeTroublePctOfLosses > 0) {
      habitCandidates.push({
        pct: timeTroublePctOfLosses,
        item: {
          id: "time-trouble",
          title: "Time-trouble losses (< 20s)",
          metric: `${timeTroublePctOfLosses}% of losses`,
          detail: "Share of losses decided with under 20 seconds left on the clock.",
          tags: ["Clock < 20s", worstTcLabel],
          href: "/mistakes?view=habits",
          cta: "Review habits →",
        },
      });
    }
    if (quickLossesPctOfLosses > 0) {
      habitCandidates.push({
        pct: quickLossesPctOfLosses,
        item: {
          id: "quick-losses",
          title: "Quick losses (≤ 20 moves)",
          metric: `${quickLossesPctOfLosses}% of losses`,
          detail: "Share of losses ending inside the first 20 moves.",
          tags: ["≤ 20 Moves", "Early Traps"],
          href: "/mistakes?view=habits",
          cta: "Review habits →",
        },
      });
    }
    habitCandidates.sort((a, b) => b.pct - a.pct);
    if (habitCandidates[0]) {
      weaknesses.push(habitCandidates[0].item);
    }
  }

  const weeklyPriorities = weaknesses.slice(0, 3);

  return {
    totalGames: games.length,
    scannedGamesCount: motifData.scannedGamesCount,
    openingScannedCount,
    overallWinRate: habits.overallWinRate,
    openingDropGameRatePct,
    cleanOpeningPct,
    errorsPerGame,
    strengths: strengths.slice(0, 4),
    weaknesses: weaknesses.slice(0, 4),
    topMotifs: motifData.buckets.slice(0, 5),
    topOpeningDrops: openingDrops.slice(0, 5),
    topOpeningLeakGroups,
    totalOpeningDropsCount: openingDrops.length,
    habits,
    habitRates: {
      thrownWinsPctOfLosses,
      timeTroublePctOfLosses,
      quickLossesPctOfLosses,
      tiltLossesPctOfLosses,
    },
    weeklyPriorities,
  };
}
