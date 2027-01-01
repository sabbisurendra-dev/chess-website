"use client";

import React, { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowRight,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Eye,
  Lightbulb,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import type {
  BoardArrow,
  BoardCircle,
  PersonalBlunderPuzzle,
  StoredGame,
} from "@/types/chess";
import { db, ensureSeeded } from "@/lib/storage/db";
import {
  analyzeBehavioralHabits,
  mineTacticalMotifs,
  type PersonalMistakeInstance,
} from "@/lib/chess/patternMiner";
import { formatEvalDropLabel, formatPeakEvalLabel } from "@/lib/chess/classifier";
import { InteractiveBoard } from "@/components/chess/InteractiveBoard";
import { useChessAi } from "@/components/ai/ChessAiProvider";
import { useSyncAndScan } from "@/components/providers/SyncAndScanProvider";
import { pickGames } from "@/lib/storage/pickGames";

type MistakeView = "practice" | "motifs" | "habits";
type PracticeFocus = "unsolved" | "opening" | "severe" | "all";

interface DailyProgress {
  solvedIds: string[];
  attempts: number;
  correct: number;
}

const DAILY_GOAL = 15;

function getTodayStorageKey(): string {
  const d = new Date();
  return `chess-analyzer-daily-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
    2,
    "0"
  )}-${String(d.getDate()).padStart(2, "0")}`;
}

function loadTodayProgress(): DailyProgress {
  if (typeof window === "undefined") return { solvedIds: [], attempts: 0, correct: 0 };
  try {
    const raw = localStorage.getItem(getTodayStorageKey());
    if (!raw) return { solvedIds: [], attempts: 0, correct: 0 };
    const parsed = JSON.parse(raw);
    return {
      solvedIds: Array.isArray(parsed.solvedIds) ? parsed.solvedIds : [],
      attempts: Number(parsed.attempts || 0),
      correct: Number(parsed.correct || 0),
    };
  } catch {
    return { solvedIds: [], attempts: 0, correct: 0 };
  }
}

function saveTodayProgress(p: DailyProgress) {
  try {
    localStorage.setItem(getTodayStorageKey(), JSON.stringify(p));
  } catch {
    // ignore quota issues
  }
}

function MistakePatternsContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { setContextState, askAi } = useChessAi();
  const { username: activeUser, memoryGames, scanState, dataVersion, startScan } = useSyncAndScan();

  const paramView = searchParams.get("view");
  const paramMotif = searchParams.get("motif") || "all";

  const [view, setView] = useState<MistakeView>(
    paramView === "motifs" || paramView === "habits"
      ? paramView
      : paramMotif && paramMotif !== "all"
        ? "practice"
        : "practice"
  );
  const [focus, setFocus] = useState<PracticeFocus>("unsolved");
  const [selectedMotif, setSelectedMotif] = useState<string>(paramMotif);

  const [username, setUsername] = useState("ssaabbbbii");
  const [games, setGames] = useState<StoredGame[]>([]);
  const [blunders, setBlunders] = useState<PersonalBlunderPuzzle[]>([]);

  // Daily workout state
  const [daily, setDaily] = useState<DailyProgress>({ solvedIds: [], attempts: 0, correct: 0 });
  const [activeId, setActiveId] = useState<string>("");
  const [solved, setSolved] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [showAnswer, setShowAnswer] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  useEffect(() => {
    setDaily(loadTodayProgress());
  }, []);

  const loadData = useCallback(
    async (explicitUser?: string) => {
      await ensureSeeded().catch(() => {});
      const s = await db.settings.get("singleton").catch(() => undefined);
      const u = (explicitUser || s?.chessComUsername || "ssaabbbbii").toLowerCase();
      setUsername(u);

      const [dbGames, storedBlunders] = await Promise.all([
        db.games.where("username").equals(u).reverse().sortBy("endTime").catch(() => [] as StoredGame[]),
        db.personalBlunders.toArray().catch(() => [] as PersonalBlunderPuzzle[]),
      ]);

      setGames(
        pickGames(dbGames, memoryGames, u)
      );
      setBlunders(storedBlunders);
    },
    [memoryGames]
  );

  useEffect(() => {
    loadData(activeUser);
    const onGamesUpdated = () => loadData(activeUser);
    const onUserChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ username?: string }>).detail;
      loadData(detail?.username);
    };
    window.addEventListener("chess-os-games-updated", onGamesUpdated);
    window.addEventListener("chess-os-user-changed", onUserChanged);
    return () => {
      window.removeEventListener("chess-os-games-updated", onGamesUpdated);
      window.removeEventListener("chess-os-user-changed", onUserChanged);
    };
  }, [loadData, activeUser, dataVersion]);

  useEffect(() => {
    if (paramView === "practice" || paramView === "motifs" || paramView === "habits") {
      setView(paramView);
    }
  }, [paramView]);

  useEffect(() => {
    if (paramMotif && paramMotif !== "all") setSelectedMotif(paramMotif);
  }, [paramMotif]);

  const motifData = useMemo(() => mineTacticalMotifs(games, blunders), [games, blunders]);
  const habits = useMemo(() => analyzeBehavioralHabits(games), [games]);
  const unanalyzedCount = useMemo(() => games.filter((g) => !g.analyzed).length, [games]);
  const unanalyzed3mCount = useMemo(() => {
    const cutoffSec = Math.floor(Date.now() / 1000) - 90 * 86400;
    return games.filter((g) => !g.analyzed && g.endTime >= cutoffSec).length;
  }, [games]);

  const practiceQueue = useMemo(() => {
    let list = motifData.instances;
    if (selectedMotif !== "all") {
      list = list.filter((i) => i.motif === selectedMotif);
    }
    if (focus === "unsolved") {
      const unsolved = list.filter((i) => i.solvedCount === 0);
      if (unsolved.length > 0) list = unsolved;
    } else if (focus === "opening") {
      list = list.filter((i) => i.ply <= 20);
    } else if (focus === "severe") {
      list = list.filter((i) => i.cpLoss >= 300);
    }
    return list;
  }, [motifData.instances, selectedMotif, focus]);

  useEffect(() => {
    if (practiceQueue.length === 0) {
      setActiveId("");
      return;
    }
    if (!practiceQueue.some((i) => i.id === activeId)) {
      setActiveId(practiceQueue[0].id);
      setSolved(false);
      setShowHint(false);
      setShowAnswer(false);
      setFeedback(null);
    }
  }, [practiceQueue, activeId]);

  const activeIdx = useMemo(
    () => practiceQueue.findIndex((i) => i.id === activeId),
    [practiceQueue, activeId]
  );
  const activeInstance: PersonalMistakeInstance | null =
    activeIdx >= 0 ? practiceQueue[activeIdx] : practiceQueue[0] || null;

  useEffect(() => {
    setContextState({
      pageName: "Mistake Patterns",
      username,
      currentFen: activeInstance?.fenBefore,
      currentPly: activeInstance?.ply,
      activeGame: null,
      activeAnalyzedPly: activeInstance
        ? {
            ply: activeInstance.ply,
            moveSan: activeInstance.playedMoveSan,
            moveUci: activeInstance.playedMoveUci,
            fenBefore: activeInstance.fenBefore,
            fenAfter: activeInstance.fenAfter,
            evalBeforeCp: 0,
            evalAfterCp: -activeInstance.cpLoss,
            bestMoveUci: activeInstance.bestMoveUci,
            bestMoveSan: activeInstance.bestMoveSan,
            pvSan: activeInstance.pvSan,
            refutationPvSan: activeInstance.refutationPvSan,
            cpLoss: activeInstance.cpLoss,
            classification: activeInstance.cpLoss >= 250 ? "blunder" : "mistake",
            coachExplanation: activeInstance.coachExplanation,
            shortSummary: activeInstance.coachExplanation,
            phase: activeInstance.phase,
          }
        : undefined,
    });
  }, [username, activeInstance, setContextState]);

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

  const switchView = (next: MistakeView, motif?: string) => {
    setView(next);
    const params = new URLSearchParams(searchParams.toString());
    params.set("view", next);
    if (motif) {
      setSelectedMotif(motif);
      if (motif === "all") params.delete("motif");
      else params.set("motif", motif);
    }
    router.replace(`/mistakes?${params.toString()}`, { scroll: false });
  };

  const resetExerciseUi = () => {
    setSolved(false);
    setShowHint(false);
    setShowAnswer(false);
    setFeedback(null);
  };

  const goNextExercise = () => {
    if (practiceQueue.length === 0) return;
    const nextIdx = activeIdx >= 0 ? (activeIdx + 1) % practiceQueue.length : 0;
    setActiveId(practiceQueue[nextIdx].id);
    resetExerciseUi();
  };

  const persistAttempt = async (inst: PersonalMistakeInstance, didSolve: boolean) => {
    setDaily((prev) => {
      const nextSolvedIds =
        didSolve && !prev.solvedIds.includes(inst.id)
          ? [...prev.solvedIds, inst.id]
          : prev.solvedIds;
      const next: DailyProgress = {
        solvedIds: nextSolvedIds,
        attempts: prev.attempts + 1,
        correct: prev.correct + (didSolve ? 1 : 0),
      };
      saveTodayProgress(next);
      return next;
    });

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

  const handleBoardMove = async (mv: {
    from: string;
    to: string;
    promotion?: string;
    san: string;
  }) => {
    if (!activeInstance || solved) return;
    const playedUci = `${mv.from}${mv.to}${mv.promotion || ""}`;
    const isCorrect =
      playedUci === activeInstance.bestMoveUci || mv.san === activeInstance.bestMoveSan;

    if (isCorrect) {
      setSolved(true);
      setShowAnswer(true);
      setFeedback({
        ok: true,
        msg: `Solved! ${activeInstance.bestMoveSan} is best here. ${activeInstance.coachExplanation}`,
      });
      await persistAttempt(activeInstance, true);
    } else {
      setFeedback({
        ok: false,
        msg: `${mv.san} isn't the strongest move. Try again, or tap Hint / Show Answer.`,
      });
      await persistAttempt(activeInstance, false);
    }
  };

  const totalPhaseMistakes =
    habits.phaseMistakes.opening +
    habits.phaseMistakes.middlegame +
    habits.phaseMistakes.endgame;

  const totalLosses = Math.max(
    1,
    habits.colorSplit.white.losses + habits.colorSplit.black.losses
  );

  const solvedToday = daily.solvedIds.length;
  const dailyPct = Math.min(100, Math.round((solvedToday / DAILY_GOAL) * 100));
  const sessionAcc =
    daily.attempts > 0 ? Math.round((daily.correct / daily.attempts) * 100) : null;

  return (
    <div className="space-y-6">
      {/* Calm Header */}
      <header className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Mistake Patterns</h1>
          <p className="text-xs" style={{ color: "var(--muted)" }}>
            Daily 15-min workout from your real games · deep motif &amp; habit breakdowns
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex rounded-lg border p-0.5 text-xs"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            {(
              [
                { id: "practice", label: "Daily Practice" },
                { id: "motifs", label: "Tactical Motifs" },
                { id: "habits", label: "Behavioral Habits" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => switchView(opt.id)}
                className={`px-3 py-1 rounded-md font-medium cursor-pointer transition-colors ${
                  view === opt.id
                    ? "bg-white/[0.09] text-[var(--text)]"
                    : "opacity-65 hover:opacity-100"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {scanState ? (
            <span
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs tabular-nums"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            >
              <Cpu className="w-3.5 h-3.5 text-emerald-400 animate-spin" />
              <span>
                Scanning {scanState.done + 1}/{scanState.total}
              </span>
            </span>
          ) : (
            unanalyzedCount > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => startScan({ scope: "all", kind: "full" })}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
                >
                  <Cpu className="w-3.5 h-3.5" />
                  <span className="tabular-nums">Scan All Games ({unanalyzedCount})</span>
                </button>
                {unanalyzed3mCount > 0 && unanalyzed3mCount < unanalyzedCount && (
                  <button
                    type="button"
                    onClick={() => startScan({ scope: "3m", kind: "full" })}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer"
                    style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                  >
                    <span className="tabular-nums">Last 3 Months ({unanalyzed3mCount})</span>
                  </button>
                )}
              </>
            )
          )}
        </div>
      </header>

      {/* VIEW 1: DAILY PRACTICE (PRIMARY DEFAULT 15–20 MIN WORKOUT) */}
      {view === "practice" && (
        <>
          {motifData.totalMistakes === 0 ? (
            <section
              className="rounded-xl border p-10 text-center space-y-3"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            >
              <h2 className="text-base font-semibold">
                {scanState
                  ? `Auto-scanning your games (${scanState.done + 1}/${scanState.total})…`
                  : "No mistake exercises ready yet"}
              </h2>
              <p className="text-xs max-w-md mx-auto" style={{ color: "var(--muted)" }}>
                {scanState
                  ? "Exercises from your actual played blunders and mistakes will appear right here automatically as games finish scanning."
                  : "Scan your games to turn every real blunder into a bite-sized daily exercise."}
              </p>
              {!scanState && unanalyzedCount > 0 && (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => startScan({ scope: "all", kind: "full" })}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
                  >
                    <Cpu className="w-3.5 h-3.5" />
                    <span className="tabular-nums">Scan All Games ({unanalyzedCount})</span>
                  </button>
                  {unanalyzed3mCount > 0 && unanalyzed3mCount < unanalyzedCount && (
                    <button
                      type="button"
                      onClick={() => startScan({ scope: "3m", kind: "full" })}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer"
                      style={{ borderColor: "var(--border)" }}
                    >
                      <span className="tabular-nums">Last 3 Months ({unanalyzed3mCount})</span>
                    </button>
                  )}
                </div>
              )}
            </section>
          ) : (
            <div className="space-y-5">
              {/* Calm Daily Workout Progress Strip */}
              <section
                className="rounded-xl border p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
              >
                <div className="space-y-2 flex-1 max-w-md">
                  <div className="flex items-center justify-between text-xs tabular-nums">
                    <span className="font-medium">
                      Daily Goal · {solvedToday} / {DAILY_GOAL} solved today
                    </span>
                    <span style={{ color: "var(--muted)" }}>
                      {sessionAcc != null ? `${sessionAcc}% accuracy` : "15–20 min workout"}
                    </span>
                  </div>
                  <div
                    className="h-1.5 rounded-full overflow-hidden"
                    style={{ backgroundColor: "var(--surface-2)" }}
                  >
                    <div
                      className="h-full bg-emerald-500 transition-all"
                      style={{ width: `${dailyPct}%` }}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: "unsolved", label: "Unsolved / Due" },
                      { id: "opening", label: "Opening (≤ Move 10)" },
                      { id: "severe", label: "Worst (-3.0+)" },
                      { id: "all", label: "All Mistakes" },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => {
                        setFocus(f.id);
                        resetExerciseUi();
                      }}
                      className={`px-2.5 py-1 rounded-md text-xs border cursor-pointer ${
                        focus === f.id
                          ? "bg-white/[0.09] border-white/20 text-[var(--text)]"
                          : "border-transparent hover:bg-white/[0.04]"
                      }`}
                      style={focus !== f.id ? { color: "var(--muted)" } : undefined}
                    >
                      {f.label}
                    </button>
                  ))}

                  {selectedMotif !== "all" && (
                    <button
                      type="button"
                      onClick={() => switchView("practice", "all")}
                      className="px-2.5 py-1 rounded-md text-xs border border-emerald-500/35 bg-emerald-500/15 text-emerald-300 cursor-pointer"
                    >
                      {selectedMotif} ×
                    </button>
                  )}
                </div>
              </section>

              {/* Centered Distraction-Free Practice Board */}
              {activeInstance ? (
                <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
                  <div
                    className="xl:col-span-7 rounded-xl border p-5 space-y-4"
                    style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 text-xs">
                          <span className="font-medium text-emerald-400">
                            {activeInstance.motif}
                          </span>
                          <span style={{ color: "var(--muted)" }}>·</span>
                          <span style={{ color: "var(--muted)" }}>
                            {activeInstance.openingName} · Move {activeInstance.moveNumber}
                          </span>
                        </div>
                        <p className="text-sm font-medium">
                          You played{" "}
                          <span className="font-mono text-rose-400">
                            {activeInstance.playedMoveSan}
                          </span>{" "}
                          ({formatEvalDropLabel(activeInstance.cpLoss, {
                            walkedIntoMate: activeInstance.walkedIntoMate,
                            missedForcedMate: activeInstance.missedForcedMate,
                          })}). Find the stronger move.
                        </p>
                      </div>
                      <span
                        className="text-xs font-mono tabular-nums shrink-0 px-2 py-1 rounded border"
                        style={{ borderColor: "var(--border)", color: "var(--muted)" }}
                      >
                        {activeIdx + 1} / {practiceQueue.length}
                      </span>
                    </div>

                    <div className="max-w-[460px] mx-auto">
                      <InteractiveBoard
                        key={activeInstance.id + (solved ? "-solved" : "")}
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

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setShowHint(true)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs hover:bg-white/[0.04] cursor-pointer"
                          style={{ borderColor: "var(--border)" }}
                        >
                          <Lightbulb className="w-3.5 h-3.5 text-amber-300" /> Hint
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
                          onClick={() =>
                            askAi(
                              `Explain this mistake from my game (${activeInstance.openingName}, Move ${activeInstance.moveNumber}, motif: ${activeInstance.motif}): I played ${activeInstance.playedMoveSan} (${formatEvalDropLabel(activeInstance.cpLoss, {
                                walkedIntoMate: activeInstance.walkedIntoMate,
                                missedForcedMate: activeInstance.missedForcedMate,
                              })} eval drop). Why is ${activeInstance.bestMoveSan} much better?`
                            )
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 text-emerald-300 text-xs font-medium hover:bg-emerald-500/20 cursor-pointer"
                        >
                          <Sparkles className="w-3.5 h-3.5" /> Ask AI Why
                        </button>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={resetExerciseUi}
                          className="p-1.5 rounded-lg border hover:bg-white/[0.04] cursor-pointer"
                          style={{ borderColor: "var(--border)" }}
                          title="Reset position"
                        >
                          <RotateCcw className="w-3.5 h-3.5 opacity-75" />
                        </button>
                        <button
                          type="button"
                          onClick={goNextExercise}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
                        >
                          <span>Next Exercise</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <div
                      className="pt-2 border-t flex flex-wrap items-center justify-between gap-2 text-xs"
                      style={{ borderColor: "var(--border)", color: "var(--muted)" }}
                    >
                      <span>
                        {activeInstance.solvedCount > 0
                          ? `Solved ${activeInstance.solvedCount}× before`
                          : "Unsolved real-game mistake"}
                      </span>
                      <div className="flex items-center gap-3">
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
                            Chess.com <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Quiet Queue Panel */}
                  <div
                    className="xl:col-span-5 rounded-xl border overflow-hidden"
                    style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                  >
                    <div
                      className="px-4 py-3 border-b text-xs font-medium flex items-center justify-between"
                      style={{ borderColor: "var(--border)", backgroundColor: "var(--surface-2)" }}
                    >
                      <span>Up Next in Workout</span>
                      <button
                        type="button"
                        onClick={() => switchView("motifs")}
                        className="text-emerald-400 hover:underline cursor-pointer"
                      >
                        Browse by Motif →
                      </button>
                    </div>
                    <div
                      className="divide-y max-h-[540px] overflow-y-auto scroller"
                      style={{ borderColor: "var(--border)" }}
                    >
                      {practiceQueue.slice(0, 40).map((inst) => {
                        const active = activeInstance.id === inst.id;
                        return (
                          <button
                            key={inst.id}
                            type="button"
                            onClick={() => {
                              setActiveId(inst.id);
                              resetExerciseUi();
                            }}
                            className={`w-full text-left px-4 py-2.5 text-xs transition-colors cursor-pointer flex items-center justify-between gap-3 ${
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
                                Move {inst.moveNumber} ·{" "}
                                <span className="font-mono text-rose-400">{inst.playedMoveSan}</span>{" "}
                                · {inst.motif}
                              </div>
                            </div>
                            <span className="font-mono font-semibold text-rose-400 tabular-nums shrink-0">
                              {formatEvalDropLabel(inst.cpLoss, {
                                walkedIntoMate: inst.walkedIntoMate,
                                missedForcedMate: inst.missedForcedMate,
                              })}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ) : (
                <div
                  className="rounded-xl border p-8 text-center text-xs"
                  style={{
                    backgroundColor: "var(--surface)",
                    borderColor: "var(--border)",
                    color: "var(--muted)",
                  }}
                >
                  No mistakes match this focus filter yet. Try switching to{" "}
                  <button
                    type="button"
                    onClick={() => setFocus("all")}
                    className="text-emerald-400 hover:underline cursor-pointer"
                  >
                    All Mistakes
                  </button>
                  .
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* VIEW 2: TACTICAL MOTIFS (DEEP BREAKDOWN — BIDIRECTIONAL + TAGS) */}
      {view === "motifs" && (
        <section className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {motifData.buckets.length === 0 ? (
            <div
              className="md:col-span-2 lg:col-span-3 rounded-xl border p-8 text-center text-xs"
              style={{
                backgroundColor: "var(--surface)",
                borderColor: "var(--border)",
                color: "var(--muted)",
              }}
            >
              {scanState
                ? `Auto-scanning (${scanState.done + 1}/${scanState.total}) — tactical motif breakdown populates live.`
                : "No tactical motifs recorded yet."}
            </div>
          ) : (
            motifData.buckets.map((b) => {
              return (
                <div
                  key={b.motif}
                  className="rounded-xl border p-5 flex flex-col justify-between gap-4"
                  style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                >
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <h2 className="text-sm font-semibold">{b.motif}</h2>
                      <span className="text-xs font-mono text-rose-400 tabular-nums shrink-0">
                        {formatEvalDropLabel(b.avgCpLoss)}
                      </span>
                    </div>
                    <div className="text-xs tabular-nums" style={{ color: "var(--muted)" }}>
                      {b.perGame.toFixed(2)} / game · {b.sharePct}% of errors · {b.solvedPct}% practiced
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {b.tags.map((tag) => (
                        <span
                          key={tag}
                          className="px-2 py-0.5 rounded-md text-[10px] font-medium border"
                          style={{
                            borderColor: "var(--border)",
                            backgroundColor: "var(--surface-2)",
                            color: "var(--muted)",
                          }}
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                    <div
                      className="h-1.5 rounded-full overflow-hidden"
                      style={{ backgroundColor: "var(--surface-2)" }}
                    >
                      <div
                        className="h-full bg-emerald-500 rounded-full"
                        style={{ width: `${b.solvedPct}%` }}
                      />
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => switchView("practice", b.motif)}
                    className="w-full px-3 py-1.5 rounded-lg border text-xs font-medium hover:border-emerald-500/45 hover:bg-emerald-500/10 transition-colors cursor-pointer"
                    style={{ borderColor: "var(--border)" }}
                  >
                    Practice {b.motif} →
                  </button>
                </div>
              );
            })
          )}
        </section>
      )}

      {/* VIEW 3: BEHAVIORAL HABITS (BIDIRECTIONAL % OF LOSSES) */}
      {view === "habits" && (
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* 1. Thrown Wins */}
          <div
            className="rounded-xl border p-6 space-y-4"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold">Thrown Wins (+3.0+ → Lost)</h2>
                <p className="text-xs mt-0.5 tabular-nums" style={{ color: "var(--muted)" }}>
                  {Math.round((habits.thrownWins.length / totalLosses) * 100)}% of losses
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
                      {formatPeakEvalLabel(maxUserEvalCp)} → Lost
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
                {Math.round((habits.timeTroubleGames.length / totalLosses) * 100)}% of losses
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
                          {pct}% of {tc} losses
                        </span>
                      </div>
                      <div
                        className="h-1.5 rounded-full overflow-hidden"
                        style={{ backgroundColor: "var(--surface-2)" }}
                      >
                        <div
                          className="h-full bg-amber-400/80 rounded-full"
                          style={{ width: `${pct}%` }}
                        />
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
                        {pct}% of errors
                      </span>
                    </div>
                    <div
                      className="h-1.5 rounded-full overflow-hidden"
                      style={{ backgroundColor: "var(--surface-2)" }}
                    >
                      <div
                        className="h-full bg-emerald-500/80 rounded-full"
                        style={{ width: `${pct}%` }}
                      />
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
                <div style={{ color: "var(--muted)" }}>
                  {Math.round(
                    (habits.colorSplit.white.games /
                      Math.max(1, habits.colorSplit.white.games + habits.colorSplit.black.games)) *
                      100
                  )}
                  % of games
                </div>
              </div>
              <div>
                <div style={{ color: "var(--muted)" }}>Black Win Score</div>
                <div className="text-lg font-semibold mt-0.5">
                  {habits.colorSplit.black.winRate}%
                </div>
                <div style={{ color: "var(--muted)" }}>
                  {Math.round(
                    (habits.colorSplit.black.games /
                      Math.max(1, habits.colorSplit.white.games + habits.colorSplit.black.games)) *
                      100
                  )}
                  % of games
                </div>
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
                <div className="text-xl font-semibold mt-1">
                  {Math.round((habits.quickLossGames.length / totalLosses) * 100)}%
                </div>
                <div className="text-[11px] mt-0.5" style={{ color: "var(--muted)" }}>
                  of losses
                </div>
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
                <div className="text-xl font-semibold mt-1">
                  {Math.round((habits.tiltLossCount / totalLosses) * 100)}%
                </div>
                <div className="text-[11px] mt-1" style={{ color: "var(--muted)" }}>
                  of losses (≤ 6m gap)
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
