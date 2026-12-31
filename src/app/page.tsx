"use client";

import React, { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowRight, Cpu, RefreshCw } from "lucide-react";
import type {
  OpeningSummary,
  PatternFamily,
  PersonalBlunderPuzzle,
  RepertoireNode,
  StoredGame,
} from "@/types/chess";
import { db, ensureSeeded } from "@/lib/storage/db";
import { buildScoutingReport } from "@/lib/chess/patternMiner";
import { useChessAi } from "@/components/ai/ChessAiProvider";
import { useSyncAndScan } from "@/components/providers/SyncAndScanProvider";

function ScoutingReportContent() {
  const { setContextState } = useChessAi();
  const {
    username,
    syncedMonthsCount,
    totalArchivesAvailable,
    syncState,
    scanState,
    dataVersion,
    startScan,
  } = useSyncAndScan();

  const [games, setGames] = useState<StoredGame[]>([]);
  const [families, setFamilies] = useState<PatternFamily[]>([]);
  const [openings, setOpenings] = useState<OpeningSummary[]>([]);
  const [nodesMap, setNodesMap] = useState<Map<string, RepertoireNode>>(new Map());
  const [blunders, setBlunders] = useState<PersonalBlunderPuzzle[]>([]);
  const [loading, setLoading] = useState(true);
  const [timeframe, setTimeframe] = useState<"all" | "90d" | "30d">("all");
  const [formatFilter, setFormatFilter] = useState<string>("all");

  const loadLocal = useCallback(async (explicitUser?: string) => {
    await ensureSeeded();
    const s = await db.settings.get("singleton");
    const u = (explicitUser || s?.chessComUsername || "ssaabbbbii").toLowerCase();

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
  }, []);

  useEffect(() => {
    loadLocal(username);
  }, [loadLocal, username, dataVersion]);

  useEffect(() => {
    const onGamesUpdated = () => loadLocal(username);
    const onUserChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ username?: string }>).detail;
      loadLocal(detail?.username);
    };
    window.addEventListener("chess-os-games-updated", onGamesUpdated);
    window.addEventListener("chess-os-user-changed", onUserChanged);
    return () => {
      window.removeEventListener("chess-os-games-updated", onGamesUpdated);
      window.removeEventListener("chess-os-user-changed", onUserChanged);
    };
  }, [loadLocal, username]);

  useEffect(() => {
    setContextState({
      pageName: "Scouting Report",
      username,
      activeGame: null,
      activeAnalyzedPly: undefined,
    });
  }, [username, setContextState]);

  const formatOptions = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const g of games) {
      if (g.timeClass === "rapid" || g.timeClass === "blitz" || g.timeClass === "bullet" || g.timeClass === "daily") {
        counts[g.timeClass] = (counts[g.timeClass] || 0) + 1;
      }
    }
    const labels: Record<string, string> = {
      rapid: "Rapid",
      blitz: "Blitz",
      bullet: "Bullet",
      daily: "Classical",
    };
    const sorted = Object.entries(counts)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 2)
      .map(([id]) => ({ id, label: labels[id] || id }));

    if (sorted.length === 0) {
      return [
        { id: "all", label: "All" },
        { id: "rapid", label: "Rapid" },
        { id: "blitz", label: "Blitz" },
      ];
    }
    return [{ id: "all", label: "All" }, ...sorted];
  }, [games]);

  const filteredGames = useMemo(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    const windowSec = timeframe === "30d" ? 30 * 86400 : 90 * 86400;
    return games.filter((g) => {
      if (timeframe !== "all" && nowSec - g.endTime > windowSec) return false;
      if (formatFilter !== "all" && g.timeClass !== formatFilter) return false;
      return true;
    });
  }, [games, timeframe, formatFilter]);

  const report = useMemo(
    () => buildScoutingReport(filteredGames, families, openings, nodesMap, blunders),
    [filteredGames, families, openings, nodesMap, blunders]
  );

  const unanalyzedAllCount = useMemo(
    () => games.filter((g) => !g.analyzed).length,
    [games]
  );

  const unanalyzed3mCount = useMemo(() => {
    const cutoffSec = Math.floor(Date.now() / 1000) - 90 * 86400;
    return games.filter((g) => !g.analyzed && g.endTime >= cutoffSec).length;
  }, [games]);

  const openSyncModal = () => {
    window.dispatchEvent(new CustomEvent("chess-analyzer-open-sync"));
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
            @{username} · {games.length} games
            {totalArchivesAvailable > 0
              ? ` (${syncedMonthsCount}/${totalArchivesAvailable} months)`
              : ""}{" "}
            · {report.scannedGamesCount} scanned
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Frequency-sorted Format Filters: All + Top 2 Played Formats */}
          <div
            className="inline-flex rounded-lg border p-0.5 text-xs"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            aria-label="Filter by game format"
          >
            {formatOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setFormatFilter(opt.id)}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                  formatFilter === opt.id
                    ? "bg-white/[0.08] text-[var(--text)]"
                    : "opacity-65 hover:opacity-100"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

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
          ) : games.length === 0 ? (
            <button
              type="button"
              onClick={openSyncModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncState ? "animate-spin" : ""}`} />
              <span>{syncState ? "Loading Games..." : "Load Games"}</span>
            </button>
          ) : unanalyzedAllCount > 0 ? (
            <>
              <button
                type="button"
                onClick={() => startScan({ scope: "all", kind: "full" })}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
              >
                <Cpu className="w-3.5 h-3.5" />
                <span className="tabular-nums">Scan All Games ({unanalyzedAllCount})</span>
              </button>
              {unanalyzed3mCount > 0 && unanalyzed3mCount < unanalyzedAllCount && (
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
          ) : (
            <button
              type="button"
              onClick={openSyncModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Sync History</span>
            </button>
          )}
        </div>
      </header>

      {!loading && games.length === 0 ? (
        <section
          className="rounded-xl border p-10 text-center space-y-3"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          {syncState ? (
            <>
              <div className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-emerald-500/15 mx-auto">
                <RefreshCw className="w-4 h-4 text-emerald-400 animate-spin" />
              </div>
              <h2 className="text-base font-semibold">Loading your Chess.com games...</h2>
              <p className="text-xs max-w-md mx-auto tabular-nums" style={{ color: "var(--muted)" }}>
                {syncState.statusText}
              </p>
            </>
          ) : (
            <>
              <h2 className="text-base font-semibold">No games loaded yet</h2>
              <p className="text-xs max-w-md mx-auto" style={{ color: "var(--muted)" }}>
                Choose &ldquo;Load Entire History&rdquo; or &ldquo;Load Last 3 Months&rdquo; above (or switch your Chess.com username) to generate your personal scouting report.
              </p>
              <button
                type="button"
                onClick={openSyncModal}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Connect Chess.com Account</span>
              </button>
            </>
          )}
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
                {report.openingScannedCount > 0
                  ? report.totalOpeningDropsCount
                  : scanState || syncState
                    ? "…"
                    : "—"}
              </div>
              <div className="text-xs" style={{ color: "var(--muted)" }}>
                {report.openingScannedCount > 0
                  ? "Positions with -1.5+ eval drop"
                  : scanState
                    ? `Auto-scanning ${scanState.done + 1}/${scanState.total}…`
                    : syncState
                      ? "Loading games before auto-scan…"
                      : "Waiting for scan"}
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
                {topMotif
                  ? topMotif.motif
                  : scanState
                    ? "Scanning…"
                    : syncState
                      ? "Loading…"
                      : "No blunders yet"}
              </div>
              <div className="text-xs tabular-nums" style={{ color: "var(--muted)" }}>
                {topMotif
                  ? `${topMotif.count} mistakes · avg -${(topMotif.avgCpLoss / 100).toFixed(1)}`
                  : scanState
                    ? `Auto-scanning ${scanState.done + 1}/${scanState.total}…`
                    : "Updates automatically as games scan"}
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
                  Load or play a few more games to identify reliable strengths across colors and formats.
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
                  Scan all games or the last 3 months above to uncover your biggest -1.5+ opening leaks and recurring tactical blind spots.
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
                <div className="py-6 text-center space-y-3">
                  <p className="text-xs" style={{ color: "var(--muted)" }}>
                    {scanState
                      ? `Auto-scanning ${scanState.done + 1}/${scanState.total} — motifs will appear live as blunders are found.`
                      : "No scanned blunders yet. Run a scan to group your real-game mistakes by tactical motif."}
                  </p>
                  {unanalyzedAllCount > 0 && !scanState && (
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => startScan({ scope: "all", kind: "full" })}
                        className="text-xs px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-medium cursor-pointer tabular-nums"
                      >
                        Scan All Games ({unanalyzedAllCount})
                      </button>
                      {unanalyzed3mCount > 0 && unanalyzed3mCount < unanalyzedAllCount && (
                        <button
                          type="button"
                          onClick={() => startScan({ scope: "3m", kind: "full" })}
                          className="text-xs px-3 py-1.5 rounded-lg border hover:bg-white/[0.04] cursor-pointer tabular-nums"
                          style={{ borderColor: "var(--border)" }}
                        >
                          Last 3 Months ({unanalyzed3mCount})
                        </button>
                      )}
                    </div>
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
                    {scanState
                      ? `Auto-scanning ${scanState.done + 1}/${scanState.total} — opening drops (-1.5+) appear live here.`
                      : report.openingScannedCount > 0
                        ? "No -1.5+ evaluation drops found in moves 1–10 across your scanned games."
                        : "Waiting for automatic opening scan to detect -1.5+ eval drops before move 10."}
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
