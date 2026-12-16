import { Chess, type Square } from "chess.js";
import type { DeeperExplanation, MoveClassification } from "@/types/chess";
import { getMaterialBalance } from "./fen";
import { CLASSIFICATION_META } from "./classifier";
import { uciToMoveObj } from "./pgn";

export interface CoachInput {
  fenBefore: string;
  fenAfter: string;
  moveSan: string;
  moveUci: string;
  bestMoveSan: string;
  bestMoveUci: string;
  pvSan: string[];
  refutationPvSan?: string[];
  classification: MoveClassification;
  cpLoss: number;
  winBefore?: number;
  winAfter?: number;
  moverColor: "white" | "black";
  phase: "opening" | "middlegame" | "endgame";
  repertoireNote?: string;
  repertoireDeviation?: "user" | "opponent" | null;
}

const PIECE_NAMES: Record<string, string> = {
  p: "pawn",
  n: "knight",
  b: "bishop",
  r: "rook",
  q: "queen",
  k: "king",
};

const PIECE_VALS: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const CENTER_SQUARES: Square[] = ["d4", "e4", "d5", "e5"];

export function inferTacticalMotif(params: {
  fenBefore: string;
  bestMoveUci: string;
  pvSan: string[];
  phase: "opening" | "middlegame" | "endgame";
}): string {
  const { fenBefore, bestMoveUci, pvSan, phase } = params;
  if (phase === "endgame") return "Endgame Technique";
  try {
    const c = new Chess(fenBefore);
    const mv = c.move({
      from: bestMoveUci.slice(0, 2),
      to: bestMoveUci.slice(2, 4),
      promotion: bestMoveUci.length > 4 ? bestMoveUci[4] : undefined,
    });
    if (!mv) return "Tactical Shot";
    if (c.isCheckmate() || pvSan.some((s) => s.includes("#"))) return "Checkmate Pattern";
    if (mv.piece === "n" && mv.san.includes("+")) return "Knight Fork / Check";
    if (mv.captured && mv.piece !== "p") {
      return "Winning Material";
    }
    if (mv.san.includes("+")) return "Checking Attack";
    if (mv.piece === "p" && (mv.to[1] === "7" || mv.to[1] === "2" || mv.to[1] === "8" || mv.to[1] === "1")) {
      return "Pawn Promotion Threat";
    }
    if (pvSan.length >= 3) return "Calculation / Combination";
  } catch {
    // ignore
  }
  return "Tactical Opportunity";
}

function detectHangingOrFork(chessAfter: Chess, colorJustMoved: "white" | "black"): {
  hangingSquares: string[];
  hasForkOpp: boolean;
  givesCheckOpp: boolean;
} {
  const oppTurn = colorJustMoved === "white" ? "b" : "w";
  const movedColorChar = colorJustMoved === "white" ? "w" : "b";
  const hangingSquares: string[] = [];
  let hasForkOpp = false;
  let givesCheckOpp = false;

  try {
    const oppMoves = chessAfter.moves({ verbose: true });
    for (const m of oppMoves) {
      if (m.san.includes("+") || m.san.includes("#")) givesCheckOpp = true;
      if (m.captured) {
        const capVal = PIECE_VALS[m.captured] || 0;
        const attVal = PIECE_VALS[m.piece] || 0;
        const isDefended = chessAfter.isAttacked(m.to as Square, movedColorChar);
        if (!isDefended && capVal >= 3) {
          hangingSquares.push(`${PIECE_NAMES[m.captured]} on ${m.to}`);
        } else if (capVal > attVal && capVal >= 3) {
          hangingSquares.push(`${PIECE_NAMES[m.captured]} on ${m.to}`);
        }
      }
    }

    // Check if opponent's top reply attacks 2+ valuable pieces
    const firstCheckMove = oppMoves.find((m) => m.san.includes("+"));
    if (firstCheckMove) {
      const test = new Chess(chessAfter.fen());
      test.move(firstCheckMove);
      const targets = test
        .moves({ verbose: true })
        .filter((m) => m.from === firstCheckMove.to && m.captured && (PIECE_VALS[m.captured] || 0) >= 3);
      if (targets.length >= 1) hasForkOpp = true;
    }
  } catch {
    // ignore
  }

  return {
    hangingSquares: [...new Set(hangingSquares)].slice(0, 2),
    hasForkOpp,
    givesCheckOpp,
  };
}

function compareLineMaterial(fenStart: string, pvSan: string[], moverColor: "white" | "black"): number {
  try {
    const c = new Chess(fenStart);
    const baseBal = getMaterialBalance(fenStart);
    for (const san of pvSan.slice(0, 4)) {
      if (!c.move(san)) break;
    }
    const endBal = getMaterialBalance(c.fen());
    return moverColor === "white" ? endBal.diff - baseBal.diff : baseBal.diff - endBal.diff;
  } catch {
    return 0;
  }
}

export function generateCoachExplanation(input: CoachInput): {
  shortSummary: string;
  coachExplanation: string;
  deeperExplanation: DeeperExplanation;
} {
  const {
    fenBefore,
    fenAfter,
    moveSan,
    moveUci,
    bestMoveSan,
    bestMoveUci,
    pvSan,
    refutationPvSan = [],
    classification,
    cpLoss,
    winBefore,
    winAfter,
    moverColor,
    phase,
    repertoireNote,
    repertoireDeviation,
  } = input;

  const meta = CLASSIFICATION_META[classification];
  const winDrop =
    winBefore != null && winAfter != null ? Math.max(0, Math.round(winBefore - winAfter)) : null;
  const winSwingText =
    winBefore != null && winAfter != null
      ? `Win chance: ${Math.round(winBefore)}% → ${Math.round(winAfter)}%${
          winDrop && winDrop >= 2 ? ` (-${winDrop}%)` : ""
        }`
      : cpLoss > 0
        ? `Eval impact: -${(cpLoss / 100).toFixed(1)} pawns`
        : "Maintains evaluation";

  if (repertoireNote && classification === "book") {
    const shortSummary = `Book move (${moveSan}). ${repertoireNote}`;
    return {
      shortSummary,
      coachExplanation: shortSummary,
      deeperExplanation: {
        verdict: `${moveSan} follows your saved Opening Prep.`,
        tacticalMotifs: ["Opening Theory"],
        positionalNotes: [repertoireNote],
        winSwingText: "0% eval loss (Book)",
      },
    };
  }

  const tacticalMotifs: string[] = [];
  const positionalNotes: string[] = [];
  let shortSummary = "";
  let refutationText: string | undefined;
  let bestMoveText: string | undefined;

  try {
    const before = new Chess(fenBefore);
    const after = new Chess(fenAfter);
    const matBefore = getMaterialBalance(fenBefore);
    const matAfter = getMaterialBalance(fenAfter);

    const movedPiece = before.get(moveUci.slice(0, 2) as Square);
    const pieceLabel = movedPiece ? PIECE_NAMES[movedPiece.type] || "piece" : "piece";

    if (after.isCheckmate()) {
      const msg = `${moveSan} delivers checkmate! Game over.`;
      return {
        shortSummary: msg,
        coachExplanation: msg,
        deeperExplanation: {
          verdict: msg,
          tacticalMotifs: ["Checkmate"],
          positionalNotes: [],
          winSwingText: "100% — Checkmate",
        },
      };
    }

    if (repertoireDeviation === "user") {
      positionalNotes.push("You stepped away from your saved Opening Prep here.");
    } else if (repertoireDeviation === "opponent") {
      positionalNotes.push("Opponent deviated from your saved Opening Prep — you can capture this sideline.");
    }

    if (moveSan === "O-O" || moveSan === "O-O-O") {
      positionalNotes.push("Castles the king to safety and connects rooks.");
    } else if (after.inCheck()) {
      tacticalMotifs.push("Gives Check");
      positionalNotes.push(`${moveSan} forces an immediate response from the enemy king.`);
    }

    if (phase === "opening" && (moveSan === "f4" || moveSan === "f5")) {
      positionalNotes.push(
        "Launches the early f-file battering-ram break typical of Vienna, Grand Prix, and ...f5 systems."
      );
    }

    // Mobility / center control check for played vs best move
    let bestFenAfter = "";
    try {
      if (bestMoveUci && bestMoveUci.length >= 4) {
        const bestSim = new Chess(fenBefore);
        const bmv = bestSim.move(uciToMoveObj(bestMoveUci));
        if (bmv) {
          bestFenAfter = bestSim.fen();
          const destSq = bmv.to as Square;
          if (CENTER_SQUARES.includes(destSq)) {
            positionalNotes.push(`${bestMoveSan} fights directly for central control on ${destSq}.`);
          }
          if (bestSim.inCheck()) {
            tacticalMotifs.push(`Best move ${bestMoveSan} gives check`);
          }
        }
      }
    } catch {
      // ignore
    }

    const matChangeForMover =
      moverColor === "white" ? matAfter.diff - matBefore.diff : matBefore.diff - matAfter.diff;

    const { hangingSquares, hasForkOpp, givesCheckOpp } = detectHangingOrFork(after, moverColor);

    if (classification === "brilliant") {
      shortSummary = `${moveSan} is Brilliant (!!): a bold sacrifice that opens lines and keeps a winning initiative.`;
      tacticalMotifs.push("Tactical Sacrifice");
      if (pvSan.length > 1) {
        bestMoveText = `Follow-up idea: ${pvSan.slice(0, 4).join(" ")}`;
      }
    } else if (classification === "great") {
      shortSummary = `${moveSan} is a Great Move (!): the only continuation that holds or seizes the advantage here.`;
      tacticalMotifs.push("Critical Only-Move");
      if (pvSan.length > 1) {
        bestMoveText = `Engine line: ${pvSan.slice(0, 4).join(" ")}`;
      }
    } else if (
      classification === "best" ||
      classification === "excellent" ||
      classification === "good" ||
      classification === "book"
    ) {
      if (classification === "book") {
        shortSummary = `${moveSan} is standard opening theory.`;
      } else if (matChangeForMover > 0) {
        shortSummary = `${moveSan} wins material (+${matChangeForMover}) cleanly.`;
        tacticalMotifs.push("Material Gain");
      } else if (classification === "best") {
        shortSummary = `${moveSan} is the top engine choice, keeping your ${pieceLabel} active and well-placed.`;
      } else if (classification === "excellent") {
        shortSummary = `${moveSan} is an excellent move, almost identical in strength to ${bestMoveSan || moveSan}.`;
      } else {
        shortSummary =
          bestMoveSan && bestMoveSan !== moveSan
            ? `${moveSan} is solid, though ${bestMoveSan} kept slightly tighter control.`
            : `${moveSan} keeps the position solid and playable.`;
      }

      if (bestMoveSan && bestMoveSan !== moveSan && pvSan.length > 0) {
        bestMoveText = `Top alternative was ${bestMoveSan} (${pvSan.slice(0, 4).join(" ")})`;
      } else if (pvSan.length > 1) {
        bestMoveText = `Main continuation: ${pvSan.slice(0, 4).join(" ")}`;
      }
    } else {
      // Inaccuracy, Mistake, Miss, or Blunder
      const oppRef = refutationPvSan.slice(0, 4);
      const refLineStr = oppRef.length > 0 ? oppRef.join(" ") : "";
      const bestLineStr = pvSan.slice(0, 4).join(" ");

      const bestMatGain = compareLineMaterial(fenBefore, pvSan, moverColor);
      const refMatLoss = compareLineMaterial(fenAfter, oppRef, moverColor);

      if (hangingSquares.length > 0) {
        tacticalMotifs.push(`Leaves ${hangingSquares.join(" & ")} vulnerable`);
      }
      if (hasForkOpp) {
        tacticalMotifs.push("Allows a tactical check/fork");
      } else if (givesCheckOpp && oppRef[0]?.includes("+")) {
        tacticalMotifs.push(`Allows forcing check (${oppRef[0]})`);
      }
      if (pvSan.some((s) => s.includes("#"))) {
        tacticalMotifs.push("Missed forced checkmate");
      } else if (refLineStr.includes("#")) {
        tacticalMotifs.push("Walks into forced checkmate");
      }

      // Concise 1-2 sentence summary comparing played move vs best move
      let whyBad = "";
      if (refLineStr.includes("#")) {
        whyBad = `walks into a forced mate starting with ${refLineStr}`;
      } else if (hangingSquares.length > 0 && refMatLoss < 0) {
        whyBad = `leaves your ${hangingSquares[0]} undefended to ${oppRef[0] || "capture"}`;
      } else if (matChangeForMover < 0 && refMatLoss < 0) {
        whyBad = `drops material after ${refLineStr || "the opponent's reply"}`;
      } else if (classification === "miss") {
        whyBad = bestMatGain > 0
          ? `lets the opponent escape when ${bestMoveSan} would win material (${bestLineStr})`
          : `misses a winning tactical shot with ${bestMoveSan}`;
      } else if (oppRef.length > 0) {
        whyBad = `allows ${oppRef.slice(0, 2).join(" ")} to seize the initiative`;
      } else {
        whyBad = `loses ground compared to the sharper ${bestMoveSan}`;
      }

      const whyBest =
        bestMoveSan && bestMoveSan !== moveSan
          ? pvSan.some((s) => s.includes("#"))
            ? `${bestMoveSan} forces checkmate (${bestLineStr}).`
            : bestMatGain >= 2
              ? `${bestMoveSan} wins material via ${bestLineStr}.`
              : `${bestMoveSan} was stronger${bestLineStr ? ` (${bestLineStr})` : ""}.`
          : "";

      shortSummary = `${meta.label}: ${moveSan} ${whyBad}.${whyBest ? ` ${whyBest}` : ""}`;

      if (refLineStr) {
        refutationText = `Opponent's punishment: ${refLineStr}${
          refMatLoss <= -2 ? ` (loses ~${Math.abs(refMatLoss)} pawns of material)` : ""
        }`;
      }
      if (bestMoveSan && bestMoveSan !== moveSan) {
        bestMoveText = `Better was ${bestMoveSan}${bestLineStr ? ` → ${bestLineStr}` : ""}`;
      }

      if (bestFenAfter && positionalNotes.length === 0) {
        positionalNotes.push(
          phase === "endgame"
            ? `${bestMoveSan} activates your pieces and guards key endgame squares.`
            : `${bestMoveSan} improves piece coordination and avoids creating targets.`
        );
      }
    }

    if (tacticalMotifs.length === 0) {
      tacticalMotifs.push(
        inferTacticalMotif({
          fenBefore,
          bestMoveUci: bestMoveUci || moveUci,
          pvSan,
          phase,
        })
      );
    }

    return {
      shortSummary,
      coachExplanation: shortSummary,
      deeperExplanation: {
        verdict: `${moveSan} · ${meta.label} (${meta.symbol})`,
        refutationText,
        bestMoveText,
        tacticalMotifs,
        positionalNotes,
        winSwingText,
      },
    };
  } catch {
    const fallback =
      classification === "best"
        ? `${moveSan} is the strongest continuation.`
        : `Consider ${bestMoveSan || moveSan} here.`;
    return {
      shortSummary: fallback,
      coachExplanation: fallback,
      deeperExplanation: {
        verdict: `${moveSan} · ${meta.label}`,
        tacticalMotifs: ["Engine Evaluation"],
        positionalNotes: [],
        winSwingText,
      },
    };
  }
}
