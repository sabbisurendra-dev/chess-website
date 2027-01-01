"use client";

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Chess } from "chess.js";
import {
  ArrowRight,
  BookmarkPlus,
  ChevronDown,
  ChevronLeft,
  Compass,
  Cpu,
  Download,
  FlipVertical2,
  Globe,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Save,
  Upload,
} from "lucide-react";
import type {
  BoardArrow,
  BoardCircle,
  OpeningSummary,
  PatternFamily,
  PlayerColor,
  RepertoireNode,
  StoredGame,
} from "@/types/chess";
import { db, ensureSeeded, saveNodeCustomAnnotations, saveQuickPrepLine } from "@/lib/storage/db";
import { normalizeFen, START_FEN } from "@/lib/chess/fen";
import { diffGameWithRepertoire, exportRepertoireToPgn } from "@/lib/chess/openingGraph";
import {
  buildPersonalTreeAtFen,
  computeOpeningFrequencies,
  detectOpeningEvalDrops,
  isGameOpeningScanned,
  type OpeningEvalDropLeak,
} from "@/lib/chess/patternMiner";
import { parseGamePgn } from "@/lib/chess/pgn";
import { stockfishEngine, type PositionEvalResult } from "@/lib/chess/stockfish";
import { formatEvalDropLabel, formatEvalLabel } from "@/lib/chess/classifier";
import { downloadTextFile } from "@/lib/export/exporters";
import { InteractiveBoard } from "@/components/chess/InteractiveBoard";
import { QuickSavePrepModal } from "@/components/chess/QuickSavePrepModal";
import { ModalDialog } from "@/components/layout/ModalDialog";
import { useChessAi } from "@/components/ai/ChessAiProvider";
import { useSyncAndScan } from "@/components/providers/SyncAndScanProvider";
import { pickGames } from "@/lib/storage/pickGames";

interface ExplorerMove {
  uci: string;
  san: string;
  white: number;
  draws: number;
  black: number;
}

function OpeningLabContent() {
  const searchParams = useSearchParams();
  const initialColorParam = searchParams.get("color");
  const initialFamily = searchParams.get("family") || "";
  const initialFen = searchParams.get("fen") || "";
  const initialMovesParam = searchParams.get("moves") || "";
  const { setContextState } = useChessAi();
  const { username: activeUser, memoryGames, scanState, dataVersion, startScan } = useSyncAndScan();

  const [username, setUsername] = useState("ssaabbbbii");
  const [games, setGames] = useState<StoredGame[]>([]);
  const [families, setFamilies] = useState<PatternFamily[]>([]);
  const [openings, setOpenings] = useState<OpeningSummary[]>([]);
  const [nodesMap, setNodesMap] = useState<Map<string, RepertoireNode>>(new Map());

  const [activeColor, setActiveColor] = useState<PlayerColor>(
    initialColorParam === "black" ? "black" : "white"
  );
  const [selectedFamilyId, setSelectedFamilyId] = useState<string>("");
  const [rightTab, setRightTab] = useState<"leaks" | "lines" | "plans">("leaks");
  const [leakFilter, setLeakFilter] = useState<"all" | "deviation" | "unprepped">("all");
  const [activeLeak, setActiveLeak] = useState<OpeningEvalDropLeak | null>(null);

  const [moveHistorySan, setMoveHistorySan] = useState<string[]>(() =>
    initialMovesParam ? initialMovesParam.split(",").filter(Boolean) : []
  );
  const [customStartFen, setCustomStartFen] = useState<string | null>(() =>
    !initialMovesParam && initialFen ? initialFen : null
  );
  const [orientation, setOrientation] = useState<PlayerColor>(
    initialColorParam === "black" ? "black" : "white"
  );

  const [noteDraft, setNoteDraft] = useState("");
  const [arrowsDraft, setArrowsDraft] = useState<BoardArrow[]>([]);
  const [circlesDraft, setCirclesDraft] = useState<BoardCircle[]>([]);
  const [toast, setToast] = useState("");

  // Actions menu & optional master stats / engine
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const [showEngine, setShowEngine] = useState(false);
  const [engineEval, setEngineEval] = useState<PositionEvalResult | null>(null);
  const [masterOpen, setMasterOpen] = useState(false);
  const [explorerMoves, setExplorerMoves] = useState<ExplorerMove[]>([]);
  const [explorerLoading, setExplorerLoading] = useState(false);

  // Modals
  const [quickSaveOpen, setQuickSaveOpen] = useState(false);
  const [quickSaveMoves, setQuickSaveMoves] = useState<string[]>([]);
  const [quickSaveNote, setQuickSaveNote] = useState("");
  const [importPgnOpen, setImportPgnOpen] = useState(false);
  const [importPgnText, setImportPgnText] = useState("");
  const [importOpeningName, setImportOpeningName] = useState("");
  const [newFamilyOpen, setNewFamilyOpen] = useState(false);
  const [newFamName, setNewFamName] = useState("");
  const [newFamColor, setNewFamColor] = useState<PlayerColor>("white");
  const [newFamSubtitle, setNewFamSubtitle] = useState("");
  const [newFamDna, setNewFamDna] = useState("");

  const initializedTabRef = useRef(false);

  const loadGraph = useCallback(
    async (explicitUser?: string) => {
      await ensureSeeded().catch(() => {});
      const s = await db.settings.get("singleton").catch(() => undefined);
      const u = (explicitUser || s?.chessComUsername || "ssaabbbbii").toLowerCase();
      setUsername(u);

      const [fams, ops, nodes, dbGames] = await Promise.all([
        db.families.toArray().catch(() => []),
        db.openings.toArray().catch(() => []),
        db.nodes.toArray().catch(() => []),
        db.games.where("username").equals(u).reverse().sortBy("endTime").catch(() => [] as StoredGame[]),
      ]);

      const userGames =
        pickGames(dbGames, memoryGames, u);

      const freqs = computeOpeningFrequencies(userGames, fams, ops);
      const sortedFams = [...fams].sort(
        (a, b) => (freqs.byFamilyId[b.id]?.games || 0) - (freqs.byFamilyId[a.id]?.games || 0)
      );

      setGames(userGames);
      setFamilies(sortedFams);
      setOpenings(ops);
      setNodesMap(new Map(nodes.map((n) => [n.normFen, n])));

      if (initialFamily) {
        const fam = sortedFams.find((f) => f.id === initialFamily);
        if (fam) {
          setActiveColor(fam.color);
          setOrientation(fam.color);
          setSelectedFamilyId(fam.id);
        }
      }
    },
    [initialFamily, memoryGames]
  );

  useEffect(() => {
    loadGraph(activeUser);
    const onUserChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ username?: string }>).detail;
      if (detail?.username) loadGraph(detail.username);
    };
    const onGamesUpdated = () => loadGraph(activeUser);
    window.addEventListener("chess-os-user-changed", onUserChanged);
    window.addEventListener("chess-os-games-updated", onGamesUpdated);
    return () => {
      window.removeEventListener("chess-os-user-changed", onUserChanged);
      window.removeEventListener("chess-os-games-updated", onGamesUpdated);
    };
  }, [loadGraph, activeUser, dataVersion]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (actionsRef.current && !actionsRef.current.contains(e.target as Node)) {
        setActionsOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const frequencies = useMemo(
    () => computeOpeningFrequencies(games, families, openings),
    [games, families, openings]
  );

  const colorFamilies = useMemo(
    () => families.filter((f) => f.color === activeColor),
    [families, activeColor]
  );

  useEffect(() => {
    if (colorFamilies.length === 0) return;
    if (!colorFamilies.some((f) => f.id === selectedFamilyId)) {
      setSelectedFamilyId(colorFamilies[0].id);
    }
  }, [colorFamilies, selectedFamilyId]);

  const activeFamily = useMemo(
    () => colorFamilies.find((f) => f.id === selectedFamilyId) || colorFamilies[0] || null,
    [colorFamilies, selectedFamilyId]
  );

  const familyOpenings = useMemo(() => {
    if (!activeFamily) return [];
    return openings
      .filter((o) => o.familyId === activeFamily.id)
      .sort(
        (a, b) => (frequencies.byOpeningId[b.id]?.games || 0) - (frequencies.byOpeningId[a.id]?.games || 0)
      );
  }, [openings, activeFamily, frequencies]);

  const allOpeningDrops = useMemo(
    () =>
      detectOpeningEvalDrops(games, nodesMap, {
        maxMove: 10,
        minDropCp: 150,
        families,
        openings,
      }),
    [games, nodesMap, families, openings]
  );

  const colorDrops = useMemo(
    () => allOpeningDrops.filter((d) => d.userColor === activeColor),
    [allOpeningDrops, activeColor]
  );

  const filteredDrops = useMemo(() => {
    return colorDrops.filter((d) => {
      if (leakFilter === "deviation") return d.isRepertoireDeviation;
      if (leakFilter === "unprepped") return !d.isRepertoireDeviation;
      return true;
    });
  }, [colorDrops, leakFilter]);

  const unscannedOpeningGames = useMemo(
    () => games.filter((g) => !isGameOpeningScanned(g)),
    [games]
  );

  const unscannedOpening3mCount = useMemo(() => {
    const cutoffSec = Math.floor(Date.now() / 1000) - 90 * 86400;
    return unscannedOpeningGames.filter((g) => g.endTime >= cutoffSec).length;
  }, [unscannedOpeningGames]);

  const openingScannedCount = useMemo(
    () => games.filter((g) => isGameOpeningScanned(g)).length,
    [games]
  );

  // Active-color Opening Health metrics (bidirectional percentages)
  const colorHealth = useMemo(() => {
    const colorGames = games.filter((g) => g.userColor === activeColor);
    const total = colorGames.length;
    const wins = colorGames.filter((g) => g.result === "win").length;
    const draws = colorGames.filter((g) => g.result === "draw").length;
    const winRate = total ? Math.round(((wins + draws * 0.5) / total) * 100) : 0;
    const scanned = colorGames.filter((g) => isGameOpeningScanned(g)).length;
    const scannedPct = total ? Math.round((scanned / total) * 100) : 0;

    const dropGameIds = new Set<string>();
    for (const d of colorDrops) {
      for (const gid of d.gameIds) dropGameIds.add(gid);
    }
    const leakRatePct = scanned > 0 ? Math.min(100, Math.round((dropGameIds.size / scanned) * 100)) : 0;
    const cleanOpeningPct = scanned > 0 ? Math.max(0, 100 - leakRatePct) : 0;

    let adheredCount = 0;
    const sampleForAdherence = colorGames.slice(0, 200);
    for (const g of sampleForAdherence) {
      const diff = diffGameWithRepertoire(g, nodesMap);
      if (diff.inBookPlies >= 6 || diff.firstDeviationPly == null) adheredCount++;
    }
    const adherencePct = sampleForAdherence.length
      ? Math.round((adheredCount / sampleForAdherence.length) * 100)
      : 0;

    return { total, winRate, scanned, scannedPct, adherencePct, leakRatePct, cleanOpeningPct };
  }, [games, activeColor, nodesMap, colorDrops]);

  const mostPlayedForColor = useMemo(
    () => frequencies.userMostPlayed.filter((o) => o.userColor === activeColor).slice(0, 4),
    [frequencies.userMostPlayed, activeColor]
  );

  // If navigated with a target leak FEN from Scouting Report, load it and draw arrows once data loads
  useEffect(() => {
    if (!initialFen || allOpeningDrops.length === 0 || activeLeak) return;
    const match = allOpeningDrops.find(
      (d) => normalizeFen(d.fenBefore) === normalizeFen(initialFen) && d.userColor === activeColor
    );
    if (match) {
      setActiveLeak(match);
      setRightTab("leaks");
      if (match.movesBeforeSan.length > 0) {
        setCustomStartFen(null);
        setMoveHistorySan(match.movesBeforeSan);
      }
      setOrientation(match.userColor);
    }
  }, [initialFen, allOpeningDrops, activeColor, activeLeak]);

  // Default to Leaks tab when leaks exist, otherwise My Lines & Real Games
  useEffect(() => {
    if (initializedTabRef.current || games.length === 0) return;
    if (openingScannedCount > 0 || initialFen) {
      setRightTab(colorDrops.length > 0 || initialFen ? "leaks" : "lines");
      initializedTabRef.current = true;
    }
  }, [games.length, openingScannedCount, colorDrops.length, initialFen]);

  // Board snapshot
  const boardSnapshot = useMemo(() => {
    const chess = new Chess(customStartFen || START_FEN);
    let lastMove: [string, string] | undefined;
    for (const san of moveHistorySan) {
      const mv = chess.move(san);
      if (!mv) break;
      lastMove = [mv.from, mv.to];
    }
    const fen = chess.fen();
    return { fen, normFen: normalizeFen(fen), lastMove };
  }, [customStartFen, moveHistorySan]);

  const activeNode = nodesMap.get(boardSnapshot.normFen);

  useEffect(() => {
    setNoteDraft(activeNode?.notes || "");
    setArrowsDraft(activeNode?.arrows || []);
    setCirclesDraft(activeNode?.circles || []);
  }, [boardSnapshot.normFen, activeNode]);

  useEffect(() => {
    setContextState({
      pageName: "Opening Lab",
      username,
      currentFen: boardSnapshot.fen,
      currentPly: moveHistorySan.length,
      activeGame: null,
      activeAnalyzedPly: undefined,
    });
  }, [username, boardSnapshot.fen, moveHistorySan.length, setContextState]);

  // Unified My Lines + Real Games rows at current board FEN
  const unifiedMoves = useMemo(() => {
    const tree = buildPersonalTreeAtFen(games, boardSnapshot.fen, activeColor, 20);
    const prepEdges = activeNode
      ? activeNode.edges.filter((e) => {
          const op = openings.find((o) => o.id === e.openingId);
          return op ? op.color === activeColor : true;
        })
      : [];

    const leaksAtFen = colorDrops.filter((d) => d.normFenBefore === boardSnapshot.normFen);
    const leakBySan = new Map(leaksAtFen.map((d) => [d.playedMoveSan, d]));

    const map = new Map<
      string,
      {
        san: string;
        uci: string;
        inPrep: boolean;
        openingName?: string;
        note?: string;
        games: number;
        wins: number;
        draws: number;
        losses: number;
        winRate: number;
        leak?: OpeningEvalDropLeak;
      }
    >();

    for (const edge of prepEdges) {
      const existing = map.get(edge.san);
      if (!existing) {
        map.set(edge.san, {
          san: edge.san,
          uci: edge.uci,
          inPrep: true,
          openingName: edge.openingName,
          note: edge.note,
          games: 0,
          wins: 0,
          draws: 0,
          losses: 0,
          winRate: 0,
          leak: leakBySan.get(edge.san),
        });
      } else {
        existing.inPrep = true;
        existing.openingName = existing.openingName || edge.openingName;
        existing.note = existing.note || edge.note;
      }
    }

    for (const mv of tree.moves) {
      const existing = map.get(mv.san);
      if (existing) {
        existing.games = mv.games;
        existing.wins = mv.wins;
        existing.draws = mv.draws;
        existing.losses = mv.losses;
        existing.winRate = mv.winRate;
        existing.leak = existing.leak || leakBySan.get(mv.san);
      } else {
        map.set(mv.san, {
          san: mv.san,
          uci: mv.uci,
          inPrep: false,
          games: mv.games,
          wins: mv.wins,
          draws: mv.draws,
          losses: mv.losses,
          winRate: mv.winRate,
          leak: leakBySan.get(mv.san),
        });
      }
    }

    return {
      totalReached: tree.totalReached,
      rows: [...map.values()].sort(
        (a, b) => Number(b.inPrep) - Number(a.inPrep) || b.games - a.games
      ),
    };
  }, [games, boardSnapshot.fen, boardSnapshot.normFen, activeColor, activeNode, openings, colorDrops]);

  // Display arrows: if inspecting an active leak on its exact FEN, show red played move & green best/prep move
  const displayArrows = useMemo<BoardArrow[]>(() => {
    if (activeLeak && activeLeak.normFenBefore === boardSnapshot.normFen) {
      const arr: BoardArrow[] = [];
      if (activeLeak.playedMoveUci.length >= 4) {
        arr.push({
          orig: activeLeak.playedMoveUci.slice(0, 2),
          dest: activeLeak.playedMoveUci.slice(2, 4),
          brush: "red",
        });
      }
      if (activeLeak.bestMoveUci.length >= 4) {
        arr.push({
          orig: activeLeak.bestMoveUci.slice(0, 2),
          dest: activeLeak.bestMoveUci.slice(2, 4),
          brush: "green",
        });
      }
      return arr;
    }
    return arrowsDraft;
  }, [activeLeak, boardSnapshot.normFen, arrowsDraft]);

  // Optional Master Explorer fetch
  useEffect(() => {
    if (!masterOpen || rightTab !== "plans") return;
    let cancelled = false;
    setExplorerLoading(true);
    fetch(`/api/lichess/explorer?fen=${encodeURIComponent(boardSnapshot.fen)}&source=masters`)
      .then((r) => r.json())
      .then((d) => {
        if (!cancelled) setExplorerMoves(Array.isArray(d.moves) ? d.moves.slice(0, 6) : []);
      })
      .catch(() => {
        if (!cancelled) setExplorerMoves([]);
      })
      .finally(() => {
        if (!cancelled) setExplorerLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [masterOpen, rightTab, boardSnapshot.fen]);

  // Optional Live Stockfish eval
  useEffect(() => {
    if (!showEngine) return;
    let cancelled = false;
    stockfishEngine
      .evaluatePosition(boardSnapshot.fen, {
        depth: 12,
        multiPv: 2,
        onProgress: (r) => {
          if (!cancelled) setEngineEval(r);
        },
      })
      .then((r) => {
        if (!cancelled) setEngineEval(r);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showEngine, boardSnapshot.fen]);

  const handleSwitchColor = (c: PlayerColor) => {
    setActiveColor(c);
    setOrientation(c);
    setActiveLeak(null);
    setCustomStartFen(null);
    setMoveHistorySan([]);
  };

  const handleInspectLeak = (leak: OpeningEvalDropLeak) => {
    setActiveLeak(leak);
    setOrientation(leak.userColor);
    if (leak.movesBeforeSan.length > 0) {
      setCustomStartFen(null);
      setMoveHistorySan(leak.movesBeforeSan);
    } else {
      setCustomStartFen(leak.fenBefore);
      setMoveHistorySan([]);
    }
  };

  const handleOpenSaveFix = (leak?: OpeningEvalDropLeak) => {
    if (leak) {
      const fixMoves =
        leak.movesBeforeSan.length > 0 ? [...leak.movesBeforeSan, leak.bestMoveSan] : moveHistorySan;
      setQuickSaveMoves(fixMoves);
      setQuickSaveNote(
        `Avoid ${leak.playedMoveSan} (${formatEvalDropLabel(leak.avgDropCp, {
          walkedIntoMate: leak.walkedIntoMate,
          missedForcedMate: leak.missedForcedMate,
        })} eval drop). Play ${leak.bestMoveSan} instead.`
      );
    } else {
      setQuickSaveMoves(moveHistorySan);
      setQuickSaveNote(noteDraft);
    }
    setQuickSaveOpen(true);
  };

  const handleSaveNodeNotes = async () => {
    const saved = await saveNodeCustomAnnotations({
      normFen: boardSnapshot.normFen,
      notes: noteDraft,
      arrows: arrowsDraft,
      circles: circlesDraft,
    });
    setNodesMap((prev) => {
      const next = new Map(prev);
      next.set(saved.normFen, saved);
      return next;
    });
    setToast("Saved position note.");
  };

  const handleImportPgn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeFamily) return;
    const parsed = parseGamePgn(importPgnText);
    if (parsed.movesSan.length === 0) {
      setToast("No valid moves parsed from PGN.");
      return;
    }
    const name = importOpeningName.trim() || "Imported Line";
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const res = await saveQuickPrepLine({
      movesSan: parsed.movesSan.slice(0, 20),
      color: activeFamily.color,
      familyId: activeFamily.id,
      openingId: id,
      openingName: name,
      tags: ["#plan"],
    });
    await loadGraph();
    setCustomStartFen(null);
    setMoveHistorySan(parsed.movesSan.slice(0, 8));
    setImportPgnOpen(false);
    setImportPgnText("");
    setImportOpeningName("");
    setToast(`Imported "${name}" (+${res.drillCardsAdded} drill cards).`);
  };

  const handleCreateFamily = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFamName.trim()) return;
    const id = `family-${newFamName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now().toString().slice(-4)}`;
    const fam: PatternFamily = {
      id,
      name: newFamName.trim(),
      color: newFamColor,
      subtitle: newFamSubtitle.trim() || "Custom opening system",
      dnaSummary: newFamDna.trim() || "Custom opening pattern family.",
      sharedBlueprint: [newFamDna.trim() || "Shared development and pawn-break plan."],
      keyBenefits: ["Grouped under one strategic plan."],
      comparisonRows: [],
      openingsIncluded: [],
      createdAt: Date.now(),
    };
    await db.families.put(fam);
    setFamilies((prev) => [...prev, fam]);
    setActiveColor(fam.color);
    setOrientation(fam.color);
    setSelectedFamilyId(fam.id);
    setNewFamilyOpen(false);
    setNewFamName("");
    setNewFamSubtitle("");
    setNewFamDna("");
    setToast(`Created system "${fam.name}".`);
  };

  const currentMoveNum = Math.ceil(moveHistorySan.length / 2);

  return (
    <div className="space-y-5">
      {/* Calm Header */}
      <header className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Opening Lab</h1>
          <p className="text-xs" style={{ color: "var(--muted)" }}>
            Moves 1–10 · Planned repertoire lines overlaid with -1.5+ real-game leaks
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* White | Black Toggle */}
          <div
            className="inline-flex rounded-lg border p-0.5 text-xs"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            {(["white", "black"] as const).map((c) => {
              const active = activeColor === c;
              const count = allOpeningDrops.filter((d) => d.userColor === c).length;
              return (
                <button
                  key={c}
                  type="button"
                  onClick={() => handleSwitchColor(c)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md font-medium capitalize transition-colors cursor-pointer ${
                    active ? "bg-white/[0.09] text-[var(--text)]" : "opacity-65 hover:opacity-100"
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full border ${
                      c === "white"
                        ? "bg-stone-100 border-stone-400"
                        : "bg-stone-900 border-stone-500"
                    }`}
                  />
                  <span>{c}</span>
                  {count > 0 && (
                    <span className="text-[10px] font-mono text-rose-400 tabular-nums">{count}</span>
                  )}
                </button>
              );
            })}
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
          ) : (
            unscannedOpeningGames.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => startScan({ scope: "all", kind: "openings" })}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
                >
                  <Cpu className="w-3.5 h-3.5" />
                  <span className="tabular-nums">
                    Scan All Moves 1–10 ({unscannedOpeningGames.length})
                  </span>
                </button>
                {unscannedOpening3mCount > 0 &&
                  unscannedOpening3mCount < unscannedOpeningGames.length && (
                    <button
                      type="button"
                      onClick={() => startScan({ scope: "3m", kind: "openings" })}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer"
                      style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                    >
                      <span className="tabular-nums">
                        Last 3 Months ({unscannedOpening3mCount})
                      </span>
                    </button>
                  )}
              </>
            )
          )}

          {/* Overflow Actions Dropdown */}
          <div className="relative" ref={actionsRef}>
            <button
              type="button"
              onClick={() => setActionsOpen((o) => !o)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs hover:bg-white/[0.04] cursor-pointer"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
              aria-label="Opening Lab actions"
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
            {actionsOpen && (
              <div
                className="absolute right-0 mt-1.5 w-44 rounded-xl border shadow-xl py-1 z-30 text-xs"
                style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
              >
                <button
                  type="button"
                  onClick={() => {
                    setActionsOpen(false);
                    setNewFamColor(activeColor);
                    setNewFamilyOpen(true);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 hover:bg-white/[0.05] cursor-pointer text-left"
                >
                  <Plus className="w-3.5 h-3.5 opacity-70" /> New System
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActionsOpen(false);
                    setImportPgnOpen(true);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 hover:bg-white/[0.05] cursor-pointer text-left"
                >
                  <Upload className="w-3.5 h-3.5 opacity-70" /> Import PGN
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActionsOpen(false);
                    const pgn = exportRepertoireToPgn([...nodesMap.values()], activeFamily?.id);
                    downloadTextFile(pgn, `${activeFamily?.id || "repertoire"}.pgn`);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 hover:bg-white/[0.05] cursor-pointer text-left"
                >
                  <Download className="w-3.5 h-3.5 opacity-70" /> Export PGN
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {toast && (
        <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200 flex items-center justify-between gap-2">
          <span>{toast}</span>
          <button type="button" onClick={() => setToast("")} className="underline cursor-pointer">
            Dismiss
          </button>
        </div>
      )}

      {/* Calm Opening Health Summary Strip (Active Color) */}
      <section
        className="rounded-xl border grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
      >
        <div className="px-5 py-3.5 space-y-0.5" style={{ borderColor: "var(--border)" }}>
          <div className="text-[11px]" style={{ color: "var(--muted)" }}>
            {activeColor === "white" ? "White" : "Black"} Score
          </div>
          <div className="text-xl font-semibold tabular-nums">
            {colorHealth.total > 0 ? `${colorHealth.winRate}%` : "—"}
          </div>
          <div className="text-[11px] tabular-nums" style={{ color: "var(--muted)" }}>
            {colorHealth.total} games played
          </div>
        </div>
        <div className="px-5 py-3.5 space-y-0.5" style={{ borderColor: "var(--border)" }}>
          <div className="text-[11px]" style={{ color: "var(--muted)" }}>
            Clean Openings (Moves 1–10)
          </div>
          <div className="text-xl font-semibold tabular-nums">
            {colorHealth.scanned > 0 ? `${colorHealth.cleanOpeningPct}%` : "—"}
          </div>
          <div className="text-[11px] tabular-nums" style={{ color: "var(--muted)" }}>
            {colorHealth.scanned > 0
              ? `${colorHealth.leakRatePct}% leak rate (-1.5+ drop) · ${colorHealth.scannedPct}% scanned`
              : "Waiting for moves 1–10 scan"}
          </div>
        </div>
        <div className="px-5 py-3.5 space-y-0.5" style={{ borderColor: "var(--border)" }}>
          <div className="text-[11px]" style={{ color: "var(--muted)" }}>
            Prep Adherence (Move 3+)
          </div>
          <div className="text-xl font-semibold tabular-nums">
            {colorHealth.total > 0 ? `${colorHealth.adherencePct}%` : "—"}
          </div>
          <div className="text-[11px]" style={{ color: "var(--muted)" }}>
            Games staying in your planned lines
          </div>
        </div>
      </section>

      {/* Most Played Real Openings Strip (Active Color) */}
      {mostPlayedForColor.length > 0 && (
        <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          {mostPlayedForColor.map((op) => {
            const wPct = Math.round((op.wins / op.games) * 100);
            const dPct = Math.round((op.draws / op.games) * 100);
            const lPct = Math.max(0, 100 - wPct - dPct);
            const leakCount = colorDrops.filter(
              (d) =>
                d.openingName.toLowerCase().includes(op.ecoName.toLowerCase().split(":")[0].trim())
            ).length;
            return (
              <button
                key={`${op.userColor}-${op.ecoName}`}
                type="button"
                onClick={() => {
                  setActiveLeak(null);
                  setCustomStartFen(null);
                  setMoveHistorySan(op.sampleMoves.slice(0, 8));
                  setOrientation(op.userColor);
                  setRightTab(leakCount > 0 ? "leaks" : "lines");
                }}
                className="text-left rounded-xl border px-3.5 py-2.5 hover:border-emerald-500/45 transition-colors cursor-pointer space-y-1.5"
                style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
              >
                <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                  <span style={{ color: "var(--muted)" }}>{op.games} games</span>
                  <span className="flex items-center gap-1.5">
                    <span className="font-medium text-emerald-400">{op.winRate}%</span>
                    {leakCount > 0 && (
                      <span className="w-1.5 h-1.5 rounded-full bg-rose-400" title={`${leakCount} leak(s)`} />
                    )}
                  </span>
                </div>
                <div className="text-xs font-medium truncate" title={op.ecoName}>
                  {op.ecoName}
                </div>
                <div className="h-1.5 rounded-full overflow-hidden flex bg-black/30">
                  <div className="bg-emerald-500" style={{ width: `${wPct}%` }} />
                  <div className="bg-stone-400" style={{ width: `${dPct}%` }} />
                  <div className="bg-rose-400" style={{ width: `${lPct}%` }} />
                </div>
              </button>
            );
          })}
        </section>
      )}

      {/* Single Compact Row of System Pills (Active Color Only) */}
      {colorFamilies.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {colorFamilies.map((fam) => {
            const active = fam.id === activeFamily?.id;
            const stat = frequencies.byFamilyId[fam.id];
            const famLeaks = colorDrops.filter((d) => d.familyId === fam.id).length;
            return (
              <button
                key={fam.id}
                type="button"
                onClick={() => {
                  setSelectedFamilyId(fam.id);
                  setOrientation(fam.color);
                }}
                className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs transition-colors cursor-pointer ${
                  active
                    ? "border-emerald-500/50 bg-emerald-500/12 text-[var(--text)]"
                    : "hover:bg-white/[0.04]"
                }`}
                style={
                  !active
                    ? { backgroundColor: "var(--surface)", borderColor: "var(--border)", color: "var(--muted)" }
                    : undefined
                }
              >
                <span className="font-medium">{fam.name}</span>
                <span className="tabular-nums opacity-75">
                  {stat?.games || 0}g · {stat?.winRate || 0}%
                </span>
                {famLeaks > 0 && (
                  <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-400 text-[10px] font-mono tabular-nums">
                    {famLeaks} leak{famLeaks === 1 ? "" : "s"}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Clean 2-Column Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left: Board + Controls + Planned Lines */}
        <div
          className="xl:col-span-5 rounded-xl border p-4 space-y-3"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <InteractiveBoard
            fen={boardSnapshot.fen}
            orientation={orientation}
            interactive={true}
            lastMove={boardSnapshot.lastMove}
            arrows={displayArrows}
            circles={circlesDraft}
            onMove={(mv) => {
              setActiveLeak(null);
              setMoveHistorySan((prev) => [...prev, mv.san]);
            }}
            onDrawChange={(newArrows, newCircles) => {
              setArrowsDraft(newArrows);
              setCirclesDraft(newCircles);
            }}
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setActiveLeak(null);
                  setCustomStartFen(null);
                  setMoveHistorySan([]);
                }}
                className="px-2.5 py-1.5 rounded-lg border text-xs hover:bg-white/[0.04] cursor-pointer inline-flex items-center gap-1"
                style={{ borderColor: "var(--border)" }}
              >
                <RotateCcw className="w-3.5 h-3.5" /> Start
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveLeak(null);
                  setMoveHistorySan((p) => p.slice(0, -1));
                }}
                disabled={moveHistorySan.length === 0}
                className="px-2.5 py-1.5 rounded-lg border text-xs hover:bg-white/[0.04] cursor-pointer inline-flex items-center gap-1 disabled:opacity-40"
                style={{ borderColor: "var(--border)" }}
              >
                <ChevronLeft className="w-3.5 h-3.5" /> Back
              </button>
              <button
                type="button"
                onClick={() => setOrientation((o) => (o === "white" ? "black" : "white"))}
                className="p-1.5 rounded-lg border hover:bg-white/[0.04] cursor-pointer"
                style={{ borderColor: "var(--border)" }}
                title="Flip board"
              >
                <FlipVertical2 className="w-3.5 h-3.5" />
              </button>
              <span
                className={`text-[11px] font-mono tabular-nums px-2 py-1 rounded border ${
                  currentMoveNum <= 10 ? "text-emerald-400" : "text-amber-300"
                }`}
                style={{ borderColor: "var(--border)", backgroundColor: "var(--surface-2)" }}
              >
                Move {currentMoveNum}/10
              </span>
            </div>

            <button
              type="button"
              onClick={() => handleOpenSaveFix(activeLeak || undefined)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
            >
              <BookmarkPlus className="w-3.5 h-3.5" /> Save Fix to Prep
            </button>
          </div>

          <div
            className="rounded-lg border px-3 py-2 text-xs font-mono leading-relaxed"
            style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
          >
            {moveHistorySan.length > 0
              ? moveHistorySan
                  .map((m, i) => (i % 2 === 0 ? `${Math.floor(i / 2) + 1}.${m}` : m))
                  .join(" ")
              : "Starting position — play moves or load a planned line / leak."}
          </div>

          {activeLeak && activeLeak.normFenBefore === boardSnapshot.normFen && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs space-y-1">
              <div className="flex items-center justify-between gap-2 font-medium">
                <span>
                  Move {activeLeak.moveNumber} leak:{" "}
                  <span className="font-mono text-rose-400">{activeLeak.playedMoveSan}</span>{" "}
                  (red) vs{" "}
                  <span className="font-mono text-emerald-400">{activeLeak.bestMoveSan}</span>{" "}
                  (green)
                </span>
                <span className="font-mono text-rose-400 tabular-nums">
                  {formatEvalDropLabel(activeLeak.avgDropCp, {
                    walkedIntoMate: activeLeak.walkedIntoMate,
                    missedForcedMate: activeLeak.missedForcedMate,
                  })}
                </span>
              </div>
              <p className="text-[11px]" style={{ color: "var(--muted)" }}>
                {activeLeak.coachSummary}
              </p>
            </div>
          )}

          {/* Compact Planned Lines in Selected System */}
          {familyOpenings.length > 0 && (
            <div className="pt-2 space-y-1.5">
              <div
                className="text-[11px] font-medium uppercase tracking-wide"
                style={{ color: "var(--muted)" }}
              >
                Planned Lines · {activeFamily?.name}
              </div>
              <div className="divide-y rounded-lg border overflow-hidden" style={{ borderColor: "var(--border)" }}>
                {familyOpenings.map((op) => {
                  const opStat = frequencies.byOpeningId[op.id];
                  const opLeakCount = colorDrops.filter((d) =>
                    d.openingName.toLowerCase().includes(op.name.toLowerCase().split("—")[0].trim())
                  ).length;
                  return (
                    <button
                      key={op.id}
                      type="button"
                      onClick={() => {
                        setActiveLeak(null);
                        setCustomStartFen(null);
                        setMoveHistorySan(op.startMovesSan);
                        setOrientation(op.color);
                      }}
                      className="w-full text-left px-3 py-2 text-xs hover:bg-white/[0.04] transition-colors cursor-pointer flex items-center justify-between gap-2"
                      style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                    >
                      <span className="font-medium truncate">{op.name}</span>
                      <span className="flex items-center gap-2 shrink-0 tabular-nums text-[11px]">
                        <span style={{ color: "var(--muted)" }}>
                          {opStat?.games || 0}g · {opStat?.winRate || 0}%
                        </span>
                        {opLeakCount > 0 && (
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-400" title={`${opLeakCount} leak(s)`} />
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Right: 3 Focused Tabs */}
        <div
          className="xl:col-span-7 rounded-xl border p-5 space-y-4"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-b pb-3"
            style={{ borderColor: "var(--border)" }}
          >
            <div className="flex gap-1.5">
              {(
                [
                  { id: "leaks", label: `Leaks (-1.5+)${colorDrops.length ? ` · ${colorDrops.length}` : ""}` },
                  { id: "lines", label: "My Lines & Real Games" },
                  { id: "plans", label: "Plans & Notes" },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setRightTab(t.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium border cursor-pointer transition-colors ${
                    rightTab === t.id
                      ? "bg-emerald-500/15 border-emerald-500/35 text-emerald-300"
                      : "border-transparent hover:bg-white/[0.04]"
                  }`}
                  style={rightTab !== t.id ? { color: "var(--muted)" } : undefined}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {/* TAB 1: LEAKS (-1.5+) */}
          {rightTab === "leaks" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: "all", label: "All (-1.5+)" },
                    { id: "deviation", label: "Repertoire Deviations" },
                    { id: "unprepped", label: "Unprepped (< Move 10)" },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setLeakFilter(f.id)}
                    className={`px-2.5 py-1 rounded-md text-xs border cursor-pointer ${
                      leakFilter === f.id
                        ? "bg-white/[0.08] border-white/20 text-[var(--text)]"
                        : "border-transparent hover:bg-white/[0.04]"
                    }`}
                    style={leakFilter !== f.id ? { color: "var(--muted)" } : undefined}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              {openingScannedCount === 0 ? (
                <div
                  className="rounded-xl border p-8 text-center space-y-3"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <div className="text-sm font-medium">
                    {scanState
                      ? `Auto-scanning moves 1–10 (${scanState.done + 1}/${scanState.total})…`
                      : "Waiting for moves 1–10 scan"}
                  </div>
                  <p className="text-xs max-w-md mx-auto" style={{ color: "var(--muted)" }}>
                    {scanState
                      ? "Leaks (-1.5+ eval drops and prep deviations) appear here live as each game finishes."
                      : "Scan moves 1–10 across all loaded games (default) or just the last 3 months with local Stockfish 19 to uncover every -1.5+ eval drop and deviation from your prep."}
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      disabled={Boolean(scanState) || unscannedOpeningGames.length === 0}
                      onClick={() => startScan({ scope: "all", kind: "openings" })}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                    >
                      <Cpu className="w-3.5 h-3.5" />
                      <span className="tabular-nums">
                        Scan All Moves 1–10 ({unscannedOpeningGames.length})
                      </span>
                    </button>
                    {unscannedOpening3mCount > 0 &&
                      unscannedOpening3mCount < unscannedOpeningGames.length && (
                        <button
                          type="button"
                          disabled={Boolean(scanState)}
                          onClick={() => startScan({ scope: "3m", kind: "openings" })}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border text-xs font-medium hover:bg-white/[0.04] cursor-pointer disabled:opacity-50"
                          style={{ borderColor: "var(--border)" }}
                        >
                          <span className="tabular-nums">
                            Last 3 Months ({unscannedOpening3mCount})
                          </span>
                        </button>
                      )}
                  </div>
                </div>
              ) : filteredDrops.length === 0 ? (
                <div
                  className="rounded-xl border p-6 text-center text-xs"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)", color: "var(--muted)" }}
                >
                  No matching -1.5+ eval drops in moves 1–10 for {activeColor} under this filter.
                </div>
              ) : (
                <div className="space-y-2.5 max-h-[560px] overflow-y-auto scroller pr-1">
                  {filteredDrops.map((leak) => {
                    const isSelected = activeLeak?.key === leak.key;
                    return (
                      <div
                        key={leak.key}
                        className={`rounded-xl border p-3.5 space-y-2.5 transition-colors ${
                          isSelected ? "border-emerald-500/50 bg-emerald-500/[0.06]" : ""
                        }`}
                        style={
                          !isSelected
                            ? { backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }
                            : undefined
                        }
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-medium truncate">{leak.openingName}</span>
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                                  leak.isRepertoireDeviation
                                    ? "bg-amber-500/15 text-amber-300"
                                    : "bg-white/[0.06] text-[var(--muted)]"
                                }`}
                              >
                                {leak.isRepertoireDeviation ? "Deviated from Prep" : "Unprepped Trap"}
                              </span>
                            </div>
                            <div className="text-xs tabular-nums" style={{ color: "var(--muted)" }}>
                              Move {leak.moveNumber} · {leak.occurrences}× reached · Played{" "}
                              <span className="font-mono text-rose-400">{leak.playedMoveSan}</span> ·{" "}
                              {leak.isRepertoireDeviation && leak.expectedPrepMoves.length > 0 ? (
                                <>
                                  Prep{" "}
                                  <span className="font-mono text-emerald-400">
                                    {leak.expectedPrepMoves.join(" / ")}
                                  </span>
                                </>
                              ) : (
                                <>
                                  Best{" "}
                                  <span className="font-mono text-emerald-400">{leak.bestMoveSan}</span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="text-right shrink-0">
                            <div className="text-sm font-semibold font-mono text-rose-400 tabular-nums">
                              {formatEvalDropLabel(leak.avgDropCp, {
                                walkedIntoMate: leak.walkedIntoMate,
                                missedForcedMate: leak.missedForcedMate,
                              })}
                            </div>
                            <div className="text-[10px]" style={{ color: "var(--muted)" }}>
                              {leak.motif}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleInspectLeak(leak)}
                            className="px-2.5 py-1 rounded-md border text-xs font-medium hover:bg-white/[0.05] cursor-pointer"
                            style={{ borderColor: "var(--border)" }}
                          >
                            Load on Board
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenSaveFix(leak)}
                            className="px-2.5 py-1 rounded-md bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 text-xs font-medium cursor-pointer"
                          >
                            Save Fix to Prep
                          </button>
                          <Link
                            href={`/games?game=${encodeURIComponent(leak.sampleGameId)}&ply=${leak.samplePly}`}
                            className="text-xs hover:underline ml-auto"
                            style={{ color: "var(--muted)" }}
                          >
                            Game →
                          </Link>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB 2: MY LINES & REAL GAMES (UNIFIED) */}
          {rightTab === "lines" && (
            <div className="space-y-4">
              <div className="flex items-center justify-between text-xs" style={{ color: "var(--muted)" }}>
                <span>
                  Reached in <strong className="text-[var(--text)] tabular-nums">{unifiedMoves.totalReached}</strong>{" "}
                  of your {activeColor} games
                </span>
                <span>Click any move to step forward</span>
              </div>

              {unifiedMoves.rows.length === 0 ? (
                <div
                  className="rounded-xl border p-6 text-center text-xs"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)", color: "var(--muted)" }}
                >
                  No planned or played moves recorded from this exact position yet. Play moves on the board and click{" "}
                  <strong>Save Fix to Prep</strong>.
                </div>
              ) : (
                <div className="table-wrapper">
                  <table className="chess-table">
                    <thead>
                      <tr>
                        <th>Move</th>
                        <th>Status</th>
                        <th>Games</th>
                        <th>W / D / L</th>
                      </tr>
                    </thead>
                    <tbody>
                      {unifiedMoves.rows.map((row) => {
                        const total = row.games;
                        const wPct = total ? Math.round((row.wins / total) * 100) : 0;
                        const dPct = total ? Math.round((row.draws / total) * 100) : 0;
                        const lPct = total ? Math.max(0, 100 - wPct - dPct) : 0;
                        return (
                          <tr
                            key={row.san}
                            onClick={() => {
                              setActiveLeak(null);
                              setMoveHistorySan((p) => [...p, row.san]);
                            }}
                            className="cursor-pointer"
                          >
                            <th className="font-mono font-semibold text-sm">
                              <span className={row.inPrep ? "text-emerald-400" : ""}>{row.san}</span>
                            </th>
                            <td>
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span
                                  className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                                    row.inPrep
                                      ? "bg-emerald-500/15 text-emerald-300"
                                      : "bg-white/[0.06] text-[var(--muted)]"
                                  }`}
                                >
                                  {row.inPrep ? "In Prep" : "Played (Not in Prep)"}
                                </span>
                                {row.leak && (
                                  <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-400 text-[10px] font-mono tabular-nums">
                                    {formatEvalDropLabel(row.leak.avgDropCp, {
                                      walkedIntoMate: row.leak.walkedIntoMate,
                                      missedForcedMate: row.leak.missedForcedMate,
                                    })}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="tabular-nums text-xs">{total}</td>
                            <td>
                              {total > 0 ? (
                                <div className="flex items-center gap-2">
                                  <div className="w-24 h-1.5 rounded-full overflow-hidden flex bg-black/30">
                                    <div className="bg-emerald-500" style={{ width: `${wPct}%` }} />
                                    <div className="bg-stone-400" style={{ width: `${dPct}%` }} />
                                    <div className="bg-rose-400" style={{ width: `${lPct}%` }} />
                                  </div>
                                  <span className="text-[11px] tabular-nums" style={{ color: "var(--muted)" }}>
                                    {row.winRate}%
                                  </span>
                                </div>
                              ) : (
                                <span className="text-[11px]" style={{ color: "var(--muted)" }}>
                                  Planned
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Optional Live Engine */}
              <div className="pt-3 border-t space-y-2" style={{ borderColor: "var(--border)" }}>
                <label className="inline-flex items-center gap-2 text-xs cursor-pointer" style={{ color: "var(--muted)" }}>
                  <input
                    type="checkbox"
                    checked={showEngine}
                    onChange={(e) => setShowEngine(e.target.checked)}
                  />
                  <span>Live Stockfish Eval</span>
                </label>
                {showEngine && engineEval && (
                  <div
                    className="rounded-lg border p-2.5 text-xs font-mono space-y-1"
                    style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                  >
                    {engineEval.lines.map((l) => (
                      <div key={l.multipv} className="flex items-center gap-2">
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 tabular-nums">
                          {formatEvalLabel(l.cpWhite, l.mateWhite)}
                        </span>
                        <span className="truncate">{l.pvSan.join(" ")}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 3: PLANS & NOTES */}
          {rightTab === "plans" && (
            <div className="space-y-5">
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <label className="font-medium">Position Note (right-click board to draw arrows)</label>
                  <span className="tabular-nums" style={{ color: "var(--muted)" }}>
                    {arrowsDraft.length} arrows · {circlesDraft.length} circles
                  </span>
                </div>
                <textarea
                  rows={3}
                  value={noteDraft}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  placeholder="Write strategic plan, pawn break idea, or trap warning..."
                  className="w-full rounded-lg border p-2.5 text-xs"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleSaveNodeNotes}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" /> Save Note
                  </button>
                </div>
              </div>

              {activeFamily && (
                <div
                  className="rounded-xl border p-4 space-y-2.5"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-emerald-400">
                      {activeFamily.name} — Strategic Blueprint
                    </div>
                    <Link
                      href={`/practice?tab=drills&family=${encodeURIComponent(activeFamily.id)}`}
                      className="text-xs text-emerald-400 hover:underline inline-flex items-center gap-1"
                    >
                      <Compass className="w-3 h-3" /> Drill This System
                    </Link>
                  </div>
                  <p className="text-xs leading-relaxed" style={{ color: "var(--muted)" }}>
                    {activeFamily.dnaSummary}
                  </p>
                  <ul className="space-y-1 text-xs list-disc pl-4 leading-relaxed">
                    {activeFamily.sharedBlueprint.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Collapsible Master Stats Lookup */}
              <div className="rounded-xl border overflow-hidden" style={{ borderColor: "var(--border)" }}>
                <button
                  type="button"
                  onClick={() => setMasterOpen((o) => !o)}
                  className="w-full px-4 py-2.5 flex items-center justify-between text-xs font-medium hover:bg-white/[0.03] cursor-pointer"
                  style={{ backgroundColor: "var(--surface-2)" }}
                >
                  <span className="inline-flex items-center gap-2">
                    <Globe className="w-3.5 h-3.5 opacity-70" />
                    <span>Master Database Lookup</span>
                  </span>
                  <ChevronDown className={`w-3.5 h-3.5 transition-transform ${masterOpen ? "rotate-180" : ""}`} />
                </button>
                {masterOpen && (
                  <div className="p-3">
                    {explorerLoading ? (
                      <p className="text-xs py-2 text-center" style={{ color: "var(--muted)" }}>
                        Querying Masters database...
                      </p>
                    ) : explorerMoves.length === 0 ? (
                      <p className="text-xs py-2 text-center" style={{ color: "var(--muted)" }}>
                        No master games reached this exact position.
                      </p>
                    ) : (
                      <table className="chess-table">
                        <thead>
                          <tr>
                            <th>Move</th>
                            <th>Games</th>
                            <th>White / Draw / Black</th>
                          </tr>
                        </thead>
                        <tbody>
                          {explorerMoves.map((m) => {
                            const total = m.white + m.draws + m.black;
                            const wPct = total ? Math.round((m.white / total) * 100) : 0;
                            const dPct = total ? Math.round((m.draws / total) * 100) : 0;
                            const bPct = Math.max(0, 100 - wPct - dPct);
                            return (
                              <tr
                                key={m.uci}
                                onClick={() => {
                                  setActiveLeak(null);
                                  setMoveHistorySan((p) => [...p, m.san]);
                                }}
                                className="cursor-pointer"
                              >
                                <th className="font-mono text-emerald-400">{m.san}</th>
                                <td className="tabular-nums text-xs">{total.toLocaleString()}</td>
                                <td className="tabular-nums text-xs" style={{ color: "var(--muted)" }}>
                                  {wPct}% / {dPct}% / {bPct}%
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      <QuickSavePrepModal
        open={quickSaveOpen}
        onClose={() => setQuickSaveOpen(false)}
        movesSan={quickSaveMoves}
        defaultColor={activeColor}
        defaultNote={quickSaveNote}
        arrows={arrowsDraft}
        circles={circlesDraft}
        onSaved={(msg) => {
          setToast(msg);
          loadGraph();
        }}
      />

      <ModalDialog
        open={importPgnOpen}
        onClose={() => setImportPgnOpen(false)}
        title="Import PGN Line"
      >
        <form onSubmit={handleImportPgn} className="space-y-3">
          <div>
            <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>
              Opening / Branch Name
            </label>
            <input
              type="text"
              required
              value={importOpeningName}
              onChange={(e) => setImportOpeningName(e.target.value)}
              placeholder="e.g. Vienna Mieses Variation"
              className="w-full rounded-lg border px-3 py-2 text-sm"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>
              PGN Moves
            </label>
            <textarea
              rows={5}
              required
              value={importPgnText}
              onChange={(e) => setImportPgnText(e.target.value)}
              placeholder="1. e4 e5 2. Nc3 Nf6 3. g3..."
              className="w-full rounded-lg border p-2.5 text-xs font-mono"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setImportPgnOpen(false)}
              className="px-3 py-1.5 rounded-lg border text-xs cursor-pointer"
              style={{ borderColor: "var(--border)" }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-3.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-medium cursor-pointer"
            >
              Import &amp; Generate Drills
            </button>
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={newFamilyOpen}
        onClose={() => setNewFamilyOpen(false)}
        title="Create New Opening System"
      >
        <form onSubmit={handleCreateFamily} className="space-y-3">
          <div>
            <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>
              System Name
            </label>
            <input
              type="text"
              required
              value={newFamName}
              onChange={(e) => setNewFamName(e.target.value)}
              placeholder="e.g. White d4-c4 Catalan"
              className="w-full rounded-lg border px-3 py-2 text-sm"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>
              Color
            </label>
            <select
              value={newFamColor}
              onChange={(e) => setNewFamColor(e.target.value as PlayerColor)}
              className="w-full rounded-lg border px-3 py-2 text-sm"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
            >
              <option value="white">White</option>
              <option value="black">Black</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>
              Openings Included
            </label>
            <input
              type="text"
              value={newFamSubtitle}
              onChange={(e) => setNewFamSubtitle(e.target.value)}
              placeholder="Openings sharing this pattern"
              className="w-full rounded-lg border px-3 py-2 text-sm"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>
              Core Plan
            </label>
            <textarea
              rows={3}
              value={newFamDna}
              onChange={(e) => setNewFamDna(e.target.value)}
              placeholder="Explain why these lines belong together..."
              className="w-full rounded-lg border p-2.5 text-xs"
              style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setNewFamilyOpen(false)}
              className="px-3 py-1.5 rounded-lg border text-xs cursor-pointer"
              style={{ borderColor: "var(--border)" }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-3.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-medium cursor-pointer"
            >
              Create System
            </button>
          </div>
        </form>
      </ModalDialog>
    </div>
  );
}

export default function OpeningsPage() {
  return (
    <Suspense
      fallback={
        <div className="py-12 text-center text-xs" style={{ color: "var(--muted)" }}>
          Loading Opening Lab...
        </div>
      }
    >
      <OpeningLabContent />
    </Suspense>
  );
}
