import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { NextRequest, NextResponse } from "next/server";
import { list, put } from "@vercel/blob";
import type {
  ChessComProfile,
  ChessComStats,
  SnapshotFilePayload,
  SnapshotMeta,
  SnapshotScope,
  StoredGame,
} from "@/types/chess";
import {
  compactGameForSnapshot,
  DEFAULT_SNAPSHOT_USERNAME,
  mergeGamesById,
  sliceGamesByWindow,
  SNAPSHOT_SCHEMA_VERSION,
} from "@/lib/storage/snapshot";

export const dynamic = "force-dynamic";

const BLOB_PREFIX = `snapshots/${DEFAULT_SNAPSHOT_USERNAME}`;
const BUNDLED_DIR = path.join(process.cwd(), "public", "data", DEFAULT_SNAPSHOT_USERNAME);

function hasBlobToken(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN?.trim());
}

function decodeSnapshotBuffer(buf: Buffer): SnapshotFilePayload {
  const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const jsonText = isGzip ? zlib.gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  return JSON.parse(jsonText) as SnapshotFilePayload;
}

async function readBundledMeta(): Promise<SnapshotMeta | null> {
  try {
    const raw = await fs.readFile(path.join(BUNDLED_DIR, "meta.json"), "utf8");
    const meta = JSON.parse(raw) as SnapshotMeta;
    if (!meta || !meta.updatedAt) return null;
    return {
      ...meta,
      source: "bundled",
      files: {
        all: `/data/${DEFAULT_SNAPSHOT_USERNAME}/all.json.gz?v=${meta.updatedAt}`,
        "90d": `/data/${DEFAULT_SNAPSHOT_USERNAME}/90d.json.gz?v=${meta.updatedAt}`,
        "30d": `/data/${DEFAULT_SNAPSHOT_USERNAME}/30d.json.gz?v=${meta.updatedAt}`,
      },
    };
  } catch {
    return null;
  }
}

async function readBundledAllGames(): Promise<SnapshotFilePayload | null> {
  try {
    const buf = await fs.readFile(path.join(BUNDLED_DIR, "all.json.gz"));
    return decodeSnapshotBuffer(buf);
  } catch {
    return null;
  }
}

async function readBlobIndex(): Promise<{
  metaUrl?: string;
  metaUploadedAt?: number;
  allUrl?: string;
  url90d?: string;
  url30d?: string;
}> {
  if (!hasBlobToken()) return {};
  try {
    const { blobs } = await list({ prefix: `${BLOB_PREFIX}/` });
    const result: {
      metaUrl?: string;
      metaUploadedAt?: number;
      allUrl?: string;
      url90d?: string;
      url30d?: string;
    } = {};
    for (const b of blobs) {
      if (b.pathname === `${BLOB_PREFIX}/meta.json`) {
        result.metaUrl = b.url;
        result.metaUploadedAt = new Date(b.uploadedAt).getTime();
      } else if (b.pathname === `${BLOB_PREFIX}/all.json.gz`) {
        result.allUrl = b.url;
      } else if (b.pathname === `${BLOB_PREFIX}/90d.json.gz`) {
        result.url90d = b.url;
      } else if (b.pathname === `${BLOB_PREFIX}/30d.json.gz`) {
        result.url30d = b.url;
      }
    }
    return result;
  } catch {
    return {};
  }
}

async function readBlobMeta(): Promise<SnapshotMeta | null> {
  if (!hasBlobToken()) return null;
  try {
    const idx = await readBlobIndex();
    if (!idx.metaUrl || !idx.allUrl || !idx.url90d || !idx.url30d) return null;
    const res = await fetch(`${idx.metaUrl}?v=${idx.metaUploadedAt || Date.now()}`, {
      cache: "no-store",
    });
    if (!res.ok) return null;
    const meta = (await res.json()) as SnapshotMeta;
    if (!meta || !meta.updatedAt) return null;
    return {
      ...meta,
      source: "blob",
      files: {
        all: `${idx.allUrl}?v=${meta.updatedAt}`,
        "90d": `${idx.url90d}?v=${meta.updatedAt}`,
        "30d": `${idx.url30d}?v=${meta.updatedAt}`,
      },
    };
  } catch {
    return null;
  }
}

async function readBlobAllGames(allUrl?: string): Promise<SnapshotFilePayload | null> {
  if (!allUrl) return null;
  try {
    const res = await fetch(`${allUrl}?v=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return decodeSnapshotBuffer(buf);
  } catch {
    return null;
  }
}

function pickNewerMeta(a: SnapshotMeta | null, b: SnapshotMeta | null): SnapshotMeta | null {
  if (!a) return b;
  if (!b) return a;
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? a : b;
  }
  return (a.counts?.all || 0) >= (b.counts?.all || 0) ? a : b;
}

export async function GET(request: NextRequest) {
  const username = (request.nextUrl.searchParams.get("username") || "").trim().toLowerCase();
  if (username !== DEFAULT_SNAPSHOT_USERNAME) {
    return NextResponse.json(
      { error: "No shared snapshot available for this username." },
      { status: 404, headers: { "Cache-Control": "no-store" } }
    );
  }

  const [blobMeta, bundledMeta] = await Promise.all([readBlobMeta(), readBundledMeta()]);
  const best = pickNewerMeta(blobMeta, bundledMeta);

  if (!best) {
    return NextResponse.json(
      { error: "Snapshot not found." },
      { status: 404, headers: { "Cache-Control": "no-store" } }
    );
  }

  return NextResponse.json(best, {
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => null)) as {
      username?: string;
      games?: StoredGame[];
      syncedMonths?: string[];
      totalArchivesAvailable?: number;
      profile?: ChessComProfile;
      stats?: ChessComStats;
    } | null;

    if (!body || typeof body.username !== "string") {
      return NextResponse.json({ error: "Invalid snapshot payload." }, { status: 400 });
    }

    const username = body.username.trim().toLowerCase();
    if (username !== DEFAULT_SNAPSHOT_USERNAME) {
      return NextResponse.json(
        { error: "Cloud snapshot persistence is enabled only for the default account." },
        { status: 403 }
      );
    }

    const incomingRaw = Array.isArray(body.games) ? body.games : [];
    const incomingGames = incomingRaw
      .filter((g) => g && typeof g.id === "string" && g.username?.toLowerCase() === username)
      .map(compactGameForSnapshot);

    // Load newest existing snapshot (`all`) from Blob or bundled GitHub resources
    const [blobMeta, bundledMeta, blobIndex] = await Promise.all([
      readBlobMeta(),
      readBundledMeta(),
      readBlobIndex(),
    ]);
    const newestMeta = pickNewerMeta(blobMeta, bundledMeta);

    let basePayload: SnapshotFilePayload | null = null;
    if (newestMeta?.source === "blob") {
      basePayload = await readBlobAllGames(blobIndex.allUrl);
    }
    if (!basePayload) {
      basePayload = await readBundledAllGames();
    }
    if (!basePayload && blobIndex.allUrl) {
      basePayload = await readBlobAllGames(blobIndex.allUrl);
    }

    const existingGames = basePayload?.games || [];
    const mergedGames = mergeGamesById(existingGames, incomingGames);

    const syncedMonthsSet = new Set<string>();
    const rawMonths = [
      ...(basePayload?.syncedMonths || []),
      ...(Array.isArray(body.syncedMonths) ? body.syncedMonths : []),
    ];
    for (const entry of rawMonths) {
      if (typeof entry !== "string") continue;
      const clean = entry.includes(":") ? entry.split(":").pop()!.trim() : entry.trim();
      if (/^\d{4}\/\d{2}$/.test(clean)) {
        syncedMonthsSet.add(clean);
      }
    }
    const syncedMonths = [...syncedMonthsSet].sort();
    const totalArchivesAvailable = Math.max(
      basePayload?.totalArchivesAvailable || 0,
      Number(body.totalArchivesAvailable || 0)
    );
    const profile = body.profile || basePayload?.profile;
    const stats = body.stats || basePayload?.stats;

    const updatedAt = Date.now();
    const nowSec = Math.floor(updatedAt / 1000);
    const windows = sliceGamesByWindow(mergedGames, nowSec);

    const makePayload = (scope: SnapshotScope): SnapshotFilePayload => ({
      username,
      scope,
      version: SNAPSHOT_SCHEMA_VERSION,
      updatedAt,
      syncedMonths,
      totalArchivesAvailable,
      ...(profile ? { profile } : {}),
      ...(stats ? { stats } : {}),
      games: windows[scope],
    });

    const countAnalyzed = (listGames: StoredGame[]) =>
      listGames.filter((g) => g.analyzed || g.studyMistakes !== undefined).length;

    const gzAll = zlib.gzipSync(JSON.stringify(makePayload("all")));
    const gz90 = zlib.gzipSync(JSON.stringify(makePayload("90d")));
    const gz30 = zlib.gzipSync(JSON.stringify(makePayload("30d")));

    const meta: SnapshotMeta = {
      username,
      version: SNAPSHOT_SCHEMA_VERSION,
      updatedAt,
      syncedMonths,
      totalArchivesAvailable,
      latestEndTime: mergedGames[0]?.endTime || 0,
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

    const metaJson = JSON.stringify(meta);

    // Replace all 4 saved files in Vercel Blob when configured
    if (hasBlobToken()) {
      const [allPut, p90Put, p30Put] = await Promise.all([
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

      await put(`${BLOB_PREFIX}/meta.json`, metaJson, {
        access: "public",
        allowOverwrite: true,
        addRandomSuffix: false,
        cacheControlMaxAge: 0,
        contentType: "application/json",
      });

      meta.source = "blob";
      meta.files = {
        all: `${allPut.url}?v=${updatedAt}`,
        "90d": `${p90Put.url}?v=${updatedAt}`,
        "30d": `${p30Put.url}?v=${updatedAt}`,
      };
    }

    // When running locally (non-Vercel), also update the bundled GitHub resource files
    if (!process.env.VERCEL) {
      await fs.mkdir(BUNDLED_DIR, { recursive: true });
      await Promise.all([
        fs.writeFile(path.join(BUNDLED_DIR, "all.json.gz"), gzAll),
        fs.writeFile(path.join(BUNDLED_DIR, "90d.json.gz"), gz90),
        fs.writeFile(path.join(BUNDLED_DIR, "30d.json.gz"), gz30),
        fs.writeFile(path.join(BUNDLED_DIR, "meta.json"), metaJson),
      ]);
      if (!meta.source) {
        meta.source = "bundled";
        meta.files = {
          all: `/data/${DEFAULT_SNAPSHOT_USERNAME}/all.json.gz?v=${updatedAt}`,
          "90d": `/data/${DEFAULT_SNAPSHOT_USERNAME}/90d.json.gz?v=${updatedAt}`,
          "30d": `/data/${DEFAULT_SNAPSHOT_USERNAME}/30d.json.gz?v=${updatedAt}`,
        };
      }
    }

    return NextResponse.json(meta, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    return NextResponse.json(
      { error: "Failed to persist snapshot.", detail: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
