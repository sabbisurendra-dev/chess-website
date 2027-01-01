"use client";

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { PersonalBlunderPuzzle, SnapshotMeta, StoredGame } from "@/types/chess";
import { db, ensureSeeded } from "@/lib/storage/db";
import { fetchProfileSummary, syncChessComGames, type SyncProgress } from "@/lib/storage/sync";
import {
  DEFAULT_SNAPSHOT_USERNAME,
  fetchSnapshotGames,
  fetchSnapshotMeta,
  saveSnapshotDelta,
} from "@/lib/storage/snapshot";
import {
  analyzeGameWithStockfish,
  disposeBatchStockfishPool,
  scanOpeningMovesWithStockfish,
} from "@/lib/chess/stockfish";
import { classifyBlunderMotif } from "@/lib/chess/coach";
import { STUDY_DROP_THRESHOLD_CP } from "@/lib/chess/classifier";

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
  snapshotLoading: boolean;
  snapshotMeta: SnapshotMeta | null;
  snapshotSaveStatus: string;
  clearSnapshotSaveStatus: () => void;
  memoryGames: StoredGame[];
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
  persistGamesToSnapshot: (gamesToPersist: StoredGame[]) => Promise<void>;
}

const SyncAndScanContext = createContext<SyncAndScanContextValue | null>(null);

function extractBlundersFromStudyMistakes(games: StoredGame[]): PersonalBlunderPuzzle[] {
  const out: PersonalBlunderPuzzle[] = [];
  for (const g of games) {
    const mistakes = g.studyMistakes || [];
    for (const ply of mistakes) {
      if ((ply.cpLoss || 0) < STUDY_DROP_THRESHOLD_CP) continue;
      if (!ply.bestMoveUci || ply.bestMoveUci === ply.moveUci) continue;
      out.push({
        id: `${g.id}-ply-${ply.ply}`,
        gameId: g.id,
        gameUrl: g.url,
        playedAt: g.endTime,
        userColor: g.userColor,
        fen: ply.fenBefore,
        bestMoveUci: ply.bestMoveUci,
        bestMoveSan: ply.bestMoveSan || ply.bestMoveUci,
        playedMoveSan: ply.moveSan,
        pvSan: ply.pvSan || [],
        cpLoss: Math.min(1000, Math.round(ply.cpLoss)),
        motif: ply.motif || classifyBlunderMotif({
          fenBefore: ply.fenBefore,
          fenAfter: ply.fenAfter,
          moveUci: ply.moveUci,
          bestMoveUci: ply.bestMoveUci,
          pvSan: ply.pvSan || [],
          refutationPvSan: ply.refutationPvSan || [],
          moverColor: g.userColor,
          phase: ply.phase,
        }),
        openingName: g.ecoName,
        coachExplanation: ply.shortSummary || ply.coachExplanation || `Better was ${ply.bestMoveSan}.`,
        solvedCount: 0,
        failedCount: 0,
      });
    }
  }
  return out;
}

export function SyncAndScanProvider({ children }: { children: React.ReactNode }) {
  const [username, setUsername] = useState(DEFAULT_SNAPSHOT_USERNAME);
  const [gamesCount, setGamesCount] = useState(0);
  const [syncedMonthsCount, setSyncedMonthsCount] = useState(0);
  const [totalArchivesAvailable, setTotalArchivesAvailable] = useState(0);
  const [initialized, setInitialized] = useState(false);

  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [snapshotMeta, setSnapshotMeta] = useState<SnapshotMeta | null>(null);
  const [snapshotSaveStatus, setSnapshotSaveStatus] = useState("");
  const [memoryGames, setMemoryGames] = useState<StoredGame[]>([]);

  const [syncState, setSyncState] = useState<SyncProgress | null>(null);
  const [syncError, setSyncError] = useState("");
  const [scanState, setScanState] = useState<ScanState | null>(null);
  const [dataVersion, setDataVersion] = useState(0);
  const [promptDismissed, setPromptDismissed] = useState(false);

  const syncAbortRef = useRef<AbortController | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);
  const userPausedScanRef = useRef(false);
  const activeUsernameRef = useRef(DEFAULT_SNAPSHOT_USERNAME);
  const bootstrapDoneRef = useRef(false);

  const refreshMeta = useCallback(async (explicitUser?: string) => {
    await ensureSeeded();
    const s = await db.settings.get("singleton").catch(() => undefined);
    const u = (explicitUser || s?.chessComUsername || DEFAULT_SNAPSHOT_USERNAME).toLowerCase();
    activeUsernameRef.current = u;
    setUsername(u);

    const [gCount, cached] = await Promise.all([
      db.games.where("username").equals(u).count().catch(() => 0),
      db.profileCache.get(u).catch(() => undefined),
    ]);
    const userSynced = (s?.syncedMonths || []).filter((m) => m.startsWith(`${u}:`)).length;
    const avail =
      cached?.archives?.length || (s?.chessComUsername === u ? s?.totalArchivesAvailable || 0 : 0);

    setGamesCount(gCount);
    setSyncedMonthsCount(userSynced);
    setTotalArchivesAvailable(avail);
  }, []);

  const persistGamesToSnapshot = useCallback(async (gamesToPersist: StoredGame[]) => {
    const u = activeUsernameRef.current;
    if (u !== DEFAULT_SNAPSHOT_USERNAME) return;
    try {
      setSnapshotSaveStatus("Saving latest All / 90d / 30d snapshots...");
      const [s, cached] = await Promise.all([
        db.settings.get("singleton").catch(() => undefined),
        db.profileCache.get(u).catch(() => undefined),
      ]);
      const meta = await saveSnapshotDelta({
        username: u,
        games: gamesToPersist,
        syncedMonths: s?.syncedMonths || [],
        totalArchivesAvailable: cached?.archives?.length || s?.totalArchivesAvailable || 0,
        profile: cached?.profile,
        stats: cached?.stats,
      });
      if (meta) {
        setSnapshotMeta(meta);
        await db.settings
          .update("singleton", { snapshotUpdatedAt: meta.updatedAt })
          .catch(() => {});
        setSnapshotSaveStatus(
          `Saved latest snapshots · All (${meta.counts.all}) · 90d (${meta.counts["90d"]}) · 30d (${meta.counts["30d"]})`
        );
      } else {
        setSnapshotSaveStatus("");
      }
    } catch {
      setSnapshotSaveStatus("Couldn't update cloud snapshot — changes remain saved in this browser.");
    }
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
        db.games.where("username").equals(u).reverse().sortBy("endTime").catch(() => [] as StoredGame[]),
        db.nodes.toArray().catch(() => []),
      ]);
      const nodesMap = new Map(nodes.map((n) => [n.normFen, n]));
      const cutoffSec = Math.floor(Date.now() / 1000) - 90 * 86400;

      const openingTargets =
        opts.kind === "openings" || opts.kind === "full"
          ? allGames.filter((g) => {
              if (opts.scope === "3m" && g.endTime < cutoffSec) return false;
              return !g.analyzed && !g.openingScanned && g.studyMistakes === undefined && !(g.openingReviewMoves?.length);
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
      const newlyAnalyzedBatch: StoredGame[] = [];

      const flushBatch = async () => {
        if (u !== DEFAULT_SNAPSHOT_USERNAME || newlyAnalyzedBatch.length === 0) return;
        const chunk = newlyAnalyzedBatch.splice(0, newlyAnalyzedBatch.length);
        await persistGamesToSnapshot(chunk);
      };

      try {
        // Phase 1: Lightning-fast Moves 1–10 pass (depth 8)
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

        // Phase 2: Full-game macro pass (depth 9)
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
                studyMistakes: res.studyMistakes,
              };
              await db.games.put(updated);
              if (res.extractedBlunders.length > 0) {
                await db.personalBlunders.bulkPut(res.extractedBlunders);
              }
              newlyAnalyzedBatch.push(updated);
              setMemoryGames((prev) => {
                if (prev.length === 0) return prev;
                const next = prev.map((x) => (x.id === updated.id ? updated : x));
                return next;
              });
              setDataVersion((v) => v + 1);
              window.dispatchEvent(
                new CustomEvent("chess-os-games-updated", { detail: { username: u } })
              );

              if (newlyAnalyzedBatch.length >= 15) {
                await flushBatch();
              }
            } catch {
              if (ctrl.signal.aborted) break;
            }
          }
        }

        await flushBatch();
      } finally {
        if (scanAbortRef.current === ctrl) {
          scanAbortRef.current = null;
          setScanState(null);
          disposeBatchStockfishPool();
        }
      }
    },
    [persistGamesToSnapshot]
  );

  const startSync = useCallback(
    async (opts?: { username?: string; mode?: "recent" | "full" }) => {
      const targetUser = (opts?.username || activeUsernameRef.current || DEFAULT_SNAPSHOT_USERNAME)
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
        setMemoryGames([]);
        setSnapshotMeta(null);
        await db.settings.update("singleton", { chessComUsername: targetUser }).catch(() => {});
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

        const unanalyzedCount = await db.games
          .where("username")
          .equals(targetUser)
          .filter((g) => !g.analyzed)
          .count()
          .catch(() => 0);

        // Scan ONLY unanalyzed games; never rescan an already-analyzed archive
        if (unanalyzedCount > 0 && !ctrl.signal.aborted && !userPausedScanRef.current) {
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
      await ensureSeeded().catch(() => {});
      const params = new URLSearchParams(window.location.search);
      const paramUser = params.get("user")?.trim().toLowerCase() || "";
      const s = await db.settings.get("singleton").catch(() => undefined);
      const u = (paramUser || s?.chessComUsername || DEFAULT_SNAPSHOT_USERNAME).toLowerCase();

      if (paramUser && s?.chessComUsername !== paramUser) {
        await db.settings.update("singleton", { chessComUsername: paramUser }).catch(() => {});
        window.dispatchEvent(
          new CustomEvent("chess-os-user-changed", { detail: { username: paramUser } })
        );
      }

      activeUsernameRef.current = u;
      setUsername(u);

      const [gCount, cached] = await Promise.all([
        db.games.where("username").equals(u).count().catch(() => 0),
        db.profileCache.get(u).catch(() => undefined),
      ]);
      const userSynced = (s?.syncedMonths || []).filter((m) => m.startsWith(`${u}:`)).length;
      const avail =
        cached?.archives?.length || (s?.chessComUsername === u ? s?.totalArchivesAvailable || 0 : 0);

      if (!mounted) return;
      setGamesCount(gCount);
      setSyncedMonthsCount(userSynced);
      setTotalArchivesAvailable(avail);

      // Default account (`ssaabbbbii`): hydrate instantaneously from saved snapshot WITHOUT rescanning!
      if (u === DEFAULT_SNAPSHOT_USERNAME) {
        const meta = await fetchSnapshotMeta(u);
        if (!mounted) return;
        if (meta) {
          setSnapshotMeta(meta);
          const localUpdatedAt = s?.snapshotUpdatedAt || 0;
          const needsHydrate =
            gCount === 0 || meta.updatedAt > localUpdatedAt || gCount < meta.counts.all;

          if (needsHydrate && meta.files?.all) {
            setSnapshotLoading(true);
            setInitialized(true);
            try {
              const payload = await fetchSnapshotGames(meta.files.all);
              if (!mounted) return;
              const hydratedGames = payload.games || [];
              setMemoryGames(hydratedGames);
              setGamesCount(hydratedGames.length);
              setSyncedMonthsCount(meta.syncedMonths.length);
              setTotalArchivesAvailable(meta.totalArchivesAvailable);
              setSnapshotLoading(false);
              setDataVersion((v) => v + 1);
              window.dispatchEvent(
                new CustomEvent("chess-os-games-updated", { detail: { username: u } })
              );

              // Persist locally in IndexedDB in the background (Safari Private Browsing safety)
              void (async () => {
                try {
                  const CHUNK = 500;
                  const yieldTick = () => new Promise<void>((r) => setTimeout(r, 0));
                  for (let i = 0; i < hydratedGames.length; i += CHUNK) {
                    await db.games.bulkPut(hydratedGames.slice(i, i + CHUNK));
                    await yieldTick();
                  }

                  // Seed only the most recent mistakes as personal puzzles (preserve solve progress)
                  const existingBlunders = await db.personalBlunders.toArray().catch(() => []);
                  const existingById = new Map(existingBlunders.map((b) => [b.id, b]));
                  const extracted = extractBlundersFromStudyMistakes(hydratedGames)
                    .sort((a, b) => b.playedAt - a.playedAt)
                    .slice(0, 400);
                  const toInsert = extracted.filter((b) => !existingById.has(b.id));
                  for (let i = 0; i < toInsert.length; i += CHUNK) {
                    await db.personalBlunders.bulkPut(toInsert.slice(i, i + CHUNK));
                    await yieldTick();
                  }

                  if (payload.profile && payload.stats) {
                    await db.profileCache.put({
                      username: u,
                      profile: payload.profile,
                      stats: payload.stats,
                      archives: meta.syncedMonths.map((ym) => {
                        const cleanYm = ym.includes(":") ? ym.split(":")[1] : ym;
                        return `https://api.chess.com/pub/player/${u}/games/${cleanYm}`;
                      }),
                      updatedAt: meta.updatedAt,
                    });
                  }

                  const existingMonths = new Set(s?.syncedMonths || []);
                  for (const m of meta.syncedMonths) {
                    existingMonths.add(m.startsWith(`${u}:`) ? m : `${u}:${m}`);
                  }
                  await db.settings.update("singleton", {
                    chessComUsername: u,
                    lastSyncedAt: meta.updatedAt,
                    snapshotUpdatedAt: meta.updatedAt,
                    syncedMonths: [...existingMonths],
                    totalArchivesAvailable: meta.totalArchivesAvailable,
                  });
                } catch {
                  // Private-browsing fallback: memoryGames keeps everything working.
                }
              })();
            } catch {
              // If snapshot file download fails and we have nothing locally, fall back to recent sync
              if (gCount === 0) {
                await startSync({ username: u, mode: "recent" });
              }
            } finally {
              if (mounted) setSnapshotLoading(false);
            }
            return;
          }

          // Local IndexedDB already holds the latest snapshot!
          setInitialized(true);
          const unanalyzedCount = await db.games
            .where("username")
            .equals(u)
            .filter((g) => !g.analyzed)
            .count()
            .catch(() => 0);
          if (unanalyzedCount > 0) {
            void startScan({ scope: "all", kind: "full", isAuto: true });
          }
          return;
        }
      }

      // Non-default account OR missing snapshot fallback
      setInitialized(true);
      if (gCount === 0) {
        await startSync({ username: u, mode: "recent" });
      } else {
        fetchProfileSummary(u)
          .then(async (data) => {
            if (!mounted) return;
            const total = data.archives?.length || 0;
            setTotalArchivesAvailable(total);
            await db.settings.update("singleton", { totalArchivesAvailable: total }).catch(() => {});
          })
          .catch(() => {});

        const unanalyzedCount = await db.games
          .where("username")
          .equals(u)
          .filter((g) => !g.analyzed)
          .count()
          .catch(() => 0);
        if (unanalyzedCount > 0) {
          void startScan({ scope: "all", kind: "full", isAuto: true });
        }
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
        snapshotLoading,
        snapshotMeta,
        snapshotSaveStatus,
        clearSnapshotSaveStatus: () => setSnapshotSaveStatus(""),
        memoryGames,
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
        persistGamesToSnapshot,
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
