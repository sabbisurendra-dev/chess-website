"use client";

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Clock,
  Cpu,
  Flame,
  GitBranch,
  History,
  RefreshCw,
  Sparkles,
  Swords,
  Zap,
} from "lucide-react";
import type {
  ChessComProfile,
  ChessComStats,
  OpeningSummary,
  PatternFamily,
  PersonalBlunderPuzzle,
  StoredGame,
} from "@/types/chess";
import { db, ensureSeeded } from "@/lib/storage/db";
import { fetchProfileSummary, syncChessComGames, type SyncProgress } from "@/lib/storage/sync";
import { analyzeGameWithStockfish } from "@/lib/chess/stockfish";
import {
  analyzePhaseAndClock,
  computeOpeningFrequencies,
  detectOpeningLeaks,
  isThrownWin,
} from "@/lib/chess/patternMiner";
import { useChessAi } from "@/components/ai/ChessAiProvider";

function DashboardContent() {
  const searchParams = useSearchParams();
  const paramUser = searchParams.get("user")?.trim().toLowerCase() || "";
  const { setContextState } = useChessAi();

  const [username, setUsername] = useState("ssaabbbbii");
  const [inputUser, setInputUser] = useState("ssaabbbbii");
  const [profile, setProfile] = useState<ChessComProfile | null>(null);
  const [stats, setStats] = useState<ChessComStats | null>(null);
  const [archivesCount, setArchivesCount] = useState(0);
  const [syncedMonthsCount, setSyncedMonthsCount] = useState(0);
  const [games, setGames] = useState<StoredGame[]>([]);
  const [families, setFamilies] = useState<PatternFamily[]>([]);
  const [openings, setOpenings] = useState<OpeningSummary[]>([]);
  const [dueCards, setDueCards] = useState(0);
  const [blunders, setBlunders] = useState<PersonalBlunderPuzzle[]>([]);
  const [syncState, setSyncState] = useState<SyncProgress | null>(null);
  const [syncError, setSyncError] = useState("");
  const [scanProgress, setScanProgress] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Recent Games Strip controls
  const [recentLimit, setRecentLimit] = useState(5);
  const [dateRange, setDateRange] = useState<"all" | "7d" | "30d" | string>("all");
  const [smartFilter, setSmartFilter] = useState<"all" | "thrown" | "quick-losses" | "unreviewed">("all");

  const loadLocalState = useCallback(async (activeUser?: string) => {
    await ensureSeeded();
    const s = await db.settings.get("singleton");
    const u = (activeUser || s?.chessComUsername || "ssaabbbbii").toLowerCase();
    setUsername(u);
    setInputUser(u);

    const [cached, userGames, fams, ops, bls, due] = await Promise.all([
      db.profileCache.get(u),
      db.games.where("username").equals(u).reverse().sortBy("endTime"),
      db.families.toArray(),
      db.openings.toArray(),
      db.personalBlunders.toArray(),
      db.drillCards.where("due").belowOrEqual(new Date().toISOString()).count(),
    ]);

    if (cached) {
      setProfile(cached.profile);
      setStats(cached.stats);
      setArchivesCount(cached.archives.length);
    } else {
      setProfile(null);
      setStats(null);
      setArchivesCount(0);
    }
    setSyncedMonthsCount(
      (s?.syncedMonths || []).filter((m) => m.startsWith(`${u}:`)).length
    );
    setGames(userGames);
    setFamilies(fams);
    setOpenings(ops);
    setBlunders(bls);
    setDueCards(due);

    return { user: u, gameCount: userGames.length, hasCache: Boolean(cached) };
  }, []);

  const runSync = useCallback(
    async (targetUser: string, mode: "recent" | "full") => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setSyncError("");
      try {
        await syncChessComGames({
          username: targetUser,
          mode,
          recentMonthCount: 3,
          signal: ctrl.signal,
          onProgress: (p) => setSyncState(p),
        });
        window.dispatchEvent(new CustomEvent("chess-os-user-changed", { detail: { username: targetUser } }));
        await loadLocalState(targetUser);
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setSyncError(err instanceof Error ? err.message : "Sync failed.");
        }
      } finally {
        setSyncState(null);
      }
    },
    [loadLocalState]
  );

  useEffect(() => {
    let mounted = true;
    (async () => {
      await ensureSeeded();
      if (paramUser) {
        await db.settings.update("singleton", { chessComUsername: paramUser });
        window.dispatchEvent(new CustomEvent("chess-os-user-changed", { detail: { username: paramUser } }));
      }
      const info = await loadLocalState(paramUser || undefined);
      if (!mounted) return;
      if (!info.hasCache || info.gameCount === 0) {
        await runSync(info.user, "recent");
      } else {
        fetchProfileSummary(info.user)
          .then((d) => {
            if (!mounted) return;
            setProfile(d.profile);
            setStats(d.stats);
            setArchivesCount(d.archives.length);
          })
          .catch(() => {});
      }
    })();
    return () => {
      mounted = false;
      abortRef.current?.abort();
    };
  }, [loadLocalState, runSync, paramUser]);

  useEffect(() => {
    setContextState({ pageName: "Dashboard", username, activeGame: null, activeAnalyzedPly: undefined });
  }, [username, setContextState]);

  const leaks = useMemo(() => detectOpeningLeaks(games, 2).slice(0, 5), [games]);
  const diagnostics = useMemo(() => analyzePhaseAndClock(games), [games]);
  const frequencies = useMemo(
    () => computeOpeningFrequencies(games, families, openings),
    [games, families, openings]
  );

  const sortedFamilies = useMemo(() => {
    return [...families].sort((a, b) => {
      const fa = frequencies.byFamilyId[a.id]?.games || 0;
      const fb = frequencies.byFamilyId[b.id]?.games || 0;
      return fb - fa;
    });
  }, [families, frequencies]);

  const availableMonths = useMemo(() => {
    const set = new Set<string>();
    for (const g of games) {
      if (g.yearMonth && g.yearMonth !== "custom") set.add(g.yearMonth);
    }
    return [...set].sort().reverse();
  }, [games]);

  const filteredRecentGames = useMemo(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    return games.filter((g) => {
      if (dateRange === "7d" && nowSec - g.endTime > 7 * 86400) return false;
      if (dateRange === "30d" && nowSec - g.endTime > 30 * 86400) return false;
      if (dateRange !== "all" && dateRange !== "7d" && dateRange !== "30d" && g.yearMonth !== dateRange) {
        return false;
      }
      if (smartFilter === "thrown" && !isThrownWin(g, 300)) return false;
      if (smartFilter === "quick-losses" && !(g.result === "loss" && g.movesSan.length <= 40)) return false;
      if (smartFilter === "unreviewed" && g.analyzed) return false;
      return true;
    });
  }, [games, dateRange, smartFilter]);

  const visibleRecentGames = filteredRecentGames.slice(0, recentLimit);
  const latestGame = games[0];

  const handleUsernameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = inputUser.trim().toLowerCase();
    if (!clean) return;
    setRecentLimit(5);
    await db.settings.update("singleton", { chessComUsername: clean });
    window.dispatchEvent(new CustomEvent("chess-os-user-changed", { detail: { username: clean } }));
    await runSync(clean, "recent");
  };

  const handleFastScanRecent = async () => {
    if (scanProgress) return;
    const targets = games.filter((g) => !g.analyzed).slice(0, 20);
    if (targets.length === 0) return;
    const nodes = await db.nodes.toArray();
    const nodesMap = new Map(nodes.map((n) => [n.normFen, n]));

    for (let i = 0; i < targets.length; i++) {
      const g = targets[i];
      setScanProgress(`Scanning ${i + 1}/${targets.length}...`);
      try {
        const res = await analyzeGameWithStockfish(g, nodesMap, { depth: 10, multiPv: 1 });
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
        // continue
      }
    }
    setScanProgress(null);
    await loadLocalState(username);
  };

  const interactiveInsights = useMemo(() => {
    const items: {
      id: string;
      title: string;
      detail: string;
      cta: string;
      href: string;
      tone: "amber" | "rose" | "sky" | "emerald";
      icon: typeof Clock;
    }[] = [];

    if (diagnostics.winsByColor.white.games > 0 && diagnostics.winsByColor.black.games > 0) {
      const diff = diagnostics.winsByColor.white.winRate - diagnostics.winsByColor.black.winRate;
      if (diff >= 6) {
        items.push({
          id: "color-gap",
          title: `Black trails White by ${diff}%`,
          detail: `White ${diagnostics.winsByColor.white.winRate}% vs Black ${diagnostics.winsByColor.black.winRate}%. Sharpen your Black replies.`,
          cta: "Train Black Openings →",
          href: "/openings",
          tone: "sky",
          icon: GitBranch,
        });
      } else if (diff <= -6) {
        items.push({
          id: "color-gap-w",
          title: `White trails Black by ${Math.abs(diff)}%`,
          detail: `Black ${diagnostics.winsByColor.black.winRate}% vs White ${diagnostics.winsByColor.white.winRate}%. Polish 1.e4 lines.`,
          cta: "Train White Openings →",
          href: "/openings",
          tone: "sky",
          icon: GitBranch,
        });
      }
    }

    if (diagnostics.timeTroubleLosses > 0) {
      items.push({
        id: "time-trouble",
        title: `${diagnostics.timeTroubleLosses} Time-Trouble Losses`,
        detail: "Lost with < 20s left. Drilling your opening moves saves crucial minutes.",
        cta: "Practice Opening Drills →",
        href: "/practice?tab=drills",
        tone: "amber",
        icon: Clock,
      });
    }

    if (diagnostics.quickLossesUnder20Moves > 0) {
      items.push({
        id: "quick-losses",
        title: `${diagnostics.quickLossesUnder20Moves} Quick Losses (≤20 moves)`,
        detail: "Games decided early — spot the trap and save the refutation to Prep.",
        cta: "Inspect Quick Losses →",
        href: "/games?filter=quick-losses",
        tone: "rose",
        icon: Zap,
      });
    }

    const thrownCount = games.filter((g) => isThrownWin(g, 300)).length;
    if (thrownCount > 0) {
      items.push({
        id: "thrown-wins",
        title: `${thrownCount} Thrown Wins (+3/+5 → Lost)`,
        detail: "You had a winning position and let it slip. Review turning points.",
        cta: "Review Thrown Wins →",
        href: "/games?filter=thrown",
        tone: "amber",
        icon: Flame,
      });
    }

    return items.slice(0, 3);
  }, [diagnostics, games]);

  const rapidRating = stats?.chess_rapid?.last?.rating;
  const rapidRecord = stats?.chess_rapid?.record;
  const blitzRating = stats?.chess_blitz?.last?.rating;
  const blitzPeak = stats?.chess_blitz?.best?.rating;
  const tacticsPeak = stats?.tactics?.highest?.rating;
  const openingsById = useMemo(() => new Map(openings.map((o) => [o.id, o])), [openings]);

  return (
    <div className="space-y-6">
      {/* Top Player Sync & Profile Banner */}
      <section
        className="rounded-2xl border p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        <div className="space-y-1.5">
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
              Chess.com Connected
            </span>
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight">
              Welcome back, <span className="font-mono text-emerald-400">{username}</span>
            </h1>
          </div>
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Review your Chess.com games for free, spot your biggest opening leaks, and train the positions that win you rating.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 flex-wrap">
          {latestGame && (
            <Link
              href={`/games?game=${encodeURIComponent(latestGame.id)}`}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold"
            >
              <Swords className="w-4 h-4" />
              <span>Review Last Game</span>
            </Link>
          )}

          <form onSubmit={handleUsernameSubmit} className="flex gap-1.5">
            <input
              type="text"
              value={inputUser}
              onChange={(e) => setInputUser(e.target.value)}
              aria-label="Chess.com username"
              placeholder="Chess.com ID"
              className="rounded-lg border px-3 py-2 text-sm font-mono w-32"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
            />
            <button
              type="submit"
              disabled={Boolean(syncState)}
              className="px-3 py-2 rounded-lg border text-sm font-medium hover:bg-white/5 cursor-pointer disabled:opacity-50"
              style={{ borderColor: "var(--border)" }}
            >
              Switch
            </button>
          </form>

          <button
            type="button"
            disabled={Boolean(syncState)}
            onClick={() => runSync(username, "recent")}
            className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border text-sm font-medium hover:bg-white/5 cursor-pointer disabled:opacity-50"
            style={{ borderColor: "var(--border)" }}
          >
            <RefreshCw className={`w-4 h-4 ${syncState ? "animate-spin" : ""}`} />
            <span>Sync Latest</span>
          </button>

          <button
            type="button"
            disabled={Boolean(syncState)}
            onClick={() => runSync(username, "full")}
            className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border text-sm font-medium hover:bg-white/5 cursor-pointer disabled:opacity-50"
            style={{ borderColor: "var(--border)" }}
            title="Fetch all monthly archives from Chess.com"
          >
            <History className="w-4 h-4" />
            <span>All ({archivesCount || "..."})</span>
          </button>
        </div>
      </section>

      {/* Sync Progress / Error */}
      {syncState && (
        <div
          className="rounded-xl border p-3.5 flex items-center justify-between gap-4"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <div className="space-y-1 flex-1">
            <div className="text-xs font-medium flex items-center justify-between">
              <span>
                {syncState.phase === "profile"
                  ? `Fetching Chess.com archives for ${username}...`
                  : `Syncing month ${syncState.currentMonthLabel || ""} (${syncState.completedMonths}/${syncState.totalMonths}) — ${syncState.gamesAdded} games`}
              </span>
              <span>
                {syncState.totalMonths > 0
                  ? Math.round((syncState.completedMonths / syncState.totalMonths) * 100)
                  : 0}
                %
              </span>
            </div>
            <div className="h-2 rounded-full overflow-hidden" style={{ backgroundColor: "var(--surface-2)" }}>
              <div
                className="h-full bg-emerald-500 transition-all duration-200"
                style={{
                  width: `${
                    syncState.totalMonths > 0
                      ? Math.max(8, (syncState.completedMonths / syncState.totalMonths) * 100)
                      : 15
                  }%`,
                }}
              />
            </div>
          </div>
          <button
            type="button"
            onClick={() => abortRef.current?.abort()}
            className="px-3 py-1 rounded-lg border text-xs cursor-pointer"
            style={{ borderColor: "var(--border)" }}
          >
            Pause
          </button>
        </div>
      )}

      {syncError && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {syncError}
        </div>
      )}

      {/* KPI Metrics Grid */}
      <section className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="rounded-xl border p-4" style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}>
          <div className="text-xs font-medium" style={{ color: "var(--muted)" }}>Rapid Rating</div>
          <div className="text-2xl font-bold mt-1 font-mono">{rapidRating ?? "—"}</div>
          <div className="text-[11px] mt-1" style={{ color: "var(--muted)" }}>
            {rapidRecord ? `${rapidRecord.win}W · ${rapidRecord.loss}L · ${rapidRecord.draw}D` : "Chess.com Rapid"}
          </div>
        </div>

        <div className="rounded-xl border p-4" style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}>
          <div className="text-xs font-medium" style={{ color: "var(--muted)" }}>Blitz Rating</div>
          <div className="text-2xl font-bold mt-1 font-mono">{blitzRating ?? "—"}</div>
          <div className="text-[11px] mt-1" style={{ color: "var(--muted)" }}>Peak: {blitzPeak ?? "—"}</div>
        </div>

        <div className="rounded-xl border p-4" style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}>
          <div className="text-xs font-medium" style={{ color: "var(--muted)" }}>Tactics Peak</div>
          <div className="text-2xl font-bold mt-1 font-mono text-amber-400">{tacticsPeak ?? "—"}</div>
          <div className="text-[11px] mt-1" style={{ color: "var(--muted)" }}>{blunders.length} personal blunders saved</div>
        </div>

        <div className="rounded-xl border p-4" style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}>
          <div className="text-xs font-medium" style={{ color: "var(--muted)" }}>Synced Games</div>
          <div className="text-2xl font-bold mt-1 font-mono text-emerald-400">{games.length}</div>
          <div className="text-[11px] mt-1" style={{ color: "var(--muted)" }}>
            {syncedMonthsCount}/{archivesCount || "?"} months · {diagnostics.analyzedGames} reviewed
          </div>
        </div>

        <div className="rounded-xl border p-4 col-span-2 lg:col-span-1" style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}>
          <div className="text-xs font-medium" style={{ color: "var(--muted)" }}>Daily Opening Drills</div>
          <div className="text-2xl font-bold mt-1 font-mono text-sky-400">{dueCards}</div>
          <Link href="/practice?tab=drills" className="text-[11px] text-sky-400 hover:underline inline-flex items-center gap-1 mt-1">
            {dueCards} positions ready today <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
      </section>

      {/* Main Action Grid: Top Opening Leaks + Interactive Coach Insights */}
      <section className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        {/* Top Opening Leaks */}
        <div
          className="xl:col-span-2 rounded-2xl border p-5 space-y-4"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <h2 className="text-base font-bold flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400" />
                <span>Top Opening Leaks</span>
              </h2>
              <p className="text-xs mt-0.5" style={{ color: "var(--muted)" }}>
                Ranked by frequency × win-rate deficit across your {games.length} games.
              </p>
            </div>
            <Link
              href="/games?tab=patterns"
              className="text-xs text-emerald-400 hover:underline flex items-center gap-1"
            >
              All Openings <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>

          {leaks.length === 0 ? (
            <div className="text-sm py-8 text-center" style={{ color: "var(--muted)" }}>
              Sync games above to identify your biggest opening leaks.
            </div>
          ) : (
            <div className="space-y-2.5">
              {leaks.map((leak, idx) => {
                const winPct = (leak.wins / leak.games) * 100;
                const drawPct = (leak.draws / leak.games) * 100;
                const lossPct = (leak.losses / leak.games) * 100;
                return (
                  <div
                    key={`${leak.userColor}-${leak.ecoName}`}
                    className="rounded-xl border p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`px-2 py-0.5 rounded text-[11px] font-semibold uppercase ${
                            leak.userColor === "white"
                              ? "bg-slate-100 text-slate-900"
                              : "bg-slate-800 text-slate-100 border border-slate-600"
                          }`}
                        >
                          {leak.userColor}
                        </span>
                        <span className="font-semibold text-sm truncate" title={leak.ecoName}>
                          {leak.ecoName}
                        </span>
                        {idx === 0 && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-500/20 text-rose-300 border border-rose-500/30">
                            Biggest Leak
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-3 text-xs">
                        <div className="w-36 h-2 rounded-full overflow-hidden flex bg-slate-800 shrink-0">
                          <div className="bg-emerald-500" style={{ width: `${winPct}%` }} />
                          <div className="bg-slate-400" style={{ width: `${drawPct}%` }} />
                          <div className="bg-rose-500" style={{ width: `${lossPct}%` }} />
                        </div>
                        <span className="font-mono font-semibold text-amber-300">{leak.winRate}%</span>
                        <span className="font-mono text-[11px]" style={{ color: "var(--muted)" }}>
                          {leak.games} games ({leak.wins}W-{leak.draws}D-{leak.losses}L)
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <Link
                        href={`/games?game=${encodeURIComponent(leak.recentGameId)}`}
                        className="text-xs px-3 py-1.5 rounded-lg bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 font-semibold"
                      >
                        Review Loss
                      </Link>
                      <Link
                        href="/openings"
                        className="text-xs px-3 py-1.5 rounded-lg border hover:bg-white/5"
                        style={{ borderColor: "var(--border)" }}
                      >
                        Prep
                      </Link>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Pattern & Habit Snapshot + Interactive Coach Insights */}
        <div
          className="rounded-2xl border p-5 space-y-4"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <h2 className="text-base font-bold flex items-center gap-2">
            <Activity className="w-4 h-4 text-emerald-400" />
            <span>Pattern &amp; Habit Snapshot</span>
          </h2>

          <div className="grid grid-cols-2 gap-2.5 text-xs">
            <div className="rounded-lg p-3 border" style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}>
              <div style={{ color: "var(--muted)" }}>White Score</div>
              <div className="text-lg font-bold font-mono mt-0.5">{diagnostics.winsByColor.white.winRate}%</div>
              <div style={{ color: "var(--muted)" }}>{diagnostics.winsByColor.white.games} games</div>
            </div>
            <div className="rounded-lg p-3 border" style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}>
              <div style={{ color: "var(--muted)" }}>Black Score</div>
              <div className="text-lg font-bold font-mono mt-0.5">{diagnostics.winsByColor.black.winRate}%</div>
              <div style={{ color: "var(--muted)" }}>{diagnostics.winsByColor.black.games} games</div>
            </div>
            <div className="rounded-lg p-3 border" style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}>
              <div style={{ color: "var(--muted)" }}>Time-Trouble Losses</div>
              <div className="text-lg font-bold font-mono mt-0.5 text-amber-400">{diagnostics.timeTroubleLosses}</div>
              <div style={{ color: "var(--muted)" }}>&lt; 20s remaining</div>
            </div>
            <div className="rounded-lg p-3 border" style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}>
              <div style={{ color: "var(--muted)" }}>Quick Losses</div>
              <div className="text-lg font-bold font-mono mt-0.5 text-rose-400">{diagnostics.quickLossesUnder20Moves}</div>
              <div style={{ color: "var(--muted)" }}>&le; 20 moves</div>
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wide" style={{ color: "var(--muted)" }}>
              Interactive Coach Insights
            </div>
            {interactiveInsights.length > 0 ? (
              <div className="space-y-2">
                {interactiveInsights.map((ins) => {
                  const Icon = ins.icon;
                  return (
                    <Link
                      key={ins.id}
                      href={ins.href}
                      className="block p-3 rounded-xl border hover:border-emerald-500/50 transition-colors space-y-1"
                      style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                    >
                      <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                        <span className="flex items-center gap-1.5">
                          <Icon className="w-3.5 h-3.5 text-emerald-400" />
                          <span>{ins.title}</span>
                        </span>
                      </div>
                      <p className="text-[11px] leading-relaxed" style={{ color: "var(--muted)" }}>
                        {ins.detail}
                      </p>
                      <div className="text-[11px] font-semibold text-emerald-400">{ins.cta}</div>
                    </Link>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs" style={{ color: "var(--muted)" }}>
                Run a quick Stockfish scan below to uncover phase-specific habits and thrown wins.
              </p>
            )}
          </div>
        </div>
      </section>

      {/* Pattern-Clubbed Opening Systems (Sorted by Game Frequency) */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-emerald-400" />
              <span>Your Pattern-Clubbed Openings</span>
            </h2>
            <p className="text-xs" style={{ color: "var(--muted)" }}>
              Sorted by how often you actually play them.
            </p>
          </div>
          <Link href="/openings" className="text-xs text-emerald-400 hover:underline flex items-center gap-1">
            Open Prep Studio <ArrowRight className="w-3.5 h-3.5" />
          </Link>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {sortedFamilies.map((fam) => {
            const stat = frequencies.byFamilyId[fam.id];
            return (
              <Link
                key={fam.id}
                href={`/openings?family=${encodeURIComponent(fam.id)}`}
                className="rounded-2xl border p-4 hover:border-emerald-500/50 transition-colors flex flex-col justify-between gap-3"
                style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
              >
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`px-2 py-0.5 rounded text-[11px] font-semibold uppercase ${
                        fam.color === "white"
                          ? "bg-slate-100 text-slate-900"
                          : "bg-slate-800 text-slate-100 border border-slate-600"
                      }`}
                    >
                      {fam.color}
                    </span>
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300">
                      {stat?.games || 0} games · {stat?.winRate || 0}% win
                    </span>
                  </div>
                  <h3 className="text-sm font-bold">{fam.name}</h3>
                  <div className="flex flex-wrap gap-1">
                    {fam.openingsIncluded.map((oid) => {
                      const op = openingsById.get(oid);
                      if (!op) return null;
                      return (
                        <span
                          key={oid}
                          className="px-2 py-0.5 rounded text-[11px] border"
                          style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)", color: "var(--muted)" }}
                        >
                          {op.name.split("—")[0].trim()}
                        </span>
                      );
                    })}
                  </div>
                </div>
                <div className="text-xs text-emerald-400 font-medium flex items-center gap-1">
                  <span>Explore Lines &amp; Plans</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </div>
              </Link>
            );
          })}
        </div>
      </section>

      {/* Recent Games — 1-Click Review Strip */}
      <section
        className="rounded-2xl border p-5 space-y-4"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold flex items-center gap-2">
              <Swords className="w-4 h-4 text-emerald-400" />
              <span>Recent Games — 1-Click Review</span>
            </h2>
            <p className="text-xs mt-0.5" style={{ color: "var(--muted)" }}>
              Showing your latest games. Spot thrown wins or jump straight into Stockfish analysis.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={dateRange}
              onChange={(e) => {
                setDateRange(e.target.value);
                setRecentLimit(5);
              }}
              className="rounded-lg border px-2.5 py-1.5 text-xs"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
              aria-label="Filter recent games by date"
            >
              <option value="all">All Time</option>
              <option value="7d">Last 7 Days</option>
              <option value="30d">Last 30 Days</option>
              {availableMonths.map((ym) => (
                <option key={ym} value={ym}>
                  Month: {ym}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={handleFastScanRecent}
              disabled={Boolean(scanProgress)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold hover:bg-white/5 cursor-pointer disabled:opacity-50"
              style={{ borderColor: "var(--border)" }}
            >
              <Cpu className={`w-3.5 h-3.5 text-emerald-400 ${scanProgress ? "animate-spin" : ""}`} />
              <span>{scanProgress || "Fast-Scan Last 20"}</span>
            </button>
          </div>
        </div>

        {/* Highlight Pills */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: "all", label: "All Recent" },
              { id: "thrown", label: "Thrown Wins (+3/+5 → Lost)" },
              { id: "quick-losses", label: "Quick Losses (≤20m)" },
              { id: "unreviewed", label: "Unreviewed" },
            ] as const
          ).map((pill) => (
            <button
              key={pill.id}
              type="button"
              onClick={() => {
                setSmartFilter(pill.id);
                setRecentLimit(5);
              }}
              className={`px-3 py-1 rounded-full text-xs font-medium border cursor-pointer ${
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

        {visibleRecentGames.length === 0 ? (
          <div className="rounded-xl border p-6 text-center space-y-2" style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}>
            <p className="text-xs" style={{ color: "var(--muted)" }}>
              {smartFilter === "thrown"
                ? "No analyzed Thrown Wins found yet. Click 'Fast-Scan Last 20' above to scan your recent games."
                : "No games match this filter."}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {visibleRecentGames.map((g) => {
              const thrown = isThrownWin(g, 300);
              return (
                <div
                  key={g.id}
                  className="rounded-xl border px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span
                      className={`px-2 py-0.5 rounded text-[11px] font-bold uppercase shrink-0 ${
                        g.result === "win"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : g.result === "draw"
                            ? "bg-slate-500/20 text-slate-300"
                            : "bg-rose-500/20 text-rose-300"
                      }`}
                    >
                      {g.result}
                    </span>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold truncate flex items-center gap-2">
                        <span>vs {g.opponentName} ({g.opponentRating || "?"})</span>
                        {thrown && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/30">
                            Thrown Win
                          </span>
                        )}
                      </div>
                      <div className="text-xs truncate" style={{ color: "var(--muted)" }}>
                        {g.ecoName} · <span className="capitalize">{g.userColor}</span> ·{" "}
                        <span className="capitalize">{g.timeClass}</span> ·{" "}
                        {new Date(g.endTime * 1000).toLocaleDateString()}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    {g.analyzed && g.userAccuracy != null && (
                      <span className="text-xs font-mono text-emerald-400 font-semibold">
                        {g.userAccuracy}% acc
                      </span>
                    )}
                    <Link
                      href={`/games?game=${encodeURIComponent(g.id)}`}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold"
                    >
                      <span>Review</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="flex items-center justify-between pt-1">
          {filteredRecentGames.length > recentLimit ? (
            <button
              type="button"
              onClick={() => setRecentLimit((n) => n + 5)}
              className="px-3.5 py-1.5 rounded-lg border text-xs font-semibold hover:bg-white/5 cursor-pointer"
              style={{ borderColor: "var(--border)" }}
            >
              Show 5 more ({filteredRecentGames.length - recentLimit} remaining)
            </button>
          ) : (
            <span className="text-xs" style={{ color: "var(--muted)" }}>
              Showing {visibleRecentGames.length} of {filteredRecentGames.length} matching games
            </span>
          )}
          <Link href="/games" className="text-xs text-emerald-400 hover:underline flex items-center gap-1">
            Open Full Library <ArrowRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      </section>

      {profile?.url && (
        <div className="text-xs flex items-center gap-2" style={{ color: "var(--muted)" }}>
          <GitBranch className="w-3.5 h-3.5" />
          <span>
            Public Chess.com profile:{" "}
            <a
              href={profile.url}
              target="_blank"
              rel="noreferrer"
              className="text-emerald-400 hover:underline"
            >
              {profile.url}
            </a>
          </span>
        </div>
      )}
    </div>
  );
}

export default function DashboardPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm">Loading Chess OS Dashboard...</div>}>
      <DashboardContent />
    </Suspense>
  );
}
