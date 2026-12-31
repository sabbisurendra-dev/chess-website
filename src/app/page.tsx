"use client";

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowRight, Cpu, RefreshCw, X } from "lucide-react";
import type {
  OpeningSummary,
  PatternFamily,
  PersonalBlunderPuzzle,
  RepertoireNode,
  StoredGame,
} from "@/types/chess";
import { db, ensureSeeded } from "@/lib/storage/db";
import { syncChessComGames } from "@/lib/storage/sync";
import { analyzeGameWithStockfish } from "@/lib/chess/stockfish";
import { buildScoutingReport } from "@/lib/chess/patternMiner";
import { useChessAi } from "@/components/ai/ChessAiProvider";

function ScoutingReportContent() {
  const searchParams = useSearchParams();
  const paramUser = searchParams.get("user")?.trim().toLowerCase() || "";
  const { setContextState } = useChessAi();

  const [username, setUsername] = useState("ssaabbbbii");
  const [games, setGames] = useState<StoredGame[]>([]);
  const [families, setFamilies] = useState<PatternFamily[]>([]);
  const [openings, setOpenings] = useState<OpeningSummary[]>([]);
  const [nodesMap, setNodesMap] = useState<Map<string, RepertoireNode>>(new Map());
  const [blunders, setBlunders] = useState<PersonalBlunderPuzzle[]>([]);
  const [loading, setLoading] = useState(true);
  const [timeframe, setTimeframe] = useState<"all" | "90d" | "30d">("all");

  const [autoSyncMsg, setAutoSyncMsg] = useState<string | null>(null);
  const [scanProgress, setScanProgress] = useState<{ done: number; total: number } | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);

  const loadLocal = useCallback(async (explicitUser?: string) => {
    await ensureSeeded();
    const s = await db.settings.get("singleton");
    const u = (explicitUser || s?.chessComUsername || "ssaabbbbii").toLowerCase();
    setUsername(u);

    const [userGames, fams, ops, nodes, bls] = await Promise.all([
      db.games.where("username").equals(u).reverse().sortBy("endTime"),
      db.families.toArray(),
      db.openings.toArray(),
      db.nodes.toArray(),
      db.personalBlunders.toArray(),
    ]);

    setGames(userGames);
    setFamilies(fams);
    setOpenings(ops);
    setNodesMap(new Map(nodes.map((n) => [n.normFen, n])));
    setBlunders(bls);
    setLoading(false);

    return { user: u, gameCount: userGames.length };
  }, []);

  useEffect(() => {
    let mounted = true;
    (async () => {
      await ensureSeeded();
      if (paramUser) {
        await db.settings.update("singleton", { chessComUsername: paramUser });
        window.dispatchEvent(
          new CustomEvent("chess-os-user-changed", { detail: { username: paramUser } })
        );
      }
      const info = await loadLocal(paramUser || undefined);
      if (!mounted) return;
      if (info.gameCount === 0) {
        setAutoSyncMsg(`Syncing latest games for @${info.user}...`);
        try {
          await syncChessComGames({
            username: info.user,
            mode: "recent",
            recentMonthCount: 3,
          });
          if (mounted) {
            await loadLocal(info.user);
            window.dispatchEvent(
              new CustomEvent("chess-os-games-updated", { detail: { username: info.user } })
            );
          }
        } catch {
          // User can open Account & Sync manually
        } finally {
          if (mounted) setAutoSyncMsg(null);
        }
      }
    })();

    const onGamesUpdated = () => loadLocal();
    const onUserChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ username?: string }>).detail;
      loadLocal(detail?.username);
    };
    window.addEventListener("chess-os-games-updated", onGamesUpdated);
    window.addEventListener("chess-os-user-changed", onUserChanged);
    return () => {
      mounted = false;
      scanAbortRef.current?.abort();
      window.removeEventListener("chess-os-games-updated", onGamesUpdated);
      window.removeEventListener("chess-os-user-changed", onUserChanged);
    };
  }, [loadLocal, paramUser]);

  useEffect(() => {
    setContextState({
      pageName: "Scouting Report",
      username,
      activeGame: null,
      activeAnalyzedPly: undefined,
    });
  }, [username, setContextState]);

  const filteredGames = useMemo(() => {
    if (timeframe === "all") return games;
    const nowSec = Math.floor(Date.now() / 1000);
    const windowSec = timeframe === "30d" ? 30 * 86400 : 90 * 86400;
    return games.filter((g) => nowSec - g.endTime <= windowSec);
  }, [games, timeframe]);

  const report = useMemo(
    () => buildScoutingReport(filteredGames, families, openings, nodesMap, blunders),
    [filteredGames, families, openings, nodesMap, blunders]
  );

  const unanalyzedCount = useMemo(
    () => filteredGames.filter((g) => !g.analyzed).length,
    [filteredGames]
  );

  const handleScanBatch = async () => {
    if (scanProgress) return;
    const targets = filteredGames.filter((g) => !g.analyzed).slice(0, 20);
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
        const updated: StoredGame = {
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
        };
        await db.games.put(updated);
        if (res.extractedBlunders.length > 0) {
          await db.personalBlunders.bulkPut(res.extractedBlunders);
        }
      } catch {
        if (ctrl.signal.aborted) break;
      }
    }

    setScanProgress(null);
    scanAbortRef.current = null;
    await loadLocal(username);
  };

  const openSyncModal = () => {
    window.dispatchEvent(new CustomEvent("chess-scout-open-sync"));
  };

  const maxMotifCount = report.topMotifs[0]?.count || 1;
  const topMotif = report.topMotifs[0];

  return (
    <div className="space-y-6">
      {/* Calm Page Header */}
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Scouting Report</h1>
          <p className="text-xs tabular-nums" style={{ color: "var(--muted)" }}>
            @{username} · {report.totalGames} games · {report.scannedGamesCount} scanned
            {autoSyncMsg ? ` · ${autoSyncMsg}` : ""}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex rounded-lg border p-0.5 text-xs"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            {(
              [
                { id: "all", label: "All" },
                { id: "90d", label: "90d" },
                { id: "30d", label: "30d" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTimeframe(opt.id)}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                  timeframe === opt.id ? "bg-white/[0.08] text-[var(--text)]" : "opacity-65 hover:opacity-100"
                }`}
              >
                {opt.label}
              </button>
            ))}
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
          ) : report.totalGames === 0 ? (
            <button
              type="button"
              onClick={openSyncModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Sync Chess.com Games</span>
            </button>
          ) : unanalyzedCount > 0 ? (
            <button
              type="button"
              onClick={handleScanBatch}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
            >
              <Cpu className="w-3.5 h-3.5" />
              <span>Scan {Math.min(20, unanalyzedCount)} Games</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={openSyncModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Sync Latest</span>
            </button>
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

      {!loading && games.length === 0 ? (
        <section
          className="rounded-xl border p-10 text-center space-y-3"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <h2 className="text-base font-semibold">No games synced yet</h2>
          <p className="text-xs max-w-md mx-auto" style={{ color: "var(--muted)" }}>
            Connect your Chess.com username to generate your personal scouting report, highlight move 1–10 opening drops, and uncover recurring tactical blind spots.
          </p>
          <button
            type="button"
            onClick={openSyncModal}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Connect Chess.com Account</span>
          </button>
        </section>
      ) : (
        <>
          {/* Quiet 3-Metric Summary Strip */}
          <section
            className="rounded-xl border grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <div className="p-5 space-y-1" style={{ borderColor: "var(--border)" }}>
              <div className="text-xs" style={{ color: "var(--muted)" }}>
                Overall Score
              </div>
              <div className="text-2xl font-semibold tabular-nums">
                {report.totalGames > 0 ? `${report.overallWinRate}%` : "—"}
              </div>
              <div className="text-xs tabular-nums" style={{ color: "var(--muted)" }}>
                White {report.habits.colorSplit.white.winRate}% · Black {report.habits.colorSplit.black.winRate}%
              </div>
            </div>

            <Link
              href="/openings"
              className="p-5 space-y-1 hover:bg-white/[0.02] transition-colors block"
              style={{ borderColor: "var(--border)" }}
            >
              <div className="text-xs" style={{ color: "var(--muted)" }}>
                Opening Drops (≤ Move 10)
              </div>
              <div className="text-2xl font-semibold tabular-nums">
                {report.openingScannedCount > 0 ? report.totalOpeningDropsCount : "—"}
              </div>
              <div className="text-xs" style={{ color: "var(--muted)" }}>
                {report.openingScannedCount > 0
                  ? "Positions with -1.5+ eval drop"
                  : "Scan games to detect -1.5+ drops"}
              </div>
            </Link>

            <Link
              href="/mistakes"
              className="p-5 space-y-1 hover:bg-white/[0.02] transition-colors block"
              style={{ borderColor: "var(--border)" }}
            >
              <div className="text-xs" style={{ color: "var(--muted)" }}>
                #1 Tactical Blind Spot
              </div>
              <div className="text-lg font-semibold truncate pt-0.5">
                {topMotif ? topMotif.motif : "Run scan"}
              </div>
              <div className="text-xs tabular-nums" style={{ color: "var(--muted)" }}>
                {topMotif
                  ? `${topMotif.count} mistakes · avg -${(topMotif.avgCpLoss / 100).toFixed(1)}`
                  : "Scan games to classify motifs"}
              </div>
            </Link>
          </section>

          {/* Main Centerpiece: Strengths vs Weaknesses */}
          <section
            className="rounded-xl border grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            {/* Strengths */}
            <div className="p-6 space-y-4" style={{ borderColor: "var(--border)" }}>
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                <h2 className="text-sm font-semibold tracking-tight">Strengths</h2>
              </div>

              {report.strengths.length === 0 ? (
                <p className="text-xs py-4" style={{ color: "var(--muted)" }}>
                  Play or sync a few more games to identify reliable strengths across colors and formats.
                </p>
              ) : (
                <div className="divide-y" style={{ borderColor: "var(--border)" }}>
                  {report.strengths.map((item) => (
                    <div
                      key={item.id}
                      className="py-3 first:pt-0 last:pb-0 flex items-start justify-between gap-4"
                      style={{ borderColor: "var(--border)" }}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-sm font-medium truncate">{item.title}</div>
                        <div className="text-xs" style={{ color: "var(--muted)" }}>
                          {item.detail}
                        </div>
                      </div>
                      <div className="text-right shrink-0 space-y-0.5">
                        <div className="text-xs font-semibold text-emerald-400 tabular-nums">
                          {item.metric}
                        </div>
                        <Link
                          href={item.href}
                          className="text-[11px] hover:underline block"
                          style={{ color: "var(--muted)" }}
                        >
                          {item.cta}
                        </Link>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Weaknesses */}
            <div className="p-6 space-y-4" style={{ borderColor: "var(--border)" }}>
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-rose-400" />
                <h2 className="text-sm font-semibold tracking-tight">Weaknesses</h2>
              </div>

              {report.weaknesses.length === 0 ? (
                <p className="text-xs py-4" style={{ color: "var(--muted)" }}>
                  Scan a batch of games above to uncover your biggest -1.5+ opening leaks and recurring tactical blind spots.
                </p>
              ) : (
                <div className="divide-y" style={{ borderColor: "var(--border)" }}>
                  {report.weaknesses.map((item) => (
                    <div
                      key={item.id}
                      className="py-3 first:pt-0 last:pb-0 flex items-start justify-between gap-4"
                      style={{ borderColor: "var(--border)" }}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-sm font-medium truncate">{item.title}</div>
                        <div className="text-xs" style={{ color: "var(--muted)" }}>
                          {item.detail}
                        </div>
                      </div>
                      <div className="text-right shrink-0 space-y-0.5">
                        <div className="text-xs font-semibold text-rose-400 tabular-nums">
                          {item.metric}
                        </div>
                        <Link
                          href={item.href}
                          className="text-[11px] text-emerald-400 hover:underline block"
                        >
                          {item.cta}
                        </Link>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* Focused Deep-Dive Row: Tactical Motifs + Opening Leaks (<= Move 10) */}
          <section className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Primary: Top Tactical Motifs */}
            <div
              className="rounded-xl border p-6 space-y-4"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold tracking-tight">Top Tactical Motifs</h2>
                <Link
                  href="/mistakes"
                  className="text-xs text-emerald-400 hover:underline inline-flex items-center gap-1"
                >
                  Open Mistake Patterns <ArrowRight className="w-3 h-3" />
                </Link>
              </div>

              {report.topMotifs.length === 0 ? (
                <div className="py-6 text-center space-y-2.5">
                  <p className="text-xs" style={{ color: "var(--muted)" }}>
                    No scanned blunders yet. Run a fast scan to group your real-game mistakes by tactical motif.
                  </p>
                  {unanalyzedCount > 0 && !scanProgress && (
                    <button
                      type="button"
                      onClick={handleScanBatch}
                      className="text-xs px-3 py-1.5 rounded-lg border hover:bg-white/[0.04] cursor-pointer"
                      style={{ borderColor: "var(--border)" }}
                    >
                      Scan {Math.min(20, unanalyzedCount)} Games
                    </button>
                  )}
                </div>
              ) : (
                <div className="space-y-3.5">
                  {report.topMotifs.slice(0, 4).map((m) => (
                    <Link
                      key={m.motif}
                      href={`/mistakes?motif=${encodeURIComponent(m.motif)}`}
                      className="block group space-y-1.5"
                    >
                      <div className="flex items-center justify-between text-xs gap-2">
                        <span className="font-medium group-hover:text-emerald-400 transition-colors truncate">
                          {m.motif}
                        </span>
                        <span className="tabular-nums shrink-0" style={{ color: "var(--muted)" }}>
                          {m.count} · avg -{(m.avgCpLoss / 100).toFixed(1)}
                        </span>
                      </div>
                      <div
                        className="h-1.5 rounded-full overflow-hidden"
                        style={{ backgroundColor: "var(--surface-2)" }}
                      >
                        <div
                          className="h-full rounded-full bg-rose-400/80 transition-all"
                          style={{ width: `${Math.max(8, Math.round((m.count / maxMotifCount) * 100))}%` }}
                        />
                      </div>
                    </Link>
                  ))}
                </div>
              )}
            </div>

            {/* Opening Leaks (Moves 1–10, -1.5+ drop) */}
            <div
              className="rounded-xl border p-6 space-y-4"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold tracking-tight">Opening Leaks (Moves 1–10)</h2>
                <Link
                  href="/openings"
                  className="text-xs text-emerald-400 hover:underline inline-flex items-center gap-1"
                >
                  Open Opening Lab <ArrowRight className="w-3 h-3" />
                </Link>
              </div>

              {report.topOpeningDrops.length === 0 ? (
                <div className="py-6 text-center space-y-2.5">
                  <p className="text-xs" style={{ color: "var(--muted)" }}>
                    {report.openingScannedCount > 0
                      ? "No -1.5+ evaluation drops found in moves 1–10 across your scanned games."
                      : "Scan your games to catch recurring -1.5+ eval drops before move 10."}
                  </p>
                  <Link
                    href="/openings"
                    className="inline-block text-xs px-3 py-1.5 rounded-lg border hover:bg-white/[0.04]"
                    style={{ borderColor: "var(--border)" }}
                  >
                    Go to Opening Lab
                  </Link>
                </div>
              ) : (
                <div className="divide-y" style={{ borderColor: "var(--border)" }}>
                  {report.topOpeningDrops.slice(0, 4).map((leak) => {
                    const movesParam = encodeURIComponent(leak.movesBeforeSan.join(","));
                    return (
                      <div
                        key={leak.key}
                        className="py-2.5 first:pt-0 last:pb-0 flex items-center justify-between gap-3"
                        style={{ borderColor: "var(--border)" }}
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2 text-xs font-medium">
                            <span
                              className={`w-2.5 h-2.5 rounded-full shrink-0 border ${
                                leak.userColor === "white"
                                  ? "bg-stone-100 border-stone-400"
                                  : "bg-stone-900 border-stone-500"
                              }`}
                              title={leak.userColor}
                            />
                            <span className="truncate">{leak.openingName}</span>
                          </div>
                          <div className="text-[11px] tabular-nums" style={{ color: "var(--muted)" }}>
                            Move {leak.moveNumber} ·{" "}
                            <span className="font-mono text-rose-400">{leak.playedMoveSan}</span>{" "}
                            ({leak.occurrences}×) → try{" "}
                            <span className="font-mono text-emerald-400">{leak.bestMoveSan}</span>
                          </div>
                        </div>

                        <div className="flex items-center gap-3 shrink-0">
                          <span className="text-xs font-semibold font-mono text-rose-400 tabular-nums">
                            -{(leak.avgDropCp / 100).toFixed(1)}
                          </span>
                          <Link
                            href={`/openings?color=${leak.userColor}&fen=${encodeURIComponent(
                              leak.fenBefore
                            )}&moves=${movesParam}`}
                            className="text-xs text-emerald-400 hover:underline whitespace-nowrap"
                          >
                            Fix →
                          </Link>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          {/* Quiet Behavioral Habits Footer Strip (Secondary) */}
          <section
            className="rounded-xl border px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <div className="flex flex-wrap items-center gap-x-7 gap-y-2 text-xs tabular-nums">
              <div>
                <span style={{ color: "var(--muted)" }}>Thrown Wins </span>
                <span className="font-semibold">{report.habits.thrownWins.length}</span>
              </div>
              <div>
                <span style={{ color: "var(--muted)" }}>Time Trouble </span>
                <span className="font-semibold">{report.habits.timeTroubleGames.length}</span>
              </div>
              <div>
                <span style={{ color: "var(--muted)" }}>Quick Losses ≤20m </span>
                <span className="font-semibold">{report.habits.quickLossGames.length}</span>
              </div>
              <div>
                <span style={{ color: "var(--muted)" }}>Tilt Losses </span>
                <span className="font-semibold">{report.habits.tiltLossCount}</span>
              </div>
            </div>
            <Link
              href="/mistakes?view=habits"
              className="text-xs hover:underline inline-flex items-center gap-1 shrink-0"
              style={{ color: "var(--muted)" }}
            >
              Behavioral Habits <ArrowRight className="w-3 h-3" />
            </Link>
          </section>
        </>
      )}
    </div>
  );
}

export default function HomePage() {
  return (
    <Suspense
      fallback={
        <div className="py-12 text-center text-xs" style={{ color: "var(--muted)" }}>
          Loading scouting report...
        </div>
      }
    >
      <ScoutingReportContent />
    </Suspense>
  );
}
