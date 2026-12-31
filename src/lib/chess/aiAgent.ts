import { Chess } from "chess.js";
import type { AnalyzedPly, StoredGame } from "@/types/chess";
import { db } from "@/lib/storage/db";
import { SEED_COURSES } from "@/data/seedCourses";
import { SEED_ENDGAMES } from "@/data/seedEndgames";
import { CLASSIFICATION_META, formatEvalLabel, cpToWinProb } from "./classifier";
import { generateCoachExplanation } from "./coach";
import { detectPhase } from "./fen";
import {
  analyzePhaseAndClock,
  computeOpeningFrequencies,
  detectOpeningLeaks,
  getGameMaxUserEvalCp,
  isThrownWin,
} from "./patternMiner";
import { stockfishEngine } from "./stockfish";

export interface AiActionChip {
  label: string;
  href?: string;
  jumpToPly?: number;
  prompt?: string;
}

export interface AiReply {
  text: string;
  bullets?: string[];
  actions?: AiActionChip[];
}

export interface ChessAiContextState {
  pageName: string;
  username: string;
  activeGame?: StoredGame | null;
  currentPly?: number;
  currentFen?: string;
  activeAnalyzedPly?: AnalyzedPly;
}

const CONCEPT_GUIDES: { keywords: string[]; title: string; summary: string; href: string }[] = [
  {
    keywords: ["lucena", "bridge"],
    title: "Lucena Position (Building the Bridge)",
    summary:
      "With your pawn on the 7th rank and your king in front of it, push the defending king away by 1–2 files, advance your rook to the 4th rank, then bring your king out and block checks with the rook.",
    href: "/practice?tab=endgames",
  },
  {
    keywords: ["philidor", "3rd rank", "third rank"],
    title: "Philidor Defense (Rook Endgame Draw)",
    summary:
      "Keep your rook passively on the 3rd (or 6th) rank to stop the enemy king from crossing. Once the opponent pushes their pawn to the 6th rank, drop your rook to the back rank and give endless checks from behind.",
    href: "/practice?tab=endgames",
  },
  {
    keywords: ["opposition", "king and pawn", "king & pawn"],
    title: "Opposition in King & Pawn Endgames",
    summary:
      "Direct opposition means kings face each other with 1 square between them. The player who does NOT have to move holds the opposition and forces the other king to yield ground.",
    href: "/practice?tab=endgames",
  },
  {
    keywords: ["vienna", "nc3", "f4"],
    title: "Vienna Game & Gambit (1.e4 e5 2.Nc3)",
    summary:
      "Hold back Nf3 so you can strike with f2-f4. Against 2...Nf6 play 3.f4 (Vienna Gambit) — meet 3...d5 with 4.fxe5 Nxe4 5.Qf3 or 5.Nf3. Against 2...Nc6 play 3.Bc4 first before pushing f4!",
    href: "/openings?family=white-nc3-f4-attack",
  },
  {
    keywords: ["grand prix", "sicilian", "c5"],
    title: "Grand Prix Attack vs Sicilian (1.e4 c5 2.Nc3 Nc6 3.f4)",
    summary:
      "Develop with Nc3, f4, Nf3, Bb5 (or Bc4), O-O, and swing Qe1-h4 toward the kingside. Avoid pushing f5 too early before your pieces are ready, and watch for Black's ...d5 central counter.",
    href: "/openings?family=white-nc3-f4-attack",
  },
  {
    keywords: ["latvian", "rousseau", "f5"],
    title: "...f5 Counter-Gambit Web (Latvian / Rousseau)",
    summary:
      "Strike 1.e4 e5 2.Nf3 with 2...f5 (or 2...Nc6 3.Bc4 f5). If White declines with Bc4 after 2...f5, 3...Nc6 transposes directly into the Rousseau Gambit with open f-file counterplay.",
    href: "/openings?family=black-f5-counter-gambits",
  },
  {
    keywords: ["fork", "pin", "skewer", "discovered"],
    title: "Core Tactical Motifs",
    summary:
      "Always scan Checks, Captures, and Threats (CCT) first. Knights excel at forks on undefended pieces, while bishops and rooks create pins and skewers along open diagonals and files.",
    href: "/practice?tab=tactics",
  },
];

function formatGameShort(g: StoredGame): string {
  const date = new Date(g.endTime * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `${g.result.toUpperCase()} vs ${g.opponentName} (${g.opponentRating || "?"}) · ${g.ecoName} · ${date}`;
}

export async function runLocalChessAi(
  rawQuery: string,
  ctx: ChessAiContextState
): Promise<AiReply> {
  const q = rawQuery.trim();
  const lower = q.toLowerCase();

  const settings = await db.settings.get("singleton");
  const username = (ctx.username || settings?.chessComUsername || "ssaabbbbii").toLowerCase();
  const [games, families, openings] = await Promise.all([
    db.games.where("username").equals(username).reverse().sortBy("endTime"),
    db.families.toArray(),
    db.openings.toArray(),
  ]);

  // 1. Thrown Wins / "+5 and lost" / winning-then-lost questions
  if (
    /(\+\d+|winning|ahead|up\s+\d+|advantage|thrown|threw|blew|choked|still lost|lost after)/i.test(q) &&
    /(lost|lose|loss|games?|how many|which)/i.test(q)
  ) {
    const numMatch = /\+?(\d+(?:\.\d+)?)/.exec(q);
    const thresholdPawns = numMatch ? Math.min(15, Math.max(1, Number(numMatch[1]))) : 3;
    const thresholdCp = thresholdPawns * 100;

    const analyzed = games.filter((g) => g.analyzed && g.reviewMoves && g.reviewMoves.length > 0);
    const thrown = analyzed.filter((g) => isThrownWin(g, thresholdCp));

    if (analyzed.length === 0) {
      return {
        text: `None of ${username}'s ${games.length} synced games have Stockfish evaluations yet, so I can't measure exact +${thresholdPawns} eval peaks yet.`,
        bullets: [
          "Click 'Scan All Games' (default) or 'Last 3 Months' on the Scouting Report or Mistake Patterns page to analyze your games.",
          "Once scanned, I can tell you the exact count and open every thrown win in 1 click.",
        ],
        actions: [
          { label: "Open Games & Review", href: "/games" },
          { label: "Back to Dashboard", href: "/" },
        ],
      };
    }

    const bullets = thrown.slice(0, 5).map((g) => {
      const peak = getGameMaxUserEvalCp(g);
      const peakStr = peak != null ? `+${(peak / 100).toFixed(1)}` : `+${thresholdPawns}+`;
      return `Peak ${peakStr} → ${formatGameShort(g)}`;
    });

    const actions: AiActionChip[] = thrown.slice(0, 3).map((g) => ({
      label: `Review vs ${g.opponentName}`,
      href: `/games?game=${encodeURIComponent(g.id)}`,
    }));
    if (analyzed.length < games.length) {
      actions.push({ label: "Scan More Games", href: "/games" });
    }

    return {
      text:
        thrown.length > 0
          ? `Found ${thrown.length} game(s) (out of ${analyzed.length} Stockfish-analyzed games for ${username}) where you reached at least +${thresholdPawns}.0 and still lost:`
          : `Good news — out of ${analyzed.length} Stockfish-analyzed games for ${username}, 0 games reached +${thresholdPawns}.0 and ended in a loss.`,
      bullets:
        analyzed.length < games.length
          ? [
              ...bullets,
              `Note: ${games.length - analyzed.length} synced games are not analyzed yet (use Scan All Games or Last 3 Months to include them).`,
            ]
          : bullets,
      actions,
    };
  }

  // 2. Current Game Turning Point question
  if (/(turning point|changed|where did.*go wrong|pivotal|swing|key moment)/i.test(q)) {
    const game = ctx.activeGame;
    if (!game) {
      return {
        text: "Open any game in Games & Review first, then ask me for its turning point!",
        actions: [{ label: "Open Games & Review", href: "/games" }],
      };
    }
    if (!game.reviewMoves || game.reviewMoves.length === 0) {
      return {
        text: `This game vs ${game.opponentName} hasn't been reviewed by Stockfish yet. Click "Review Game" in Review Studio first, and I'll pinpoint the exact turning points!`,
        actions: [{ label: "Go to Review Studio", href: `/games?game=${encodeURIComponent(game.id)}` }],
      };
    }

    const swings = game.reviewMoves
      .map((p) => {
        const beforeW = cpToWinProb(p.evalBeforeCp);
        const afterW = cpToWinProb(p.evalAfterCp);
        return { ply: p, absSwing: Math.abs(afterW - beforeW), beforeW, afterW };
      })
      .sort((a, b) => b.absSwing - a.absSwing)
      .slice(0, 3);

    return {
      text: `Top turning points in your game vs ${game.opponentName} (${game.ecoName}):`,
      bullets: swings.map((s) => {
        const moveNum = Math.ceil(s.ply.ply / 2);
        const side = s.ply.ply % 2 === 1 ? "White" : "Black";
        const meta = CLASSIFICATION_META[s.ply.classification];
        return `Move ${moveNum} (${side}: ${s.ply.moveSan} · ${meta.label} ${meta.symbol}) — Eval went from ${formatEvalLabel(s.ply.evalBeforeCp, s.ply.mateBefore)} to ${formatEvalLabel(s.ply.evalAfterCp, s.ply.mateAfter)} (${Math.round(s.absSwing)}% win-chance swing).`;
      }),
      actions: swings.map((s) => ({
        label: `Jump to Move ${Math.ceil(s.ply.ply / 2)} (${s.ply.moveSan})`,
        jumpToPly: s.ply.ply,
      })),
    };
  }

  // 3. Current Move / Position Q&A ("Why is this move not better?", "What is the best move here?")
  if (
    /(why.*move|not better|why.*bad|why.*blunder|why.*mistake|best move|what should|this position|explain.*move|what was better)/i.test(
      q
    )
  ) {
    if (ctx.activeAnalyzedPly) {
      const p = ctx.activeAnalyzedPly;
      const meta = CLASSIFICATION_META[p.classification];
      const deeper = p.deeperExplanation;
      const bullets: string[] = [];
      if (deeper?.refutationText) bullets.push(deeper.refutationText);
      if (deeper?.bestMoveText) bullets.push(deeper.bestMoveText);
      if (deeper?.tacticalMotifs?.length) bullets.push(`Themes: ${deeper.tacticalMotifs.join(", ")}`);
      if (deeper?.winSwingText) bullets.push(deeper.winSwingText);

      return {
        text: `${p.moveSan} (${meta.label} ${meta.symbol}): ${p.shortSummary || p.coachExplanation}`,
        bullets: bullets.length ? bullets : undefined,
        actions: p.ply > 0 ? [{ label: `Inspect Move ${Math.ceil(p.ply / 2)}`, jumpToPly: p.ply }] : undefined,
      };
    }

    if (ctx.currentFen) {
      try {
        const evalRes = await stockfishEngine.evaluatePosition(ctx.currentFen, { depth: 13, multiPv: 2 });
        const top = evalRes.lines[0];
        const second = evalRes.lines[1];
        const bullets: string[] = [];
        if (top) {
          bullets.push(
            `#1 ${evalRes.bestMoveSan} (${formatEvalLabel(top.cpWhite, top.mateWhite)}) → ${top.pvSan.slice(0, 5).join(" ")}`
          );
        }
        if (second) {
          bullets.push(
            `#2 ${second.pvSan[0] || ""} (${formatEvalLabel(second.cpWhite, second.mateWhite)}) → ${second.pvSan.slice(0, 5).join(" ")}`
          );
        }

        // Synthesize quick coach insight for the top move
        const c = new Chess(ctx.currentFen);
        const mv = evalRes.bestMoveSan ? c.move(evalRes.bestMoveSan) : null;
        let summary = `Stockfish 19 recommends ${evalRes.bestMoveSan} here.`;
        if (mv && top) {
          const coach = generateCoachExplanation({
            fenBefore: ctx.currentFen,
            fenAfter: c.fen(),
            moveSan: mv.san,
            moveUci: `${mv.from}${mv.to}${mv.promotion || ""}`,
            bestMoveSan: mv.san,
            bestMoveUci: evalRes.bestMoveUci,
            pvSan: top.pvSan,
            classification: "best",
            cpLoss: 0,
            moverColor: mv.color === "w" ? "white" : "black",
            phase: detectPhase(ctx.currentFen, ctx.currentPly || 12),
          });
          summary = coach.shortSummary;
        }

        return {
          text: summary,
          bullets,
        };
      } catch {
        return {
          text: "Open a game or position on a board first so I can run Stockfish on it.",
          actions: [{ label: "Open Games & Review", href: "/games" }],
        };
      }
    }

    return {
      text: "Navigate to any move inside Games & Review (or click a position in Opening Prep), and I'll explain why a move works or fails!",
      actions: [{ label: "Open Games & Review", href: "/games" }],
    };
  }

  // 4. Opening Frequency, Best/Worst Openings, Leaks
  if (/(most.*opening|frequent|most played|favorite opening|worst opening|best opening|opening leak|score.*as (white|black)|win rate)/i.test(q)) {
    if (games.length === 0) {
      return {
        text: `No synced games found yet for ${username}. Sync your games on the Dashboard first!`,
        actions: [{ label: "Go to Scouting Report", href: "/" }],
      };
    }

    const { userMostPlayed } = computeOpeningFrequencies(games, families, openings);
    const leaks = detectOpeningLeaks(games, 2);
    const diag = analyzePhaseAndClock(games);

    if (/worst|leak|struggl|weak/i.test(q)) {
      const topLeaks = leaks.slice(0, 4);
      return {
        text: `Top opening leaks for ${username} (ranked by games played × win-rate deficit):`,
        bullets: topLeaks.map(
          (l) => `${l.ecoName} (${l.userColor}): ${l.games} games · ${l.winRate}% score (${l.wins}W-${l.draws}D-${l.losses}L)`
        ),
        actions: [
          ...topLeaks.slice(0, 2).map((l) => ({
            label: `Review ${l.ecoName.slice(0, 18)}`,
            href: `/games?game=${encodeURIComponent(l.recentGameId)}`,
          })),
          { label: "Open Opening Lab", href: "/openings" },
        ],
      };
    }

    if (/white|black/i.test(q) && /score|win|better|color/i.test(q)) {
      return {
        text: `${username}'s score across ${games.length} synced games:`,
        bullets: [
          `As White: ${diag.winsByColor.white.winRate}% (${diag.winsByColor.white.wins}W-${diag.winsByColor.white.draws}D-${diag.winsByColor.white.losses}L across ${diag.winsByColor.white.games} games)`,
          `As Black: ${diag.winsByColor.black.winRate}% (${diag.winsByColor.black.wins}W-${diag.winsByColor.black.draws}D-${diag.winsByColor.black.losses}L across ${diag.winsByColor.black.games} games)`,
        ],
        actions: [{ label: "View Opening Lab", href: "/openings" }],
      };
    }

    const topPlayed = userMostPlayed.slice(0, 5);
    return {
      text: `Most frequently played openings for ${username} (across ${games.length} synced games):`,
      bullets: topPlayed.map(
        (o, idx) =>
          `${idx + 1}. ${o.ecoName} (${o.userColor}) — ${o.games} games · ${o.winRate}% score (${o.wins}W-${o.draws}D-${o.losses}L)`
      ),
      actions: [
        { label: "Open Opening Lab", href: "/openings" },
        ...(topPlayed[0]
          ? [{ label: `Review Latest ${topPlayed[0].ecoName.slice(0, 16)}`, href: `/games?game=${encodeURIComponent(topPlayed[0].recentGameId)}` }]
          : []),
      ],
    };
  }

  // 5. Habit / Time Trouble / Quick Losses / Accuracy stats
  if (/(time trouble|quick loss|accuracy|habit|blunder|how am i doing|stats|summary)/i.test(q)) {
    const diag = analyzePhaseAndClock(games);
    return {
      text: `Performance snapshot for ${username} (${games.length} synced games):`,
      bullets: [
        `White: ${diag.winsByColor.white.winRate}% (${diag.winsByColor.white.games} games) · Black: ${diag.winsByColor.black.winRate}% (${diag.winsByColor.black.games} games)`,
        `Time-trouble losses (<20s left): ${diag.timeTroubleLosses}`,
        `Quick losses (≤20 moves): ${diag.quickLossesUnder20Moves}`,
        diag.avgAccuracy != null
          ? `Average analyzed accuracy: ${diag.avgAccuracy}% across ${diag.analyzedGames} games`
          : "No games analyzed with Stockfish yet — run a scan from Scouting Report or Mistake Patterns.",
      ],
      actions: [
        { label: "Open Mistake Patterns", href: "/mistakes" },
        { label: "Behavioral Habits", href: "/mistakes?view=habits" },
      ],
    };
  }

  // 6. Specific Opening or Chess Concept Q&A
  for (const guide of CONCEPT_GUIDES) {
    if (guide.keywords.some((kw) => lower.includes(kw))) {
      // Also attach user's personal score if it's an opening
      const matchingGames = games.filter((g) =>
        guide.keywords.some((kw) => `${g.ecoName} ${g.ecoSlug}`.toLowerCase().includes(kw))
      );
      const extra =
        matchingGames.length > 0
          ? `Your personal record in matching games: ${matchingGames.length} games (${Math.round(
              ((matchingGames.filter((g) => g.result === "win").length +
                matchingGames.filter((g) => g.result === "draw").length * 0.5) /
                matchingGames.length) *
                100
            )}% score).`
          : undefined;

      return {
        text: `${guide.title}: ${guide.summary}`,
        bullets: extra ? [extra] : undefined,
        actions: [{ label: "Open Study Section", href: guide.href }],
      };
    }
  }

  // Search seeded courses & endgames by keyword
  const courseMatch = SEED_COURSES.find((c) =>
    lower.split(/\s+/).some((w) => w.length >= 4 && `${c.title} ${c.summary}`.toLowerCase().includes(w))
  );
  if (courseMatch) {
    return {
      text: `${courseMatch.title}: ${courseMatch.summary}`,
      bullets: courseMatch.keyTakeaways.slice(0, 3),
      actions: [{ label: "Open Course", href: "/practice?tab=courses" }],
    };
  }

  const endgameMatch = SEED_ENDGAMES.find((e) =>
    lower.split(/\s+/).some((w) => w.length >= 4 && `${e.title} ${e.category}`.toLowerCase().includes(w))
  );
  if (endgameMatch) {
    return {
      text: `${endgameMatch.title} (${endgameMatch.goal} as ${endgameMatch.playerColor}):`,
      bullets: endgameMatch.keyRules.slice(0, 3),
      actions: [{ label: "Play in Endgame Lab", href: "/practice?tab=endgames" }],
    };
  }

  // 7. Helpful local fallback with clickable examples
  return {
    text: "I'm your 100% local, offline-capable Chess AI (powered by your synced Chess.com games + Stockfish 19). Try asking one of these:",
    bullets: [
      "Game history: \"What is my most frequently used opening?\" or \"In how many games was I +5 and still lost?\"",
      "Current game: \"What was the turning point of this match?\" or \"Why is this move not better?\"",
      "Study & prep: \"How do I play the Vienna Gambit?\" or \"Explain Lucena position\"",
    ],
    actions: [
      { label: "Most played opening?", prompt: "What is my most frequently used opening?" },
      { label: "+5 and still lost?", prompt: "In how many games was I +5 and still lost?" },
      { label: "Top opening leaks?", prompt: "What are my worst opening leaks?" },
      ...(ctx.activeGame
        ? [{ label: "Game turning point?", prompt: "What was the turning point of this match?" }]
        : []),
    ],
  };
}
