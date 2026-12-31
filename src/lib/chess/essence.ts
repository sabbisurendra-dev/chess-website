import { db, ensureSeeded } from "@/lib/storage/db";
import {
  buildScoutingReport,
  computeOpeningFrequencies,
  detectOpeningEvalDrops,
  mineTacticalMotifs,
} from "./patternMiner";
import type { ChessAiContextState } from "./aiAgent";

export interface ConsolidatedEssenceMeta {
  totalGames: number;
  scannedGames: number;
  openingScannedGames: number;
  openingDropsCount: number;
  mistakesCount: number;
}

/**
 * Distills the player's entire analyzed Chess.com archive + active screen/board position
 * into a concise, high-signal structured context (~900–1,800 tokens) for Google Gemini.
 */
export async function buildConsolidatedChessEssence(
  usernameInput: string,
  ctx: ChessAiContextState
): Promise<{ text: string; meta: ConsolidatedEssenceMeta }> {
  await ensureSeeded();
  const username = (usernameInput || ctx.username || "ssaabbbbii").trim().toLowerCase();

  const [games, families, openings, nodes, blunders] = await Promise.all([
    db.games.where("username").equals(username).reverse().sortBy("endTime"),
    db.families.toArray(),
    db.openings.toArray(),
    db.nodes.toArray(),
    db.personalBlunders.toArray(),
  ]);

  const nodesMap = new Map(nodes.map((n) => [n.normFen, n]));
  const report = buildScoutingReport(games, families, openings, nodesMap, blunders);
  const freqs = computeOpeningFrequencies(games, families, openings);
  const allOpeningDrops = detectOpeningEvalDrops(games, nodesMap, {
    maxMove: 10,
    minDropCp: 150,
    families,
    openings,
  });
  const motifData = mineTacticalMotifs(games, blunders);

  const lines: string[] = [];
  lines.push(`PLAYER PROFILE: @${username}`);
  lines.push(
    `ARCHIVE: ${report.totalGames} games loaded | ${report.scannedGamesCount} full-game Stockfish scanned | ${report.openingScannedCount} moves 1-10 scanned`
  );
  lines.push(
    `SCORE: Overall ${report.overallWinRate}% | White ${report.habits.colorSplit.white.winRate}% (${report.habits.colorSplit.white.games}g) | Black ${report.habits.colorSplit.black.winRate}% (${report.habits.colorSplit.black.games}g)`
  );

  const formats = Object.entries(report.habits.byTimeClass)
    .sort(([, a], [, b]) => b.games - a.games)
    .map(([tc, s]) => `${tc}: ${s.games}g (${s.winRate}% score, ${s.wins}W-${s.draws}D-${s.losses}L)`);
  if (formats.length > 0) {
    lines.push(`FORMATS: ${formats.join(" | ")}`);
  }

  if (report.strengths.length > 0) {
    lines.push("\nSTRENGTHS (frequency-weighted):");
    for (const s of report.strengths) {
      lines.push(`- ${s.title} (${s.metric}): ${s.detail}`);
    }
  }

  if (report.weaknesses.length > 0) {
    lines.push("\nWEAKNESSES (frequency-weighted):");
    for (const w of report.weaknesses) {
      lines.push(`- ${w.title} (${w.metric}): ${w.detail}`);
    }
  }

  if (freqs.userMostPlayed.length > 0) {
    lines.push("\nMOST PLAYED OPENINGS (top 8):");
    for (const o of freqs.userMostPlayed.slice(0, 8)) {
      lines.push(
        `- ${o.ecoName} [${o.userColor}]: ${o.games}g, ${o.winRate}% (${o.wins}W-${o.draws}D-${o.losses}L)`
      );
    }
  }

  if (allOpeningDrops.length > 0) {
    lines.push("\nTOP MOVE 1-10 OPENING LEAKS (-1.5+ eval drop, top 12):");
    for (const d of allOpeningDrops.slice(0, 12)) {
      const devLabel = d.isRepertoireDeviation
        ? `DEVIATED from prep (${d.expectedPrepMoves.join("/")})`
        : "unprepped trap";
      lines.push(
        `- ${d.openingName} [${d.userColor}] Move ${d.moveNumber}: played ${d.playedMoveSan} (${d.occurrences}x, avg -${(d.avgDropCp / 100).toFixed(1)} eval) instead of ${d.bestMoveSan} | ${devLabel} | motif: ${d.motif}`
      );
    }
  } else {
    lines.push(
      "\nMOVE 1-10 OPENING LEAKS: None detected yet (either scans are still running or no -1.5+ drops occurred)."
    );
  }

  if (motifData.buckets.length > 0) {
    lines.push("\nTACTICAL MOTIF BREAKDOWN (all scanned mistakes):");
    for (const m of motifData.buckets) {
      lines.push(
        `- ${m.motif}: ${m.count} (${m.sharePct}% share, avg -${(m.avgCpLoss / 100).toFixed(1)} eval drop, ${m.solvedCount} drilled)`
      );
    }
  }

  lines.push("\nBEHAVIORAL HABITS:");
  lines.push(
    `- Thrown Wins (+3/+5 -> Lost): ${report.habits.thrownWins.length} games` +
      (report.habits.thrownWins.length > 0
        ? ` (top: ${report.habits.thrownWins
            .slice(0, 3)
            .map((t) => `vs ${t.game.opponentName} +${(t.maxUserEvalCp / 100).toFixed(1)}->L in ${t.game.ecoName}`)
            .join("; ")})`
        : "")
  );
  lines.push(`- Time-Trouble Losses (<20s left): ${report.habits.timeTroubleGames.length}`);
  lines.push(`- Quick Losses (<=20 moves): ${report.habits.quickLossGames.length}`);
  lines.push(`- Back-to-back Tilt Losses (<=6m gap): ${report.habits.tiltLossCount}`);
  lines.push(
    `- Phase Mistakes: Opening (1-10): ${report.habits.phaseMistakes.opening}, Middlegame: ${report.habits.phaseMistakes.middlegame}, Endgame: ${report.habits.phaseMistakes.endgame}`
  );
  if (report.habits.longGameStats.games > 0) {
    lines.push(
      `- Long Games (40+ moves): ${report.habits.longGameStats.winRate}% across ${report.habits.longGameStats.games} games`
    );
  }

  // Active screen / exercise / game context
  lines.push(`\nCURRENT SCREEN CONTEXT: ${ctx.pageName}`);
  if (ctx.currentFen) {
    lines.push(`Active board FEN: ${ctx.currentFen}`);
  }
  if (ctx.activeGame) {
    const g = ctx.activeGame;
    lines.push(
      `Active Game: vs ${g.opponentName} (${g.opponentRating}) | ${g.userColor} | ${g.result} | ${g.ecoName} | ${g.timeClass}` +
        (g.userAccuracy != null ? ` | Accuracy ${g.userAccuracy}%` : "")
    );
  }
  if (ctx.activeAnalyzedPly) {
    const p = ctx.activeAnalyzedPly;
    lines.push(
      `Active Move #${Math.ceil(p.ply / 2)}: played ${p.moveSan} (${p.classification}, -${(p.cpLoss / 100).toFixed(1)} eval) | best move: ${p.bestMoveSan}` +
        (p.pvSan?.length ? ` | best line: ${p.pvSan.slice(0, 5).join(" ")}` : "") +
        (p.refutationPvSan?.length ? ` | refutation: ${p.refutationPvSan.slice(0, 4).join(" ")}` : "") +
        (p.shortSummary ? ` | summary: ${p.shortSummary}` : "")
    );
  }

  return {
    text: lines.join("\n"),
    meta: {
      totalGames: report.totalGames,
      scannedGames: report.scannedGamesCount,
      openingScannedGames: report.openingScannedCount,
      openingDropsCount: allOpeningDrops.length,
      mistakesCount: motifData.totalMistakes,
    },
  };
}
