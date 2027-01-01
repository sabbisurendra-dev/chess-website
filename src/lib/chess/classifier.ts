import type { MoveClassification } from "@/types/chess";

export interface ClassificationMeta {
  id: MoveClassification;
  label: string;
  symbol: string;
  hex: string;
  badgeClass: string;
  description: string;
}

export const CLASSIFICATION_META: Record<MoveClassification, ClassificationMeta> = {
  brilliant: {
    id: "brilliant",
    label: "Brilliant",
    symbol: "!!",
    hex: "#22d3ee",
    badgeClass: "bg-cyan-500/20 text-cyan-300 border-cyan-500/40",
    description: "A strong piece sacrifice or tactical shot that maintains or builds a decisive edge.",
  },
  great: {
    id: "great",
    label: "Great",
    symbol: "!",
    hex: "#38bdf8",
    badgeClass: "bg-sky-500/20 text-sky-300 border-sky-500/40",
    description: "The single clear best move in a sharp position where alternatives drop significantly.",
  },
  best: {
    id: "best",
    label: "Best",
    symbol: "★",
    hex: "#10b981",
    badgeClass: "bg-emerald-500/20 text-emerald-300 border-emerald-500/40",
    description: "Matches the top Stockfish engine recommendation.",
  },
  excellent: {
    id: "excellent",
    label: "Excellent",
    symbol: "✓",
    hex: "#34d399",
    badgeClass: "bg-emerald-500/15 text-emerald-200 border-emerald-500/30",
    description: "Nearly identical in strength to the engine's top choice.",
  },
  good: {
    id: "good",
    label: "Good",
    symbol: "✓",
    hex: "#6ee7b7",
    badgeClass: "bg-emerald-500/10 text-emerald-200 border-emerald-500/20",
    description: "A solid, playable move with minimal evaluation loss.",
  },
  book: {
    id: "book",
    label: "Book",
    symbol: "📖",
    hex: "#a78bfa",
    badgeClass: "bg-violet-500/20 text-violet-300 border-violet-500/40",
    description: "Standard opening theory or a line from your saved Opening Prep.",
  },
  inaccuracy: {
    id: "inaccuracy",
    label: "Inaccuracy",
    symbol: "?!",
    hex: "#facc15",
    badgeClass: "bg-amber-500/20 text-amber-300 border-amber-500/40",
    description: "Slightly weakens your position or misses a sharper continuation.",
  },
  mistake: {
    id: "mistake",
    label: "Mistake",
    symbol: "?",
    hex: "#fb923c",
    badgeClass: "bg-orange-500/20 text-orange-300 border-orange-500/40",
    description: "Gives away a noticeable advantage or material.",
  },
  miss: {
    id: "miss",
    label: "Miss",
    symbol: "✗",
    hex: "#f97316",
    badgeClass: "bg-orange-500/20 text-orange-200 border-orange-500/45",
    description: "Missed a big winning opportunity or tactical punishment your opponent allowed.",
  },
  blunder: {
    id: "blunder",
    label: "Blunder",
    symbol: "??",
    hex: "#f43f5e",
    badgeClass: "bg-rose-500/20 text-rose-300 border-rose-500/40",
    description: "A critical error that drops decisive material or allows a forced win.",
  },
};

export const CLASSIFICATION_ORDER: MoveClassification[] = [
  "brilliant",
  "great",
  "best",
  "excellent",
  "good",
  "book",
  "inaccuracy",
  "mistake",
  "miss",
  "blunder",
];

export const STUDY_DROP_THRESHOLD_CP = 150;
export const EVAL_CLAMP_CP = 1000;

export function clampEvalCp(cp: number, limit = EVAL_CLAMP_CP): number {
  if (!Number.isFinite(cp)) return 0;
  return Math.max(-limit, Math.min(limit, Math.round(cp)));
}

export function isForcedMateForColor(
  color: "white" | "black",
  mate: number | null | undefined,
  evalCp: number
): boolean {
  if (mate != null && mate !== 0) {
    return color === "white" ? mate > 0 : mate < 0;
  }
  const pov = color === "white" ? evalCp : -evalCp;
  return pov >= 8500;
}

export function isGettingMatedForColor(
  color: "white" | "black",
  mate: number | null | undefined,
  evalCp: number
): boolean {
  if (mate != null && mate !== 0) {
    return color === "white" ? mate < 0 : mate > 0;
  }
  const pov = color === "white" ? evalCp : -evalCp;
  return pov <= -8500;
}

/**
 * Computes effective evaluation drop in centipawns clamped to [0, 1000] (±10.0 pawns max)
 * so forced-mate sentinel values (-9950 / +9950) never render absurd swings like "-100.1".
 */
export function computeEffectiveCpLoss(params: {
  moverColor: "white" | "black";
  evalBeforeCp: number;
  evalAfterCp: number;
  mateBefore?: number | null;
  mateAfter?: number | null;
}): { cpLoss: number; walkedIntoMate: boolean; missedForcedMate: boolean } {
  const { moverColor, evalBeforeCp, evalAfterCp, mateBefore, mateAfter } = params;
  const beforePov = moverColor === "white" ? evalBeforeCp : -evalBeforeCp;
  const afterPov = moverColor === "white" ? evalAfterCp : -evalAfterCp;

  const missedForcedMate =
    isForcedMateForColor(moverColor, mateBefore, evalBeforeCp) &&
    !isForcedMateForColor(moverColor, mateAfter, evalAfterCp);

  const walkedIntoMate =
    isGettingMatedForColor(moverColor, mateAfter, evalAfterCp) &&
    !isGettingMatedForColor(moverColor, mateBefore, evalBeforeCp);

  const beforeClamped = clampEvalCp(beforePov, EVAL_CLAMP_CP);
  const afterClamped = clampEvalCp(afterPov, EVAL_CLAMP_CP);
  const cpLoss = Math.min(EVAL_CLAMP_CP, Math.max(0, Math.round(beforeClamped - afterClamped)));

  return { cpLoss, walkedIntoMate, missedForcedMate };
}

/**
 * Converts centipawn evaluation (White POV) into expected win probability [0, 100].
 * Uses Lichess's empirical sigmoid curve.
 */
export function cpToWinProb(cp: number): number {
  const clamped = Math.max(-1500, Math.min(1500, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamped)) - 1);
}

export function mateToCp(mateIn: number): number {
  if (mateIn > 0) return Math.max(8500, 10000 - mateIn * 50);
  if (mateIn < 0) return Math.min(-8500, -10000 - mateIn * 50);
  return 0;
}

export function formatEvalLabel(cp: number, mate?: number | null): string {
  if (mate != null && mate !== 0) {
    return mate > 0 ? `+M${mate}` : `-M${Math.abs(mate)}`;
  }
  const pawns = cp / 100;
  if (Math.abs(pawns) >= 90) {
    return pawns > 0 ? "+M" : "-M";
  }
  const sign = pawns > 0.05 ? "+" : "";
  return `${sign}${pawns.toFixed(1)}`;
}

export function formatEvalDropLabel(
  cpLoss: number,
  opts?: { walkedIntoMate?: boolean; missedForcedMate?: boolean }
): string {
  if (opts?.walkedIntoMate) return "Allowed Mate";
  if (opts?.missedForcedMate) return "Missed Mate";
  const safeCp = Math.max(0, Math.min(EVAL_CLAMP_CP, Math.round(cpLoss || 0)));
  if (safeCp >= 900) return "-9.0+";
  return `-${(safeCp / 100).toFixed(1)}`;
}

export function formatPeakEvalLabel(cp: number): string {
  const safeCp = Math.max(0, Math.min(EVAL_CLAMP_CP, Math.round(cp || 0)));
  if (safeCp >= 900) return "+9.0+";
  return `+${(safeCp / 100).toFixed(1)}`;
}

export function classifyMove(params: {
  moverColor: "white" | "black";
  evalBeforeCp: number;
  evalAfterCp: number;
  mateBefore?: number | null;
  mateAfter?: number | null;
  playedUci: string;
  bestUci: string;
  secondBestEvalCp?: number | null;
  isSacrifice?: boolean;
  leavesPieceEnPrise?: boolean;
  isForced?: boolean;
  ply: number;
  inBook?: boolean;
}): { cpLoss: number; winDrop: number; winBefore: number; winAfter: number; classification: MoveClassification } {
  const {
    moverColor,
    evalBeforeCp,
    evalAfterCp,
    mateBefore,
    mateAfter,
    playedUci,
    bestUci,
    secondBestEvalCp,
    isSacrifice,
    leavesPieceEnPrise,
    isForced,
    ply,
    inBook,
  } = params;

  const beforePov = moverColor === "white" ? evalBeforeCp : -evalBeforeCp;
  const afterPov = moverColor === "white" ? evalAfterCp : -evalAfterCp;

  const { cpLoss, walkedIntoMate, missedForcedMate } = computeEffectiveCpLoss({
    moverColor,
    evalBeforeCp,
    evalAfterCp,
    mateBefore,
    mateAfter,
  });
  const winBefore = cpToWinProb(beforePov);
  const winAfter = cpToWinProb(afterPov);
  const winDrop = Math.max(0, winBefore - winAfter);

  if (inBook && ply <= 16) {
    return { cpLoss: 0, winDrop: 0, winBefore, winAfter, classification: "book" };
  }

  // Check if it matches engine best (or tiny diff)
  const isTopMove = playedUci === bestUci || (winDrop <= 0.8 && cpLoss <= 10);

  if (isTopMove) {
    // Brilliant: genuine sacrifice or leaves piece en prise, maintains clear advantage, wasn't already completely crushing
    if (
      (isSacrifice || leavesPieceEnPrise) &&
      afterPov >= 50 &&
      beforePov < 750 &&
      ply >= 8
    ) {
      return { cpLoss, winDrop, winBefore, winAfter, classification: "brilliant" };
    }

    // Great: single clear best move in sharp position (2nd best loses >= 14% win prob)
    if (!isForced && secondBestEvalCp != null) {
      const secondPov = moverColor === "white" ? secondBestEvalCp : -secondBestEvalCp;
      const secondWin = cpToWinProb(secondPov);
      if (winBefore - secondWin >= 14 && afterPov >= -150) {
        return { cpLoss, winDrop, winBefore, winAfter, classification: "great" };
      }
    }

    return { cpLoss, winDrop, winBefore, winAfter, classification: "best" };
  }

  // Blunder
  if (
    walkedIntoMate ||
    winDrop >= 20 ||
    (cpLoss >= 260 && !missedForcedMate) ||
    (missedForcedMate && winDrop >= 18)
  ) {
    return { cpLoss, winDrop, winBefore, winAfter, classification: "blunder" };
  }

  // Miss: had a big winning edge (>= 68% win prob or forced mate), didn't lose the game (afterPov >= -40),
  // but threw away >= 14% win prob or missed forced mate
  if (
    (missedForcedMate || (winBefore >= 68 && winDrop >= 14)) &&
    afterPov >= -40 &&
    !walkedIntoMate
  ) {
    return { cpLoss, winDrop, winBefore, winAfter, classification: "miss" };
  }

  // Mistake
  if (winDrop >= 10.5 || cpLoss >= 120 || missedForcedMate) {
    return { cpLoss, winDrop, winBefore, winAfter, classification: "mistake" };
  }

  // Inaccuracy
  if (winDrop >= 5.5 || cpLoss >= 55) {
    return { cpLoss, winDrop, winBefore, winAfter, classification: "inaccuracy" };
  }

  // Excellent vs Good
  if (winDrop <= 2.5 && cpLoss <= 25) {
    return { cpLoss, winDrop, winBefore, winAfter, classification: "excellent" };
  }

  return { cpLoss, winDrop, winBefore, winAfter, classification: "good" };
}

export function computeAccuracyFromWinDrops(winDrops: number[]): number {
  if (winDrops.length === 0) return 100;
  const scores = winDrops.map((d) => {
    const acc = 103.1668 * Math.exp(-0.04354 * Math.max(0, d)) - 3.1669;
    return Math.max(0, Math.min(100, acc));
  });
  const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
  return Math.round(avg * 10) / 10;
}

/**
 * Estimates a Chess.com-style game performance rating from accuracy (and optional opponent rating).
 */
export function estimateGameElo(accuracy: number, opponentRating?: number): number {
  const clamped = Math.max(35, Math.min(99, accuracy));
  // Baseline curve: 50% -> ~650, 70% -> ~1200, 80% -> ~1600, 90% -> ~2100, 96% -> ~2550
  const raw = 450 + Math.pow(Math.max(0, clamped - 38) / 60, 1.35) * 2150;
  const blended =
    opponentRating && opponentRating >= 400
      ? raw * 0.72 + (opponentRating + (clamped - 72) * 14) * 0.28
      : raw;
  return Math.max(400, Math.min(2800, Math.round(blended / 50) * 50));
}
