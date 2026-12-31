"use client";

import React, { useEffect } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Bot,
  Compass,
  FileText,
  GitBranch,
  HelpCircle,
  LayoutDashboard,
  ShieldCheck,
  Sparkles,
  Swords,
} from "lucide-react";
import { CLASSIFICATION_META, CLASSIFICATION_ORDER } from "@/lib/chess/classifier";
import { useChessAi } from "@/components/ai/ChessAiProvider";
import { db } from "@/lib/storage/db";

const AI_EXAMPLES = [
  "What is my most frequently used opening?",
  "In how many games was I +5 and still lost?",
  "What are my worst opening leaks?",
  "Explain Lucena position",
];

export default function GuidePage() {
  const { setContextState, askAi } = useChessAi();

  useEffect(() => {
    db.settings.get("singleton").then((s) => {
      setContextState({
        pageName: "How to Use",
        username: s?.chessComUsername || "ssaabbbbii",
      });
    });
  }, [setContextState]);

  return (
    <div className="space-y-6 max-w-5xl mx-auto">
      {/* Header */}
      <div className="space-y-2">
        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
          <HelpCircle className="w-3.5 h-3.5" /> Chess Scout Guide
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">How to Use Chess Scout</h1>
        <p className="text-sm leading-relaxed" style={{ color: "var(--muted)" }}>
          A calm macro analytics companion to Chess.com Diamond — focus on strengths vs. weaknesses across all games, move 1–10 opening leaks (-1.5+ eval drops), and recurring tactical motifs. Games Archive, Drills, Tactics, Endgames, Courses, and Study Notes remain accessible anytime under Games and More.
        </p>
      </div>

      {/* 30-Second Quick Start */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {[
          {
            step: "1",
            title: "Scouting Report",
            desc: "Connect your Chess.com ID via the bottom-left account button, scan a batch of games, and review Strengths vs. Weaknesses at a glance.",
          },
          {
            step: "2",
            title: "Opening Lab (Moves 1–10)",
            desc: "Overlay your planned White & Black lines with real-game performance and fix every -1.5+ evaluation drop before move 10.",
          },
          {
            step: "3",
            title: "Mistake Patterns",
            desc: "Drill your own recurring tactical motifs (Hanging Pieces, Forks, Pins, Back-Rank) and check secondary behavioral habits like thrown wins and tilt.",
          },
        ].map((item) => (
          <div
            key={item.step}
            className="rounded-2xl border p-4 space-y-1.5"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-emerald-500/20 text-emerald-300 text-xs font-bold font-mono">
              {item.step}
            </span>
            <h2 className="text-sm font-bold pt-1">{item.title}</h2>
            <p className="text-xs leading-relaxed" style={{ color: "var(--muted)" }}>
              {item.desc}
            </p>
          </div>
        ))}
      </section>

      {/* Jump Pills */}
      <div className="flex flex-wrap gap-1.5">
        {[
          { id: "#dashboard", label: "Dashboard" },
          { id: "#games-review", label: "Games & Review" },
          { id: "#openings", label: "Opening Prep" },
          { id: "#practice", label: "Practice & Learn" },
          { id: "#notes", label: "Study Notes" },
          { id: "#chess-ai", label: "Ask Chess AI" },
        ].map((j) => (
          <a
            key={j.id}
            href={j.id}
            className="px-3 py-1.5 rounded-full border text-xs font-medium hover:border-emerald-500/50"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            {j.label}
          </a>
        ))}
      </div>

      {/* 1. Dashboard */}
      <section
        id="dashboard"
        className="rounded-2xl border p-5 space-y-2.5 scroll-mt-6"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-bold flex items-center gap-2">
            <LayoutDashboard className="w-4 h-4 text-emerald-400" /> 1. Dashboard
          </h2>
          <Link href="/" className="text-xs text-emerald-400 hover:underline inline-flex items-center gap-1">
            Open Dashboard <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
        <ul className="text-xs space-y-1.5 list-disc pl-4 leading-relaxed" style={{ color: "var(--muted)" }}>
          <li><strong>Switch Users Anytime:</strong> Type any Chess.com username in the top bar (or share a link with <code>?user=username</code>) to load their ratings, games, and custom insights.</li>
          <li><strong>Top Opening Leaks:</strong> Visual Win/Draw/Loss bars highlight which openings cost you the most rating so you know what to fix first.</li>
          <li><strong>Recent Games &amp; Thrown Wins:</strong> Starts with your last 5 games with <em>Show 5 more</em>, date filters, and a <strong>Thrown Wins (+3/+5 → Lost)</strong> pill. Click <em>Fast-Scan Last 20</em> once to scan recent games in ~25 seconds.</li>
          <li><strong>Board Palettes &amp; Themes:</strong> Toggle Dark/Light mode or cycle <strong>Brown / Slate / Green</strong> boards from the bottom of the left sidebar.</li>
        </ul>
      </section>

      {/* 2. Games & Review */}
      <section
        id="games-review"
        className="rounded-2xl border p-5 space-y-4 scroll-mt-6"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-bold flex items-center gap-2">
            <Swords className="w-4 h-4 text-emerald-400" /> 2. Games &amp; Review Studio
          </h2>
          <Link href="/games" className="text-xs text-emerald-400 hover:underline inline-flex items-center gap-1">
            Open Review Studio <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
        <ul className="text-xs space-y-1.5 list-disc pl-4 leading-relaxed" style={{ color: "var(--muted)" }}>
          <li><strong>Parallel Stockfish 19 Review:</strong> Standard review runs at Depth 14–16 across multiple browser workers (~5–8s). Want deeper tournament analysis? Click <strong>Deep (d20)</strong>.</li>
          <li><strong>Eval Bar &amp; Advantage Graph:</strong> Shows <code>+1.5</code> (White ahead) or <code>-2.0</code> (Black ahead). Hover over the graph to inspect any move and click to jump there.</li>
          <li><strong>Retry Move:</strong> On your Mistakes, Misses, or Blunders, click <strong>Retry Move</strong> and drag pieces on the board to find the winning move yourself.</li>
          <li><strong>Show Best &amp; Explain Deeper:</strong> Click <strong>Show Best</strong> to inspect the top continuation step-by-step on the board, or click <strong>Explain Deeper</strong> for the exact refutation line and tactical themes.</li>
          <li><strong>Free What-If Exploration:</strong> Drag any piece at any point in the game to test alternate lines with live Stockfish Multi-PV evaluation, then click <strong>Back to Game</strong>.</li>
        </ul>

        {/* Visual Move Classification Badge Legend */}
        <div className="space-y-2 pt-1">
          <div className="text-xs font-semibold">Move Classification Badges</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {CLASSIFICATION_ORDER.map((cls) => {
              const meta = CLASSIFICATION_META[cls];
              return (
                <div
                  key={cls}
                  className="rounded-xl border px-3 py-2 flex items-center gap-2.5 text-xs"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <span
                    className="w-6 h-6 rounded-full flex items-center justify-center font-bold text-slate-950 shrink-0 text-[11px]"
                    style={{ backgroundColor: meta.hex }}
                  >
                    {meta.symbol}
                  </span>
                  <div className="min-w-0">
                    <div className="font-semibold">{meta.label}</div>
                    <div className="text-[11px] truncate" style={{ color: "var(--muted)" }}>
                      {meta.description}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* 3. Opening Prep */}
      <section
        id="openings"
        className="rounded-2xl border p-5 space-y-2.5 scroll-mt-6"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-bold flex items-center gap-2">
            <GitBranch className="w-4 h-4 text-emerald-400" /> 3. Opening Prep
          </h2>
          <Link href="/openings" className="text-xs text-emerald-400 hover:underline inline-flex items-center gap-1">
            Open Opening Prep <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
        <ul className="text-xs space-y-1.5 list-disc pl-4 leading-relaxed" style={{ color: "var(--muted)" }}>
          <li><strong>Sorted by What You Play Most:</strong> Opening systems and branches automatically sort by your real Chess.com game count so your main weapons appear right at the top.</li>
          <li><strong>Most Played Strip:</strong> Shows every user&apos;s top played Chess.com openings with Win/Draw/Loss bars — click any card to load it onto the board.</li>
          <li><strong>Tabbed Workspace:</strong> Switch cleanly between <strong>My Lines</strong> (saved prep &amp; transpositions), <strong>Master Stats</strong> (Lichess Masters DB), and <strong>Plans &amp; Notes</strong>.</li>
        </ul>
      </section>

      {/* 4. Practice & Learn */}
      <section
        id="practice"
        className="rounded-2xl border p-5 space-y-2.5 scroll-mt-6"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-bold flex items-center gap-2">
            <Compass className="w-4 h-4 text-emerald-400" /> 4. Practice &amp; Learn
          </h2>
          <Link href="/practice" className="text-xs text-emerald-400 hover:underline inline-flex items-center gap-1">
            Open Practice Hub <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
        <ul className="text-xs space-y-1.5 list-disc pl-4 leading-relaxed" style={{ color: "var(--muted)" }}>
          <li><strong>Opening Drills:</strong> Spaced-repetition drills of your opening lines plus live sparring against Stockfish at adjustable Elo.</li>
          <li><strong>Tactics:</strong> Automatically adapts curated puzzles to your Chess.com rating band, plus lets you replay blunders extracted from your own games.</li>
          <li><strong>Endgames:</strong> Learn essential Pawn, Rook, and Minor Piece structures, then play them out live against 7-piece Syzygy Tablebases.</li>
          <li><strong>Courses:</strong> Step-by-step interactive lessons linked directly to your own games.</li>
        </ul>
      </section>

      {/* 5. Study Notes */}
      <section
        id="notes"
        className="rounded-2xl border p-5 space-y-2.5 scroll-mt-6"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-bold flex items-center gap-2">
            <FileText className="w-4 h-4 text-emerald-400" /> 5. Study Notes &amp; Backup
          </h2>
          <Link href="/notebook" className="text-xs text-emerald-400 hover:underline inline-flex items-center gap-1">
            Open Study Notes <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
        <p className="text-xs leading-relaxed" style={{ color: "var(--muted)" }}>
          Whenever you click <strong>Pin to Study Notes</strong> during a Game Review or save a course, it appears here as a clean visual study card with live embedded boards (defaulting to <strong>Read</strong> mode). Use the <strong>Export / Backup</strong> menu in the top-right to download or restore a full JSON backup of all your reviews and notes anytime.
        </p>
      </section>

      {/* 6. Ask Chess AI */}
      <section
        id="chess-ai"
        className="rounded-2xl border p-5 space-y-3 scroll-mt-6"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        <h2 className="text-base font-bold flex items-center gap-2">
          <Bot className="w-4 h-4 text-emerald-400" /> 6. Always-On Chess AI (100% Free &amp; Local)
        </h2>
        <p className="text-xs leading-relaxed" style={{ color: "var(--muted)" }}>
          Click the floating <strong>Ask Chess AI</strong> button in the bottom-right corner on any screen (or press <code>⌘K</code> / <code>Ctrl+K</code>) to ask about your game history, turning points, opening leaks, or the move currently on the board. Try one live right now:
        </p>
        <div className="flex flex-wrap gap-2">
          {AI_EXAMPLES.map((q) => (
            <button
              key={q}
              type="button"
              onClick={() => askAi(q)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium hover:border-emerald-500/50 hover:bg-emerald-500/10 cursor-pointer"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
            >
              <Sparkles className="w-3 h-3 text-emerald-400" />
              <span>&ldquo;{q}&rdquo;</span>
            </button>
          ))}
        </div>
      </section>

      {/* Privacy & Zero-Cost Footer */}
      <section
        className="rounded-2xl border p-4 flex items-start gap-3 text-xs"
        style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
      >
        <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
        <div style={{ color: "var(--muted)" }}>
          <strong className="text-emerald-300">Private &amp; 100% Free:</strong> Stockfish 19 runs directly inside your browser using WebAssembly, and your synced games, analyses, and study notes stay stored locally in your browser&apos;s IndexedDB. No login, no subscription, and no API keys required.
        </div>
      </section>
    </div>
  );
}
