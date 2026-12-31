"use client";

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { CheckCircle2, Cpu, ExternalLink, Eye, Lightbulb, RotateCcw, X } from "lucide-react";
import type {
  BoardArrow,
  BoardCircle,
  PersonalBlunderPuzzle,
  RepertoireNode,
  StoredGame,
} from "@/types/chess";
import { db, ensureSeeded } from "@/lib/storage/db";
import { analyzeGameWithStockfish } from "@/lib/chess/stockfish";
import {
  analyzeBehavioralHabits,
  mineTacticalMotifs,
  type PersonalMistakeInstance,
} from "@/lib/chess/patternMiner";
import { InteractiveBoard } from "@/components/chess/InteractiveBoard";
import { useChessAi } from "@/components/ai/ChessAiProvider";

function MistakePatternsContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { setContextState } = useChessAi();

  const paramView = searchParams.get("view");
  const paramMotif = searchParams.get("motif") || "all";

  const [view, setView] = useState<"motifs" | "habits">(
    paramView === "habits" ? "habits" : "motifs"
  );
  const [selectedMotif, setSelectedMotif] = useState<string>(paramMotif);

  const [username, setUsername] = useState("ssaabbbbii");
  const [games, setGames] = useState<StoredGame[]>([]);
  const [blunders, setBlunders] = useState<PersonalBlunderPuzzle[]>([]);
  const [nodesMap, setNodesMap] = useState<Map<string, RepertoireNode>>(new Map());

  // Drill state
  const [activeId, setActiveId] = useState<string>("");
  const [solved, setSolved] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [showAnswer, setShowAnswer] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  // Batch Scan
  const [scanProgress, setScanProgress] = useState<{ done: number; total: number } | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);

  const loadData = useCallback(async (explicitUser?: string) => {
    await ensureSeeded();
    const s = await db.settings.get("singleton");
    const u = (explicitUser || s?.chessComUsername || "ssaabbbbii").toLowerCase();
    setUsername(u);

    const [userGames, storedBlunders, nodes] = await Promise.all([
      db.games.where("username").equals(u).reverse().sortBy("endTime"),
      db.personalBlunders.toArray(),
      db.nodes.toArray(),
    ]);

    setGames(userGames);
    setBlunders(storedBlunders);
    setNodesMap(new Map(nodes.map((n) => [n.normFen, n])));
  }, []);

  useEffect(() => {
    loadData();
    const onGamesUpdated = () => loadData();
    const onUserChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ username?: string }>).detail;
      loadData(detail?.username);
    };
    window.addEventListener("chess-os-games-updated", onGamesUpdated);
    window.addEventListener("chess-os-user-changed", onUserChanged);
    return () => {
      scanAbortRef.current?.abort();
      window.removeEventListener("chess-os-games-updated", onGamesUpdated);
      window.removeEventListener("chess-os-user-changed", onUserChanged);
    };
  }, [loadData]);

  useEffect(() => {
    if (paramView === "habits") setView("habits");
    else if (paramView === "motifs") setView("motifs");
  }, [paramView]);

  useEffect(() => {
    if (paramMotif && paramMotif !== "all") setSelectedMotif(paramMotif);
  }, [paramMotif]);

  useEffect(() => {
    setContextState({
      pageName: "Mistake Patterns",
      username,
      activeGame: null,
      activeAnalyzedPly: undefined,
    });
  }, [username, setContextState]);

  const motifData = useMemo(() => mineTacticalMotifs(games, blunders), [games, blunders]);
  const habits = useMemo(() => analyzeBehavioralHabits(games), [games]);
  const unanalyzedCount = useMemo(() => games.filter((g) => !g.analyzed).length, [games]);

  const filteredInstances = useMemo(() => {
    if (selectedMotif === "all") return motifData.instances;
    return motifData.instances.filter((i) => i.motif === selectedMotif);
  }, [motifData.instances, selectedMotif]);

  useEffect(() => {
    if (filteredInstances.length === 0) {
      setActiveId("");
      return;
    }
    if (!filteredInstances.some((i) => i.id === activeId)) {
      setActiveId(filteredInstances[0].id);
      setSolved(false);
      setShowHint(false);
      setShowAnswer(false);
      setFeedback(null);
    }
  }, [filteredInstances, activeId]);

  const activeInstance: PersonalMistakeInstance | null = useMemo(
    () => filteredInstances.find((i) => i.id === activeId) || null,
    [filteredInstances, activeId]
  );

  const boardArrows = useMemo<BoardArrow[]>(() => {
    if (!activeInstance || !showAnswer) return [];
    const arr: BoardArrow[] = [];
    if (activeInstance.playedMoveUci.length >= 4) {
      arr.push({
        orig: activeInstance.playedMoveUci.slice(0, 2),
        dest: activeInstance.playedMoveUci.slice(2, 4),
        brush: "red",
      });
    }
    if (activeInstance.bestMoveUci.length >= 4) {
      arr.push({
        orig: activeInstance.bestMoveUci.slice(0, 2),
        dest: activeInstance.bestMoveUci.slice(2, 4),
        brush: "green",
      });
    }
    return arr;
  }, [activeInstance, showAnswer]);

  const boardCircles = useMemo<BoardCircle[]>(() => {
    if (!activeInstance || !showHint || showAnswer) return [];
    if (activeInstance.bestMoveUci.length >= 2) {
      return [{ orig: activeInstance.bestMoveUci.slice(0, 2), brush: "yellow" }];
    }
    return [];
  }, [activeInstance, showHint, showAnswer]);

  const switchView = (next: "motifs" | "habits") => {
    setView(next);
    const params = new URLSearchParams(searchParams.toString());
    params.set("view", next);
    router.replace(`/mistakes?${params.toString()}`, { scroll: false });
  };

  const selectInstance = (inst: PersonalMistakeInstance) => {
    setActiveId(inst.id);
    setSolved(false);
    setShowHint(false);
    setShowAnswer(false);
    setFeedback(null);
  };

  const persistAttempt = async (inst: PersonalMistakeInstance, didSolve: boolean) => {
    const existing = await db.personalBlunders.get(inst.id);
    if (existing) {
      existing.solvedCount += didSolve ? 1 : 0;
      existing.failedCount += didSolve ? 0 : 1;
      existing.lastAttemptAt = Date.now();
      await db.personalBlunders.put(existing);
    } else {
      await db.personalBlunders.put({
        id: inst.id,
        gameId: inst.gameId,
        gameUrl: inst.gameUrl,
        playedAt: inst.playedAt,
        userColor: inst.userColor,
        fen: inst.fenBefore,
        bestMoveUci: inst.bestMoveUci,
        bestMoveSan: inst.bestMoveSan,
        playedMoveSan: inst.playedMoveSan,
        pvSan: inst.pvSan,
        cpLoss: inst.cpLoss,
        motif: inst.motif,
        openingName: inst.openingName,
        coachExplanation: inst.coachExplanation,
        solvedCount: didSolve ? 1 : 0,
        failedCount: didSolve ? 0 : 1,
        lastAttemptAt: Date.now(),
      });
    }
    setBlunders((prev) => {
      const idx = prev.findIndex((b) => b.id === inst.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = {
          ...next[idx],
          solvedCount: next[idx].solvedCount + (didSolve ? 1 : 0),
          failedCount: next[idx].failedCount + (didSolve ? 0 : 1),
        };
        return next;
      }
      return [
        ...prev,
        {
          id: inst.id,
          gameId: inst.gameId,
          gameUrl: inst.gameUrl,
          playedAt: inst.playedAt,
          userColor: inst.userColor,
          fen: inst.fenBefore,
          bestMoveUci: inst.bestMoveUci,
          bestMoveSan: inst.bestMoveSan,
          playedMoveSan: inst.playedMoveSan,
          pvSan: inst.pvSan,
          cpLoss: inst.cpLoss,
          motif: inst.motif,
          openingName: inst.openingName,
          coachExplanation: inst.coachExplanation,
          solvedCount: didSolve ? 1 : 0,
          failedCount: didSolve ? 0 : 1,
          lastAttemptAt: Date.now(),
        },
      ];
    });
  };

  const handleBoardMove = async (mv: { from: string; to: string; promotion?: string; san: string }) => {
    if (!activeInstance || solved) return;
    const playedUci = `${mv.from}${mv.to}${mv.promotion || ""}`;
    const isCorrect =
      playedUci === activeInstance.bestMoveUci || mv.san === activeInstance.bestMoveSan;

    if (isCorrect) {
      setSolved(true);
      setShowAnswer(true);
      setFeedback({
        ok: true,
        msg: `Nice find! ${activeInstance.bestMoveSan} is the best move. ${activeInstance.coachExplanation}`,
      });
      await persistAttempt(activeInstance, true);
    } else {
      setFeedback({
        ok: false,
        msg: `${mv.san} isn't the strongest move here. Try again, or use Hint / Show Answer.`,
      });
      await persistAttempt(activeInstance, false);
    }
  };

  const handleScanBatch = async () => {
    if (scanProgress) return;
    const targets = games.filter((g) => !g.analyzed).slice(0, 20);
    if (targets.length === 0) return;

    const ctrl = new AbortController();
    scanAbortRef.current = ctrl;
    setScanProgress({ done: 0, total: targets.length });

    for (let i = 0; i < targets.length; i++) {
      if (ctrl.signal.aborted) break;
      const g = targets[i];
      setScanProgress({ done: i, total: targets.length });
      try {
        const res = await analyzeGameWithStockfish(g, nodesMap, {
          depth: 10,
          multiPv: 1,
          signal: ctrl.signal,
        });
        await db.games.put({
          ...g,
          analyzed: true,
          reviewDepth: res.reviewDepth,
          whiteAccuracy: res.whiteAccuracy,
          blackAccuracy: res.blackAccuracy,
          userAccuracy: res.userAccuracy,
          estimatedWhiteElo: res.estimatedWhiteElo,
          estimatedBlackElo: res.estimatedBlackElo,
          maxUserEvalCp: res.maxUserEvalCp,
          minUserEvalCp: res.minUserEvalCp,
          counts: res.counts,
          reviewMoves: res.plies,
        });
        if (res.extractedBlunders.length > 0) {
          await db.personalBlunders.bulkPut(res.extractedBlunders);
        }
      } catch {
        if (ctrl.signal.aborted) break;
      }
    }

    setScanProgress(null);
    scanAbortRef.current = null;
    await loadData(username);
  };

  const totalPhaseMistakes =
    habits.phaseMistakes.opening +
    habits.phaseMistakes.middlegame +
    habits.phaseMistakes.endgame;

  const totalLosses = Math.max(
    1,
    habits.colorSplit.white.losses + habits.colorSplit.black.losses
  );

  return (
    <div className="space-y-6">
      {/* Calm Header */}
      <header className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Mistake Patterns</h1>
          <p className="text-xs" style={{ color: "var(--muted)" }}>
            Primary: recurring tactical motifs · Secondary: behavioral habits
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex rounded-lg border p-0.5 text-xs"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <button
              type="button"
              onClick={() => switchView("motifs")}
              className={`px-3 py-1 rounded-md font-medium cursor-pointer transition-colors ${
                view === "motifs" ? "bg-white/[0.09] text-[var(--text)]" : "opacity-65 hover:opacity-100"
              }`}
            >
              Tactical Motifs
            </button>
            <button
              type="button"
              onClick={() => switchView("habits")}
              className={`px-3 py-1 rounded-md font-medium cursor-pointer transition-colors ${
                view === "habits" ? "bg-white/[0.09] text-[var(--text)]" : "opacity-65 hover:opacity-100"
              }`}
            >
              Behavioral Habits
            </button>
          </div>

          {scanProgress ? (
            <div
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs tabular-nums"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            >
              <Cpu className="w-3.5 h-3.5 text-emerald-400 animate-spin" />
              <span>
                Scanning {scanProgress.done + 1}/{scanProgress.total}
              </span>
              <button
                type="button"
                onClick={() => scanAbortRef.current?.abort()}
                className="opacity-70 hover:opacity-100 cursor-pointer"
                aria-label="Cancel scan"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            unanalyzedCount > 0 && (
              <button
                type="button"
                onClick={handleScanBatch}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
              >
                <Cpu className="w-3.5 h-3.5" />
                <span>Scan {Math.min(20, unanalyzedCount)} Games</span>
              </button>
            )
          )}
        </div>
      </header>

      {scanProgress && (
        <div className="h-1 rounded-full overflow-hidden" style={{ backgroundColor: "var(--surface)" }}>
          <div
            className="h-full bg-emerald-500 transition-all duration-200"
            style={{
              width: `${Math.max(5, Math.round((scanProgress.done / Math.max(1, scanProgress.total)) * 100))}%`,
            }}
          />
        </div>
      )}

      {/* TAB 1: TACTICAL MOTIFS (PRIMARY) */}
      {view === "motifs" && (
        <>
          {motifData.totalMistakes === 0 ? (
            <section
              className="rounded-xl border p-10 text-center space-y-3"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            >
              <h2 className="text-base font-semibold">No scanned mistakes yet</h2>
              <p className="text-xs max-w-md mx-auto" style={{ color: "var(--muted)" }}>
                Run a fast Stockfish scan on your synced games to classify recurring blunders into Hanging Pieces, Forks, Pins, Back-Rank threats, and more.
              </p>
              {unanalyzedCount > 0 && (
                <button
                  type="button"
                  disabled={Boolean(scanProgress)}
                  onClick={handleScanBatch}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                >
                  <Cpu className="w-3.5 h-3.5" />
                  <span>Scan {Math.min(20, unanalyzedCount)} Games</span>
                </button>
              )}
            </section>
          ) : (
            <div className="space-y-5">
              {/* Motif Selector Strip */}
              <section className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedMotif("all")}
                  className={`px-3 py-1.5 rounded-lg border text-xs transition-colors cursor-pointer ${
                    selectedMotif === "all"
                      ? "border-emerald-500/50 bg-emerald-500/12 text-[var(--text)]"
                      : "hover:bg-white/[0.04]"
                  }`}
                  style={
                    selectedMotif !== "all"
                      ? { backgroundColor: "var(--surface)", borderColor: "var(--border)", color: "var(--muted)" }
                      : undefined
                  }
                >
                  All Motifs · <span className="tabular-nums">{motifData.totalMistakes}</span>
                </button>

                {motifData.buckets.map((b) => {
                  const active = selectedMotif === b.motif;
                  return (
                    <button
                      key={b.motif}
                      type="button"
                      onClick={() => setSelectedMotif(b.motif)}
                      className={`px-3 py-1.5 rounded-lg border text-xs transition-colors cursor-pointer inline-flex items-center gap-2 ${
                        active
                          ? "border-emerald-500/50 bg-emerald-500/12 text-[var(--text)]"
                          : "hover:bg-white/[0.04]"
                      }`}
                      style={
                        !active
                          ? { backgroundColor: "var(--surface)", borderColor: "var(--border)", color: "var(--muted)" }
                          : undefined
                      }
                    >
                      <span className="font-medium">{b.motif}</span>
                      <span className="tabular-nums opacity-75">
                        {b.count} ({b.sharePct}%) · -{(b.avgCpLoss / 100).toFixed(1)}
                      </span>
                    </button>
                  );
                })}
              </section>

              {/* 2-Col Personal Blunder Drill Workspace */}
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
                {/* Left: Mistake List */}
                <div
                  className="xl:col-span-5 rounded-xl border overflow-hidden"
                  style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                >
                  <div
                    className="px-4 py-3 border-b text-xs font-medium flex items-center justify-between"
                    style={{ borderColor: "var(--border)", backgroundColor: "var(--surface-2)" }}
                  >
                    <span>
                      {selectedMotif === "all" ? "All Recurring Mistakes" : selectedMotif}
                    </span>
                    <span className="tabular-nums" style={{ color: "var(--muted)" }}>
                      {filteredInstances.length}
                    </span>
                  </div>

                  <div className="divide-y max-h-[560px] overflow-y-auto scroller" style={{ borderColor: "var(--border)" }}>
                    {filteredInstances.map((inst) => {
                      const active = activeInstance?.id === inst.id;
                      return (
                        <button
                          key={inst.id}
                          type="button"
                          onClick={() => selectInstance(inst)}
                          className={`w-full text-left px-4 py-3 text-xs transition-colors cursor-pointer flex items-center justify-between gap-3 ${
                            active ? "bg-emerald-500/[0.08]" : "hover:bg-white/[0.03]"
                          }`}
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex items-center gap-1.5 font-medium">
                              <span
                                className={`w-2 h-2 rounded-full shrink-0 border ${
                                  inst.userColor === "white"
                                    ? "bg-stone-100 border-stone-400"
                                    : "bg-stone-900 border-stone-500"
                                }`}
                              />
                              <span className="truncate">{inst.openingName}</span>
                              {inst.solvedCount > 0 && (
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                              )}
                            </div>
                            <div className="text-[11px] tabular-nums" style={{ color: "var(--muted)" }}>
                              Move {inst.moveNumber} · Played{" "}
                              <span className="font-mono text-rose-400">{inst.playedMoveSan}</span> ·{" "}
                              {inst.motif}
                            </div>
                          </div>
                          <span className="font-mono font-semibold text-rose-400 tabular-nums shrink-0">
                            -{(inst.cpLoss / 100).toFixed(1)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Right: Interactive Drill Board */}
                <div
                  className="xl:col-span-7 rounded-xl border p-5 space-y-4"
                  style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                >
                  {activeInstance ? (
                    <>
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-emerald-400">
                            {activeInstance.motif}
                          </span>
                          <span className="text-xs tabular-nums" style={{ color: "var(--muted)" }}>
                            {activeInstance.openingName} · Move {activeInstance.moveNumber}
                          </span>
                        </div>
                        <p className="text-sm font-medium">
                          In this game you played{" "}
                          <span className="font-mono text-rose-400">
                            {activeInstance.playedMoveSan}
                          </span>{" "}
                          (-{(activeInstance.cpLoss / 100).toFixed(1)}). Find the better move.
                        </p>
                      </div>

                      <div className="max-w-[440px]">
                        <InteractiveBoard
                          key={activeInstance.id + (solved ? "-s" : "")}
                          fen={activeInstance.fenBefore}
                          orientation={activeInstance.userColor}
                          interactive={!solved}
                          arrows={boardArrows}
                          circles={boardCircles}
                          onMove={handleBoardMove}
                        />
                      </div>

                      {feedback && (
                        <div
                          className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                            feedback.ok
                              ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                              : "border-rose-500/35 bg-rose-500/10 text-rose-200"
                          }`}
                        >
                          {feedback.msg}
                        </div>
                      )}

                      {showAnswer && !feedback?.ok && (
                        <div
                          className="rounded-lg border px-3.5 py-2.5 text-xs space-y-1"
                          style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                        >
                          <div>
                            Best move:{" "}
                            <span className="font-mono font-semibold text-emerald-400">
                              {activeInstance.bestMoveSan}
                            </span>{" "}
                            (green) vs played{" "}
                            <span className="font-mono text-rose-400">
                              {activeInstance.playedMoveSan}
                            </span>{" "}
                            (red)
                          </div>
                          <p style={{ color: "var(--muted)" }}>{activeInstance.coachExplanation}</p>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setShowHint(true)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs hover:bg-white/[0.04] cursor-pointer"
                            style={{ borderColor: "var(--border)" }}
                          >
                            <Lightbulb className="w-3.5 h-3.5 text-amber-300" /> Show Hint
                          </button>
                          <button
                            type="button"
                            onClick={() => setShowAnswer(true)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs hover:bg-white/[0.04] cursor-pointer"
                            style={{ borderColor: "var(--border)" }}
                          >
                            <Eye className="w-3.5 h-3.5 opacity-75" /> Show Answer
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setSolved(false);
                              setShowHint(false);
                              setShowAnswer(false);
                              setFeedback(null);
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs hover:bg-white/[0.04] cursor-pointer"
                            style={{ borderColor: "var(--border)" }}
                          >
                            <RotateCcw className="w-3.5 h-3.5 opacity-75" /> Reset
                          </button>
                        </div>

                        <div className="flex items-center gap-3 text-xs" style={{ color: "var(--muted)" }}>
                          <Link
                            href={`/games?game=${encodeURIComponent(activeInstance.gameId)}&ply=${activeInstance.ply}`}
                            className="hover:underline"
                          >
                            Review in Games
                          </Link>
                          {activeInstance.gameUrl && (
                            <a
                              href={activeInstance.gameUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 hover:underline"
                            >
                              Open on Chess.com <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                      </div>
                    </>
                  ) : (
                    <div className="py-12 text-center text-xs" style={{ color: "var(--muted)" }}>
                      Select a mistake from the list to practice it.
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* TAB 2: BEHAVIORAL HABITS (SECONDARY) */}
      {view === "habits" && (
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* 1. Thrown Wins */}
          <div
            className="rounded-xl border p-6 space-y-4"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold">Thrown Wins (+3.0 / +5.0 → Lost)</h2>
                <p className="text-xs mt-0.5 tabular-nums" style={{ color: "var(--muted)" }}>
                  {habits.thrownWins.length} games (
                  {Math.round((habits.thrownWins.length / totalLosses) * 100)}% of losses)
                </p>
              </div>
              <Link
                href="/games?filter=thrown"
                className="text-xs text-emerald-400 hover:underline shrink-0"
              >
                View all →
              </Link>
            </div>

            {habits.thrownWins.length === 0 ? (
              <p className="text-xs py-3" style={{ color: "var(--muted)" }}>
                No thrown winning positions detected among scanned games yet.
              </p>
            ) : (
              <div className="divide-y" style={{ borderColor: "var(--border)" }}>
                {habits.thrownWins.slice(0, 5).map(({ game, maxUserEvalCp }) => (
                  <Link
                    key={game.id}
                    href={`/games?game=${encodeURIComponent(game.id)}`}
                    className="py-2.5 first:pt-0 last:pb-0 flex items-center justify-between gap-3 text-xs hover:text-emerald-400 transition-colors"
                    style={{ borderColor: "var(--border)" }}
                  >
                    <span className="truncate">
                      vs {game.opponentName} · {game.ecoName}
                    </span>
                    <span className="font-mono text-rose-400 tabular-nums shrink-0">
                      +{(maxUserEvalCp / 100).toFixed(1)} → Lost
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>

          {/* 2. Time-Trouble Losses */}
          <div
            className="rounded-xl border p-6 space-y-4"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <div>
              <h2 className="text-sm font-semibold">Time-Trouble Losses (&lt; 20s left)</h2>
              <p className="text-xs mt-0.5 tabular-nums" style={{ color: "var(--muted)" }}>
                {habits.timeTroubleGames.length} losses (
                {Math.round((habits.timeTroubleGames.length / totalLosses) * 100)}% of losses)
              </p>
            </div>

            <div className="space-y-3">
              {Object.entries(habits.timeTroubleByClass).length === 0 ? (
                <p className="text-xs" style={{ color: "var(--muted)" }}>
                  No clock data recorded yet.
                </p>
              ) : (
                Object.entries(habits.timeTroubleByClass).map(([tc, stat]) => {
                  const pct = stat.losses ? Math.round((stat.timeTrouble / stat.losses) * 100) : 0;
                  return (
                    <div key={tc} className="space-y-1.5 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="capitalize font-medium">{tc}</span>
                        <span className="tabular-nums" style={{ color: "var(--muted)" }}>
                          {stat.timeTrouble} / {stat.losses} losses ({pct}%)
                        </span>
                      </div>
                      <div
                        className="h-1.5 rounded-full overflow-hidden"
                        style={{ backgroundColor: "var(--surface-2)" }}
                      >
                        <div className="h-full bg-amber-400/80 rounded-full" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* 3. Phase & Color Profile */}
          <div
            className="rounded-xl border p-6 space-y-4"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <h2 className="text-sm font-semibold">Phase &amp; Color Profile</h2>

            <div className="space-y-3 text-xs">
              {(
                [
                  { label: "Opening (Moves 1–10)", count: habits.phaseMistakes.opening },
                  { label: "Middlegame", count: habits.phaseMistakes.middlegame },
                  { label: "Endgame", count: habits.phaseMistakes.endgame },
                ] as const
              ).map((p) => {
                const pct = totalPhaseMistakes ? Math.round((p.count / totalPhaseMistakes) * 100) : 0;
                return (
                  <div key={p.label} className="space-y-1">
                    <div className="flex justify-between">
                      <span>{p.label}</span>
                      <span className="tabular-nums" style={{ color: "var(--muted)" }}>
                        {p.count} ({pct}%)
                      </span>
                    </div>
                    <div
                      className="h-1.5 rounded-full overflow-hidden"
                      style={{ backgroundColor: "var(--surface-2)" }}
                    >
                      <div className="h-full bg-emerald-500/80 rounded-full" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>

            <div
              className="pt-3 border-t grid grid-cols-2 gap-4 text-xs tabular-nums"
              style={{ borderColor: "var(--border)" }}
            >
              <div>
                <div style={{ color: "var(--muted)" }}>White Win Score</div>
                <div className="text-lg font-semibold mt-0.5">
                  {habits.colorSplit.white.winRate}%
                </div>
                <div style={{ color: "var(--muted)" }}>{habits.colorSplit.white.games} games</div>
              </div>
              <div>
                <div style={{ color: "var(--muted)" }}>Black Win Score</div>
                <div className="text-lg font-semibold mt-0.5">
                  {habits.colorSplit.black.winRate}%
                </div>
                <div style={{ color: "var(--muted)" }}>{habits.colorSplit.black.games} games</div>
              </div>
            </div>
          </div>

          {/* 4. Quick Losses & Tilt Streaks */}
          <div
            className="rounded-xl border p-6 space-y-4"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <h2 className="text-sm font-semibold">Quick Losses (≤ 20 moves) &amp; Tilt Streaks</h2>

            <div className="grid grid-cols-2 gap-4 text-xs tabular-nums">
              <div
                className="rounded-lg border p-3.5"
                style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
              >
                <div style={{ color: "var(--muted)" }}>Quick Losses (≤ 20m)</div>
                <div className="text-xl font-semibold mt-1">{habits.quickLossGames.length}</div>
                <Link
                  href="/games?filter=quick-losses"
                  className="text-[11px] text-emerald-400 hover:underline mt-1 inline-block"
                >
                  Inspect →
                </Link>
              </div>
              <div
                className="rounded-lg border p-3.5"
                style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
              >
                <div style={{ color: "var(--muted)" }}>Back-to-Back Tilt Losses</div>
                <div className="text-xl font-semibold mt-1">{habits.tiltLossCount}</div>
                <div className="text-[11px] mt-1" style={{ color: "var(--muted)" }}>
                  Within 6 min of a prior loss
                </div>
              </div>
            </div>

            {habits.tiltGames.length > 0 && (
              <div className="divide-y" style={{ borderColor: "var(--border)" }}>
                {habits.tiltGames.slice(0, 3).map((g) => (
                  <Link
                    key={g.id}
                    href={`/games?game=${encodeURIComponent(g.id)}`}
                    className="py-2 flex items-center justify-between text-xs hover:text-emerald-400"
                    style={{ borderColor: "var(--border)" }}
                  >
                    <span className="truncate">
                      vs {g.opponentName} · {g.ecoName}
                    </span>
                    <span className="tabular-nums shrink-0" style={{ color: "var(--muted)" }}>
                      {g.timeClass}
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

export default function MistakesPage() {
  return (
    <Suspense
      fallback={
        <div className="py-12 text-center text-xs" style={{ color: "var(--muted)" }}>
          Loading Mistake Patterns...
        </div>
      }
    >
      <MistakePatternsContent />
    </Suspense>
  );
}
