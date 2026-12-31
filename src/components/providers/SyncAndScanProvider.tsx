"use client";

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { StoredGame } from "@/types/chess";
import { db, ensureSeeded } from "@/lib/storage/db";
import { fetchProfileSummary, syncChessComGames, type SyncProgress } from "@/lib/storage/sync";
import {
  analyzeGameWithStockfish,
  disposeBatchStockfishPool,
  scanOpeningMovesWithStockfish,
} from "@/lib/chess/stockfish";

export interface ScanState {
  kind: "full" | "openings";
  scope: "all" | "3m";
  phaseLabel?: "Moves 1–10" | "Full Games";
  done: number;
  total: number;
  currentLabel?: string;
}

interface SyncAndScanContextValue {
  username: string;
  gamesCount: number;
  syncedMonthsCount: number;
  totalArchivesAvailable: number;
  isFullHistoryLoaded: boolean;
  initialized: boolean;
  syncState: SyncProgress | null;
  syncError: string;
  scanState: ScanState | null;
  dataVersion: number;
  promptDismissed: boolean;
  dismissPrompt: () => void;
  startSync: (opts?: { username?: string; mode?: "recent" | "full" }) => Promise<void>;
  pauseSync: () => void;
  startScan: (opts: { scope: "all" | "3m"; kind: "full" | "openings" }) => Promise<void>;
  pauseScan: () => void;
  refreshMeta: (explicitUser?: string) => Promise<void>;
}

const SyncAndScanContext = createContext<SyncAndScanContextValue | null>(null);

export function SyncAndScanProvider({ children }: { children: React.ReactNode }) {
  const [username, setUsername] = useState("ssaabbbbii");
  const [gamesCount, setGamesCount] = useState(0);
  const [syncedMonthsCount, setSyncedMonthsCount] = useState(0);
  const [totalArchivesAvailable, setTotalArchivesAvailable] = useState(0);
  const [initialized, setInitialized] = useState(false);

  const [syncState, setSyncState] = useState<SyncProgress | null>(null);
  const [syncError, setSyncError] = useState("");
  const [scanState, setScanState] = useState<ScanState | null>(null);
  const [dataVersion, setDataVersion] = useState(0);
  const [promptDismissed, setPromptDismissed] = useState(false);

  const syncAbortRef = useRef<AbortController | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);
  const userPausedScanRef = useRef(false);
  const activeUsernameRef = useRef("ssaabbbbii");
  const bootstrapDoneRef = useRef(false);

  const refreshMeta = useCallback(async (explicitUser?: string) => {
    await ensureSeeded();
    const s = await db.settings.get("singleton");
    const u = (explicitUser || s?.chessComUsername || "ssaabbbbii").toLowerCase();
    activeUsernameRef.current = u;
    setUsername(u);

    const [gCount, cached] = await Promise.all([
      db.games.where("username").equals(u).count(),
      db.profileCache.get(u),
    ]);
    const userSynced = (s?.syncedMonths || []).filter((m) => m.startsWith(`${u}:`)).length;
    const avail =
      cached?.archives?.length || (s?.chessComUsername === u ? s?.totalArchivesAvailable || 0 : 0);

    setGamesCount(gCount);
    setSyncedMonthsCount(userSynced);
    setTotalArchivesAvailable(avail);
  }, []);

  const pauseSync = useCallback(() => {
    syncAbortRef.current?.abort();
    syncAbortRef.current = null;
  }, []);

  const pauseScan = useCallback(() => {
    userPausedScanRef.current = true;
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    disposeBatchStockfishPool();
  }, []);

  const startScan = useCallback(
    async (opts: { scope: "all" | "3m"; kind: "full" | "openings"; isAuto?: boolean }) => {
      if (scanAbortRef.current) return;
      if (!opts.isAuto) {
        userPausedScanRef.current = false;
      } else if (userPausedScanRef.current) {
        return;
      }

      await ensureSeeded();

      const u = activeUsernameRef.current;
      const [allGames, nodes] = await Promise.all([
        db.games.where("username").equals(u).reverse().sortBy("endTime"),
        db.nodes.toArray(),
      ]);
      const nodesMap = new Map(nodes.map((n) => [n.normFen, n]));
      const cutoffSec = Math.floor(Date.now() / 1000) - 90 * 86400;

      const openingTargets =
        opts.kind === "openings" || opts.kind === "full"
          ? allGames.filter((g) => {
              if (opts.scope === "3m" && g.endTime < cutoffSec) return false;
              return !g.analyzed && !g.openingScanned && !(g.openingReviewMoves?.length);
            })
          : [];

      const fullTargets =
        opts.kind === "full"
          ? allGames.filter((g) => {
              if (opts.scope === "3m" && g.endTime < cutoffSec) return false;
              return !g.analyzed;
            })
          : [];

      if (openingTargets.length === 0 && fullTargets.length === 0) return;

      const ctrl = new AbortController();
      scanAbortRef.current = ctrl;

      try {
        // Phase 1: Lightning-fast Moves 1–10 pass (depth 8) so Opening Lab & Opening Drops populate immediately
        if (openingTargets.length > 0) {
          for (let i = 0; i < openingTargets.length; i++) {
            if (ctrl.signal.aborted) break;
            const g = openingTargets[i];
            setScanState({
              kind: "openings",
              scope: opts.scope,
              phaseLabel: "Moves 1–10",
              done: i,
              total: openingTargets.length,
              currentLabel: `vs ${g.opponentName}`,
            });

            try {
              const res = await scanOpeningMovesWithStockfish(g, nodesMap, {
                maxPlies: 20,
                depth: 8,
                concurrency: 4,
                reusePool: true,
                signal: ctrl.signal,
              });
              if (ctrl.signal.aborted) break;
              await db.games.put({
                ...g,
                openingScanned: true,
                openingReviewMoves: res.openingReviewMoves,
              });
              if (res.extractedOpeningBlunders.length > 0) {
                await db.personalBlunders.bulkPut(res.extractedOpeningBlunders);
              }
              setDataVersion((v) => v + 1);
              window.dispatchEvent(
                new CustomEvent("chess-os-games-updated", { detail: { username: u } })
              );
            } catch {
              if (ctrl.signal.aborted) break;
            }
          }
        }

        // Phase 2: Full-game macro pass (depth 9) so Mistake Patterns & Daily Practice fill automatically
        if (opts.kind === "full" && fullTargets.length > 0 && !ctrl.signal.aborted) {
          for (let i = 0; i < fullTargets.length; i++) {
            if (ctrl.signal.aborted) break;
            const g = fullTargets[i];
            setScanState({
              kind: "full",
              scope: opts.scope,
              phaseLabel: "Full Games",
              done: i,
              total: fullTargets.length,
              currentLabel: `vs ${g.opponentName}`,
            });

            try {
              const res = await analyzeGameWithStockfish(g, nodesMap, {
                depth: 9,
                multiPv: 1,
                concurrency: 4,
                reusePool: true,
                signal: ctrl.signal,
              });
              if (ctrl.signal.aborted) break;
              const updated: StoredGame = {
                ...g,
                analyzed: true,
                openingScanned: true,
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
              setDataVersion((v) => v + 1);
              window.dispatchEvent(
                new CustomEvent("chess-os-games-updated", { detail: { username: u } })
              );
            } catch {
              if (ctrl.signal.aborted) break;
            }
          }
        }
      } finally {
        if (scanAbortRef.current === ctrl) {
          scanAbortRef.current = null;
          setScanState(null);
          disposeBatchStockfishPool();
        }
      }
    },
    []
  );

  const startSync = useCallback(
    async (opts?: { username?: string; mode?: "recent" | "full" }) => {
      const targetUser = (opts?.username || activeUsernameRef.current || "ssaabbbbii")
        .trim()
        .toLowerCase();
      if (!targetUser) return;
      const mode = opts?.mode || "full";

      syncAbortRef.current?.abort();
      const ctrl = new AbortController();
      syncAbortRef.current = ctrl;
      setSyncError("");
      setPromptDismissed(false);

      const userSwitched = targetUser !== activeUsernameRef.current;
      activeUsernameRef.current = targetUser;
      setUsername(targetUser);

      if (userSwitched) {
        userPausedScanRef.current = false;
        scanAbortRef.current?.abort();
        scanAbortRef.current = null;
        disposeBatchStockfishPool();
        await db.settings.update("singleton", { chessComUsername: targetUser });
        window.dispatchEvent(
          new CustomEvent("chess-os-user-changed", { detail: { username: targetUser } })
        );
      }

      try {
        const result = await syncChessComGames({
          username: targetUser,
          mode,
          signal: ctrl.signal,
          onProgress: (p) => {
            setSyncState(p);
            if (p.totalArchivesAvailable > 0) {
              setTotalArchivesAvailable(p.totalArchivesAvailable);
            }
            setSyncedMonthsCount(p.syncedMonthsCount);
            setGamesCount(p.gamesTotalForUser);
          },
          onMonthSaved: () => {
            setDataVersion((v) => v + 1);
            window.dispatchEvent(
              new CustomEvent("chess-os-games-updated", { detail: { username: targetUser } })
            );
          },
        });
        setGamesCount(result.gamesTotal);
        setSyncedMonthsCount(result.syncedMonthsCount);
        setTotalArchivesAvailable(result.totalArchivesAvailable);
        setDataVersion((v) => v + 1);
        window.dispatchEvent(
          new CustomEvent("chess-os-games-updated", { detail: { username: targetUser } })
        );

        // Automatically scan all newly synced unscanned games so Opening Drops & Tactical Motifs populate without manual clicks
        if (result.gamesTotal > 0 && !ctrl.signal.aborted && !userPausedScanRef.current) {
          void startScan({ scope: "all", kind: "full", isAuto: true });
        }
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setSyncError(err instanceof Error ? err.message : "Failed to sync Chess.com games.");
        }
      } finally {
        if (syncAbortRef.current === ctrl) {
          syncAbortRef.current = null;
          setSyncState(null);
        }
      }
    },
    [startScan]
  );

  useEffect(() => {
    if (bootstrapDoneRef.current) return;
    bootstrapDoneRef.current = true;
    let mounted = true;

    (async () => {
      await ensureSeeded();
      const params = new URLSearchParams(window.location.search);
      const paramUser = params.get("user")?.trim().toLowerCase() || "";
      const s = await db.settings.get("singleton");
      const u = (paramUser || s?.chessComUsername || "ssaabbbbii").toLowerCase();

      if (paramUser && s?.chessComUsername !== paramUser) {
        await db.settings.update("singleton", { chessComUsername: paramUser });
        window.dispatchEvent(
          new CustomEvent("chess-os-user-changed", { detail: { username: paramUser } })
        );
      }

      activeUsernameRef.current = u;
      setUsername(u);

      const [gCount, cached] = await Promise.all([
        db.games.where("username").equals(u).count(),
        db.profileCache.get(u),
      ]);
      const userSynced = (s?.syncedMonths || []).filter((m) => m.startsWith(`${u}:`)).length;
      const avail =
        cached?.archives?.length || (s?.chessComUsername === u ? s?.totalArchivesAvailable || 0 : 0);

      if (!mounted) return;
      setGamesCount(gCount);
      setSyncedMonthsCount(userSynced);
      setTotalArchivesAvailable(avail);
      setInitialized(true);

      if (gCount === 0) {
        // First visit / Incognito: load the full last 3 months immediately with live feedback + auto-scan,
        // and surface the prominent prompt to Load Entire History (All Y Months).
        await startSync({ username: u, mode: "recent" });
      } else {
        // Silently refresh available archive count so we prompt if full history isn't loaded yet
        fetchProfileSummary(u)
          .then(async (data) => {
            if (!mounted) return;
            const total = data.archives?.length || 0;
            setTotalArchivesAvailable(total);
            await db.settings.update("singleton", { totalArchivesAvailable: total });
          })
          .catch(() => {});

        // Automatically scan any remaining unscanned games so top metrics never sit blank
        void startScan({ scope: "all", kind: "full", isAuto: true });
      }
    })();

    return () => {
      mounted = false;
    };
  }, [startSync, startScan]);

  const isFullHistoryLoaded =
    totalArchivesAvailable > 0 && syncedMonthsCount >= totalArchivesAvailable;

  return (
    <SyncAndScanContext.Provider
      value={{
        username,
        gamesCount,
        syncedMonthsCount,
        totalArchivesAvailable,
        isFullHistoryLoaded,
        initialized,
        syncState,
        syncError,
        scanState,
        dataVersion,
        promptDismissed,
        dismissPrompt: () => setPromptDismissed(true),
        startSync,
        pauseSync,
        startScan: (opts) => startScan({ ...opts, isAuto: false }),
        pauseScan,
        refreshMeta,
      }}
    >
      {children}
    </SyncAndScanContext.Provider>
  );
}

export function useSyncAndScan(): SyncAndScanContextValue {
  const ctx = useContext(SyncAndScanContext);
  if (!ctx) {
    throw new Error("useSyncAndScan must be used inside SyncAndScanProvider");
  }
  return ctx;
}
