import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import os from "node:os";
import readline from "node:readline";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { Chess } from "chess.js";

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const USERNAME = (process.env.SNAPSHOT_USERNAME || "ssaabbbbii").trim().toLowerCase();
const OUT_DIR = path.join(ROOT, "public", "data", USERNAME);
const BLOB_PREFIX = `snapshots/${USERNAME}`;
const SCHEMA_VERSION = 1;
const CHESSCOM_HEADERS = {
  "User-Agent": "ChessVaultOS/1.0 (github.com/sabbisurendra-dev/chess-website)",
  Accept: "application/json",
};

const OPENING_DEPTH = Number(process.env.OPENING_DEPTH || "7");
const GAME_DEPTH = Number(process.env.GAME_DEPTH || "6");
const WORKER_COUNT = Number(process.env.WORKERS || Math.min(4, Math.max(2, os.cpus().length)));
const LIMIT_GAMES = Number(process.env.LIMIT_GAMES || "0");
const UPLOAD_BLOB = Boolean(process.env.BLOB_READ_WRITE_TOKEN?.trim());
const BENCH_ONLY = process.argv.includes("--bench");
const MAX_CACHE_ENTRIES = 160000;

// --- Load repo TypeScript modules cleanly using Node's native stripTypeScriptTypes ---
const moduleCache = new Map();
function loadTsModule(relPath) {
  const fullPath = path.join(ROOT, relPath);
  if (moduleCache.has(fullPath)) return moduleCache.get(fullPath);

  const src = fs.readFileSync(fullPath, "utf8");
  let js = stripTypeScriptTypes(src, { mode: "transform" });
  const exportedFns = [];
  const exportedConsts = [];
  js = js
    .replace(/import\s+type\s+[\s\S]*?from\s+["'][^"']+["'];?/g, "")
    .replace(/import\s+\{([^}]+)\}\s+from\s+["']([^"']+)["'];?/g, (_, specs, modName) => {
      const cleaned = specs
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith("type "))
        .map((s) => s.replace(/\s+as\s+/g, ": "))
        .join(", ");
      return cleaned ? `const { ${cleaned} } = require("${modName}");` : "";
    })
    .replace(/import\s+(\w+)\s+from\s+["']([^"']+)["'];?/g, 'const $1 = require("$2");')
    .replace(/export\s+default\s+/g, "module.exports = ")
    .replace(/export\s+const\s+(\w+)/g, (_, name) => {
      exportedConsts.push(name);
      return `const ${name}`;
    })
    .replace(/export\s+function\s+(\w+)/g, (_, name) => {
      exportedFns.push(name);
      return `function ${name}`;
    })
    .replace(/export\s+\{([^}]+)\};?/g, (_, names) =>
      names
        .split(",")
        .map((n) => n.trim())
        .filter(Boolean)
        .map((n) => `exports.${n} = ${n};`)
        .join("\n")
    );
  const allExports = [...exportedFns, ...exportedConsts];
  if (allExports.length > 0) {
    js += `\n${allExports.map((n) => `exports.${n} = ${n};`).join("\n")}`;
  }

  const mod = { exports: {} };
  moduleCache.set(fullPath, mod.exports);

  const customRequire = (id) => {
    if (id.startsWith("@/")) {
      const target = id.replace(/^@\//, "src/") + ".ts";
      if (fs.existsSync(path.join(ROOT, target))) return loadTsModule(target);
      return {};
    }
    if (id.startsWith("./") || id.startsWith("../")) {
      const candidate = path.resolve(path.dirname(fullPath), id + ".ts");
      if (fs.existsSync(candidate)) {
        return loadTsModule(path.relative(ROOT, candidate));
      }
    }
    return require(id);
  };

  const wrapper = vm.runInThisContext(
    `(function(exports, require, module, __filename, __dirname) { ${js}\n})`
  );
  wrapper(mod.exports, customRequire, mod, fullPath, path.dirname(fullPath));
  moduleCache.set(fullPath, mod.exports);
  return mod.exports;
}

const {
  clampEvalCp,
  classifyMove,
  computeAccuracyFromWinDrops,
  computeEffectiveCpLoss,
  estimateGameElo,
  mateToCp,
  STUDY_DROP_THRESHOLD_CP,
} = loadTsModule("src/lib/chess/classifier.ts");
const { generateCoachExplanation, classifyBlunderMotif } = loadTsModule("src/lib/chess/coach.ts");
const { isStandardBookPosition } = loadTsModule("src/lib/chess/ecoBook.ts");
const { detectPhase, getMaterialBalance, getTurnFromFen, normalizeFen } = loadTsModule(
  "src/lib/chess/fen.ts"
);
const { formatEcoSlug, parseGamePgn, uciToMoveObj } = loadTsModule("src/lib/chess/pgn.ts");

function resolveStockfishBinary() {
  for (const cand of ["/usr/games/stockfish", "/usr/bin/stockfish", "/usr/local/bin/stockfish"]) {
    if (fs.existsSync(cand)) return cand;
  }
  return "stockfish";
}

function uciLineToSan(fen, uciMoves) {
  const out = [];
  try {
    const c = new Chess(fen);
    for (const uci of uciMoves) {
      if (!uci || uci.length < 4) break;
      const mv = c.move(uciToMoveObj(uci));
      if (!mv) break;
      out.push(mv.san);
    }
  } catch {
    // ignore partial line issues
  }
  return out;
}

class NativeStockfishWorker {
  constructor(binPath) {
    this.proc = spawn(binPath, [], { stdio: ["pipe", "pipe", "ignore"] });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.listeners = new Set();
    this.rl.on("line", (line) => {
      for (const fn of this.listeners) fn(line);
    });
  }

  send(cmd) {
    this.proc.stdin.write(cmd + "\n");
  }

  waitFor(matchFn, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(onLine);
        reject(new Error("Stockfish timeout waiting for line"));
      }, timeoutMs);
      const onLine = (line) => {
        if (matchFn(line)) {
          clearTimeout(timer);
          this.listeners.delete(onLine);
          resolve(line);
        }
      };
      this.listeners.add(onLine);
    });
  }

  async init() {
    this.send("uci");
    await this.waitFor((l) => l.includes("uciok"));
    this.send("setoption name Threads value 1");
    this.send("setoption name Hash value 32");
    this.send("setoption name MultiPV value 1");
    this.send("isready");
    await this.waitFor((l) => l.includes("readyok"));
  }

  async evalFen(fen, depth) {
    const sign = getTurnFromFen(fen) === "white" ? 1 : -1;
    let bestLine = { depth: 0, cpWhite: 0, mateWhite: null, pvUci: [] };

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.listeners.delete(onLine);
        try {
          this.send("stop");
        } catch {}
        const topUci = bestLine.pvUci[0] || "";
        resolve({
          bestMoveUci: topUci,
          cpWhite: bestLine.cpWhite,
          mateWhite: bestLine.mateWhite,
          pvUci: bestLine.pvUci,
        });
      }, 6000);

      const onLine = (raw) => {
        const line = raw.trim();
        if (line.startsWith("info ") && line.includes(" pv ")) {
          const depthMatch = /\bdepth (\d+)/.exec(line);
          const cpMatch = /\bscore cp (-?\d+)/.exec(line);
          const mateMatch = /\bscore mate (-?\d+)/.exec(line);
          const pvSplit = line.split(/\bpv\s+/);
          if (!depthMatch || pvSplit.length < 2) return;
          const d = Number(depthMatch[1]);
          if (d < bestLine.depth) return;
          const pvUci = pvSplit[1].trim().split(/\s+/).slice(0, 6);
          let cpWhite = 0;
          let mateWhite = null;
          if (mateMatch) {
            mateWhite = Number(mateMatch[1]) * sign;
            cpWhite = mateToCp(mateWhite);
          } else if (cpMatch) {
            cpWhite = Number(cpMatch[1]) * sign;
          }
          bestLine = { depth: d, cpWhite, mateWhite, pvUci };
        } else if (line.startsWith("bestmove ")) {
          clearTimeout(timer);
          this.listeners.delete(onLine);
          const best = line.split(/\s+/)[1] || "";
          const topUci = best && best !== "(none)" ? best : bestLine.pvUci[0] || "";
          resolve({
            bestMoveUci: topUci,
            cpWhite: bestLine.cpWhite,
            mateWhite: bestLine.mateWhite,
            pvUci: bestLine.pvUci,
          });
        }
      };

      this.listeners.add(onLine);
      this.send(`position fen ${fen}`);
      this.send(`go depth ${depth}`);
    });
  }

  close() {
    try {
      this.send("quit");
      this.proc.kill();
    } catch {}
  }
}

class EvalCache {
  constructor(maxSize = MAX_CACHE_ENTRIES) {
    this.maxSize = maxSize;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
  }
  key(fen, depth) {
    return `${normalizeFen(fen)}|d${depth}`;
  }
  get(fen, depth) {
    const k = this.key(fen, depth);
    const v = this.map.get(k);
    if (!v) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    return v;
  }
  set(fen, depth, val) {
    const k = this.key(fen, depth);
    if (this.map.size >= this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest) this.map.delete(oldest);
    }
    this.map.set(k, val);
  }
}

const WIN_RESULTS = new Set(["win"]);
const DRAW_RESULTS = new Set([
  "agreed",
  "repetition",
  "stalemate",
  "insufficient",
  "50move",
  "timevsinsufficient",
]);

function mapChessComGame(raw, targetUsername, yearMonth) {
  if (!raw.pgn || (raw.rules && raw.rules !== "chess")) return null;
  const targetLower = targetUsername.toLowerCase();
  const isWhite = raw.white?.username?.toLowerCase() === targetLower;
  const isBlack = raw.black?.username?.toLowerCase() === targetLower;
  if (!isWhite && !isBlack) return null;

  const userColor = isWhite ? "white" : "black";
  const userSide = isWhite ? raw.white : raw.black;
  const oppSide = isWhite ? raw.black : raw.white;

  let result = "loss";
  if (WIN_RESULTS.has(userSide.result)) result = "win";
  else if (DRAW_RESULTS.has(userSide.result)) result = "draw";

  const parsed = parseGamePgn(raw.pgn);
  if (parsed.movesSan.length === 0) return null;

  const eco = formatEcoSlug(raw.eco || parsed.headers.ECOUrl, parsed.headers);
  const gameIdSegment = raw.url?.split("/").pop() || `${raw.end_time}-${oppSide.username}`;
  const timeClassRaw = (raw.time_class || "other").toLowerCase();
  const timeClass =
    timeClassRaw === "rapid" ||
    timeClassRaw === "blitz" ||
    timeClassRaw === "bullet" ||
    timeClassRaw === "daily"
      ? timeClassRaw
      : "other";

  return {
    id: `${targetLower}-${gameIdSegment}`,
    username: targetLower,
    url: raw.url,
    pgn: "",
    endTime: raw.end_time,
    yearMonth,
    timeClass,
    timeControl: raw.time_control || "",
    rated: Boolean(raw.rated),
    rules: raw.rules || "chess",
    userColor,
    userRating: userSide.rating || 0,
    opponentName: oppSide.username || "Opponent",
    opponentRating: oppSide.rating || 0,
    result,
    termination: parsed.headers.Termination || oppSide.result || userSide.result || "",
    ecoSlug: eco.slug,
    ecoName: eco.name,
    openingMovesKey: parsed.openingMovesKey,
    movesSan: parsed.movesSan,
    clocksSec: parsed.clocksSec,
  };
}

async function fetchJsonWithRetry(url) {
  const delays = [1000, 2500, 4500];
  for (let i = 0; i <= delays.length; i++) {
    const res = await fetch(url, { headers: CHESSCOM_HEADERS });
    if (res.ok) return res.json();
    if (res.status === 404) return null;
    if (i < delays.length && (res.status === 429 || res.status >= 500)) {
      await new Promise((r) => setTimeout(r, delays[i]));
      continue;
    }
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return null;
}

const emptyNodesMap = new Map();
const PIECE_VALS = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

function checkLeavesPieceEnPrise(fenAfter, moverColor) {
  try {
    const c = new Chess(fenAfter);
    const oppMoves = c.moves({ verbose: true });
    for (const m of oppMoves) {
      if (!m.captured) continue;
      const capVal = PIECE_VALS[m.captured] || 0;
      const attVal = PIECE_VALS[m.piece] || 0;
      const isDefended = c.isAttacked(m.to, moverColor === "white" ? "w" : "b");
      if (capVal >= 3 && (!isDefended || capVal > attVal)) return true;
    }
  } catch {}
  return false;
}

function buildSteps(game) {
  const chess = new Chess();
  const steps = [];
  for (let i = 0; i < game.movesSan.length; i++) {
    const fenBefore = chess.fen();
    const matBefore = getMaterialBalance(fenBefore);
    const mv = chess.move(game.movesSan[i]);
    if (!mv) break;
    const fenAfter = chess.fen();
    const matAfter = getMaterialBalance(fenAfter);
    const moverColor = mv.color === "w" ? "white" : "black";
    const matDelta =
      moverColor === "white" ? matAfter.diff - matBefore.diff : matBefore.diff - matAfter.diff;

    steps.push({
      ply: i + 1,
      moveSan: mv.san,
      moveUci: `${mv.from}${mv.to}${mv.promotion || ""}`,
      fenBefore,
      fenAfter,
      moverColor,
      isSacrifice: matDelta <= -2,
      clockRemainingSec: game.clocksSec?.[i],
    });
  }
  return steps;
}

async function analyzeGame(game, worker, cache) {
  const steps = buildSteps(game);
  if (steps.length === 0) {
    return {
      ...game,
      analyzed: true,
      openingScanned: true,
      reviewDepth: GAME_DEPTH,
      whiteAccuracy: 100,
      blackAccuracy: 100,
      userAccuracy: 100,
      estimatedWhiteElo: 1200,
      estimatedBlackElo: 1200,
      maxUserEvalCp: 0,
      minUserEvalCp: 0,
      counts: {
        brilliant: 0,
        great: 0,
        best: 0,
        excellent: 0,
        good: 0,
        book: 0,
        inaccuracy: 0,
        mistake: 0,
        miss: 0,
        blunder: 0,
      },
      studyMistakes: [],
    };
  }

  // Evaluate N+1 unique positions in sequence on this worker using shared FEN cache
  const evals = new Array(steps.length + 1);
  for (let i = 0; i <= steps.length; i++) {
    const fen = i < steps.length ? steps[i].fenBefore : steps[steps.length - 1].fenAfter;
    const depth = i < 20 ? OPENING_DEPTH : GAME_DEPTH;
    let res = cache.get(fen, depth);
    if (!res) {
      res = await worker.evalFen(fen, depth);
      cache.set(fen, depth, res);
    }
    evals[i] = res;
  }

  const whiteWinDrops = [];
  const blackWinDrops = [];
  const counts = {
    brilliant: 0,
    great: 0,
    best: 0,
    excellent: 0,
    good: 0,
    book: 0,
    inaccuracy: 0,
    mistake: 0,
    miss: 0,
    blunder: 0,
  };
  const studyMistakes = [];

  let maxUserEvalCp = -10000;
  let minUserEvalCp = 10000;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const beforeEval = evals[i];
    const afterEval = evals[i + 1];

    const evalBeforeCp = beforeEval?.cpWhite ?? 0;
    const mateBefore = beforeEval?.mateWhite ?? null;
    const evalAfterCp = afterEval?.cpWhite ?? evalBeforeCp;
    const mateAfter = afterEval?.mateWhite ?? null;

    const afterUserPov = clampEvalCp(game.userColor === "white" ? evalAfterCp : -evalAfterCp);
    if (afterUserPov > maxUserEvalCp) maxUserEvalCp = afterUserPov;
    if (afterUserPov < minUserEvalCp) minUserEvalCp = afterUserPov;

    const normBefore = normalizeFen(step.fenBefore);
    const normAfter = normalizeFen(step.fenAfter);
    const bookCheck = isStandardBookPosition(
      normBefore,
      normAfter,
      step.moveUci,
      step.moveSan,
      step.ply,
      emptyNodesMap
    );

    const bestMoveUci = beforeEval?.bestMoveUci || step.moveUci;
    const isTopCandidate = step.moveUci === bestMoveUci;
    const afterPov = step.moverColor === "white" ? evalAfterCp : -evalAfterCp;
    const beforePov = step.moverColor === "white" ? evalBeforeCp : -evalBeforeCp;
    const leavesPieceEnPrise =
      isTopCandidate && !step.isSacrifice && step.ply >= 8 && afterPov >= 50 && beforePov < 750
        ? checkLeavesPieceEnPrise(step.fenAfter, step.moverColor)
        : false;
    const isForced = false;

    const { cpLoss, winDrop, winBefore, winAfter, classification } = classifyMove({
      moverColor: step.moverColor,
      evalBeforeCp,
      evalAfterCp,
      mateBefore,
      mateAfter,
      playedUci: step.moveUci,
      bestUci: bestMoveUci,
      secondBestEvalCp: null,
      isSacrifice: step.isSacrifice,
      leavesPieceEnPrise,
      isForced,
      ply: step.ply,
      inBook: bookCheck.inBook,
    });

    if (step.moverColor === "white") whiteWinDrops.push(winDrop);
    else blackWinDrops.push(winDrop);

    if (step.moverColor === game.userColor) {
      counts[classification] = (counts[classification] || 0) + 1;

      const { cpLoss: effCp } = computeEffectiveCpLoss({
        moverColor: step.moverColor,
        evalBeforeCp,
        evalAfterCp,
        mateBefore,
        mateAfter,
      });

      if (bestMoveUci && bestMoveUci !== step.moveUci && effCp >= STUDY_DROP_THRESHOLD_CP) {
        const bestMoveSan = uciLineToSan(step.fenBefore, [bestMoveUci])[0] || bestMoveUci;
        const pvSan = uciLineToSan(step.fenBefore, beforeEval?.pvUci || []);
        const refutationPvSan = uciLineToSan(step.fenAfter, afterEval?.pvUci || []);
        const phase = detectPhase(step.fenBefore, step.ply);
        const coach = generateCoachExplanation({
          fenBefore: step.fenBefore,
          fenAfter: step.fenAfter,
          moveSan: step.moveSan,
          moveUci: step.moveUci,
          bestMoveSan,
          bestMoveUci,
          pvSan,
          refutationPvSan,
          classification,
          cpLoss: effCp,
          winBefore,
          winAfter,
          moverColor: step.moverColor,
          phase,
          repertoireDeviation: null,
        });

        studyMistakes.push({
          ply: step.ply,
          moveSan: step.moveSan,
          moveUci: step.moveUci,
          fenBefore: step.fenBefore,
          fenAfter: step.fenAfter,
          evalBeforeCp,
          evalAfterCp,
          ...(mateBefore != null ? { mateBefore } : {}),
          ...(mateAfter != null ? { mateAfter } : {}),
          bestMoveUci,
          bestMoveSan,
          pvSan: pvSan.slice(0, 5),
          ...(refutationPvSan.length > 0 ? { refutationPvSan: refutationPvSan.slice(0, 4) } : {}),
          cpLoss: effCp,
          classification,
          coachExplanation: coach.coachExplanation,
          ...(step.isForced ? { isForced: true } : {}),
          ...(step.clockRemainingSec != null ? { clockRemainingSec: step.clockRemainingSec } : {}),
          phase,
          motif: classifyBlunderMotif({
            fenBefore: step.fenBefore,
            fenAfter: step.fenAfter,
            moveUci: step.moveUci,
            bestMoveUci,
            pvSan: pvSan.slice(0, 5),
            refutationPvSan: refutationPvSan.slice(0, 4),
            moverColor: step.moverColor,
            phase,
          }),
        });
      }
    }
  }

  const whiteAccuracy = computeAccuracyFromWinDrops(whiteWinDrops);
  const blackAccuracy = computeAccuracyFromWinDrops(blackWinDrops);
  const userAccuracy = game.userColor === "white" ? whiteAccuracy : blackAccuracy;
  const whiteOppRating = game.userColor === "white" ? game.opponentRating : game.userRating;
  const blackOppRating = game.userColor === "black" ? game.opponentRating : game.userRating;

  return {
    ...game,
    analyzed: true,
    openingScanned: true,
    reviewDepth: GAME_DEPTH,
    whiteAccuracy,
    blackAccuracy,
    userAccuracy,
    estimatedWhiteElo: estimateGameElo(whiteAccuracy, whiteOppRating),
    estimatedBlackElo: estimateGameElo(blackAccuracy, blackOppRating),
    maxUserEvalCp: maxUserEvalCp === -10000 ? 0 : clampEvalCp(maxUserEvalCp),
    minUserEvalCp: minUserEvalCp === 10000 ? 0 : clampEvalCp(minUserEvalCp),
    counts,
    studyMistakes,
  };
}

async function enrichMotifs() {
  const buf = await fsp.readFile(path.join(OUT_DIR, "all.json.gz"));
  const base = JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
  const games = base.games || [];
  let n = 0;
  for (const g of games) {
    for (const m of g.studyMistakes || []) {
      if (!m.motif) {
        m.motif = classifyBlunderMotif({
          fenBefore: m.fenBefore,
          fenAfter: m.fenAfter,
          moveUci: m.moveUci,
          bestMoveUci: m.bestMoveUci,
          pvSan: m.pvSan || [],
          refutationPvSan: m.refutationPvSan || [],
          moverColor: g.userColor,
          phase: m.phase,
        });
        n++;
      }
    }
  }
  games.sort((a, b) => b.endTime - a.endTime);
  const updatedAt = Date.now();
  const nowSec = Math.floor(updatedAt / 1000);
  const windows = {
    all: games,
    "90d": games.filter((g) => nowSec - g.endTime <= 90 * 86400),
    "30d": games.filter((g) => nowSec - g.endTime <= 30 * 86400),
  };
  const countAnalyzed = (arr) => arr.filter((g) => g.analyzed && g.studyMistakes !== undefined).length;
  const mk = (scope) => ({ ...base, scope, updatedAt, games: windows[scope] });
  const oldMeta = JSON.parse(await fsp.readFile(path.join(OUT_DIR, "meta.json"), "utf8"));
  const meta = {
    ...oldMeta,
    updatedAt,
    latestEndTime: games[0]?.endTime || 0,
    counts: { all: windows.all.length, "90d": windows["90d"].length, "30d": windows["30d"].length },
    analyzedCounts: {
      all: countAnalyzed(windows.all),
      "90d": countAnalyzed(windows["90d"]),
      "30d": countAnalyzed(windows["30d"]),
    },
  };
  await Promise.all([
    fsp.writeFile(path.join(OUT_DIR, "all.json.gz"), zlib.gzipSync(JSON.stringify(mk("all")))),
    fsp.writeFile(path.join(OUT_DIR, "90d.json.gz"), zlib.gzipSync(JSON.stringify(mk("90d")))),
    fsp.writeFile(path.join(OUT_DIR, "30d.json.gz"), zlib.gzipSync(JSON.stringify(mk("30d")))),
    fsp.writeFile(path.join(OUT_DIR, "meta.json"), JSON.stringify(meta, null, 2)),
  ]);
  console.log(`[snapshot] Enriched ${n} study mistakes with motifs; ${games.length} games.`);
}

async function main() {
  if (process.argv.includes("--enrich-motifs")) {
    await enrichMotifs();
    return;
  }
  const tStart = Date.now();
  const binPath = resolveStockfishBinary();
  console.log(
    `[snapshot] Player: @${USERNAME} | Binary: ${binPath} | Workers: ${WORKER_COUNT} | Depths: open=${OPENING_DEPTH}, game=${GAME_DEPTH} | Blob upload: ${UPLOAD_BLOB}`
  );

  // 1. Load existing snapshot for incremental updates
  const existingById = new Map();
  const existingPath = path.join(OUT_DIR, "all.json.gz");
  if (fs.existsSync(existingPath)) {
    try {
      const buf = await fsp.readFile(existingPath);
      const parsed = JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
      for (const g of parsed.games || []) {
        if (g?.id) existingById.set(g.id, g);
      }
      console.log(`[snapshot] Loaded ${existingById.size} existing game(s) from ${existingPath}`);
    } catch (err) {
      console.warn(`[snapshot] Ignoring unreadable existing snapshot:`, err.message);
    }
  }

  // 2. Fetch Chess.com profile, stats, and archive list
  const [profile, stats, archivesData] = await Promise.all([
    fetchJsonWithRetry(`https://api.chess.com/pub/player/${USERNAME}`),
    fetchJsonWithRetry(`https://api.chess.com/pub/player/${USERNAME}/stats`),
    fetchJsonWithRetry(`https://api.chess.com/pub/player/${USERNAME}/games/archives`),
  ]);

  const archives = Array.isArray(archivesData?.archives) ? archivesData.archives : [];
  console.log(`[snapshot] Found ${archives.length} monthly archive(s).`);

  // 3. Fetch all archive games (newest -> oldest, small concurrent batches)
  const reversed = [...archives].reverse();
  const allMapped = [];
  const syncedMonths = [];

  for (let i = 0; i < reversed.length; i += 5) {
    const batch = reversed.slice(i, i + 5);
    const results = await Promise.all(
      batch.map(async (url) => {
        const parts = url.split("/");
        const ym = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
        const data = await fetchJsonWithRetry(url);
        return { ym, rawGames: Array.isArray(data?.games) ? data.games : [] };
      })
    );
    for (const { ym, rawGames } of results) {
      for (const raw of rawGames) {
        const mapped = mapChessComGame(raw, USERNAME, ym);
        if (mapped) allMapped.push(mapped);
      }
      syncedMonths.push(ym);
    }
    const fetchedCount = Math.min(i + batch.length, reversed.length);
    if (fetchedCount % 10 === 0 || fetchedCount === reversed.length) {
      console.log(
        `[snapshot] Fetched ${fetchedCount}/${reversed.length} months (${allMapped.length} games)`
      );
    }
  }

  // Deduplicate by id, keeping any existing analyzed game
  const gamesMap = new Map();
  for (const g of allMapped) {
    const prev = existingById.get(g.id);
    if (prev && prev.analyzed && prev.studyMistakes !== undefined) {
      gamesMap.set(g.id, prev);
    } else {
      gamesMap.set(g.id, g);
    }
  }
  const allGames = [...gamesMap.values()].sort((a, b) => b.endTime - a.endTime);
  const toAnalyzeAll = allGames.filter((g) => !g.analyzed || g.studyMistakes === undefined);
  const toAnalyze = BENCH_ONLY
    ? toAnalyzeAll.slice(0, LIMIT_GAMES || 50)
    : LIMIT_GAMES > 0
      ? toAnalyzeAll.slice(0, LIMIT_GAMES)
      : toAnalyzeAll;

  console.log(
    `[snapshot] Total games: ${allGames.length} | Already analyzed: ${allGames.length - toAnalyzeAll.length} | Queued: ${toAnalyze.length}`
  );

  // 4. Analyze queued games using persistent native Stockfish worker pool + FEN cache
  if (toAnalyze.length > 0) {
    const cache = new EvalCache();
    const workers = [];
    for (let i = 0; i < Math.min(WORKER_COUNT, toAnalyze.length); i++) {
      const w = new NativeStockfishWorker(binPath);
      await w.init();
      workers.push(w);
    }

    let nextIdx = 0;
    let done = 0;
    const tAnaStart = Date.now();

    try {
      await Promise.all(
        workers.map(async (worker) => {
          while (nextIdx < toAnalyze.length) {
            const idx = nextIdx++;
            const game = toAnalyze[idx];
            const analyzed = await analyzeGame(game, worker, cache);
            gamesMap.set(analyzed.id, analyzed);
            done++;
            if (done === 50 || done % 250 === 0 || done === toAnalyze.length) {
              const elapsedSec = (Date.now() - tAnaStart) / 1000;
              const rate = done / Math.max(0.01, elapsedSec);
              const etaSec = (toAnalyze.length - done) / Math.max(0.01, rate);
              const hitPct = Math.round((cache.hits / Math.max(1, cache.hits + cache.misses)) * 100);
              console.log(
                `[snapshot] Analyzed ${done}/${toAnalyze.length} (${rate.toFixed(1)} g/s, ETA ${Math.round(etaSec)}s, cache hit ${hitPct}%, size ${cache.map.size})`
              );
            }
          }
        })
      );
    } finally {
      for (const w of workers) w.close();
    }
  }

  if (BENCH_ONLY) {
    console.log("[snapshot] Benchmark complete; exiting without writing files.");
    return;
  }

  // 5. Sort, validate bounds, slice All / 90d / 30d, and write gzipped snapshot files
  const finalGames = [...gamesMap.values()].sort((a, b) => b.endTime - a.endTime);
  let totalMistakes = 0;
  let badCpCount = 0;
  for (const g of finalGames) {
    for (const m of g.studyMistakes || []) {
      totalMistakes++;
      if (m.cpLoss < STUDY_DROP_THRESHOLD_CP || m.cpLoss > 1000) badCpCount++;
    }
  }

  const updatedAt = Date.now();
  const nowSec = Math.floor(updatedAt / 1000);
  const windows = {
    all: finalGames,
    "90d": finalGames.filter((g) => nowSec - g.endTime <= 90 * 86400),
    "30d": finalGames.filter((g) => nowSec - g.endTime <= 30 * 86400),
  };

  const countAnalyzed = (arr) =>
    arr.filter((g) => g.analyzed && g.studyMistakes !== undefined).length;

  const makePayload = (scope) => ({
    username: USERNAME,
    scope,
    version: SCHEMA_VERSION,
    updatedAt,
    syncedMonths: [...new Set(syncedMonths)].sort(),
    totalArchivesAvailable: archives.length,
    ...(profile ? { profile } : {}),
    ...(stats ? { stats } : {}),
    games: windows[scope],
  });

  const gzAll = zlib.gzipSync(JSON.stringify(makePayload("all")));
  const gz90 = zlib.gzipSync(JSON.stringify(makePayload("90d")));
  const gz30 = zlib.gzipSync(JSON.stringify(makePayload("30d")));

  const meta = {
    username: USERNAME,
    version: SCHEMA_VERSION,
    updatedAt,
    syncedMonths: [...new Set(syncedMonths)].sort(),
    totalArchivesAvailable: archives.length,
    latestEndTime: finalGames[0]?.endTime || 0,
    counts: {
      all: windows.all.length,
      "90d": windows["90d"].length,
      "30d": windows["30d"].length,
    },
    analyzedCounts: {
      all: countAnalyzed(windows.all),
      "90d": countAnalyzed(windows["90d"]),
      "30d": countAnalyzed(windows["30d"]),
    },
    ...(profile ? { profile } : {}),
    ...(stats ? { stats } : {}),
  };

  const metaJson = JSON.stringify(meta, null, 2);

  await fsp.mkdir(OUT_DIR, { recursive: true });
  await Promise.all([
    fsp.writeFile(path.join(OUT_DIR, "all.json.gz"), gzAll),
    fsp.writeFile(path.join(OUT_DIR, "90d.json.gz"), gz90),
    fsp.writeFile(path.join(OUT_DIR, "30d.json.gz"), gz30),
    fsp.writeFile(path.join(OUT_DIR, "meta.json"), metaJson),
  ]);

  console.log(
    `[snapshot] Wrote ${OUT_DIR}: all=${(gzAll.length / 1024 / 1024).toFixed(2)}MB (${windows.all.length}g), 90d=${(gz90.length / 1024).toFixed(0)}KB (${windows["90d"].length}g), 30d=${(gz30.length / 1024).toFixed(0)}KB (${windows["30d"].length}g)`
  );
  console.log(
    `[snapshot] Study mistakes retained: ${totalMistakes} | Out-of-bounds cpLoss count (<150 or >1000): ${badCpCount}`
  );

  // 6. Seed Vercel Blob if BLOB_READ_WRITE_TOKEN is available
  if (UPLOAD_BLOB) {
    const { put } = await import("@vercel/blob");
    await Promise.all([
      put(`${BLOB_PREFIX}/all.json.gz`, gzAll, {
        access: "public",
        allowOverwrite: true,
        addRandomSuffix: false,
        cacheControlMaxAge: 0,
        contentType: "application/gzip",
      }),
      put(`${BLOB_PREFIX}/90d.json.gz`, gz90, {
        access: "public",
        allowOverwrite: true,
        addRandomSuffix: false,
        cacheControlMaxAge: 0,
        contentType: "application/gzip",
      }),
      put(`${BLOB_PREFIX}/30d.json.gz`, gz30, {
        access: "public",
        allowOverwrite: true,
        addRandomSuffix: false,
        cacheControlMaxAge: 0,
        contentType: "application/gzip",
      }),
    ]);
    await put(`${BLOB_PREFIX}/meta.json`, JSON.stringify(meta), {
      access: "public",
      allowOverwrite: true,
      addRandomSuffix: false,
      cacheControlMaxAge: 0,
      contentType: "application/json",
    });
    console.log(`[snapshot] Uploaded all 4 files to Vercel Blob (${BLOB_PREFIX}/*).`);
  }

  console.log(`[snapshot] Total time: ${Math.round((Date.now() - tStart) / 1000)}s`);
}

main().catch((err) => {
  console.error("[snapshot] Fatal error:", err);
  process.exit(1);
});
