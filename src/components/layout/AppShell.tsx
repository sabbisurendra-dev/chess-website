"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Archive,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Compass,
  Crosshair,
  Crown,
  FileText,
  GitBranch,
  HelpCircle,
  History,
  Menu,
  Moon,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Sun,
  Target,
  X,
} from "lucide-react";
import { db, ensureSeeded } from "@/lib/storage/db";
import { syncChessComGames, type SyncProgress } from "@/lib/storage/sync";
import { ChessAiProvider, useChessAi } from "@/components/ai/ChessAiProvider";
import { ChessAiDrawer } from "@/components/ai/ChessAiDrawer";
import { ModalDialog } from "@/components/layout/ModalDialog";

const PRIMARY_NAV = [
  { href: "/", label: "Scouting Report", icon: Target },
  { href: "/openings", label: "Opening Lab", icon: GitBranch },
  { href: "/mistakes", label: "Mistake Patterns", icon: ShieldAlert },
];

const MORE_ITEMS = [
  { href: "/practice?tab=drills", label: "Opening Drills", icon: Compass, match: "/practice" },
  { href: "/practice?tab=tactics", label: "Tactics Bank", icon: Crosshair, match: "/tactics" },
  { href: "/practice?tab=endgames", label: "Endgames", icon: Crown, match: "/endgames" },
  { href: "/practice?tab=courses", label: "Courses", icon: BookOpen, match: "/knowledge" },
  { href: "/notebook", label: "Study Notes", icon: FileText, match: "/notebook" },
  { href: "/guide", label: "How to Use", icon: HelpCircle, match: "/guide" },
];

const MORE_ROUTES = ["/practice", "/tactics", "/endgames", "/knowledge", "/notebook", "/guide"];

const BOARD_SWATCHES: Record<"brown" | "slate" | "green", [string, string]> = {
  green: ["#eeeed2", "#769656"],
  brown: ["#f0d9b5", "#b58863"],
  slate: ["#dee3e6", "#8ca2ad"],
};

function BoardSwatch({ palette }: { palette: "brown" | "slate" | "green" }) {
  const [light, dark] = BOARD_SWATCHES[palette];
  return (
    <span className="w-3.5 h-3.5 rounded-[3px] overflow-hidden grid grid-cols-2 grid-rows-2 border border-white/20 shrink-0">
      <span style={{ backgroundColor: light }} />
      <span style={{ backgroundColor: dark }} />
      <span style={{ backgroundColor: dark }} />
      <span style={{ backgroundColor: light }} />
    </span>
  );
}

function AppShellInner({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { setOpen: setAiOpen } = useChessAi();

  const [mobileOpen, setMobileOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(() =>
    MORE_ROUTES.some((r) => pathname === r || pathname.startsWith(`${r}/`))
  );
  const [username, setUsername] = useState("ssaabbbbii");
  const [inputUser, setInputUser] = useState("ssaabbbbii");
  const [theme, setTheme] = useState<"dark" | "light" | "system">("dark");
  const [boardTheme, setBoardTheme] = useState<"brown" | "slate" | "green">("green");
  const [dueCount, setDueCount] = useState(0);
  const [archivesCount, setArchivesCount] = useState(0);
  const [gamesCount, setGamesCount] = useState(0);

  // Account & Sync Modal
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [syncState, setSyncState] = useState<SyncProgress | null>(null);
  const [syncError, setSyncError] = useState("");
  const abortRef = useRef<AbortController | null>(null);

  const applyHtmlTheme = (t: "dark" | "light" | "system", b: "brown" | "slate" | "green") => {
    const html = document.documentElement;
    if (t === "system") {
      html.removeAttribute("data-theme");
    } else {
      html.setAttribute("data-theme", t);
    }
    html.setAttribute("data-board", b);
  };

  useEffect(() => {
    if (MORE_ROUTES.some((r) => pathname === r || pathname.startsWith(`${r}/`))) {
      setMoreOpen(true);
    }
  }, [pathname]);

  useEffect(() => {
    let mounted = true;
    const loadShell = async () => {
      await ensureSeeded();
      const s = await db.settings.get("singleton");
      const u = (s?.chessComUsername || "ssaabbbbii").toLowerCase();
      const nowIso = new Date().toISOString();
      const [due, cached, gCount] = await Promise.all([
        db.drillCards.where("due").belowOrEqual(nowIso).count(),
        db.profileCache.get(u),
        db.games.where("username").equals(u).count(),
      ]);
      if (!mounted) return;
      setUsername(u);
      setInputUser(u);
      setTheme(s?.theme || "dark");
      setBoardTheme(s?.boardTheme || "green");
      applyHtmlTheme(s?.theme || "dark", s?.boardTheme || "green");
      setDueCount(due);
      setArchivesCount(cached?.archives?.length || 0);
      setGamesCount(gCount);
    };

    loadShell();

    const onUserChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ username?: string }>).detail;
      if (detail?.username) {
        const clean = detail.username.toLowerCase();
        setUsername(clean);
        setInputUser(clean);
        db.games.where("username").equals(clean).count().then(setGamesCount).catch(() => {});
      }
    };
    const onGamesUpdated = () => {
      loadShell();
    };
    const onOpenSync = () => {
      setSyncModalOpen(true);
    };
    window.addEventListener("chess-os-user-changed", onUserChanged);
    window.addEventListener("chess-os-games-updated", onGamesUpdated);
    window.addEventListener("chess-scout-open-sync", onOpenSync);
    return () => {
      mounted = false;
      window.removeEventListener("chess-os-user-changed", onUserChanged);
      window.removeEventListener("chess-os-games-updated", onGamesUpdated);
      window.removeEventListener("chess-scout-open-sync", onOpenSync);
    };
  }, [pathname]);

  const runSync = async (targetUser: string, mode: "recent" | "full") => {
    const clean = targetUser.trim().toLowerCase();
    if (!clean) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setSyncError("");
    try {
      await db.settings.update("singleton", { chessComUsername: clean });
      setUsername(clean);
      window.dispatchEvent(new CustomEvent("chess-os-user-changed", { detail: { username: clean } }));
      await syncChessComGames({
        username: clean,
        mode,
        recentMonthCount: 3,
        signal: ctrl.signal,
        onProgress: (p) => setSyncState(p),
      });
      const [cached, gCount] = await Promise.all([
        db.profileCache.get(clean),
        db.games.where("username").equals(clean).count(),
      ]);
      setArchivesCount(cached?.archives?.length || 0);
      setGamesCount(gCount);
      window.dispatchEvent(new CustomEvent("chess-os-games-updated", { detail: { username: clean } }));
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        setSyncError(err instanceof Error ? err.message : "Sync failed.");
      }
    } finally {
      setSyncState(null);
    }
  };

  const cycleTheme = async () => {
    const order: ("dark" | "light" | "system")[] = ["dark", "light", "system"];
    const next = order[(order.indexOf(theme) + 1) % order.length];
    setTheme(next);
    applyHtmlTheme(next, boardTheme);
    await db.settings.update("singleton", { theme: next }).catch(() => {});
  };

  const cycleBoard = async () => {
    const order: ("green" | "brown" | "slate")[] = ["green", "brown", "slate"];
    const next = order[(order.indexOf(boardTheme) + 1) % order.length];
    setBoardTheme(next);
    applyHtmlTheme(theme, next);
    await db.settings.update("singleton", { boardTheme: next }).catch(() => {});
  };

  const isPrimaryActive = (href: string) => {
    if (href === "/") return pathname === "/";
    return pathname === href || pathname.startsWith(`${href}/`);
  };

  const sidebarContent = (
    <div className="flex flex-col h-full justify-between">
      <div>
        {/* Calm Brand Header */}
        <div className="px-4 py-4 flex items-center gap-2.5">
          <Link
            href="/"
            className="flex items-center gap-2.5 group"
            onClick={() => setMobileOpen(false)}
          >
            <div className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 text-base font-bold">
              ♞
            </div>
            <div>
              <div className="text-sm font-semibold tracking-tight leading-none">Chess Scout</div>
              <div className="text-[11px] mt-1 leading-none" style={{ color: "var(--muted)" }}>
                Analytics · Prep
              </div>
            </div>
          </Link>
        </div>

        {/* Primary 3 Core Pillars */}
        <nav className="px-2.5 mt-1 space-y-0.5" aria-label="Primary navigation">
          {PRIMARY_NAV.map((item) => {
            const Icon = item.icon;
            const active = isPrimaryActive(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setMobileOpen(false)}
                className={`flex items-center gap-2.5 px-3 py-2 rounded-lg text-[13px] font-medium transition-colors ${
                  active
                    ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/25"
                    : "hover:bg-white/[0.04] border border-transparent opacity-90"
                }`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${active ? "text-emerald-400" : "opacity-70"}`} />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>

        {/* Quiet Divider */}
        <div className="mx-4 my-3 border-t" style={{ borderColor: "var(--border)" }} />

        {/* Secondary Nav: Games Archive + Collapsible More */}
        <nav className="px-2.5 space-y-0.5" aria-label="Secondary navigation">
          <Link
            href="/games"
            onClick={() => setMobileOpen(false)}
            className={`flex items-center justify-between px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
              pathname === "/games" || pathname.startsWith("/games/")
                ? "bg-white/[0.07] text-[var(--text)]"
                : "hover:bg-white/[0.04]"
            }`}
            style={{
              color:
                pathname === "/games" || pathname.startsWith("/games/")
                  ? "var(--text)"
                  : "var(--muted)",
            }}
          >
            <span className="flex items-center gap-2.5">
              <Archive className="w-3.5 h-3.5 shrink-0 opacity-75" />
              <span>Games</span>
            </span>
            {gamesCount > 0 && (
              <span className="text-[10px] font-mono tabular-nums opacity-65">{gamesCount}</span>
            )}
          </Link>

          <button
            type="button"
            onClick={() => setMoreOpen((o) => !o)}
            className="w-full flex items-center justify-between px-3 py-1.5 rounded-lg text-xs font-medium transition-colors hover:bg-white/[0.04] cursor-pointer"
            style={{ color: "var(--muted)" }}
            aria-expanded={moreOpen}
          >
            <span className="flex items-center gap-2.5">
              {moreOpen ? (
                <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-75" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-75" />
              )}
              <span>More</span>
            </span>
            {!moreOpen && dueCount > 0 && (
              <span className="text-[10px] font-mono tabular-nums opacity-65">{dueCount}</span>
            )}
          </button>

          {moreOpen && (
            <div className="pl-3 mt-0.5 space-y-0.5">
              {MORE_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = pathname === item.match || pathname.startsWith(`${item.match}/`);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={() => setMobileOpen(false)}
                    className={`flex items-center justify-between px-3 py-1.5 rounded-lg text-xs transition-colors ${
                      active ? "bg-white/[0.06]" : "hover:bg-white/[0.04]"
                    }`}
                    style={{ color: active ? "var(--text)" : "var(--muted)" }}
                  >
                    <span className="flex items-center gap-2">
                      <Icon className="w-3.5 h-3.5 shrink-0 opacity-70" />
                      <span>{item.label}</span>
                    </span>
                    {item.href.includes("tab=drills") && dueCount > 0 && (
                      <span className="text-[10px] font-mono tabular-nums opacity-70">
                        {dueCount}
                      </span>
                    )}
                  </Link>
                );
              })}
            </div>
          )}
        </nav>
      </div>

      {/* Compact Bottom Utility Bar */}
      <div className="p-3 border-t space-y-1.5" style={{ borderColor: "var(--border)" }}>
        <button
          type="button"
          onClick={() => {
            setMobileOpen(false);
            setSyncModalOpen(true);
          }}
          className="w-full rounded-lg px-2.5 py-2 border text-xs flex items-center justify-between hover:bg-white/[0.04] transition-colors cursor-pointer"
          style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
        >
          <span className="flex items-center gap-2 min-w-0">
            <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
            <span className="font-mono font-medium truncate">@{username}</span>
          </span>
          <RefreshCw
            className={`w-3.5 h-3.5 shrink-0 ${syncState ? "animate-spin text-emerald-400" : "opacity-60"}`}
          />
        </button>

        <button
          type="button"
          onClick={() => {
            setMobileOpen(false);
            setAiOpen(true);
          }}
          className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg border text-xs hover:bg-white/[0.04] transition-colors cursor-pointer"
          style={{ borderColor: "var(--border)", color: "var(--muted)" }}
        >
          <span className="flex items-center gap-2">
            <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
            <span>Ask AI</span>
          </span>
          <kbd
            className="text-[10px] font-mono px-1.5 py-0.5 rounded border opacity-75"
            style={{ borderColor: "var(--border)" }}
          >
            ⌘K
          </kbd>
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-dvh flex flex-col lg:flex-row">
      {/* Calm Slim Desktop Sidebar */}
      <aside
        className="hidden lg:block w-56 shrink-0 border-r sticky top-0 h-dvh overflow-y-auto scroller no-print"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        {sidebarContent}
      </aside>

      {/* Mobile Header */}
      <header
        className="lg:hidden flex items-center justify-between px-4 py-3 border-b sticky top-0 z-30 no-print"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        <Link href="/" className="flex items-center gap-2 font-semibold text-sm">
          <span className="w-7 h-7 rounded-md bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
            ♞
          </span>
          <span>Chess Scout</span>
        </Link>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSyncModalOpen(true)}
            className="text-xs font-mono px-2 py-1 rounded border cursor-pointer"
            style={{ borderColor: "var(--border)", color: "var(--muted)" }}
          >
            @{username}
          </button>
          <button
            type="button"
            onClick={() => setMobileOpen(!mobileOpen)}
            aria-label="Toggle navigation menu"
            className="p-1.5 rounded-lg border cursor-pointer"
            style={{ borderColor: "var(--border)" }}
          >
            {mobileOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div
          className="lg:hidden fixed inset-0 z-40 flex no-print"
          style={{ backgroundColor: "rgba(0,0,0,0.6)" }}
          onClick={() => setMobileOpen(false)}
        >
          <div
            className="w-60 h-full border-r overflow-y-auto"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            onClick={(e) => e.stopPropagation()}
          >
            {sidebarContent}
          </div>
        </div>
      )}

      {/* Main Content */}
      <main className="flex-1 min-w-0 px-4 py-5 md:px-8 md:py-7 max-w-[1280px] w-full mx-auto">
        {children}
      </main>

      {/* Account & Sync Modal */}
      <ModalDialog
        open={syncModalOpen}
        onClose={() => setSyncModalOpen(false)}
        title="Account, Sync & Preferences"
      >
        <div className="space-y-5 text-sm">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await runSync(inputUser, "recent");
            }}
            className="space-y-2"
          >
            <label className="text-xs font-medium" style={{ color: "var(--muted)" }}>
              Chess.com Username
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={inputUser}
                onChange={(e) => setInputUser(e.target.value)}
                placeholder="Chess.com ID"
                className="flex-1 rounded-lg border px-3 py-2 text-sm font-mono"
                style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
              />
              <button
                type="submit"
                disabled={Boolean(syncState)}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                Switch &amp; Sync
              </button>
            </div>
          </form>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button
              type="button"
              disabled={Boolean(syncState)}
              onClick={() => runSync(username, "recent")}
              className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer disabled:opacity-50"
              style={{ borderColor: "var(--border)" }}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncState ? "animate-spin" : ""}`} />
              <span>Sync Latest (3 months)</span>
            </button>
            <button
              type="button"
              disabled={Boolean(syncState)}
              onClick={() => runSync(username, "full")}
              className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer disabled:opacity-50"
              style={{ borderColor: "var(--border)" }}
            >
              <History className="w-3.5 h-3.5" />
              <span>Sync All Archives ({archivesCount || "..."})</span>
            </button>
          </div>

          {syncState && (
            <div
              className="rounded-lg border p-3 space-y-1.5"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
            >
              <div className="flex items-center justify-between text-xs">
                <span>
                  {syncState.phase === "profile"
                    ? `Fetching archives for @${username}...`
                    : `${syncState.currentMonthLabel || ""} (${syncState.completedMonths}/${syncState.totalMonths}) · ${syncState.gamesAdded} games`}
                </span>
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="text-emerald-400 hover:underline cursor-pointer"
                >
                  Pause
                </button>
              </div>
              <div className="h-1.5 rounded-full overflow-hidden bg-black/30">
                <div
                  className="h-full bg-emerald-500 transition-all"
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
          )}

          {syncError && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {syncError}
            </div>
          )}

          <div className="pt-3 border-t space-y-2" style={{ borderColor: "var(--border)" }}>
            <div className="text-xs font-medium" style={{ color: "var(--muted)" }}>
              Appearance
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={cycleTheme}
                className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer"
                style={{ borderColor: "var(--border)" }}
              >
                {theme === "light" ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
                <span>Theme: {theme[0].toUpperCase() + theme.slice(1)}</span>
              </button>
              <button
                type="button"
                onClick={cycleBoard}
                className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer"
                style={{ borderColor: "var(--border)" }}
              >
                <BoardSwatch palette={boardTheme} />
                <span>Board: {boardTheme[0].toUpperCase() + boardTheme.slice(1)}</span>
              </button>
            </div>
          </div>

          <p className="text-[11px]" style={{ color: "var(--muted)" }}>
            All games and evaluations stay locally in your browser. Analysis runs via bundled Stockfish 19 WASM.
          </p>
        </div>
      </ModalDialog>
    </div>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  return (
    <ChessAiProvider>
      <AppShellInner>{children}</AppShellInner>
      <ChessAiDrawer />
    </ChessAiProvider>
  );
}
