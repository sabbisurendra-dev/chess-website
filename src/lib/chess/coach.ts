import { Chess, type Square } from "chess.js";
import type { DeeperExplanation, MoveClassification } from "@/types/chess";
import { getMaterialBalance } from "./fen";
import { CLASSIFICATION_META, formatEvalDropLabel } from "./classifier";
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

function squareToCoords(sq: string): [number, number] {
  return [sq.charCodeAt(0) - 97, Number(sq[1]) - 1];
}

function coordsToSquare(file: number, rank: number): Square | null {
  if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
  return `${String.fromCharCode(97 + file)}${rank + 1}` as Square;
}

function isSquareAttackingDoubleTarget(chessAfterMove: Chess, attackerSq: Square, targetColor: "w" | "b"): boolean {
  try {
    const piece = chessAfterMove.get(attackerSq);
    if (!piece) return false;
    const moves = chessAfterMove.moves({ verbose: true, square: attackerSq });
    let valuableTargets = 0;

    for (const m of moves) {
      if (m.captured) {
        const capVal = PIECE_VALS[m.captured] || 0;
        if (capVal >= 3) {
          valuableTargets++;
        }
      }
    }

    // Also inspect if the piece gives check from attackerSq (counts as attacking king)
    const kingSquare = (() => {
      const board = chessAfterMove.board();
      for (let r = 0; r < 8; r++) {
        for (let f = 0; f < 8; f++) {
          const p = board[r][f];
          if (p && p.type === "k" && p.color === targetColor) {
            return coordsToSquare(f, 7 - r);
          }
        }
      }
      return null;
    })();

    if (kingSquare) {
      const attackers = chessAfterMove.attackers(kingSquare, piece.color);
      if (attackers.includes(attackerSq)) {
        valuableTargets++;
      }
    }

    // Knights/pawns/bishops/rooks/queens attacking enemy undefended pieces via ray/step
    if (valuableTargets < 2) {
      const board = chessAfterMove.board();
      const [af, ar] = squareToCoords(attackerSq);
      let seen = 0;
      for (let r = 0; r < 8; r++) {
        for (let f = 0; f < 8; f++) {
          const p = board[r][f];
          if (!p || p.color !== targetColor) continue;
          const val = p.type === "k" ? 10 : PIECE_VALS[p.type] || 0;
          if (val < 3) continue;
          const tf = f;
          const tr = 7 - r;
          const sq = coordsToSquare(tf, tr);
          if (!sq) continue;
          if (chessAfterMove.attackers(sq, piece.color).includes(attackerSq)) {
            if (p.type === "k" || !chessAfterMove.isAttacked(sq, targetColor) || val > (PIECE_VALS[piece.type] || 0)) {
              seen++;
            } else if (Math.abs(af - tf) <= 2 && Math.abs(ar - tr) <= 2 && piece.type === "n") {
              seen++;
            }
          }
        }
      }
      if (seen >= 2) return true;
    }

    return valuableTargets >= 2;
  } catch {
    return false;
  }
}

function detectPinOrSkewerFromMove(chessBefore: Chess, moveUciOrSan: string): boolean {
  try {
    const sim = new Chess(chessBefore.fen());
    const mv =
      /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(moveUciOrSan)
        ? sim.move(uciToMoveObj(moveUciOrSan))
        : sim.move(moveUciOrSan);
    if (!mv) return false;
    if (mv.piece !== "b" && mv.piece !== "r" && mv.piece !== "q") return false;

    const targetColor = mv.color === "w" ? "b" : "w";
    const [sf, sr] = squareToCoords(mv.to);
    const dirs: [number, number][] = [];
    if (mv.piece === "b" || mv.piece === "q") dirs.push([1, 1], [1, -1], [-1, 1], [-1, -1]);
    if (mv.piece === "r" || mv.piece === "q") dirs.push([1, 0], [-1, 0], [0, 1], [0, -1]);

    for (const [df, dr] of dirs) {
      const hitVals: number[] = [];
      for (let step = 1; step < 8; step++) {
        const sq = coordsToSquare(sf + df * step, sr + dr * step);
        if (!sq) break;
        const p = sim.get(sq);
        if (!p) continue;
        if (p.color !== targetColor) break;
        hitVals.push(p.type === "k" ? 100 : PIECE_VALS[p.type] || 0);
        if (hitVals.length === 2) {
          // Pin (first < second, esp king/queen behind) or Skewer (first >= second, both valuable)
          if (hitVals[0] >= 3 && hitVals[1] >= 3 && (hitVals[1] >= 9 || hitVals[0] >= 5)) {
            return true;
          }
          break;
        }
      }
    }
  } catch {
    // ignore
  }
  return false;
}

function detectDiscoveredAttack(chessBefore: Chess, moveUciOrSan: string): boolean {
  try {
    const sim = new Chess(chessBefore.fen());
    const mv =
      /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(moveUciOrSan)
        ? sim.move(uciToMoveObj(moveUciOrSan))
        : sim.move(moveUciOrSan);
    if (!mv) return false;
    const moverColor = mv.color;
    const targetColor = moverColor === "w" ? "b" : "w";

    // If moving this piece opened check from a different friendly piece
    if (sim.inCheck()) {
      const board = sim.board();
      for (let r = 0; r < 8; r++) {
        for (let f = 0; f < 8; f++) {
          const p = board[r][f];
          if (p && p.type === "k" && p.color === targetColor) {
            const kingSq = coordsToSquare(f, 7 - r);
            if (kingSq) {
              const attackers = sim.attackers(kingSq, moverColor);
              if (attackers.some((sq) => sq !== mv.to)) return true;
            }
          }
        }
      }
    }

    // Check if any ray from mv.from connects a friendly slider behind to a valuable target ahead
    const [mf, mr] = squareToCoords(mv.from);
    const rays: [number, number][] = [
      [1, 0],
      [0, 1],
      [1, 1],
      [1, -1],
    ];
    for (const [df, dr] of rays) {
      let friendlySlider: string | null = null;
      let enemyVal = 0;
      for (const dir of [-1, 1]) {
        for (let step = 1; step < 8; step++) {
          const sq = coordsToSquare(mf + df * dir * step, mr + dr * dir * step);
          if (!sq) break;
          const p = sim.get(sq);
          if (!p) continue;
          if (p.color === moverColor) {
            const isDiag = df !== 0 && dr !== 0;
            const slides =
              p.type === "q" || (isDiag ? p.type === "b" : p.type === "r");
            if (slides) friendlySlider = p.type;
          } else {
            const val = p.type === "k" ? 100 : PIECE_VALS[p.type] || 0;
            if (val >= 5) enemyVal = val;
          }
          break;
        }
      }
      if (friendlySlider && enemyVal >= 5) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function isBackRankOrMateThreat(chess: Chess, pvSan: string[], refutationPvSan: string[]): boolean {
  if (pvSan.some((s) => s.includes("#")) || refutationPvSan.some((s) => s.includes("#"))) {
    return true;
  }
  try {
    const firstRef = refutationPvSan[0] || "";
    if (!firstRef.includes("+")) return false;
    const sim = new Chess(chess.fen());
    const mv = sim.move(firstRef);
    if (!mv) return false;
    const kingColor = sim.turn();
    const backRank = kingColor === "w" ? "1" : "8";
    if ((mv.piece === "r" || mv.piece === "q") && mv.to[1] === backRank) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function classifyBlunderMotif(params: {
  fenBefore: string;
  fenAfter?: string;
  moveUci?: string;
  bestMoveUci: string;
  pvSan: string[];
  refutationPvSan?: string[];
  moverColor?: "white" | "black";
  phase: "opening" | "middlegame" | "endgame";
}): string {
  const {
    fenBefore,
    fenAfter,
    bestMoveUci,
    pvSan,
    refutationPvSan = [],
    moverColor,
    phase,
  } = params;

  try {
    const before = new Chess(fenBefore);
    const actualMover: "white" | "black" = moverColor || (before.turn() === "w" ? "white" : "black");
    const after = fenAfter ? new Chess(fenAfter) : null;

    // 1. Back-Rank / Mate Threat
    if (pvSan.some((s) => s.includes("#")) || refutationPvSan.some((s) => s.includes("#"))) {
      return "Back-Rank / Mate Threat";
    }
    if (after && isBackRankOrMateThreat(after, pvSan, refutationPvSan)) {
      return "Back-Rank / Mate Threat";
    }

    // 2. Hanging Piece (undefended or net-loss immediate capture in fenAfter)
    if (after) {
      const oppRefFirst = refutationPvSan[0];
      const movedColorChar = actualMover === "white" ? "w" : "b";
      if (oppRefFirst) {
        try {
          const refSim = new Chess(after.fen());
          const refMv = refSim.move(oppRefFirst);
          if (refMv?.captured) {
            const capVal = PIECE_VALS[refMv.captured] || 0;
            const attVal = PIECE_VALS[refMv.piece] || 0;
            const defended = after.isAttacked(refMv.to as Square, movedColorChar);
            if (capVal >= 3 && (!defended || capVal > attVal)) {
              return "Hanging Piece";
            }
          }
        } catch {
          // ignore
        }
      }
      const { hangingSquares } = detectHangingOrFork(after, actualMover);
      if (hangingSquares.length > 0 && (!oppRefFirst || !oppRefFirst.includes("+"))) {
        return "Hanging Piece";
      }
    }

    // 3. Missed Fork / Double Attack
    if (bestMoveUci && bestMoveUci.length >= 4) {
      const simBest = new Chess(fenBefore);
      const bmv = simBest.move(uciToMoveObj(bestMoveUci));
      if (bmv) {
        const oppChar = bmv.color === "w" ? "b" : "w";
        if (isSquareAttackingDoubleTarget(simBest, bmv.to as Square, oppChar)) {
          return "Missed Fork / Double Attack";
        }
      }
    }
    if (after && refutationPvSan[0]) {
      try {
        const simRef = new Chess(after.fen());
        const rmv = simRef.move(refutationPvSan[0]);
        if (rmv) {
          const userChar = actualMover === "white" ? "w" : "b";
          if (isSquareAttackingDoubleTarget(simRef, rmv.to as Square, userChar)) {
            return "Missed Fork / Double Attack";
          }
        }
      } catch {
        // ignore
      }
    }

    // 4. Pin / Skewer
    if (bestMoveUci && bestMoveUci.length >= 4 && detectPinOrSkewerFromMove(before, bestMoveUci)) {
      return "Pin / Skewer";
    }
    if (after && refutationPvSan[0] && detectPinOrSkewerFromMove(after, refutationPvSan[0])) {
      return "Pin / Skewer";
    }

    // 5. Discovered Attack
    if (bestMoveUci && bestMoveUci.length >= 4 && detectDiscoveredAttack(before, bestMoveUci)) {
      return "Discovered Attack";
    }
    if (after && refutationPvSan[0] && detectDiscoveredAttack(after, refutationPvSan[0])) {
      return "Discovered Attack";
    }

    // 6. King Safety / Exposed King
    if (after && refutationPvSan[0]?.includes("+")) {
      return "King Safety / Exposed King";
    }

    // 7. Missed Tactical Win (material win >= 2 pawns)
    if (bestMoveUci && bestMoveUci.length >= 4) {
      const matGain = compareLineMaterial(fenBefore, pvSan, actualMover);
      if (matGain >= 2) {
        return "Missed Tactical Win";
      }
      const simBest = new Chess(fenBefore);
      const bmv = simBest.move(uciToMoveObj(bestMoveUci));
      if (bmv?.captured && (PIECE_VALS[bmv.captured] || 0) >= 3) {
        return "Missed Tactical Win";
      }
    }

    // 8. Endgame Technique
    if (phase === "endgame") return "Endgame Technique";
  } catch {
    if (phase === "endgame") return "Endgame Technique";
  }

  return "Calculation / Positional Slip";
}

export function inferTacticalMotif(params: {
  fenBefore: string;
  fenAfter?: string;
  moveUci?: string;
  bestMoveUci: string;
  pvSan: string[];
  refutationPvSan?: string[];
  moverColor?: "white" | "black";
  phase: "opening" | "middlegame" | "endgame";
}): string {
  return classifyBlunderMotif(params);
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
        ? `Eval impact: ${formatEvalDropLabel(cpLoss)} pawns`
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
