import { Chess } from "chess.js";
import type {
  AnalyzedPly,
  MoveClassification,
  PersonalBlunderPuzzle,
  PlayerColor,
  RepertoireNode,
  StoredGame,
} from "@/types/chess";
import {
  clampEvalCp,
  classifyMove,
  computeAccuracyFromWinDrops,
  estimateGameElo,
  mateToCp,
  STUDY_DROP_THRESHOLD_CP,
} from "./classifier";
import { classifyBlunderMotif, generateCoachExplanation } from "./coach";
import { isStandardBookPosition } from "./ecoBook";
import { detectPhase, getMaterialBalance, getTurnFromFen, normalizeFen } from "./fen";
import { uciToMoveObj } from "./pgn";

export interface EngineLine {
  multipv: number;
  depth: number;
  cpWhite: number; // White POV centipawns
  mateWhite: number | null;
  pvUci: string[];
  pvSan: string[];
}

export interface PositionEvalResult {
  fen: string;
  depth: number;
  bestMoveUci: string;
  bestMoveSan: string;
  lines: EngineLine[];
}

const PIECE_VALS: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

function uciLineToSan(fen: string, uciMoves: string[]): string[] {
  const out: string[] = [];
  try {
    const c = new Chess(fen);
    for (const uci of uciMoves) {
      if (!uci || uci.length < 4) break;
      const mv = c.move(uciToMoveObj(uci));
      if (!mv) break;
      out.push(mv.san);
    }
  } catch {
    // ignore partial PV conversion errors
  }
  return out;
}

function createStockfishWorker(): Promise<Worker> {
  return new Promise<Worker>((resolve, reject) => {
    if (typeof window === "undefined") {
      reject(new Error("Stockfish WASM runs only in the browser."));
      return;
    }
    const w = new Worker("/engine/stockfish.js");
    let sawUci = false;

    const timeout = setTimeout(() => {
      try {
        w.terminate();
      } catch {}
      reject(new Error("Stockfish WASM handshake timed out."));
    }, 15000);

    const onMsg = (ev: MessageEvent<string>) => {
      const line = String(ev.data || "");
      if (line.includes("uciok") && !sawUci) {
        sawUci = true;
        w.postMessage("isready");
      } else if (line.includes("readyok")) {
        clearTimeout(timeout);
        w.removeEventListener("message", onMsg);
        resolve(w);
      }
    };

    w.addEventListener("message", onMsg);
    w.addEventListener("error", (err) => {
      clearTimeout(timeout);
      reject(new Error(`Stockfish Worker error: ${err.message || "unknown"}`));
    });
    w.postMessage("uci");
  });
}

function runWorkerEval(
  worker: Worker,
  fen: string,
  options: {
    depth: number;
    multiPv: number;
    skillLevel?: number;
    timeoutMs?: number;
    onProgress?: (res: PositionEvalResult) => void;
    registerAbort?: (fn: () => void) => void;
  }
): Promise<PositionEvalResult> {
  const { depth, multiPv, skillLevel = 20, timeoutMs = 15000, onProgress, registerAbort } = options;
  const sideToMove = getTurnFromFen(fen);
  const sign = sideToMove === "white" ? 1 : -1;

  return new Promise<PositionEvalResult>((resolve, reject) => {
    const linesByPv = new Map<number, EngineLine>();
    let finished = false;
    let lastDepthEmitted = 0;

    const cleanup = () => {
      worker.removeEventListener("message", onMsg);
      clearTimeout(timer);
    };

    const buildResult = (bestMoveUci: string): PositionEvalResult => {
      const sorted = [...linesByPv.values()].sort((a, b) => a.multipv - b.multipv);
      const topUci = bestMoveUci && bestMoveUci !== "(none)" ? bestMoveUci : sorted[0]?.pvUci[0] || "";
      const topSan = topUci ? uciLineToSan(fen, [topUci])[0] || topUci : "";
      const topDepth = sorted[0]?.depth || depth;
      return {
        fen,
        depth: topDepth,
        bestMoveUci: topUci,
        bestMoveSan: topSan,
        lines: sorted,
      };
    };

    const abortFn = () => {
      if (finished) return;
      finished = true;
      try {
        worker.postMessage("stop");
      } catch {}
      cleanup();
      resolve(buildResult(linesByPv.get(1)?.pvUci[0] || ""));
    };
    registerAbort?.(abortFn);

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try {
        worker.postMessage("stop");
      } catch {}
      cleanup();
      resolve(buildResult(linesByPv.get(1)?.pvUci[0] || ""));
    }, timeoutMs);

    const onMsg = (ev: MessageEvent<string>) => {
      if (finished) return;
      const raw = String(ev.data || "").trim();

      if (raw.startsWith("info ") && raw.includes(" pv ")) {
        const depthMatch = /\bdepth (\d+)/.exec(raw);
        const pvNumMatch = /\bmultipv (\d+)/.exec(raw);
        const cpMatch = /\bscore cp (-?\d+)/.exec(raw);
        const mateMatch = /\bscore mate (-?\d+)/.exec(raw);
        const pvSplit = raw.split(/\bpv\s+/);
        if (!depthMatch || pvSplit.length < 2) return;

        const curDepth = Number(depthMatch[1]);
        const pvNum = pvNumMatch ? Number(pvNumMatch[1]) : 1;
        const pvUci = pvSplit[1].trim().split(/\s+/).slice(0, 8);

        let cpWhite = 0;
        let mateWhite: number | null = null;
        if (mateMatch) {
          const m = Number(mateMatch[1]) * sign;
          mateWhite = m;
          cpWhite = mateToCp(m);
        } else if (cpMatch) {
          cpWhite = Number(cpMatch[1]) * sign;
        }

        const existing = linesByPv.get(pvNum);
        if (!existing || curDepth >= existing.depth) {
          linesByPv.set(pvNum, {
            multipv: pvNum,
            depth: curDepth,
            cpWhite,
            mateWhite,
            pvUci,
            pvSan: uciLineToSan(fen, pvUci),
          });
        }

        if (onProgress && pvNum === 1 && curDepth > lastDepthEmitted && curDepth >= 6) {
          lastDepthEmitted = curDepth;
          onProgress(buildResult(pvUci[0] || ""));
        }
      } else if (raw.startsWith("bestmove ")) {
        finished = true;
        cleanup();
        const best = raw.split(/\s+/)[1] || "";
        resolve(buildResult(best));
      }
    };

    try {
      worker.addEventListener("message", onMsg);
      worker.postMessage(`setoption name MultiPV value ${multiPv}`);
      worker.postMessage(`setoption name Skill Level value ${skillLevel}`);
      worker.postMessage(`position fen ${fen}`);
      worker.postMessage(`go depth ${depth}`);
    } catch (err) {
      finished = true;
      cleanup();
      reject(err);
    }
  });
}

class StockfishController {
  private worker: Worker | null = null;
  private initPromise: Promise<Worker> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private currentAbort: (() => void) | null = null;

  private async ensureReady(): Promise<Worker> {
    if (this.worker) return this.worker;
    if (this.initPromise) return this.initPromise;

    this.initPromise = createStockfishWorker()
      .then((w) => {
        this.worker = w;
        return w;
      })
      .catch((err) => {
        this.initPromise = null;
        throw err;
      });
    return this.initPromise;
  }

  public stopCurrent() {
    if (this.currentAbort) {
      this.currentAbort();
      this.currentAbort = null;
    }
  }

  public evaluatePosition(
    fen: string,
    options?: {
      depth?: number;
      multiPv?: number;
      skillLevel?: number;
      onProgress?: (res: PositionEvalResult) => void;
    }
  ): Promise<PositionEvalResult> {
    const depth = options?.depth ?? 14;
    const multiPv = options?.multiPv ?? 3;
    const skillLevel = options?.skillLevel ?? 20;

    this.stopCurrent();

    const task = this.queue.then(async () => {
      const worker = await this.ensureReady();
      return runWorkerEval(worker, fen, {
        depth,
        multiPv,
        skillLevel,
        onProgress: options?.onProgress,
        registerAbort: (fn) => {
          this.currentAbort = fn;
        },
      }).finally(() => {
        this.currentAbort = null;
      });
    });

    this.queue = task.catch(() => undefined);
    return task;
  }

  public async pickSparringMove(fen: string, targetElo = 1300): Promise<{ uci: string; san: string }> {
    const clampedElo = Math.max(800, Math.min(2200, targetElo));
    const skillLevel = Math.round(((clampedElo - 800) / 1400) * 20);
    const depth = clampedElo < 1100 ? 6 : clampedElo < 1500 ? 9 : 12;

    const evalRes = await this.evaluatePosition(fen, {
      depth,
      multiPv: clampedElo < 1400 ? 3 : 1,
      skillLevel,
    });

    if (evalRes.lines.length > 1 && clampedElo < 1350) {
      const top = evalRes.lines[0];
      const candidates = evalRes.lines.filter(
        (l) => Math.abs(l.cpWhite - top.cpWhite) <= (clampedElo < 1050 ? 150 : 75)
      );
      const chosen = candidates[Math.floor(Math.random() * candidates.length)] || top;
      const uci = chosen.pvUci[0] || evalRes.bestMoveUci;
      return { uci, san: uciLineToSan(fen, [uci])[0] || evalRes.bestMoveSan };
    }

    return { uci: evalRes.bestMoveUci, san: evalRes.bestMoveSan };
  }
}

export const stockfishEngine = new StockfishController();

/**
 * Lightweight in-memory FEN evaluation cache keyed by normalized FEN + depth + multiPv.
 * Eliminates thousands of redundant opening/transposition evaluations during batch scans.
 */
const MAX_EVAL_CACHE_SIZE = 6000;
const evalCache = new Map<string, PositionEvalResult>();

function cacheKeyForEval(fen: string, depth: number, multiPv: number): string {
  return `${normalizeFen(fen)}|d${depth}|pv${multiPv}`;
}

function getCachedEval(fen: string, depth: number, multiPv: number): PositionEvalResult | undefined {
  const key = cacheKeyForEval(fen, depth, multiPv);
  const hit = evalCache.get(key);
  if (!hit) return undefined;
  // Refresh LRU order
  evalCache.delete(key);
  evalCache.set(key, hit);
  return { ...hit, fen };
}

function setCachedEval(fen: string, depth: number, multiPv: number, res: PositionEvalResult): void {
  const key = cacheKeyForEval(fen, depth, multiPv);
  if (evalCache.size >= MAX_EVAL_CACHE_SIZE) {
    const oldest = evalCache.keys().next().value;
    if (oldest) evalCache.delete(oldest);
  }
  evalCache.set(key, { ...res, fen });
}

class BatchWorkerPool {
  private workers: Worker[] = [];
  private initPromise: Promise<Worker[]> | null = null;

  public async acquire(targetCount: number, signal?: AbortSignal): Promise<Worker[]> {
    if (this.workers.length >= targetCount) return this.workers.slice(0, targetCount);
    if (this.initPromise) {
      await this.initPromise;
      if (this.workers.length >= targetCount) return this.workers.slice(0, targetCount);
    }

    this.initPromise = (async () => {
      while (this.workers.length < targetCount) {
        if (signal?.aborted) break;
        try {
          const w = await createStockfishWorker();
          this.workers.push(w);
        } catch {
          if (this.workers.length === 0) {
            throw new Error("Could not initialize Stockfish worker pool.");
          }
          break;
        }
      }
      return this.workers;
    })();

    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
    return this.workers.slice(0, targetCount);
  }

  public stopAll(): void {
    for (const w of this.workers) {
      try {
        w.postMessage("stop");
      } catch {}
    }
  }

  public dispose(): void {
    for (const w of this.workers) {
      try {
        w.postMessage("stop");
        w.terminate();
      } catch {}
    }
    this.workers = [];
  }
}

const sharedBatchPool = new BatchWorkerPool();

export function disposeBatchStockfishPool(): void {
  sharedBatchPool.dispose();
}

/**
 * Evaluates a batch of FEN positions in parallel using a persistent Stockfish WASM worker pool
 * with cross-game FEN deduplication and caching for 3x–10x faster full-history scans.
 */
async function evaluatePositionsInPool(
  tasks: { fen: string; multiPv: number }[],
  options: {
    depth: number;
    concurrency?: number;
    reusePool?: boolean;
    signal?: AbortSignal;
    onProgress?: (completed: number, total: number) => void;
  }
): Promise<PositionEvalResult[]> {
  const { depth, signal, onProgress, reusePool = false } = options;
  const results: PositionEvalResult[] = new Array(tasks.length);
  const uncachedIndices: number[] = [];
  const seenUncachedByKey = new Map<string, number[]>();
  const uniqueWorkIndices: number[] = [];
  let completed = 0;

  // 1. Serve hits from cross-game cache & deduplicate repeated FENs inside this batch
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const cached = getCachedEval(t.fen, depth, t.multiPv);
    if (cached) {
      results[i] = cached;
      completed++;
      continue;
    }
    const key = cacheKeyForEval(t.fen, depth, t.multiPv);
    const group = seenUncachedByKey.get(key);
    if (group) {
      group.push(i);
    } else {
      seenUncachedByKey.set(key, [i]);
      uniqueWorkIndices.push(i);
      uncachedIndices.push(i);
    }
  }

  if (completed > 0) {
    onProgress?.(completed, tasks.length);
  }
  if (uniqueWorkIndices.length === 0) {
    return results;
  }

  const hw = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 4 : 4;
  const desired = Math.min(Math.max(2, hw - 1), options.concurrency ?? 4, uniqueWorkIndices.length);

  let workers: Worker[];
  if (reusePool) {
    workers = await sharedBatchPool.acquire(desired, signal);
  } else {
    workers = [];
    for (let i = 0; i < desired; i++) {
      if (signal?.aborted) break;
      try {
        workers.push(await createStockfishWorker());
      } catch {
        if (workers.length === 0 && i === desired - 1) {
          throw new Error("Could not initialize Stockfish worker pool.");
        }
      }
    }
  }

  if (workers.length === 0) {
    throw new Error("Analysis cancelled.");
  }

  let nextIdx = 0;

  const onAbort = () => {
    if (reusePool) {
      sharedBatchPool.stopAll();
    } else {
      for (const w of workers) {
        try {
          w.postMessage("stop");
          w.terminate();
        } catch {}
      }
    }
  };

  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    await Promise.all(
      workers.map(async (worker) => {
        while (nextIdx < uniqueWorkIndices.length) {
          if (signal?.aborted) {
            throw new Error("Analysis cancelled.");
          }
          const taskIdx = uniqueWorkIndices[nextIdx++];
          const task = tasks[taskIdx];
          const res = await runWorkerEval(worker, task.fen, {
            depth,
            multiPv: task.multiPv,
            timeoutMs: depth >= 18 ? 28000 : depth >= 12 ? 14000 : 8000,
          });
          if (signal?.aborted) {
            throw new Error("Analysis cancelled.");
          }
          setCachedEval(task.fen, depth, task.multiPv, res);
          const key = cacheKeyForEval(task.fen, depth, task.multiPv);
          const group = seenUncachedByKey.get(key) || [taskIdx];
          for (const gi of group) {
            results[gi] = { ...res, fen: tasks[gi].fen };
            completed++;
          }
          onProgress?.(completed, tasks.length);
        }
      })
    );
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    if (!reusePool) {
      for (const w of workers) {
        try {
          w.postMessage("stop");
          w.terminate();
        } catch {}
      }
    }
  }

  return results;
}

function checkLeavesPieceEnPrise(fenAfter: string, moverColor: PlayerColor): boolean {
  try {
    const c = new Chess(fenAfter);
    const oppMoves = c.moves({ verbose: true });
    for (const m of oppMoves) {
      if (!m.captured) continue;
      const capVal = PIECE_VALS[m.captured] || 0;
      const attVal = PIECE_VALS[m.piece] || 0;
      const isDefended = c.isAttacked(m.to as Chess["isAttacked"] extends (s: infer S, ...args: never[]) => boolean ? S : never, moverColor === "white" ? "w" : "b");
      if (capVal >= 3 && (!isDefended || capVal > attVal)) {
        return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

export async function analyzeGameWithStockfish(
  game: StoredGame,
  repertoireNodes: Map<string, RepertoireNode>,
  options?: {
    depth?: number;
    multiPv?: number;
    concurrency?: number;
    reusePool?: boolean;
    onProgress?: (completedPlies: number, totalPlies: number) => void;
    signal?: AbortSignal;
  }
): Promise<{
  plies: AnalyzedPly[];
  whiteAccuracy: number;
  blackAccuracy: number;
  userAccuracy: number;
  estimatedWhiteElo: number;
  estimatedBlackElo: number;
  maxUserEvalCp: number;
  minUserEvalCp: number;
  reviewDepth: number;
  counts: NonNullable<StoredGame["counts"]>;
  extractedBlunders: PersonalBlunderPuzzle[];
  studyMistakes: AnalyzedPly[];
}> {
  const depth = options?.depth ?? 14;
  const defaultMultiPv = options?.multiPv ?? (depth >= 12 ? 2 : 1);
  const chess = new Chess();
  const totalPlies = game.movesSan.length;

  const stepPositions: {
    ply: number;
    moveSan: string;
    moveUci: string;
    fenBefore: string;
    fenAfter: string;
    moverColor: PlayerColor;
    isSacrifice: boolean;
    leavesPieceEnPrise: boolean;
    isForced: boolean;
    clockRemainingSec?: number;
  }[] = [];

  for (let i = 0; i < game.movesSan.length; i++) {
    const fenBefore = chess.fen();
    const legalCount = chess.moves().length;
    const matBefore = getMaterialBalance(fenBefore);
    const mv = chess.move(game.movesSan[i]);
    if (!mv) break;
    const fenAfter = chess.fen();
    const matAfter = getMaterialBalance(fenAfter);
    const moverColor: PlayerColor = mv.color === "w" ? "white" : "black";
    const matDelta =
      moverColor === "white" ? matAfter.diff - matBefore.diff : matBefore.diff - matAfter.diff;

    stepPositions.push({
      ply: i + 1,
      moveSan: mv.san,
      moveUci: `${mv.from}${mv.to}${mv.promotion || ""}`,
      fenBefore,
      fenAfter,
      moverColor,
      isSacrifice: matDelta <= -2,
      leavesPieceEnPrise: checkLeavesPieceEnPrise(fenAfter, moverColor),
      isForced: legalCount <= 1,
      clockRemainingSec: game.clocksSec[i],
    });
  }

  // Evaluate N+1 unique positions in parallel
  const evalTasks: { fen: string; multiPv: number }[] = [];
  for (let i = 0; i <= stepPositions.length; i++) {
    if (i < stepPositions.length) {
      const step = stepPositions[i];
      evalTasks.push({
        fen: step.fenBefore,
        multiPv: step.isForced ? 1 : defaultMultiPv,
      });
    } else {
      const lastFen = stepPositions[stepPositions.length - 1]?.fenAfter || chess.fen();
      evalTasks.push({ fen: lastFen, multiPv: 1 });
    }
  }

  const evals = await evaluatePositionsInPool(evalTasks, {
    depth,
    concurrency: options?.concurrency ?? 4,
    reusePool: options?.reusePool ?? false,
    signal: options?.signal,
    onProgress: (done, total) => {
      options?.onProgress?.(Math.min(done, totalPlies), Math.max(1, totalPlies));
    },
  });

  const plies: AnalyzedPly[] = [];
  const studyMistakes: AnalyzedPly[] = [];
  const whiteWinDrops: number[] = [];
  const blackWinDrops: number[] = [];
  const counts: NonNullable<StoredGame["counts"]> = {
    brilliant: 0,
    great: 0,
    best: 0,
    excellent: 0,
    good: 0,
    book: 0,
    inaccuracy: 0,
    mistake: 0,
    miss: 0,
    blunder: 0,
  };
  const extractedBlunders: PersonalBlunderPuzzle[] = [];

  let userLeftBook = false;
  let oppLeftBook = false;
  let maxUserEvalCp = -10000;
  let minUserEvalCp = 10000;

  for (let i = 0; i < stepPositions.length; i++) {
    const step = stepPositions[i];
    const beforeEval = evals[i];
    const afterEval = evals[i + 1];

    const evalBeforeCp = beforeEval?.lines[0]?.cpWhite ?? 0;
    const mateBefore = beforeEval?.lines[0]?.mateWhite ?? null;
    const evalAfterCp = afterEval?.lines[0]?.cpWhite ?? evalBeforeCp;
    const mateAfter = afterEval?.lines[0]?.mateWhite ?? null;

    // Track user eval extremes clamped to ±10.0 pawns (from user's POV)
    const afterUserPov = clampEvalCp(game.userColor === "white" ? evalAfterCp : -evalAfterCp);
    if (afterUserPov > maxUserEvalCp) maxUserEvalCp = afterUserPov;
    if (afterUserPov < minUserEvalCp) minUserEvalCp = afterUserPov;

    const normBefore = normalizeFen(step.fenBefore);
    const normAfter = normalizeFen(step.fenAfter);
    const bookCheck = isStandardBookPosition(
      normBefore,
      normAfter,
      step.moveUci,
      step.moveSan,
      step.ply,
      repertoireNodes
    );

    const repNode = repertoireNodes.get(normBefore);
    const repEdge = repNode?.edges.find((e) => e.uci === step.moveUci || e.san === step.moveSan);

    let repertoireDeviation: "user" | "opponent" | null = null;
    if (repNode && !repEdge && step.ply <= 16) {
      if (step.moverColor === game.userColor && !userLeftBook) {
        userLeftBook = true;
        repertoireDeviation = "user";
      } else if (step.moverColor !== game.userColor && !oppLeftBook) {
        oppLeftBook = true;
        repertoireDeviation = "opponent";
      }
    }

    const bestMoveUci = beforeEval?.bestMoveUci || step.moveUci;
    const bestMoveSan = beforeEval?.bestMoveSan || step.moveSan;
    const pvSan = beforeEval?.lines[0]?.pvSan || [];
    const bestPvUci = beforeEval?.lines[0]?.pvUci || [];

    const secondLine = beforeEval?.lines[1];
    const secondBestMoveUci = secondLine?.pvUci[0];
    const secondBestMoveSan = secondLine?.pvSan[0];
    const secondBestEvalCp = secondLine?.cpWhite;

    const refutationPvSan = afterEval?.lines[0]?.pvSan || [];
    const refutationPvUci = afterEval?.lines[0]?.pvUci || [];

    const { cpLoss, winDrop, winBefore, winAfter, classification } = classifyMove({
      moverColor: step.moverColor,
      evalBeforeCp,
      evalAfterCp,
      mateBefore,
      mateAfter,
      playedUci: step.moveUci,
      bestUci: bestMoveUci,
      secondBestEvalCp: secondBestEvalCp ?? null,
      isSacrifice: step.isSacrifice,
      leavesPieceEnPrise: step.leavesPieceEnPrise,
      isForced: step.isForced,
      ply: step.ply,
      inBook: bookCheck.inBook,
    });

    if (step.moverColor === "white") whiteWinDrops.push(winDrop);
    else blackWinDrops.push(winDrop);

    if (step.moverColor === game.userColor) {
      counts[classification] = (counts[classification] || 0) + 1;
    }

    const phase = detectPhase(step.fenBefore, step.ply);
    const coach = generateCoachExplanation({
      fenBefore: step.fenBefore,
      fenAfter: step.fenAfter,
      moveSan: step.moveSan,
      moveUci: step.moveUci,
      bestMoveSan,
      bestMoveUci,
      pvSan,
      refutationPvSan,
      classification,
      cpLoss,
      winBefore,
      winAfter,
      moverColor: step.moverColor,
      phase,
      repertoireNote: repEdge?.note || repNode?.notes,
      repertoireDeviation,
    });

    const analyzedPly: AnalyzedPly = {
      ply: step.ply,
      moveSan: step.moveSan,
      moveUci: step.moveUci,
      fenBefore: step.fenBefore,
      fenAfter: step.fenAfter,
      evalBeforeCp,
      evalAfterCp,
      mateBefore,
      mateAfter,
      bestMoveUci,
      bestMoveSan,
      pvSan,
      bestPvUci,
      secondBestMoveUci,
      secondBestMoveSan,
      secondBestEvalCp,
      refutationPvSan,
      refutationPvUci,
      winProbBefore: Math.round(winBefore),
      winProbAfter: Math.round(winAfter),
      cpLoss,
      classification,
      coachExplanation: coach.coachExplanation,
      shortSummary: coach.shortSummary,
      deeperExplanation: coach.deeperExplanation,
      isForced: step.isForced,
      clockRemainingSec: step.clockRemainingSec,
      phase,
    };

    plies.push(analyzedPly);

    // Unified -1.5+ study threshold: retain only actionable user mistakes in studyMistakes & tactics bank
    if (
      step.moverColor === game.userColor &&
      bestMoveUci &&
      bestMoveUci !== step.moveUci &&
      cpLoss >= STUDY_DROP_THRESHOLD_CP
    ) {
      const motif = classifyBlunderMotif({
        fenBefore: step.fenBefore,
        fenAfter: step.fenAfter,
        moveUci: step.moveUci,
        bestMoveUci,
        pvSan,
        refutationPvSan,
        moverColor: step.moverColor,
        phase,
      });
      studyMistakes.push({ ...analyzedPly, motif });
      extractedBlunders.push({
        id: `${game.id}-ply-${step.ply}`,
        gameId: game.id,
        gameUrl: game.url,
        playedAt: game.endTime,
        userColor: game.userColor,
        fen: step.fenBefore,
        bestMoveUci,
        bestMoveSan,
        playedMoveSan: step.moveSan,
        pvSan,
        cpLoss,
        motif,
        openingName: game.ecoName,
        coachExplanation: coach.shortSummary,
        solvedCount: 0,
        failedCount: 0,
      });
    }
  }

  const whiteAccuracy = computeAccuracyFromWinDrops(whiteWinDrops);
  const blackAccuracy = computeAccuracyFromWinDrops(blackWinDrops);
  const userAccuracy = game.userColor === "white" ? whiteAccuracy : blackAccuracy;

  const whiteOppRating = game.userColor === "white" ? game.opponentRating : game.userRating;
  const blackOppRating = game.userColor === "black" ? game.opponentRating : game.userRating;

  return {
    plies,
    whiteAccuracy,
    blackAccuracy,
    userAccuracy,
    estimatedWhiteElo: estimateGameElo(whiteAccuracy, whiteOppRating),
    estimatedBlackElo: estimateGameElo(blackAccuracy, blackOppRating),
    maxUserEvalCp: maxUserEvalCp === -10000 ? 0 : clampEvalCp(maxUserEvalCp),
    minUserEvalCp: minUserEvalCp === 10000 ? 0 : clampEvalCp(minUserEvalCp),
    reviewDepth: depth,
    counts,
    extractedBlunders,
    studyMistakes,
  };
}

/**
 * Fast opening scanner: evaluates ONLY the first maxPlies (default 20 plies = Moves 1–10)
 * at lightweight depth so users can rapidly uncover -1.5+ opening eval drops across dozens of games.
 */
export async function scanOpeningMovesWithStockfish(
  game: StoredGame,
  repertoireNodes: Map<string, RepertoireNode>,
  options?: {
    maxPlies?: number;
    depth?: number;
    concurrency?: number;
    reusePool?: boolean;
    signal?: AbortSignal;
  }
): Promise<{
  openingReviewMoves: AnalyzedPly[];
  extractedOpeningBlunders: PersonalBlunderPuzzle[];
}> {
  const maxPlies = Math.min(game.movesSan.length, options?.maxPlies ?? 20);
  const depth = options?.depth ?? 10;
  const chess = new Chess();

  const stepPositions: {
    ply: number;
    moveSan: string;
    moveUci: string;
    fenBefore: string;
    fenAfter: string;
    moverColor: PlayerColor;
    isSacrifice: boolean;
    leavesPieceEnPrise: boolean;
    isForced: boolean;
    clockRemainingSec?: number;
  }[] = [];

  for (let i = 0; i < maxPlies; i++) {
    const fenBefore = chess.fen();
    const legalCount = chess.moves().length;
    const matBefore = getMaterialBalance(fenBefore);
    const mv = chess.move(game.movesSan[i]);
    if (!mv) break;
    const fenAfter = chess.fen();
    const matAfter = getMaterialBalance(fenAfter);
    const moverColor: PlayerColor = mv.color === "w" ? "white" : "black";
    const matDelta =
      moverColor === "white" ? matAfter.diff - matBefore.diff : matBefore.diff - matAfter.diff;

    stepPositions.push({
      ply: i + 1,
      moveSan: mv.san,
      moveUci: `${mv.from}${mv.to}${mv.promotion || ""}`,
      fenBefore,
      fenAfter,
      moverColor,
      isSacrifice: matDelta <= -2,
      leavesPieceEnPrise: checkLeavesPieceEnPrise(fenAfter, moverColor),
      isForced: legalCount <= 1,
      clockRemainingSec: game.clocksSec[i],
    });
  }

  if (stepPositions.length === 0) {
    return { openingReviewMoves: [], extractedOpeningBlunders: [] };
  }

  const evalTasks: { fen: string; multiPv: number }[] = [];
  for (let i = 0; i <= stepPositions.length; i++) {
    if (i < stepPositions.length) {
      evalTasks.push({ fen: stepPositions[i].fenBefore, multiPv: 1 });
    } else {
      evalTasks.push({ fen: stepPositions[stepPositions.length - 1].fenAfter, multiPv: 1 });
    }
  }

  const evals = await evaluatePositionsInPool(evalTasks, {
    depth,
    concurrency: options?.concurrency ?? 4,
    reusePool: options?.reusePool ?? false,
    signal: options?.signal,
  });

  const openingReviewMoves: AnalyzedPly[] = [];
  const extractedOpeningBlunders: PersonalBlunderPuzzle[] = [];

  for (let i = 0; i < stepPositions.length; i++) {
    const step = stepPositions[i];
    const beforeEval = evals[i];
    const afterEval = evals[i + 1];

    const evalBeforeCp = beforeEval?.lines[0]?.cpWhite ?? 0;
    const mateBefore = beforeEval?.lines[0]?.mateWhite ?? null;
    const evalAfterCp = afterEval?.lines[0]?.cpWhite ?? evalBeforeCp;
    const mateAfter = afterEval?.lines[0]?.mateWhite ?? null;

    const normBefore = normalizeFen(step.fenBefore);
    const normAfter = normalizeFen(step.fenAfter);
    const bookCheck = isStandardBookPosition(
      normBefore,
      normAfter,
      step.moveUci,
      step.moveSan,
      step.ply,
      repertoireNodes
    );

    const bestMoveUci = beforeEval?.bestMoveUci || step.moveUci;
    const bestMoveSan = beforeEval?.bestMoveSan || step.moveSan;
    const pvSan = beforeEval?.lines[0]?.pvSan || [];
    const bestPvUci = beforeEval?.lines[0]?.pvUci || [];
    const refutationPvSan = afterEval?.lines[0]?.pvSan || [];
    const refutationPvUci = afterEval?.lines[0]?.pvUci || [];

    const { cpLoss, winBefore, winAfter, classification } = classifyMove({
      moverColor: step.moverColor,
      evalBeforeCp,
      evalAfterCp,
      mateBefore,
      mateAfter,
      playedUci: step.moveUci,
      bestUci: bestMoveUci,
      secondBestEvalCp: null,
      isSacrifice: step.isSacrifice,
      leavesPieceEnPrise: step.leavesPieceEnPrise,
      isForced: step.isForced,
      ply: step.ply,
      inBook: bookCheck.inBook,
    });

    const phase = detectPhase(step.fenBefore, step.ply);
    const repNode = repertoireNodes.get(normBefore);
    const repEdge = repNode?.edges.find((e) => e.uci === step.moveUci || e.san === step.moveSan);

    const coach = generateCoachExplanation({
      fenBefore: step.fenBefore,
      fenAfter: step.fenAfter,
      moveSan: step.moveSan,
      moveUci: step.moveUci,
      bestMoveSan,
      bestMoveUci,
      pvSan,
      refutationPvSan,
      classification,
      cpLoss,
      winBefore,
      winAfter,
      moverColor: step.moverColor,
      phase,
      repertoireNote: repEdge?.note || repNode?.notes,
      repertoireDeviation: repNode && !repEdge ? (step.moverColor === game.userColor ? "user" : "opponent") : null,
    });

    openingReviewMoves.push({
      ply: step.ply,
      moveSan: step.moveSan,
      moveUci: step.moveUci,
      fenBefore: step.fenBefore,
      fenAfter: step.fenAfter,
      evalBeforeCp,
      evalAfterCp,
      mateBefore,
      mateAfter,
      bestMoveUci,
      bestMoveSan,
      pvSan,
      bestPvUci,
      refutationPvSan,
      refutationPvUci,
      winProbBefore: Math.round(winBefore),
      winProbAfter: Math.round(winAfter),
      cpLoss,
      classification,
      coachExplanation: coach.coachExplanation,
      shortSummary: coach.shortSummary,
      deeperExplanation: coach.deeperExplanation,
      isForced: step.isForced,
      clockRemainingSec: step.clockRemainingSec,
      phase,
    });

    if (
      step.moverColor === game.userColor &&
      bestMoveUci &&
      bestMoveUci !== step.moveUci &&
      cpLoss >= STUDY_DROP_THRESHOLD_CP
    ) {
      extractedOpeningBlunders.push({
        id: `${game.id}-ply-${step.ply}`,
        gameId: game.id,
        gameUrl: game.url,
        playedAt: game.endTime,
        userColor: game.userColor,
        fen: step.fenBefore,
        bestMoveUci,
        bestMoveSan,
        playedMoveSan: step.moveSan,
        pvSan,
        cpLoss,
        motif: classifyBlunderMotif({
          fenBefore: step.fenBefore,
          fenAfter: step.fenAfter,
          moveUci: step.moveUci,
          bestMoveUci,
          pvSan,
          refutationPvSan,
          moverColor: step.moverColor,
          phase,
        }),
        openingName: game.ecoName,
        coachExplanation: coach.shortSummary,
        solvedCount: 0,
        failedCount: 0,
      });
    }
  }

  return { openingReviewMoves, extractedOpeningBlunders };
}
