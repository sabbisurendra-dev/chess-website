import { Chess } from "chess.js";
import type { RepertoireNode } from "@/types/chess";
import { normalizeFen } from "./fen";

/**
 * Lightweight dictionary of standard ECO opening lines (first 4-10 plies)
 * so Book moves are accurately labeled even outside the user's saved repertoire.
 */
const STANDARD_ECO_LINES: string[][] = [
  // Open Games (1.e4 e5)
  ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6"], // Ruy Lopez
  ["e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5", "c3", "Nf6"], // Italian Giuoco Piano
  ["e4", "e5", "Nf3", "Nc6", "Bc4", "Nf6", "d3", "Bc5"], // Two Knights
  ["e4", "e5", "Nf3", "Nc6", "d4", "exd4", "Nxd4", "Bc5"], // Scotch
  ["e4", "e5", "Nf3", "Nf6", "Nxe5", "d6", "Nf3", "Nxe4"], // Petrov
  ["e4", "e5", "Nc3", "Nf6", "f4", "d5", "fxe5", "Nxe4"], // Vienna Gambit
  ["e4", "e5", "Nc3", "Nc6", "Bc4", "Nf6", "d3", "Bc5"], // Vienna Game
  ["e4", "e5", "Nf3", "f5", "Bc4", "Nc6", "d3", "Nf6"], // Latvian / Rousseau
  ["e4", "e5", "Nf3", "Nc6", "Bc4", "f5", "d3", "Nf6"], // Rousseau Gambit
  ["e4", "e5", "f4", "exf4", "Nf3", "g5"], // King's Gambit
  ["e4", "e5", "Nf3", "d6", "d4", "exd4"], // Philidor

  // Sicilian (1.e4 c5)
  ["e4", "c5", "Nf3", "d6", "d4", "cxd4", "Nxd4", "Nf6", "Nc3", "a6"], // Najdorf
  ["e4", "c5", "Nf3", "Nc6", "d4", "cxd4", "Nxd4", "g6"], // Accelerated Dragon
  ["e4", "c5", "Nf3", "e6", "d4", "cxd4", "Nxd4", "Nc6"], // Taimanov
  ["e4", "c5", "Nc3", "Nc6", "f4", "g6", "Nf3", "Bg7"], // Grand Prix Attack
  ["e4", "c5", "c3", "d5", "exd5", "Qxd5", "d4"], // Alapin
  ["e4", "c5", "Nf3", "d6", "Bb5+", "Bd7"], // Moscow

  // Caro-Kann, French, Scandinavian, Pirc
  ["e4", "c6", "d4", "d5", "Nc3", "dxe4", "Nxe4"], // Caro-Kann Classical
  ["e4", "c6", "d4", "d5", "e5", "Bf5"], // Caro-Kann Advance
  ["e4", "c6", "Nc3", "d5", "Nf3", "Bg4"], // Caro-Kann Two Knights
  ["e4", "e6", "d4", "d5", "Nc3", "Bb4"], // French Winawer
  ["e4", "e6", "d4", "d5", "Nd2", "Nf6"], // French Tarrasch
  ["e4", "e6", "d4", "d5", "e5", "c5"], // French Advance
  ["e4", "d5", "exd5", "Qxd5", "Nc3", "Qa5"], // Scandinavian
  ["e4", "d6", "d4", "Nf6", "Nc3", "g6"], // Pirc
  ["e4", "g6", "d4", "Bg7", "Nc3", "d6"], // Modern

  // 1.d4 Openings
  ["d4", "d5", "c4", "e6", "Nc3", "Nf6", "Bg5"], // Queen's Gambit Declined
  ["d4", "d5", "c4", "c6", "Nf3", "Nf6", "Nc3"], // Slav
  ["d4", "d5", "c4", "dxc4", "Nf3", "Nf6"], // Queen's Gambit Accepted
  ["d4", "d5", "Bf4", "Nf6", "e3", "c5", "c3"], // London System
  ["d4", "Nf6", "c4", "g6", "Nc3", "Bg7", "e4", "d6"], // King's Indian
  ["d4", "Nf6", "c4", "e6", "Nc3", "Bb4", "e3"], // Nimzo-Indian
  ["d4", "Nf6", "c4", "e6", "Nf3", "b6"], // Queen's Indian
  ["d4", "Nf6", "c4", "g6", "Nc3", "d5"], // Grunfeld
  ["d4", "f5", "g3", "Nf6", "Bg2", "g6"], // Dutch Leningrad
  ["d4", "Nf6", "Bf4", "g6", "e3", "Bg7"], // London vs KID

  // Flank Openings (1.c4, 1.Nf3, 1.b3)
  ["c4", "e5", "Nc3", "Nf6", "g3", "Bb4"], // English Reversed Sicilian
  ["c4", "Nf6", "Nc3", "g6", "g3", "Bg7"], // English vs KID
  ["Nf3", "d5", "g3", "Nf6", "Bg2", "c6"], // Reti
  ["b3", "e5", "Bb2", "Nc6", "e3"], // Larsen's
];

let cachedEcoPositionKeys: Set<string> | null = null;

function getEcoPositionKeys(): Set<string> {
  if (cachedEcoPositionKeys) return cachedEcoPositionKeys;
  const set = new Set<string>();
  for (const line of STANDARD_ECO_LINES) {
    const c = new Chess();
    for (const san of line) {
      const mv = c.move(san);
      if (!mv) break;
      set.add(normalizeFen(c.fen()));
    }
  }
  cachedEcoPositionKeys = set;
  return set;
}

/**
 * Checks whether the resulting position after a move is a known opening book position
 * either in the user's saved repertoire or in standard ECO opening theory.
 */
export function isStandardBookPosition(
  normFenBefore: string,
  normFenAfter: string,
  moveUci: string,
  moveSan: string,
  ply: number,
  repertoireNodes: Map<string, RepertoireNode>
): { inBook: boolean; inUserRepertoire: boolean } {
  const repNode = repertoireNodes.get(normFenBefore);
  const repEdge = repNode?.edges.find((e) => e.uci === moveUci || e.san === moveSan);
  if (repEdge && ply <= 16) {
    return { inBook: true, inUserRepertoire: true };
  }
  if (ply <= 12 && getEcoPositionKeys().has(normFenAfter)) {
    return { inBook: true, inUserRepertoire: false };
  }
  return { inBook: false, inUserRepertoire: false };
}
