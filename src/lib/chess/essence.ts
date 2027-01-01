import { db, ensureSeeded } from "@/lib/storage/db";
import {
  buildScoutingReport,
  computeOpeningFrequencies,
  detectOpeningEvalDrops,
  mineTacticalMotifs,
} from "./patternMiner";
import { formatEvalDropLabel, formatPeakEvalLabel, STUDY_DROP_THRESHOLD_CP } from "./classifier";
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
  await ensureSeeded().catch(() => {});
  const username = (usernameInput || ctx.username || "ssaabbbbii").trim().toLowerCase();

  const [games, families, openings, nodes, blunders] = await Promise.all([
    db.games.where("username").equals(username).reverse().sortBy("endTime").catch(() => []),
    db.families.toArray().catch(() => []),
    db.openings.toArray().catch(() => []),
    db.nodes.toArray().catch(() => []),
    db.personalBlunders.toArray().catch(() => []),
  ]);

  const nodesMap = new Map(nodes.map((n) => [n.normFen, n]));
  const report = buildScoutingReport(games, families, openings, nodesMap, blunders);
  const freqs = computeOpeningFrequencies(games, families, openings);
  const allOpeningDrops = detectOpeningEvalDrops(games, nodesMap, {
    maxMove: 10,
    minDropCp: STUDY_DROP_THRESHOLD_CP,
    families,
    openings,
  });
  const motifData = mineTacticalMotifs(games, blunders);

  const lines: string[] = [];
  lines.push(`PLAYER PROFILE: @${username}`);
  lines.push(
    `ARCHIVE: ${report.totalGames} games loaded | ${report.scannedGamesCount} analyzed | ${report.openingScannedCount} moves 1-10 scanned | ${report.openingDropGameRatePct}% games have a -1.5+ opening drop`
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
    lines.push("\nSTRENGTHS (bidirectional macro metrics + tags):");
    for (const s of report.strengths) {
      lines.push(`- ${s.title} (${s.metric}) [${s.tags.join(", ")}]: ${s.detail}`);
    }
  }

  if (report.weaknesses.length > 0) {
    lines.push("\nWEAKNESSES (bidirectional macro metrics + tags):");
    for (const w of report.weaknesses) {
      lines.push(`- ${w.title} (${w.metric}) [${w.tags.join(", ")}]: ${w.detail}`);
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

  if (report.topOpeningLeakGroups.length > 0) {
    lines.push("\nTOP MOVE 1-10 OPENING LEAK GROUPS (-1.5+ drop rate):");
    for (const grp of report.topOpeningLeakGroups) {
      lines.push(
        `- ${grp.openingName} [${grp.userColor}]: ${grp.dropRatePct}% drop rate | avg ${formatEvalDropLabel(grp.avgDropCp)} | tags: ${grp.tags.join(", ")}`
      );
    }
  } else {
    lines.push(
      "\nMOVE 1-10 OPENING LEAKS: None detected yet (either scans are still running or no -1.5+ drops occurred)."
    );
  }

  if (motifData.buckets.length > 0) {
    lines.push("\nTACTICAL MOTIF BREAKDOWN (bidirectional rates, -1.5+ threshold):");
    for (const m of motifData.buckets) {
      lines.push(
        `- ${m.motif}: ${m.perGame.toFixed(2)}/game (${m.sharePct}% share, ${m.affectedGamesPct}% of games, avg ${formatEvalDropLabel(m.avgCpLoss)}, ${m.solvedPct}% drilled) [${m.tags.join(", ")}]`
      );
    }
  }

  lines.push("\nBEHAVIORAL HABITS (% of losses):");
  lines.push(
    `- Thrown Wins (+3.0 -> Lost): ${report.habitRates.thrownWinsPctOfLosses}% of analyzed losses` +
      (report.habits.thrownWins.length > 0
        ? ` (samples: ${report.habits.thrownWins
            .slice(0, 3)
            .map((t) => `vs ${t.game.opponentName} ${formatPeakEvalLabel(t.maxUserEvalCp)}->L in ${t.game.ecoName}`)
            .join("; ")})`
        : "")
  );
  lines.push(`- Time-Trouble Losses (<20s left): ${report.habitRates.timeTroublePctOfLosses}% of losses`);
  lines.push(`- Quick Losses (<=20 moves): ${report.habitRates.quickLossesPctOfLosses}% of losses`);
  lines.push(`- Back-to-back Tilt Losses (<=6m gap): ${report.habitRates.tiltLossesPctOfLosses}% of losses`);
  const phaseTotal = Math.max(
    1,
    report.habits.phaseMistakes.opening +
      report.habits.phaseMistakes.middlegame +
      report.habits.phaseMistakes.endgame
  );
  lines.push(
    `- Phase Error Share: Opening (1-10): ${Math.round((report.habits.phaseMistakes.opening / phaseTotal) * 100)}%, Middlegame: ${Math.round((report.habits.phaseMistakes.middlegame / phaseTotal) * 100)}%, Endgame: ${Math.round((report.habits.phaseMistakes.endgame / phaseTotal) * 100)}%`
  );
  if (report.habits.longGameStats.games > 0) {
    lines.push(
      `- Long Games (40+ moves): ${report.habits.longGameStats.winRate}% score across ${Math.round((report.habits.longGameStats.games / Math.max(1, report.totalGames)) * 100)}% of games`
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
      `Active Move #${Math.ceil(p.ply / 2)}: played ${p.moveSan} (${p.classification}, ${formatEvalDropLabel(p.cpLoss)} eval) | best move: ${p.bestMoveSan}` +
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
