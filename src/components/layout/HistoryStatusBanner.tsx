"use client";

import React from "react";
import { AlertCircle, Cpu, History, RefreshCw, X } from "lucide-react";
import { useSyncAndScan } from "@/components/providers/SyncAndScanProvider";

export function HistoryStatusBanner() {
  const {
    username,
    gamesCount,
    syncedMonthsCount,
    totalArchivesAvailable,
    isFullHistoryLoaded,
    initialized,
    snapshotLoading,
    snapshotSaveStatus,
    clearSnapshotSaveStatus,
    syncState,
    syncError,
    scanState,
    promptDismissed,
    dismissPrompt,
    startSync,
    pauseSync,
    pauseScan,
  } = useSyncAndScan();

  if (!initialized) return null;

  const showSnapshotBar = snapshotLoading;
  const showSnapshotSaved = Boolean(snapshotSaveStatus) && !snapshotLoading;
  const showSyncBar = Boolean(syncState);
  const showScanBar = Boolean(scanState);
  const showError = Boolean(syncError) && !showSyncBar;
  const showHistoryPrompt =
    !showSnapshotBar && !showSyncBar && !showError && !promptDismissed && !isFullHistoryLoaded;

  if (!showSnapshotBar && !showSnapshotSaved && !showSyncBar && !showScanBar && !showError && !showHistoryPrompt) {
    return null;
  }

  return (
    <div className="space-y-2.5 mb-5 no-print">
      {/* Saved Snapshot Hydration Bar */}
      {showSnapshotBar && (
        <div
          className="rounded-xl border px-4 py-3 flex items-center gap-2.5 text-xs"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <RefreshCw className="w-3.5 h-3.5 text-emerald-400 animate-spin shrink-0" />
          <span className="font-medium">
            Loading saved archive for <span className="font-mono">@{username}</span>...
          </span>
        </div>
      )}

      {/* Snapshot Saved Confirmation */}
      {showSnapshotSaved && (
        <div
          className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 flex items-center justify-between gap-2 text-xs text-emerald-200"
        >
          <span className="tabular-nums">{snapshotSaveStatus}</span>
          <button
            type="button"
            onClick={clearSnapshotSaveStatus}
            className="p-0.5 opacity-75 hover:opacity-100 cursor-pointer"
            aria-label="Dismiss snapshot status"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Live Sync Progress */}
      {syncState && (
        <div
          className="rounded-xl border px-4 py-3 space-y-2"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-2 font-medium">
              <RefreshCw className="w-3.5 h-3.5 text-emerald-400 animate-spin shrink-0" />
              <span className="tabular-nums">{syncState.statusText}</span>
            </span>

            <div className="flex items-center gap-2">
              {syncState.mode === "recent" &&
                syncState.totalArchivesAvailable > syncState.totalMonths && (
                  <button
                    type="button"
                    onClick={() => startSync({ mode: "full" })}
                    className="px-2.5 py-1 rounded-md border text-[11px] font-medium hover:bg-white/[0.05] cursor-pointer"
                    style={{ borderColor: "var(--border)" }}
                  >
                    Switch to Entire History (All {syncState.totalArchivesAvailable} Months)
                  </button>
                )}
              <button
                type="button"
                onClick={pauseSync}
                className="px-2.5 py-1 rounded-md border text-[11px] font-medium hover:bg-white/[0.05] cursor-pointer"
                style={{ borderColor: "var(--border)", color: "var(--muted)" }}
              >
                Pause
              </button>
            </div>
          </div>
          <div
            className="h-1.5 rounded-full overflow-hidden"
            style={{ backgroundColor: "var(--surface-2)" }}
          >
            <div
              className="h-full bg-emerald-500 transition-all duration-200"
              style={{
                width: `${
                  syncState.totalMonths > 0
                    ? Math.max(
                        6,
                        Math.round((syncState.completedMonths / syncState.totalMonths) * 100)
                      )
                    : 12
                }%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Live Scan Progress */}
      {scanState && (
        <div
          className="rounded-xl border px-4 py-3 space-y-2"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-2 font-medium">
              <Cpu className="w-3.5 h-3.5 text-emerald-400 animate-spin shrink-0" />
              <span className="tabular-nums">
                {scanState.phaseLabel ? `${scanState.phaseLabel} · ` : ""}
                {scanState.scope === "all" ? "All Games" : "Last 3 Months"}:{" "}
                {scanState.done + 1} / {scanState.total} (
                {Math.round((scanState.done / Math.max(1, scanState.total)) * 100)}%)
                {scanState.currentLabel ? ` · ${scanState.currentLabel}` : ""}
              </span>
            </span>

            <div className="flex items-center gap-3">
              <span className="text-[11px] hidden sm:inline" style={{ color: "var(--muted)" }}>
                Insights update live — pause anytime
              </span>
              <button
                type="button"
                onClick={pauseScan}
                className="px-2.5 py-1 rounded-md border text-[11px] font-medium hover:bg-white/[0.05] cursor-pointer"
                style={{ borderColor: "var(--border)", color: "var(--muted)" }}
              >
                Pause
              </button>
            </div>
          </div>
          <div
            className="h-1.5 rounded-full overflow-hidden"
            style={{ backgroundColor: "var(--surface-2)" }}
          >
            <div
              className="h-full bg-emerald-500 transition-all duration-200"
              style={{
                width: `${Math.max(
                  4,
                  Math.round((scanState.done / Math.max(1, scanState.total)) * 100)
                )}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Sync Error Banner */}
      {showError && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-rose-200">
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
            <span>{syncError}</span>
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => startSync({ mode: gamesCount === 0 ? "recent" : "full" })}
              className="px-2.5 py-1 rounded-md border border-rose-400/40 hover:bg-rose-500/20 font-medium cursor-pointer"
            >
              Retry
            </button>
          </div>
        </div>
      )}

      {/* Full History Prompt (visible on first visit / incognito / partial cache) */}
      {showHistoryPrompt && (
        <div
          className="rounded-xl border px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <div className="flex items-center gap-2.5 text-xs min-w-0">
            <History className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="tabular-nums">
              {gamesCount === 0 ? (
                <>
                  No games loaded yet for <span className="font-mono">@{username}</span>. Choose how
                  much Chess.com history to load.
                </>
              ) : totalArchivesAvailable > 0 ? (
                <>
                  Showing <strong>{gamesCount}</strong> games from{" "}
                  <strong>
                    {syncedMonthsCount} of {totalArchivesAvailable}
                  </strong>{" "}
                  Chess.com monthly archives.
                </>
              ) : (
                <>
                  Showing <strong>{gamesCount}</strong> cached games for{" "}
                  <span className="font-mono">@{username}</span>. Load your full archive for complete
                  insights.
                </>
              )}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => startSync({ mode: "full" })}
              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
            >
              {totalArchivesAvailable > 0
                ? `Load Entire History (All ${totalArchivesAvailable} Months)`
                : "Load Entire History"}
            </button>
            <button
              type="button"
              onClick={() => startSync({ mode: "recent" })}
              className="px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer"
              style={{ borderColor: "var(--border)" }}
            >
              Load Last 3 Months
            </button>
            {gamesCount > 0 && (
              <button
                type="button"
                onClick={dismissPrompt}
                className="p-1 rounded-md opacity-60 hover:opacity-100 cursor-pointer"
                aria-label="Dismiss history prompt"
                title="Dismiss for now"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
