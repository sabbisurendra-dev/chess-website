"use client";

import React, { useState } from "react";
import type { AnalyzedPly } from "@/types/chess";
import { CLASSIFICATION_META, formatEvalLabel } from "@/lib/chess/classifier";

interface EvalGraphProps {
  plies: AnalyzedPly[];
  currentPly: number;
  onSelectPly: (ply: number) => void;
}

export function EvalGraph({ plies, currentPly, onSelectPly }: EvalGraphProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  if (plies.length === 0) return null;

  const w = 520;
  const h = 96;
  const mid = h / 2;

  const clampCp = (cp: number) => Math.max(-700, Math.min(700, cp));
  const points = plies.map((p, idx) => {
    const x = plies.length === 1 ? w / 2 : (idx / (plies.length - 1)) * w;
    const y = mid - (clampCp(p.evalAfterCp) / 700) * (mid - 7);
    return {
      x,
      y,
      ply: p.ply,
      moveSan: p.moveSan,
      evalLabel: formatEvalLabel(p.evalAfterCp, p.mateAfter),
      classification: p.classification,
    };
  });

  const linePath = points
    .map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
    .join(" ");

  const areaPath = `${linePath} L${w},${mid} L0,${mid} Z`;
  const activePt = points.find((p) => p.ply === currentPly);
  const hoveredPt = hoveredIdx != null ? points[hoveredIdx] : null;

  const clipAboveId = "eval-above-mid";
  const clipBelowId = "eval-below-mid";

  return (
    <div
      className="rounded-xl border p-2.5 relative"
      style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
    >
      <div className="flex items-center justify-between text-[11px] mb-1.5" style={{ color: "var(--muted)" }}>
        <span>Advantage Graph (click any move)</span>
        {hoveredPt ? (
          <span className="font-mono font-semibold text-emerald-300">
            {Math.ceil(hoveredPt.ply / 2)}
            {hoveredPt.ply % 2 === 1 ? ". " : "... "}
            {hoveredPt.moveSan} · {hoveredPt.evalLabel} ({CLASSIFICATION_META[hoveredPt.classification].symbol})
          </span>
        ) : (
          <span>+White / -Black</span>
        )}
      </div>
      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="w-full h-22 overflow-visible cursor-pointer"
        onMouseLeave={() => setHoveredIdx(null)}
      >
        <defs>
          <clipPath id={clipAboveId}>
            <rect x={0} y={0} width={w} height={mid} />
          </clipPath>
          <clipPath id={clipBelowId}>
            <rect x={0} y={mid} width={w} height={mid} />
          </clipPath>
        </defs>

        <rect x={0} y={0} width={w} height={mid} fill="rgba(255,255,255,0.05)" rx={4} />
        <rect x={0} y={mid} width={w} height={mid} fill="rgba(15,23,42,0.55)" rx={4} />
        <line x1={0} y1={mid} x2={w} y2={mid} stroke="rgba(148,163,184,0.4)" strokeDasharray="3 3" />

        {/* White advantage fill above 0.0 */}
        <path d={areaPath} fill="rgba(241, 245, 249, 0.35)" clipPath={`url(#${clipAboveId})`} />
        {/* Black advantage fill below 0.0 */}
        <path d={areaPath} fill="rgba(15, 23, 42, 0.72)" clipPath={`url(#${clipBelowId})`} />

        <path d={linePath} fill="none" stroke="#94a3b8" strokeWidth={1.75} />

        {points.map((pt, idx) => {
          const highlight =
            pt.classification === "blunder" ||
            pt.classification === "mistake" ||
            pt.classification === "miss" ||
            pt.classification === "brilliant" ||
            pt.classification === "great";
          const col = CLASSIFICATION_META[pt.classification].hex;
          return (
            <g
              key={pt.ply}
              onClick={() => onSelectPly(pt.ply)}
              onMouseEnter={() => setHoveredIdx(idx)}
            >
              <circle
                cx={pt.x}
                cy={pt.y}
                r={highlight ? 3.8 : 2}
                fill={highlight ? col : "transparent"}
                stroke={highlight ? "#0f172a" : "none"}
                strokeWidth={0.8}
              />
              <rect x={pt.x - 4} y={0} width={8} height={h} fill="transparent" />
            </g>
          );
        })}

        {activePt && (
          <g>
            <line x1={activePt.x} y1={0} x2={activePt.x} y2={h} stroke="#34d399" strokeWidth={1.5} />
            <circle cx={activePt.x} cy={activePt.y} r={4.5} fill="#34d399" stroke="#0f172a" strokeWidth={1.5} />
          </g>
        )}
      </svg>
    </div>
  );
}
