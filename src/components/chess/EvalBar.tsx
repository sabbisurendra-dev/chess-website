"use client";

import React from "react";
import { cpToWinProb, formatEvalLabel } from "@/lib/chess/classifier";

interface EvalBarProps {
  cpWhite: number;
  mateWhite?: number | null;
  orientation?: "white" | "black";
}

export function EvalBar({ cpWhite, mateWhite, orientation = "white" }: EvalBarProps) {
  let whitePct = 50;
  if (mateWhite != null && mateWhite !== 0) {
    whitePct = mateWhite > 0 ? 100 : 0;
  } else {
    const winProb = cpToWinProb(cpWhite);
    whitePct = Math.max(5, Math.min(95, winProb));
  }

  const label = formatEvalLabel(cpWhite, mateWhite);
  const whiteAdvantage = (mateWhite != null && mateWhite > 0) || (mateWhite == null && cpWhite >= 0);
  const labelAtBottom = (orientation === "white") === whiteAdvantage;

  return (
    <div
      className="w-7 sm:w-8 h-full min-h-[280px] rounded-lg border overflow-hidden flex flex-col relative select-none shrink-0"
      style={{ borderColor: "var(--border)", backgroundColor: "#181d27" }}
      title={`Engine eval: ${label}`}
    >
      {orientation === "white" ? (
        <>
          <div
            className="w-full transition-all duration-300 bg-slate-900"
            style={{ height: `${100 - whitePct}%` }}
          />
          <div
            className="w-full transition-all duration-300 bg-slate-100"
            style={{ height: `${whitePct}%` }}
          />
        </>
      ) : (
        <>
          <div
            className="w-full transition-all duration-300 bg-slate-100"
            style={{ height: `${whitePct}%` }}
          />
          <div
            className="w-full transition-all duration-300 bg-slate-900"
            style={{ height: `${100 - whitePct}%` }}
          />
        </>
      )}
      <span
        className={`absolute left-0 right-0 text-center text-[10px] font-mono font-bold px-0.5 ${
          labelAtBottom ? "bottom-1.5" : "top-1.5"
        } ${whiteAdvantage ? "text-slate-900" : "text-slate-100"}`}
      >
        {label}
      </span>
    </div>
  );
}
