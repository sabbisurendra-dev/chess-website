"use client";

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Chess } from "chess.js";
import {
  Activity,
  BookmarkPlus,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsLeft,
  ChevronsRight,
  Cpu,
  ExternalLink,
  Eye,
  FileText,
  FlipVertical2,
  GitBranch,
  HelpCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Target,
  Upload,
} from "lucide-react";
import type {
  AnalyzedPly,
  MoveClassification,
  PlayerColor,
  RepertoireNode,
  StoredGame,
} from "@/types/chess";
import { db, ensureSeeded } from "@/lib/storage/db";
import { analyzeGameWithStockfish, stockfishEngine, type PositionEvalResult } from "@/lib/chess/stockfish";
import {
  CLASSIFICATION_META,
  CLASSIFICATION_ORDER,
  classifyMove,
  formatEvalLabel,
} from "@/lib/chess/classifier";
import { diffGameWithRepertoire } from "@/lib/chess/openingGraph";
import {
  analyzePhaseAndClock,
  buildPersonalTreeAtFen,
  detectOpeningLeaks,
  isThrownWin,
} from "@/lib/chess/patternMiner";
import { formatClock, formatEcoSlug, parseGamePgn, uciToMoveObj } from "@/lib/chess/pgn";
import { getCapturedPieces, START_FEN } from "@/lib/chess/fen";
import { InteractiveBoard } from "@/components/chess/InteractiveBoard";
import { EvalBar } from "@/components/chess/EvalBar";
import { EvalGraph } from "@/components/chess/EvalGraph";
import { QuickSavePrepModal } from "@/components/chess/QuickSavePrepModal";
import { useChessAi } from "@/components/ai/ChessAiProvider";
import { useSyncAndScan } from "@/components/providers/SyncAndScanProvider";
import { pickGames } from "@/lib/storage/pickGames";

const PIECE_UNICODE: Record<string, string> = {
  q: "♛",
  r: "♜",
  b: "♝",
  n: "♞",
  p: "♟",
};

function CapturedRow({ pieces, adv }: { pieces: string[]; adv: number }) {
  if (pieces.length === 0 && adv === 0) return null;
  return (
    <span className="inline-flex items-center gap-0.5 text-[11px] opacity-80 ml-1.5">
      {pieces.slice(0, 8).map((p, idx) => (
        <span key={idx}>{PIECE_UNICODE[p] || p}</span>
      ))}
      {pieces.length > 8 && <span>+{pieces.length - 8}</span>}
      {adv > 0 && <span className="font-mono font-semibold text-emerald-400 ml-0.5">+{adv}</span>}
    </span>
  );
}

function GamesContent() {
  const searchParams = useSearchParams();
  const initialTab = searchParams.get("tab") || "library";
  const initialGameId = searchParams.get("game") || "";
  const initialPly = Number(searchParams.get("ply") || "0");
  const initialFilter = searchParams.get("filter") || "all";
  const paramUser = searchParams.get("user")?.trim().toLowerCase() || "";

  const { setContextState, registerJumpHandler, askAi } = useChessAi();
  const { scanState, startScan, dataVersion, memoryGames, persistGamesToSnapshot } = useSyncAndScan();

  const [tab, setTab] = useState<"library" | "tree" | "patterns" | "paste">(
    initialTab === "tree" || initialTab === "patterns" || initialTab === "paste" ? initialTab : "library"
  );
  const [username, setUsername] = useState("ssaabbbbii");
  const [games, setGames] = useState<StoredGame[]>([]);
  const [nodesMap, setNodesMap] = useState<Map<string, RepertoireNode>>(new Map());
  const [selectedGame, setSelectedGame] = useState<StoredGame | null>(null);
  const [currentPly, setCurrentPly] = useState(0);
  const [orientation, setOrientation] = useState<PlayerColor>("white");

  // Filters
  const [query, setQuery] = useState("");
  const [colorFilter, setColorFilter] = useState<"all" | PlayerColor>("all");
  const [tcFilter, setTcFilter] = useState("all");
  const [resultFilter, setResultFilter] = useState("all");
  const [smartFilter, setSmartFilter] = useState<"all" | "thrown" | "quick-losses" | "unreviewed">(
    initialFilter === "thrown" || initialFilter === "quick-losses" || initialFilter === "unreviewed"
      ? initialFilter
      : "all"
  );

  // Analysis & Engine
  const [analyzingGame, setAnalyzingGame] = useState(false);
  const [analyzingDepthLabel, setAnalyzingDepthLabel] = useState("Depth 14");
  const [analyzeProgress, setAnalyzeProgress] = useState({ done: 0, total: 0 });
  const [liveEngineEnabled, setLiveEngineEnabled] = useState(false);
  const [liveEval, setLiveEval] = useState<PositionEvalResult | null>(null);
  const [toast, setToast] = useState("");
  const analyzeAbortRef = useRef<AbortController | null>(null);

  // Interactive Review Modes: Retry Blunder, Show Best PV, What-If Sandbox, Explain Deeper, Report Card
  const [retryMode, setRetryMode] = useState(false);
  const [retryFeedback, setRetryFeedback] = useState<{ ok: boolean; msg: string } | null>(null);
  const [showBestStep, setShowBestStep] = useState<number | null>(null); // null = off, 0 = fenBefore+arrow, >=1 = static PV preview
  const [sandboxMoves, setSandboxMoves] = useState<string[]>([]);
  const [deeperOpen, setDeeperOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(true);

  // Quick Save Prep modal
  const [quickSaveOpen, setQuickSaveOpen] = useState(false);

  // Personal Tree Tab state
  const [treeMoves, setTreeMoves] = useState<string[]>([]);
  const [treeColor, setTreeColor] = useState<"all" | PlayerColor>("all");

  // Paste PGN Tab state
  const [pastedPgn, setPastedPgn] = useState("");
  const [pasteColor, setPasteColor] = useState<PlayerColor>("white");

  const resetInteractiveModes = useCallback(() => {
    setRetryMode(false);
    setRetryFeedback(null);
    setShowBestStep(null);
    setSandboxMoves([]);
    setDeeperOpen(false);
  }, []);

  const loadData = useCallback(
    async (explicitUser?: string) => {
      await ensureSeeded();
      const s = await db.settings.get("singleton");
      const u = (explicitUser || paramUser || s?.chessComUsername || "ssaabbbbii").toLowerCase();
      if (paramUser && s?.chessComUsername !== paramUser) {
        await db.settings.update("singleton", { chessComUsername: paramUser });
      }
      setUsername(u);

      const [dbGames, nodes] = await Promise.all([
        db.games.where("username").equals(u).reverse().sortBy("endTime").catch(() => [] as StoredGame[]),
        db.nodes.toArray().catch(() => [] as RepertoireNode[]),
      ]);

      const loadedGames =
        pickGames(dbGames, memoryGames, u);

      setNodesMap(new Map(nodes.map((n) => [n.normFen, n])));
      setGames(loadedGames);

      if (loadedGames.length === 0) {
        return;
      }

      if (initialGameId) {
        const target = loadedGames.find((g) => g.id === initialGameId);
        if (target) {
          setSelectedGame(target);
          setOrientation(target.userColor);
          setCurrentPly(Math.min(initialPly || 0, target.movesSan.length));
          return;
        }
      }

      setSelectedGame((prev) => {
        if (prev && prev.username === u) {
          return loadedGames.find((g) => g.id === prev.id) || prev;
        }
        if (loadedGames[0]) {
          setOrientation(loadedGames[0].userColor);
          return loadedGames[0];
        }
        return null;
      });
    },
    [initialGameId, initialPly, paramUser, memoryGames]
  );

  useEffect(() => {
    loadData();
    const onUserChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ username?: string }>).detail;
      if (detail?.username) {
        loadData(detail.username);
      }
    };
    window.addEventListener("chess-os-user-changed", onUserChanged);
    return () => {
      window.removeEventListener("chess-os-user-changed", onUserChanged);
      analyzeAbortRef.current?.abort();
    };
  }, [loadData, dataVersion]);

  // Filtered library
  const filteredGames = useMemo(() => {
    const q = query.trim().toLowerCase();
    return games.filter((g) => {
      if (colorFilter !== "all" && g.userColor !== colorFilter) return false;
      if (tcFilter !== "all" && g.timeClass !== tcFilter) return false;
      if (resultFilter !== "all" && g.result !== resultFilter) return false;
      if (smartFilter === "thrown" && !isThrownWin(g, 300)) return false;
      if (smartFilter === "quick-losses" && !(g.result === "loss" && g.movesSan.length <= 40)) return false;
      if (smartFilter === "unreviewed" && g.analyzed) return false;
      if (q) {
        const hay = `${g.opponentName} ${g.ecoName} ${g.openingMovesKey}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [games, query, colorFilter, tcFilter, resultFilter, smartFilter]);

  const activeAnalyzedPly: AnalyzedPly | undefined =
    selectedGame?.reviewMoves?.[currentPly - 1] ??
    selectedGame?.studyMistakes?.find((p) => p.ply === currentPly);

  // Current FEN & move list state for selected game (accounting for Retry, Show Best, or What-If sandbox)
  const boardSnapshot = useMemo(() => {
    if (!selectedGame) {
      return {
        fen: START_FEN,
        lastMove: undefined as [string, string] | undefined,
        destSquare: undefined as string | undefined,
        plies: [] as string[],
      };
    }

    // Determine base ply limit (if Retry or Show Best is active, start from fenBefore of currentPly)
    const isBeforeMode = (retryMode || showBestStep !== null) && currentPly > 0;
    const baseLimit = isBeforeMode
      ? Math.max(0, currentPly - 1)
      : Math.min(currentPly, selectedGame.movesSan.length);

    const chess = new Chess();
    let lastMove: [string, string] | undefined;
    let destSquare: string | undefined;

    for (let i = 0; i < baseLimit; i++) {
      const mv = chess.move(selectedGame.movesSan[i]);
      if (!mv) break;
      if (i === baseLimit - 1) {
        lastMove = [mv.from, mv.to];
        destSquare = mv.to;
      }
    }

    // Apply Show Best PV static steps if active
    if (showBestStep !== null && showBestStep > 0 && activeAnalyzedPly?.pvSan?.length) {
      const steps = activeAnalyzedPly.pvSan.slice(0, showBestStep);
      for (const san of steps) {
        const mv = chess.move(san);
        if (!mv) break;
        lastMove = [mv.from, mv.to];
        destSquare = mv.to;
      }
    } else if (sandboxMoves.length > 0) {
      for (const san of sandboxMoves) {
        const mv = chess.move(san);
        if (!mv) break;
        lastMove = [mv.from, mv.to];
        destSquare = mv.to;
      }
    }

    return {
      fen: chess.fen(),
      lastMove,
      destSquare,
      plies: selectedGame.movesSan.slice(0, baseLimit),
    };
  }, [selectedGame, currentPly, retryMode, showBestStep, activeAnalyzedPly, sandboxMoves]);

  const captured = useMemo(() => getCapturedPieces(boardSnapshot.fen), [boardSnapshot.fen]);
  const repDiff = useMemo(() => {
    if (!selectedGame) return null;
    return diffGameWithRepertoire(selectedGame, nodesMap);
  }, [selectedGame, nodesMap]);

  const jumpToPly = useCallback(
    (ply: number) => {
      if (!selectedGame) return;
      resetInteractiveModes();
      setCurrentPly(Math.max(0, Math.min(selectedGame.movesSan.length, ply)));
    },
    [selectedGame, resetInteractiveModes]
  );

  // Sync Chess AI context + jump handler
  useEffect(() => {
    setContextState({
      pageName: "Games & Review",
      username,
      activeGame: selectedGame,
      currentPly,
      currentFen: boardSnapshot.fen,
      activeAnalyzedPly,
    });
    registerJumpHandler(jumpToPly);
    return () => registerJumpHandler(null);
  }, [username, selectedGame, currentPly, boardSnapshot.fen, activeAnalyzedPly, setContextState, registerJumpHandler, jumpToPly]);

  // Keyboard arrow navigation in Review view
  useEffect(() => {
    if (tab !== "library" || !selectedGame) return;
    const onKey = (e: KeyboardEvent) => {
      if (["INPUT", "TEXTAREA", "SELECT"].includes((e.target as HTMLElement)?.tagName)) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        resetInteractiveModes();
        setCurrentPly((p) => Math.max(0, p - 1));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        resetInteractiveModes();
        setCurrentPly((p) => Math.min(selectedGame.movesSan.length, p + 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab, selectedGame, resetInteractiveModes]);

  // Live Stockfish Explorer (auto-runs in What-If sandbox or when Live Engine toggled ON)
  const shouldRunLiveEngine = tab === "library" && (liveEngineEnabled || sandboxMoves.length > 0);
  useEffect(() => {
    if (!shouldRunLiveEngine) return;
    let cancelled = false;
    stockfishEngine
      .evaluatePosition(boardSnapshot.fen, {
        depth: 13,
        multiPv: 3,
        onProgress: (res) => {
          if (!cancelled) setLiveEval(res);
        },
      })
      .then((res) => {
        if (!cancelled) setLiveEval(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [shouldRunLiveEngine, boardSnapshot.fen]);

  const handleAnalyzeSelected = async (depth = 14) => {
    if (!selectedGame || analyzingGame) return;
    analyzeAbortRef.current?.abort();
    const ctrl = new AbortController();
    analyzeAbortRef.current = ctrl;
    setAnalyzingGame(true);
    setAnalyzingDepthLabel(`Depth ${depth}`);
    setAnalyzeProgress({ done: 0, total: selectedGame.movesSan.length });

    try {
      const result = await analyzeGameWithStockfish(selectedGame, nodesMap, {
        depth,
        multiPv: depth >= 12 ? 2 : 1,
        signal: ctrl.signal,
        onProgress: (done, total) => setAnalyzeProgress({ done, total }),
      });

      const updated: StoredGame = {
        ...selectedGame,
        analyzed: true,
        openingScanned: true,
        reviewDepth: result.reviewDepth,
        whiteAccuracy: result.whiteAccuracy,
        blackAccuracy: result.blackAccuracy,
        userAccuracy: result.userAccuracy,
        estimatedWhiteElo: result.estimatedWhiteElo,
        estimatedBlackElo: result.estimatedBlackElo,
        maxUserEvalCp: result.maxUserEvalCp,
        minUserEvalCp: result.minUserEvalCp,
        counts: result.counts,
        reviewMoves: result.plies,
        studyMistakes: result.studyMistakes,
      };

      await db.games.put(updated).catch(() => {});
      if (result.extractedBlunders.length > 0) {
        await db.personalBlunders.bulkPut(result.extractedBlunders).catch(() => {});
      }
      if (username === "ssaabbbbii") {
        void persistGamesToSnapshot([updated]);
      }

      setSelectedGame(updated);
      setGames((prev) => prev.map((g) => (g.id === updated.id ? updated : g)));
      setReportOpen(true);
      setToast(
        `Review complete (Depth ${depth})! Accuracy: ${result.userAccuracy}% · Extracted ${result.extractedBlunders.length} -1.5+ study moment(s).`
      );
    } catch (err) {
      if ((err as Error).message !== "Analysis cancelled.") {
        setToast(err instanceof Error ? err.message : "Engine analysis error.");
      }
    } finally {
      setAnalyzingGame(false);
    }
  };

  const handleBoardMove = async (mv: { from: string; to: string; promotion?: string; san: string; uci: string }) => {
    if (retryMode && activeAnalyzedPly) {
      if (mv.uci === activeAnalyzedPly.bestMoveUci || mv.san === activeAnalyzedPly.bestMoveSan) {
        setRetryFeedback({
          ok: true,
          msg: `Great find! ${mv.san} is the engine's #1 move. ${activeAnalyzedPly.deeperExplanation?.bestMoveText || ""}`,
        });
        return;
      }
      // Evaluate user's retry attempt quickly
      try {
        const chess = new Chess(activeAnalyzedPly.fenBefore);
        chess.move(mv.san);
        const res = await stockfishEngine.evaluatePosition(chess.fen(), { depth: 11, multiPv: 1 });
        const evalAfter = res.lines[0]?.cpWhite ?? activeAnalyzedPly.evalBeforeCp;
        const moverColor: PlayerColor = activeAnalyzedPly.ply % 2 === 1 ? "white" : "black";
        const { classification } = classifyMove({
          moverColor,
          evalBeforeCp: activeAnalyzedPly.evalBeforeCp,
          evalAfterCp: evalAfter,
          playedUci: mv.uci,
          bestUci: activeAnalyzedPly.bestMoveUci,
          ply: activeAnalyzedPly.ply,
        });
        if (classification === "best" || classification === "excellent" || classification === "good" || classification === "great") {
          setRetryFeedback({
            ok: true,
            msg: `Nice! ${mv.san} is a ${CLASSIFICATION_META[classification].label} alternative (top was ${activeAnalyzedPly.bestMoveSan}).`,
          });
        } else {
          setRetryFeedback({
            ok: false,
            msg: `${mv.san} is still a ${CLASSIFICATION_META[classification].label}. Try again or click Show Best!`,
          });
        }
      } catch {
        setRetryFeedback({ ok: false, msg: `Not quite (${mv.san}). Try finding a stronger move!` });
      }
      return;
    }

    // Free What-If Sandbox exploration
    setShowBestStep(null);
    setSandboxMoves((prev) => [...prev, mv.san]);
  };

  const handleNextKeyMoment = () => {
    const sourcePlies =
      selectedGame?.reviewMoves && selectedGame.reviewMoves.length > 0
        ? selectedGame.reviewMoves
        : selectedGame?.studyMistakes || [];
    if (sourcePlies.length === 0) return;
    const keySet = new Set<MoveClassification>(["brilliant", "great", "mistake", "miss", "blunder"]);
    const next = sourcePlies.find((p) => p.ply > currentPly && keySet.has(p.classification));
    if (next) {
      jumpToPly(next.ply);
    } else {
      const first = sourcePlies.find((p) => keySet.has(p.classification));
      if (first) jumpToPly(first.ply);
      else setToast("No major turning points flagged in this game.");
    }
  };

  const handlePinToNotebook = async () => {
    if (!selectedGame) return;
    const noteId = `note-game-${selectedGame.id}`;
    const moveNum = Math.ceil(currentPly / 2);
    const title = `Game Note: vs ${selectedGame.opponentName} (${selectedGame.ecoName})`;
    const snippet = [
      `# ${title}`,
      "",
      `- **Date:** ${new Date(selectedGame.endTime * 1000).toLocaleDateString()}`,
      `- **Color:** ${selectedGame.userColor} · **Result:** ${selectedGame.result.toUpperCase()}`,
      `- **Link:** ${selectedGame.url || "Pasted PGN"}`,
      "",
      `## Key Position (Move ${moveNum || 1})`,
      `[[fen:${boardSnapshot.fen}]]`,
      activeAnalyzedPly ? `\n**Coach Note:** ${activeAnalyzedPly.shortSummary || activeAnalyzedPly.coachExplanation}` : "",
      `\n[[game:${selectedGame.id}#${currentPly}]]`,
    ].join("\n");

    await db.notes.put({
      id: noteId,
      path: `05-my-games-review/annotated-key-games/${selectedGame.id}.md`,
      folder: "05-my-games-review/annotated-key-games",
      title,
      tags: ["game-review", selectedGame.userColor, selectedGame.result],
      content: snippet,
      pinnedFens: [boardSnapshot.fen],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    setToast(`Pinned Move ${moveNum} to Study Notes!`);
  };

  // Personal Tree Tab computed state
  const treeFen = useMemo(() => {
    const c = new Chess();
    for (const san of treeMoves) {
      if (!c.move(san)) break;
    }
    return c.fen();
  }, [treeMoves]);

  const treeStats = useMemo(
    () => buildPersonalTreeAtFen(games, treeFen, treeColor),
    [games, treeFen, treeColor]
  );

  const leaks = useMemo(() => detectOpeningLeaks(games, 2), [games]);
  const diagnostics = useMemo(() => analyzePhaseAndClock(games), [games]);

  // Display eval values
  const displayEvalCp =
    shouldRunLiveEngine && liveEval?.lines[0]
      ? liveEval.lines[0].cpWhite
      : activeAnalyzedPly?.evalAfterCp ?? 0;
  const displayMate =
    shouldRunLiveEngine && liveEval?.lines[0]
      ? liveEval.lines[0].mateWhite
      : activeAnalyzedPly?.mateAfter ?? null;

  // Board arrows & badge
  const boardArrows = useMemo(() => {
    if (retryMode) return [];
    if (showBestStep !== null && activeAnalyzedPly && activeAnalyzedPly.bestMoveUci.length >= 4) {
      return [
        {
          orig: activeAnalyzedPly.bestMoveUci.slice(0, 2),
          dest: activeAnalyzedPly.bestMoveUci.slice(2, 4),
          brush: "green" as const,
        },
      ];
    }
    if (
      sandboxMoves.length === 0 &&
      activeAnalyzedPly &&
      (activeAnalyzedPly.classification === "blunder" ||
        activeAnalyzedPly.classification === "mistake" ||
        activeAnalyzedPly.classification === "miss") &&
      activeAnalyzedPly.bestMoveUci.length >= 4
    ) {
      return [
        {
          orig: activeAnalyzedPly.bestMoveUci.slice(0, 2),
          dest: activeAnalyzedPly.bestMoveUci.slice(2, 4),
          brush: "green" as const,
        },
      ];
    }
    return [];
  }, [retryMode, showBestStep, sandboxMoves.length, activeAnalyzedPly]);

  const boardMoveBadge = useMemo(() => {
    if (retryMode || showBestStep !== null || sandboxMoves.length > 0) return null;
    if (!activeAnalyzedPly || !boardSnapshot.destSquare) return null;
    return {
      square: boardSnapshot.destSquare,
      classification: activeAnalyzedPly.classification,
    };
  }, [retryMode, showBestStep, sandboxMoves.length, activeAnalyzedPly, boardSnapshot.destSquare]);

  // Move counts for Report Card (both sides, falling back to studyMistakes/counts for compact snapshots)
  const reportCounts = useMemo(() => {
    if (!selectedGame) return null;
    const white: Record<MoveClassification, number> = {
      brilliant: 0, great: 0, best: 0, excellent: 0, good: 0, book: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0,
    };
    const black: Record<MoveClassification, number> = {
      brilliant: 0, great: 0, best: 0, excellent: 0, good: 0, book: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0,
    };
    if (selectedGame.reviewMoves && selectedGame.reviewMoves.length > 0) {
      for (const p of selectedGame.reviewMoves) {
        if (p.ply % 2 === 1) white[p.classification]++;
        else black[p.classification]++;
      }
      return { white, black };
    }
    if (selectedGame.counts) {
      const target = selectedGame.userColor === "white" ? white : black;
      for (const [k, v] of Object.entries(selectedGame.counts)) {
        if (k in target && typeof v === "number") {
          target[k as MoveClassification] = v;
        }
      }
      return { white, black };
    }
    return null;
  }, [selectedGame]);

  const handleLoadPastedPgn = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseGamePgn(pastedPgn);
    if (parsed.movesSan.length === 0) {
      setToast("Could not parse any valid chess moves from the pasted PGN.");
      return;
    }
    const eco = formatEcoSlug(parsed.headers.ECOUrl, parsed.headers);
    const id = `custom-pgn-${Date.now()}`;
    const customGame: StoredGame = {
      id,
      username,
      url: parsed.headers.Link || "",
      pgn: pastedPgn,
      endTime: Math.floor(Date.now() / 1000),
      yearMonth: "custom",
      timeClass: "rapid",
      timeControl: parsed.headers.TimeControl || "600",
      rated: false,
      rules: "chess",
      userColor: pasteColor,
      userRating: 0,
      opponentName:
        pasteColor === "white"
          ? parsed.headers.Black || "Custom Opponent"
          : parsed.headers.White || "Custom Opponent",
      opponentRating: 0,
      result:
        parsed.headers.Result === "1-0"
          ? pasteColor === "white"
            ? "win"
            : "loss"
          : parsed.headers.Result === "0-1"
            ? pasteColor === "black"
              ? "win"
              : "loss"
            : "draw",
      termination: parsed.headers.Termination || "",
      ecoSlug: eco.slug,
      ecoName: eco.name,
      openingMovesKey: parsed.openingMovesKey,
      movesSan: parsed.movesSan,
      clocksSec: parsed.clocksSec,
    };
    await db.games.put(customGame);
    setGames((prev) => [customGame, ...prev]);
    setSelectedGame(customGame);
    setOrientation(pasteColor);
    jumpToPly(0);
    setTab("library");
    setToast("Loaded PGN into Review Studio! Click Review Game to run Stockfish 19.");
  };

  const topIsWhite = orientation === "black";
  const topPlayerName = topIsWhite
    ? selectedGame?.userColor === "white"
      ? `${username} (${selectedGame.userRating || "?"})`
      : `${selectedGame?.opponentName} (${selectedGame?.opponentRating || "?"})`
    : selectedGame?.userColor === "black"
      ? `${username} (${selectedGame.userRating || "?"})`
      : `${selectedGame?.opponentName} (${selectedGame?.opponentRating || "?"})`;

  const bottomPlayerName = !topIsWhite
    ? selectedGame?.userColor === "white"
      ? `${username} (${selectedGame.userRating || "?"})`
      : `${selectedGame?.opponentName} (${selectedGame?.opponentRating || "?"})`
    : selectedGame?.userColor === "black"
      ? `${username} (${selectedGame.userRating || "?"})`
      : `${selectedGame?.opponentName} (${selectedGame?.opponentRating || "?"})`;

  const topClockSec = useMemo(() => {
    if (!selectedGame || currentPly === 0) return undefined;
    const isWhiteTop = topIsWhite;
    for (let i = currentPly - 1; i >= 0; i--) {
      if ((i % 2 === 0) === isWhiteTop && selectedGame.clocksSec[i] != null) {
        return selectedGame.clocksSec[i];
      }
    }
    return undefined;
  }, [selectedGame, currentPly, topIsWhite]);

  const bottomClockSec = useMemo(() => {
    if (!selectedGame || currentPly === 0) return undefined;
    const isWhiteBottom = !topIsWhite;
    for (let i = currentPly - 1; i >= 0; i--) {
      if ((i % 2 === 0) === isWhiteBottom && selectedGame.clocksSec[i] != null) {
        return selectedGame.clocksSec[i];
      }
    }
    return undefined;
  }, [selectedGame, currentPly, topIsWhite]);

  const canRetry = Boolean(
    activeAnalyzedPly &&
      selectedGame &&
      (activeAnalyzedPly.ply % 2 === 1 ? "white" : "black") === selectedGame.userColor &&
      (activeAnalyzedPly.classification === "blunder" ||
        activeAnalyzedPly.classification === "mistake" ||
        activeAnalyzedPly.classification === "miss")
  );

  const canShowBest = Boolean(
    activeAnalyzedPly &&
      activeAnalyzedPly.bestMoveSan &&
      activeAnalyzedPly.bestMoveSan !== activeAnalyzedPly.moveSan
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight">Games Archive</h1>
            <span
              className="text-[10px] px-2 py-0.5 rounded border"
              style={{ borderColor: "var(--border)", color: "var(--muted)" }}
            >
              Secondary
            </span>
          </div>
          <p className="text-xs mt-0.5" style={{ color: "var(--muted)" }}>
            Evidence archive for <span className="font-mono text-emerald-400">@{username}</span> — open any game locally or jump to Chess.com.
          </p>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {(
            [
              { id: "library", label: "Review Studio" },
              { id: "tree", label: "My Opening Tree" },
              { id: "patterns", label: "Patterns & Leaks" },
              { id: "paste", label: "Paste PGN" },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer ${
                tab === t.id
                  ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                  : "hover:bg-white/5"
              }`}
              style={tab !== t.id ? { borderColor: "var(--border)" } : undefined}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {toast && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200 flex items-center justify-between gap-2">
          <span>{toast}</span>
          <button type="button" onClick={() => setToast("")} className="underline cursor-pointer">
            Dismiss
          </button>
        </div>
      )}

      {/* TAB 1: REVIEW STUDIO */}
      {tab === "library" && (
        <div className="space-y-5">
          {selectedGame && (
            <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
              {/* Board Column */}
              <div
                className="xl:col-span-6 rounded-2xl border p-4 space-y-3"
                style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
              >
                {/* Mode Banner (Retry / Show Best / Sandbox) */}
                {(retryMode || showBestStep !== null || sandboxMoves.length > 0) && (
                  <div className="rounded-xl border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-medium text-sky-200">
                      {retryMode
                        ? "Retry Mode: Play a stronger move on the board!"
                        : showBestStep !== null
                          ? `Inspecting Best Continuation (${activeAnalyzedPly?.bestMoveSan})`
                          : `Exploring What-If Variation (${sandboxMoves.join(" ")})`}
                    </span>
                    <button
                      type="button"
                      onClick={resetInteractiveModes}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 text-sky-200 font-semibold cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" /> Back to Game
                    </button>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="font-semibold flex items-center flex-wrap">
                    <span>{topPlayerName}</span>
                    <CapturedRow
                      pieces={topIsWhite ? captured.capturedByWhite : captured.capturedByBlack}
                      adv={topIsWhite ? captured.whiteAdv : captured.blackAdv}
                    />
                  </div>
                  {topClockSec != null && (
                    <span className="font-mono px-2 py-0.5 rounded bg-white/5">
                      ⏱ {formatClock(topClockSec)}
                    </span>
                  )}
                </div>

                <div className="flex items-stretch gap-2.5">
                  <EvalBar cpWhite={displayEvalCp} mateWhite={displayMate} orientation={orientation} />
                  <div className="flex-1 min-w-0">
                    <InteractiveBoard
                      fen={boardSnapshot.fen}
                      orientation={orientation}
                      interactive={true}
                      allowedColor={
                        retryMode && selectedGame ? selectedGame.userColor : "both"
                      }
                      lastMove={boardSnapshot.lastMove}
                      arrows={boardArrows}
                      moveBadge={boardMoveBadge}
                      onMove={handleBoardMove}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="font-semibold flex items-center flex-wrap">
                    <span>{bottomPlayerName}</span>
                    <CapturedRow
                      pieces={!topIsWhite ? captured.capturedByWhite : captured.capturedByBlack}
                      adv={!topIsWhite ? captured.whiteAdv : captured.blackAdv}
                    />
                  </div>
                  <div className="flex items-center gap-1.5">
                    {bottomClockSec != null && (
                      <span className="font-mono px-2 py-0.5 rounded bg-white/5 mr-1">
                        ⏱ {formatClock(bottomClockSec)}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => setOrientation((o) => (o === "white" ? "black" : "white"))}
                      className="p-1.5 rounded-lg border hover:bg-white/5 cursor-pointer"
                      style={{ borderColor: "var(--border)" }}
                      title="Flip board"
                    >
                      <FlipVertical2 className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => jumpToPly(0)}
                      className="p-1.5 rounded-lg border hover:bg-white/5 cursor-pointer"
                      style={{ borderColor: "var(--border)" }}
                      aria-label="Start of game"
                    >
                      <ChevronsLeft className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => jumpToPly(currentPly - 1)}
                      className="p-1.5 rounded-lg border hover:bg-white/5 cursor-pointer"
                      style={{ borderColor: "var(--border)" }}
                      aria-label="Previous move"
                    >
                      <ChevronLeft className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => jumpToPly(currentPly + 1)}
                      className="p-1.5 rounded-lg border hover:bg-white/5 cursor-pointer"
                      style={{ borderColor: "var(--border)" }}
                      aria-label="Next move"
                    >
                      <ChevronRight className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => jumpToPly(selectedGame.movesSan.length)}
                      className="p-1.5 rounded-lg border hover:bg-white/5 cursor-pointer"
                      style={{ borderColor: "var(--border)" }}
                      aria-label="End of game"
                    >
                      <ChevronsRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {selectedGame.reviewMoves && selectedGame.reviewMoves.length > 0 && (
                  <EvalGraph
                    plies={selectedGame.reviewMoves}
                    currentPly={currentPly}
                    onSelectPly={jumpToPly}
                  />
                )}
              </div>

              {/* Coach, Report Card & Move List Column */}
              <div
                className="xl:col-span-6 rounded-2xl border p-4 flex flex-col gap-3"
                style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
              >
                {/* Header & Review Buttons */}
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`px-2 py-0.5 rounded text-xs font-bold uppercase ${
                          selectedGame.result === "win"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : selectedGame.result === "draw"
                              ? "bg-slate-500/20 text-slate-300"
                              : "bg-rose-500/20 text-rose-300"
                        }`}
                      >
                        {selectedGame.result}
                      </span>
                      <h2 className="text-base font-bold">{selectedGame.ecoName}</h2>
                    </div>
                    <div className="text-xs mt-1 flex items-center gap-2 flex-wrap" style={{ color: "var(--muted)" }}>
                      <span>{new Date(selectedGame.endTime * 1000).toLocaleDateString()}</span>
                      <span>·</span>
                      <span className="capitalize">{selectedGame.timeClass}</span>
                      {selectedGame.reviewDepth && (
                        <>
                          <span>·</span>
                          <span>Depth {selectedGame.reviewDepth}</span>
                        </>
                      )}
                      {selectedGame.url && (
                        <a
                          href={selectedGame.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sky-400 hover:underline inline-flex items-center gap-0.5"
                        >
                          Chess.com <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleAnalyzeSelected(14)}
                      disabled={analyzingGame}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                    >
                      <Cpu className={`w-3.5 h-3.5 ${analyzingGame ? "animate-spin" : ""}`} />
                      <span>
                        {analyzingGame
                          ? `${analyzingDepthLabel}: ${analyzeProgress.done}/${analyzeProgress.total}`
                          : selectedGame.reviewMoves && selectedGame.reviewMoves.length > 0
                            ? "Re-Review (d14)"
                            : selectedGame.analyzed
                              ? "Full Move-by-Move Review (d14)"
                              : "Review Game (Free)"}
                      </span>
                    </button>
                    {!analyzingGame ? (
                      <button
                        type="button"
                        onClick={() => handleAnalyzeSelected(20)}
                        className="px-2.5 py-2 rounded-lg border text-xs font-medium hover:bg-white/5 cursor-pointer"
                        style={{ borderColor: "var(--border)" }}
                        title="Run deeper Stockfish analysis at Depth 20"
                      >
                        Deep (d20)
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => analyzeAbortRef.current?.abort()}
                        className="px-2.5 py-2 rounded-lg border border-rose-500/40 text-rose-300 text-xs font-medium cursor-pointer"
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </div>

                {/* Game Report Card */}
                {selectedGame.analyzed && reportCounts && (
                  <div
                    className="rounded-xl border overflow-hidden"
                    style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                  >
                    <button
                      type="button"
                      onClick={() => setReportOpen((o) => !o)}
                      className="w-full px-3.5 py-2 flex items-center justify-between text-xs font-semibold cursor-pointer hover:bg-white/5"
                    >
                      <span className="flex items-center gap-2">
                        <span>Game Report</span>
                        <span className="font-mono text-emerald-400">
                          White {selectedGame.whiteAccuracy ?? "—"}% · Black {selectedGame.blackAccuracy ?? "—"}%
                        </span>
                      </span>
                      {reportOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                    </button>
                    {reportOpen && (
                      <div className="px-3.5 pb-3 pt-1 space-y-2 border-t" style={{ borderColor: "var(--border)" }}>
                        <div className="grid grid-cols-2 gap-2 text-xs">
                          <div className="rounded-lg p-2 border flex items-center justify-between" style={{ borderColor: "var(--border)" }}>
                            <div>
                              <div className="text-[11px]" style={{ color: "var(--muted)" }}>White Accuracy</div>
                              <div className="text-base font-bold font-mono">{selectedGame.whiteAccuracy}%</div>
                            </div>
                            {selectedGame.estimatedWhiteElo && (
                              <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-white/10">
                                ~{selectedGame.estimatedWhiteElo} Elo
                              </span>
                            )}
                          </div>
                          <div className="rounded-lg p-2 border flex items-center justify-between" style={{ borderColor: "var(--border)" }}>
                            <div>
                              <div className="text-[11px]" style={{ color: "var(--muted)" }}>Black Accuracy</div>
                              <div className="text-base font-bold font-mono">{selectedGame.blackAccuracy}%</div>
                            </div>
                            {selectedGame.estimatedBlackElo && (
                              <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-white/10">
                                ~{selectedGame.estimatedBlackElo} Elo
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Classification Breakdown Chips (click to jump) */}
                        <div className="flex flex-wrap gap-1.5">
                          {CLASSIFICATION_ORDER.map((cls) => {
                            const wCount = reportCounts.white[cls];
                            const bCount = reportCounts.black[cls];
                            if (wCount === 0 && bCount === 0) return null;
                            const meta = CLASSIFICATION_META[cls];
                            return (
                              <button
                                key={cls}
                                type="button"
                                onClick={() => {
                                  const pool =
                                    selectedGame.reviewMoves && selectedGame.reviewMoves.length > 0
                                      ? selectedGame.reviewMoves
                                      : selectedGame.studyMistakes || [];
                                  const next =
                                    pool.find((p) => p.ply > currentPly && p.classification === cls) ||
                                    pool.find((p) => p.classification === cls);
                                  if (next) jumpToPly(next.ply);
                                }}
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-90 ${meta.badgeClass}`}
                                title={`${meta.label}: White ${wCount} / Black ${bCount} (click to jump)`}
                              >
                                <span className="font-bold">{meta.symbol}</span>
                                <span>{meta.label}</span>
                                <span className="font-mono opacity-85">
                                  {wCount}/{bCount}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Repertoire Diff Banner */}
                {repDiff && repDiff.firstDeviationPly && (
                  <div
                    className="rounded-xl border px-3 py-2 text-xs flex items-center justify-between gap-2 flex-wrap"
                    style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                  >
                    <div className="flex items-center gap-2">
                      <GitBranch className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                      <span>
                        <strong>{repDiff.deviatedBy === "user" ? "You" : "Opponent"}</strong> left your Opening Prep at move{" "}
                        {Math.ceil(repDiff.firstDeviationPly / 2)} (
                        <code className="font-mono font-bold">{repDiff.deviationMoveSan}</code>).
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setQuickSaveOpen(true)}
                      className="text-emerald-400 hover:underline font-semibold cursor-pointer"
                    >
                      + Save to Prep
                    </button>
                  </div>
                )}

                {/* Coach Review Card + Interactive Actions */}
                <div
                  className="rounded-xl border p-3.5 space-y-2.5"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="text-xs font-bold uppercase tracking-wide text-emerald-400 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Coach Review</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {activeAnalyzedPly && (
                        <span
                          className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${
                            CLASSIFICATION_META[activeAnalyzedPly.classification].badgeClass
                          }`}
                        >
                          {CLASSIFICATION_META[activeAnalyzedPly.classification].symbol}{" "}
                          {activeAnalyzedPly.moveSan} · {CLASSIFICATION_META[activeAnalyzedPly.classification].label}
                        </span>
                      )}
                      {selectedGame.reviewMoves && selectedGame.reviewMoves.length > 0 && (
                        <button
                          type="button"
                          onClick={handleNextKeyMoment}
                          className="px-2 py-0.5 rounded border text-[11px] font-medium hover:bg-white/5 cursor-pointer"
                          style={{ borderColor: "var(--border)" }}
                        >
                          Next Key Moment →
                        </button>
                      )}
                    </div>
                  </div>

                  <p className="text-sm leading-relaxed">
                    {activeAnalyzedPly
                      ? activeAnalyzedPly.shortSummary || activeAnalyzedPly.coachExplanation
                      : currentPly === 0
                        ? "Click Review Game (Free) above to get Stockfish 19 move badges, accuracy, turning points, and plain-English coaching."
                        : `Move ${Math.ceil(currentPly / 2)}: ${
                            selectedGame.movesSan[currentPly - 1]
                          }. Run Review Game to see move classification and best continuation.`}
                  </p>

                  {/* Interactive Retry / Show Best / Explain Deeper / Ask AI Row */}
                  {activeAnalyzedPly && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {canRetry && (
                        <button
                          type="button"
                          onClick={() => {
                            setShowBestStep(null);
                            setSandboxMoves([]);
                            setRetryFeedback(null);
                            setRetryMode((r) => !r);
                          }}
                          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold border cursor-pointer ${
                            retryMode
                              ? "bg-amber-500/20 border-amber-500/40 text-amber-200"
                              : "hover:bg-white/5"
                          }`}
                          style={!retryMode ? { borderColor: "var(--border)" } : undefined}
                        >
                          <Target className="w-3.5 h-3.5 text-amber-400" />
                          <span>{retryMode ? "Cancel Retry" : "Retry Move"}</span>
                        </button>
                      )}

                      {canShowBest && (
                        <button
                          type="button"
                          onClick={() => {
                            setRetryMode(false);
                            setRetryFeedback(null);
                            setSandboxMoves([]);
                            setShowBestStep((s) => (s === null ? 0 : null));
                          }}
                          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold border cursor-pointer ${
                            showBestStep !== null
                              ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-200"
                              : "hover:bg-white/5"
                          }`}
                          style={showBestStep === null ? { borderColor: "var(--border)" } : undefined}
                        >
                          <Eye className="w-3.5 h-3.5 text-emerald-400" />
                          <span>
                            {showBestStep !== null
                              ? "Hide Best"
                              : `Show Best (${activeAnalyzedPly.bestMoveSan})`}
                          </span>
                        </button>
                      )}

                      {activeAnalyzedPly.deeperExplanation && (
                        <button
                          type="button"
                          onClick={() => setDeeperOpen((o) => !o)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-semibold hover:bg-white/5 cursor-pointer"
                          style={{ borderColor: "var(--border)" }}
                        >
                          <span>{deeperOpen ? "Hide Details" : "Explain Deeper"}</span>
                          {deeperOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => askAi("Why is this move not better?")}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-medium text-emerald-300 hover:bg-emerald-500/10 cursor-pointer ml-auto"
                        style={{ borderColor: "var(--border)" }}
                      >
                        <Sparkles className="w-3 h-3" /> Ask Chess AI
                      </button>
                    </div>
                  )}

                  {/* Retry Feedback */}
                  {retryFeedback && (
                    <div
                      className={`rounded-lg border px-3 py-2 text-xs ${
                        retryFeedback.ok
                          ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-200"
                          : "bg-amber-500/15 border-amber-500/40 text-amber-200"
                      }`}
                    >
                      {retryFeedback.msg}
                    </div>
                  )}

                  {/* Show Best Static Line Explorer */}
                  {showBestStep !== null && activeAnalyzedPly?.pvSan && activeAnalyzedPly.pvSan.length > 0 && (
                    <div className="rounded-lg border p-2.5 space-y-1.5" style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}>
                      <div className="text-[11px] font-semibold" style={{ color: "var(--muted)" }}>
                        Best Continuation (click any move to preview position):
                      </div>
                      <div className="flex flex-wrap gap-1 font-mono text-xs">
                        {activeAnalyzedPly.pvSan.slice(0, 6).map((san, idx) => (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => setShowBestStep(idx + 1)}
                            className={`px-2 py-0.5 rounded border cursor-pointer ${
                              showBestStep === idx + 1
                                ? "bg-emerald-500/25 border-emerald-500/50 text-emerald-200"
                                : "hover:bg-white/5"
                            }`}
                            style={showBestStep !== idx + 1 ? { borderColor: "var(--border)" } : undefined}
                          >
                            {san}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Explain Deeper Expanded Panel */}
                  {deeperOpen && activeAnalyzedPly?.deeperExplanation && (
                    <div
                      className="rounded-lg border p-3 space-y-2 text-xs"
                      style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="font-semibold text-emerald-300">
                          {activeAnalyzedPly.deeperExplanation.verdict}
                        </span>
                        <span className="font-mono text-[11px]" style={{ color: "var(--muted)" }}>
                          {activeAnalyzedPly.deeperExplanation.winSwingText}
                        </span>
                      </div>
                      {activeAnalyzedPly.deeperExplanation.refutationText && (
                        <p className="text-rose-300">{activeAnalyzedPly.deeperExplanation.refutationText}</p>
                      )}
                      {activeAnalyzedPly.deeperExplanation.bestMoveText && (
                        <p className="text-emerald-300">{activeAnalyzedPly.deeperExplanation.bestMoveText}</p>
                      )}
                      {activeAnalyzedPly.deeperExplanation.tacticalMotifs.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {activeAnalyzedPly.deeperExplanation.tacticalMotifs.map((m, i) => (
                            <span key={i} className="px-2 py-0.5 rounded bg-white/5 border text-[11px]" style={{ borderColor: "var(--border)" }}>
                              {m}
                            </span>
                          ))}
                        </div>
                      )}
                      {activeAnalyzedPly.deeperExplanation.positionalNotes.map((n, i) => (
                        <p key={i} style={{ color: "var(--muted)" }}>
                          • {n}
                        </p>
                      ))}
                    </div>
                  )}
                </div>

                {/* Live Engine Multi-PV Toggle (auto-visible in sandbox or toggled) */}
                <div
                  className="rounded-xl border p-2.5 space-y-1.5"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <div className="flex items-center justify-between">
                    <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                      <input
                        type="checkbox"
                        checked={shouldRunLiveEngine}
                        onChange={(e) => setLiveEngineEnabled(e.target.checked)}
                      />
                      <span>Live Stockfish 19 Lines {sandboxMoves.length > 0 ? "(What-If)" : ""}</span>
                    </label>
                    {shouldRunLiveEngine && liveEval && (
                      <span className="text-[11px] font-mono" style={{ color: "var(--muted)" }}>
                        d={liveEval.depth}
                      </span>
                    )}
                  </div>
                  {shouldRunLiveEngine && (
                    <div className="space-y-1 text-xs font-mono">
                      {liveEval?.lines.length ? (
                        liveEval.lines.map((l) => (
                          <div key={l.multipv} className="flex items-center gap-2 truncate">
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 w-14 text-center shrink-0">
                              {formatEvalLabel(l.cpWhite, l.mateWhite)}
                            </span>
                            <span className="truncate">{l.pvSan.join(" ")}</span>
                          </div>
                        ))
                      ) : (
                        <div style={{ color: "var(--muted)" }}>Evaluating current board...</div>
                      )}
                    </div>
                  )}
                </div>

                {/* Quick Action Bar */}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setQuickSaveOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-white/5 cursor-pointer"
                    style={{ borderColor: "var(--border)" }}
                  >
                    <BookmarkPlus className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Save to Opening Prep</span>
                  </button>
                  <button
                    type="button"
                    onClick={handlePinToNotebook}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-white/5 cursor-pointer"
                    style={{ borderColor: "var(--border)" }}
                  >
                    <FileText className="w-3.5 h-3.5 text-sky-400" />
                    <span>Pin to Study Notes</span>
                  </button>
                </div>

                {/* Move List */}
                <div
                  className="rounded-xl border p-3 max-h-52 overflow-y-auto scroller"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-1 text-xs font-mono">
                    {selectedGame.movesSan.map((san, idx) => {
                      const plyNum = idx + 1;
                      const analyzed =
                        selectedGame.reviewMoves?.[idx] ??
                        selectedGame.studyMistakes?.find((p) => p.ply === plyNum);
                      const active = currentPly === plyNum;
                      const cls = analyzed?.classification;
                      const showTag =
                        cls &&
                        cls !== "good" &&
                        cls !== "excellent" &&
                        cls !== "best";
                      return (
                        <button
                          key={plyNum}
                          type="button"
                          onClick={() => jumpToPly(plyNum)}
                          className={`px-2 py-1 rounded text-left flex items-center justify-between gap-1 cursor-pointer ${
                            active
                              ? "bg-emerald-500/25 text-emerald-200 border border-emerald-500/40"
                              : "hover:bg-white/5"
                          }`}
                        >
                          <span>
                            {idx % 2 === 0 ? `${Math.floor(idx / 2) + 1}. ` : "... "}
                            {san}
                          </span>
                          {showTag && cls && (
                            <span
                              className={`px-1 rounded text-[10px] border ${CLASSIFICATION_META[cls].badgeClass}`}
                            >
                              {CLASSIFICATION_META[cls].symbol}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Filter & Game Library Table */}
          <div
            className="rounded-2xl border p-4 space-y-3"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 opacity-60" />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Filter opponent or opening..."
                    className="pl-8 pr-3 py-1.5 rounded-lg border text-xs w-48"
                    style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                  />
                </div>
                <select
                  value={colorFilter}
                  onChange={(e) => setColorFilter(e.target.value as "all" | PlayerColor)}
                  className="rounded-lg border px-2.5 py-1.5 text-xs"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <option value="all">All Colors</option>
                  <option value="white">White</option>
                  <option value="black">Black</option>
                </select>
                <select
                  value={tcFilter}
                  onChange={(e) => setTcFilter(e.target.value)}
                  className="rounded-lg border px-2.5 py-1.5 text-xs"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <option value="all">All Speeds</option>
                  <option value="rapid">Rapid</option>
                  <option value="blitz">Blitz</option>
                  <option value="bullet">Bullet</option>
                  <option value="daily">Daily</option>
                </select>
                <select
                  value={resultFilter}
                  onChange={(e) => setResultFilter(e.target.value)}
                  className="rounded-lg border px-2.5 py-1.5 text-xs"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <option value="all">All Results</option>
                  <option value="win">Wins</option>
                  <option value="loss">Losses</option>
                  <option value="draw">Draws</option>
                </select>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => startScan({ scope: "all", kind: "full" })}
                  disabled={Boolean(scanState) || analyzingGame}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${scanState ? "animate-spin" : ""}`} />
                  <span>
                    {scanState
                      ? `Scanning ${scanState.done + 1}/${scanState.total}`
                      : "Scan All Games"}
                  </span>
                </button>
                {!scanState && (
                  <button
                    type="button"
                    onClick={() => startScan({ scope: "3m", kind: "full" })}
                    disabled={analyzingGame}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer disabled:opacity-50"
                    style={{ borderColor: "var(--border)" }}
                  >
                    Last 3 Months
                  </button>
                )}
              </div>
            </div>

            {/* Smart Filter Pills */}
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: "all", label: "All Games" },
                  { id: "thrown", label: "Thrown Wins (+3/+5 → Lost)" },
                  { id: "quick-losses", label: "Quick Losses (≤20m)" },
                  { id: "unreviewed", label: "Unreviewed" },
                ] as const
              ).map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setSmartFilter(pill.id)}
                  className={`px-2.5 py-1 rounded-full text-xs font-medium border cursor-pointer ${
                    smartFilter === pill.id
                      ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                      : "hover:bg-white/5"
                  }`}
                  style={smartFilter !== pill.id ? { borderColor: "var(--border)" } : undefined}
                >
                  {pill.label}
                </button>
              ))}
            </div>

            <div className="table-wrapper max-h-[420px]">
              <table className="chess-table responsive-stack">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Opponent</th>
                    <th>Color</th>
                    <th>Opening</th>
                    <th>Speed</th>
                    <th>Result</th>
                    <th>Accuracy</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredGames.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="text-center py-8 text-xs" style={{ color: "var(--muted)" }}>
                        {smartFilter === "thrown"
                          ? "No analyzed Thrown Wins found yet. Click 'Scan All Games' or 'Last 3 Months' above to detect +3/+5 games you lost."
                          : "No games match the current filters."}
                      </td>
                    </tr>
                  ) : (
                    filteredGames.slice(0, 80).map((g) => {
                      const isSelected = selectedGame?.id === g.id;
                      const thrown = isThrownWin(g, 300);
                      return (
                        <tr
                          key={g.id}
                          onClick={() => {
                            setSelectedGame(g);
                            setOrientation(g.userColor);
                            resetInteractiveModes();
                            setCurrentPly(0);
                            window.scrollTo({ top: 0, behavior: "smooth" });
                          }}
                          className={`cursor-pointer ${isSelected ? "bg-emerald-500/10" : ""}`}
                        >
                          <th className="font-mono text-xs whitespace-nowrap">
                            {new Date(g.endTime * 1000).toLocaleDateString()}
                          </th>
                          <td data-label="Opponent" className="font-medium">
                            {g.opponentName} ({g.opponentRating})
                          </td>
                          <td data-label="Color" className="capitalize">
                            {g.userColor}
                          </td>
                          <td data-label="Opening" className="max-w-[260px] truncate" title={g.ecoName}>
                            {g.ecoName}
                          </td>
                          <td data-label="Speed" className="capitalize text-xs">
                            {g.timeClass}
                          </td>
                          <td data-label="Result">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`px-2 py-0.5 rounded text-xs font-semibold uppercase ${
                                  g.result === "win"
                                    ? "bg-emerald-500/20 text-emerald-300"
                                    : g.result === "draw"
                                      ? "bg-slate-500/20 text-slate-300"
                                      : "bg-rose-500/20 text-rose-300"
                                }`}
                              >
                                {g.result}
                              </span>
                              {thrown && (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/30">
                                  Thrown Win
                                </span>
                              )}
                            </div>
                          </td>
                          <td data-label="Accuracy" className="font-mono text-xs">
                            {g.analyzed && g.userAccuracy != null ? (
                              <span className="text-emerald-400 inline-flex items-center gap-1">
                                <CheckCircle2 className="w-3.5 h-3.5" /> {g.userAccuracy}%
                              </span>
                            ) : (
                              <span style={{ color: "var(--muted)" }}>Click to review</span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: PERSONAL OPENING TREE */}
      {tab === "tree" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div
            className="lg:col-span-5 rounded-2xl border p-4 space-y-3"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <InteractiveBoard
              fen={treeFen}
              orientation={treeColor === "black" ? "black" : "white"}
              interactive={true}
              onMove={(mv) => setTreeMoves((prev) => [...prev, mv.san])}
            />
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setTreeMoves((p) => p.slice(0, -1))}
                disabled={treeMoves.length === 0}
                className="px-3 py-1.5 rounded-lg border text-xs font-medium cursor-pointer disabled:opacity-40"
                style={{ borderColor: "var(--border)" }}
              >
                ← Back 1 Move
              </button>
              <button
                type="button"
                onClick={() => setTreeMoves([])}
                className="px-3 py-1.5 rounded-lg border text-xs font-medium cursor-pointer"
                style={{ borderColor: "var(--border)" }}
              >
                Reset Start
              </button>
            </div>
            <div className="text-xs font-mono p-2 rounded-lg border" style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}>
              {treeMoves.length ? treeMoves.join(" ") : "Start Position"}
            </div>
          </div>

          <div
            className="lg:col-span-7 rounded-2xl border p-5 space-y-4"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div>
                <h2 className="text-base font-bold">
                  Personal OpeningTree ({treeStats.totalReached} matching games)
                </h2>
                <p className="text-xs" style={{ color: "var(--muted)" }}>
                  Click any move row or play moves directly on the board to see your real W/D/L percentages.
                </p>
              </div>
              <select
                value={treeColor}
                onChange={(e) => setTreeColor(e.target.value as "all" | PlayerColor)}
                className="rounded-lg border px-2.5 py-1.5 text-xs"
                style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
              >
                <option value="all">Both Colors</option>
                <option value="white">As White</option>
                <option value="black">As Black</option>
              </select>
            </div>

            <div className="table-wrapper">
              <table className="chess-table">
                <thead>
                  <tr>
                    <th>Move</th>
                    <th>Games</th>
                    <th>Score</th>
                    <th>W / D / L</th>
                    <th>Avg Opp</th>
                  </tr>
                </thead>
                <tbody>
                  {treeStats.moves.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="text-center py-6 text-xs" style={{ color: "var(--muted)" }}>
                        No synced games reached this exact position yet.
                      </td>
                    </tr>
                  ) : (
                    treeStats.moves.map((m) => (
                      <tr
                        key={m.uci}
                        onClick={() => setTreeMoves((prev) => [...prev, m.san])}
                        className="cursor-pointer"
                      >
                        <th className="font-mono font-bold text-emerald-400">{m.san}</th>
                        <td className="font-mono">{m.games}</td>
                        <td>
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-xs w-9">{m.winRate}%</span>
                            <div className="w-28 h-2 rounded-full overflow-hidden flex bg-slate-800">
                              <div
                                className="bg-emerald-500"
                                style={{ width: `${(m.wins / m.games) * 100}%` }}
                              />
                              <div
                                className="bg-slate-400"
                                style={{ width: `${(m.draws / m.games) * 100}%` }}
                              />
                              <div
                                className="bg-rose-500"
                                style={{ width: `${(m.losses / m.games) * 100}%` }}
                              />
                            </div>
                          </div>
                        </td>
                        <td className="font-mono text-xs">
                          {m.wins}-{m.draws}-{m.losses}
                        </td>
                        <td className="font-mono text-xs">{m.avgOpponentRating || "—"}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: PATTERNS & LEAKS */}
      {tab === "patterns" && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-xl border p-4" style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}>
              <div className="text-xs" style={{ color: "var(--muted)" }}>Average Analyzed Accuracy</div>
              <div className="text-2xl font-bold font-mono mt-1">
                {diagnostics.avgAccuracy != null ? `${diagnostics.avgAccuracy}%` : "Run Scan"}
              </div>
              <div className="text-[11px] mt-1" style={{ color: "var(--muted)" }}>
                Across {diagnostics.analyzedGames} analyzed games
              </div>
            </div>
            <div className="rounded-xl border p-4" style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}>
              <div className="text-xs" style={{ color: "var(--muted)" }}>Opening Blunders</div>
              <div className="text-2xl font-bold font-mono mt-1 text-amber-400">
                {diagnostics.blundersByPhase.opening}
              </div>
              <div className="text-[11px] mt-1" style={{ color: "var(--muted)" }}>Plies 1–18</div>
            </div>
            <div className="rounded-xl border p-4" style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}>
              <div className="text-xs" style={{ color: "var(--muted)" }}>Middlegame Blunders</div>
              <div className="text-2xl font-bold font-mono mt-1 text-orange-400">
                {diagnostics.blundersByPhase.middlegame}
              </div>
              <div className="text-[11px] mt-1" style={{ color: "var(--muted)" }}>Tactical battles</div>
            </div>
            <div className="rounded-xl border p-4" style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}>
              <div className="text-xs" style={{ color: "var(--muted)" }}>Endgame Blunders</div>
              <div className="text-2xl font-bold font-mono mt-1 text-rose-400">
                {diagnostics.blundersByPhase.endgame}
              </div>
              <div className="text-[11px] mt-1" style={{ color: "var(--muted)" }}>Conversions &amp; saves</div>
            </div>
          </div>

          <div
            className="rounded-2xl border p-5 space-y-3"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <h2 className="text-base font-bold flex items-center gap-2">
              <Activity className="w-4 h-4 text-emerald-400" /> All Opening Performances &amp; Leaks
            </h2>
            <div className="table-wrapper max-h-[420px]">
              <table className="chess-table responsive-stack">
                <thead>
                  <tr>
                    <th>Opening</th>
                    <th>Color</th>
                    <th>Games</th>
                    <th>W-D-L</th>
                    <th>Win Score</th>
                    <th>Leak Priority</th>
                  </tr>
                </thead>
                <tbody>
                  {leaks.slice(0, 25).map((l) => (
                    <tr key={`${l.userColor}:${l.ecoName}`}>
                      <th className="font-medium">{l.ecoName}</th>
                      <td data-label="Color" className="capitalize">{l.userColor}</td>
                      <td data-label="Games" className="font-mono">{l.games}</td>
                      <td data-label="W-D-L" className="font-mono text-xs">{l.wins}-{l.draws}-{l.losses}</td>
                      <td data-label="Score" className="font-mono">{l.winRate}%</td>
                      <td data-label="Priority" className="font-mono text-amber-400">{l.leakScore}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: PASTE PGN */}
      {tab === "paste" && (
        <form
          onSubmit={handleLoadPastedPgn}
          className="rounded-2xl border p-5 space-y-4 max-w-3xl"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <div>
            <h2 className="text-base font-bold flex items-center gap-2">
              <Upload className="w-4 h-4 text-emerald-400" /> Paste Any PGN for Free Unlimited Review
            </h2>
            <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
              Works with Chess.com, Lichess, OTB tournament PGNs, or study lines.
            </p>
          </div>
          <div>
            <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>
              Your Color
            </label>
            <select
              value={pasteColor}
              onChange={(e) => setPasteColor(e.target.value as PlayerColor)}
              className="rounded-lg border px-3 py-2 text-sm"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
            >
              <option value="white">White</option>
              <option value="black">Black</option>
            </select>
          </div>
          <textarea
            rows={8}
            required
            value={pastedPgn}
            onChange={(e) => setPastedPgn(e.target.value)}
            placeholder="Paste PGN here... e.g. 1. e4 e5 2. Nc3 Nf6 3. f4 d5 4. fxe5 Nxe4..."
            className="w-full rounded-xl border p-3 text-xs font-mono"
            style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
          />
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold cursor-pointer"
          >
            <Play className="w-4 h-4" /> Load into Review Studio
          </button>
        </form>
      )}

      <QuickSavePrepModal
        open={quickSaveOpen}
        onClose={() => setQuickSaveOpen(false)}
        movesSan={boardSnapshot.plies.length > 0 ? boardSnapshot.plies : selectedGame?.movesSan.slice(0, 12) || []}
        defaultColor={selectedGame?.userColor || "white"}
        defaultNote={activeAnalyzedPly?.shortSummary || activeAnalyzedPly?.coachExplanation || ""}
        onSaved={(msg) => {
          setToast(msg);
          loadData();
        }}
      />
    </div>
  );
}

export default function GamesPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm">Loading Games &amp; Review Studio...</div>}>
      <GamesContent />
    </Suspense>
  );
}
