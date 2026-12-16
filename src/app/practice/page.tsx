"use client";

import React, { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { BookOpen, Compass, Crosshair, Crown, HelpCircle, Sparkles } from "lucide-react";
import { OpeningDrillsTab } from "@/components/train/OpeningDrillsTab";
import { TacticsTab } from "@/components/train/TacticsTab";
import { EndgamesTab } from "@/components/train/EndgamesTab";
import { CoursesTab } from "@/components/train/CoursesTab";
import { useChessAi } from "@/components/ai/ChessAiProvider";
import { db } from "@/lib/storage/db";

type PracticeTab = "drills" | "tactics" | "endgames" | "courses";

const TABS: { id: PracticeTab; label: string; icon: typeof Compass }[] = [
  { id: "drills", label: "Opening Drills", icon: Compass },
  { id: "tactics", label: "Tactics", icon: Crosshair },
  { id: "endgames", label: "Endgames", icon: Crown },
  { id: "courses", label: "Courses", icon: BookOpen },
];

function PracticeContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { setContextState, askAi } = useChessAi();

  const paramTab = searchParams.get("tab");
  const paramFamily = searchParams.get("family") || "";
  const paramOpening = searchParams.get("opening") || "";

  const initialTab: PracticeTab =
    paramTab === "tactics" || paramTab === "endgames" || paramTab === "courses" || paramTab === "drills"
      ? paramTab
      : "drills";

  const [activeTab, setActiveTab] = useState<PracticeTab>(initialTab);

  useEffect(() => {
    if (paramTab === "tactics" || paramTab === "endgames" || paramTab === "courses" || paramTab === "drills") {
      setActiveTab(paramTab);
    }
  }, [paramTab]);

  useEffect(() => {
    db.settings.get("singleton").then((s) => {
      setContextState({
        pageName: "Practice & Learn",
        username: s?.chessComUsername || "ssaabbbbii",
        activeGame: null,
        activeAnalyzedPly: undefined,
      });
    });
  }, [setContextState]);

  const switchTab = (t: PracticeTab) => {
    setActiveTab(t);
    router.replace(`/practice?tab=${t}`, { scroll: false });
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-bold tracking-tight">Practice &amp; Learn</h1>
            <Link
              href="/guide#practice"
              className="p-1 rounded-full hover:bg-white/10"
              style={{ color: "var(--muted)" }}
              title="How Practice & Learn works"
            >
              <HelpCircle className="w-4 h-4" />
            </Link>
          </div>
          <p className="text-xs mt-0.5" style={{ color: "var(--muted)" }}>
            Opening drills, rating-matched tactics, endgame technique vs tablebase, and interactive courses — all in one hub.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {TABS.map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => switchTab(t.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer ${
                  active
                    ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                    : "hover:bg-white/5"
                }`}
                style={!active ? { borderColor: "var(--border)" } : undefined}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={() =>
              askAi(
                activeTab === "endgames"
                  ? "Explain Lucena position"
                  : activeTab === "tactics"
                    ? "What are my worst opening leaks?"
                    : "How do I play the Vienna Gambit?"
              )
            }
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-medium text-emerald-300 hover:bg-emerald-500/10 cursor-pointer"
            style={{ borderColor: "var(--border)" }}
          >
            <Sparkles className="w-3.5 h-3.5" /> Ask AI
          </button>
        </div>
      </div>

      {activeTab === "drills" && (
        <OpeningDrillsTab initialFamily={paramFamily} initialOpening={paramOpening} />
      )}
      {activeTab === "tactics" && <TacticsTab />}
      {activeTab === "endgames" && <EndgamesTab />}
      {activeTab === "courses" && <CoursesTab />}
    </div>
  );
}

export default function PracticePage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm">Loading Practice &amp; Learn...</div>}>
      <PracticeContent />
    </Suspense>
  );
}
