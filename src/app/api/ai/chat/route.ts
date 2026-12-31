import { NextRequest, NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";

export const dynamic = "force-dynamic";

const ALLOWED_MODELS = new Set(["gemini-helium", "gemini-4-neon"]);
const DEFAULT_MODEL = "gemini-helium";
const DEEP_MODEL = "gemini-4-neon";

type RateTier = "free" | "tier1";

const TIER_LIMITS_50PCT: Record<RateTier, { maxRpm: number; maxRpd: number; label: string }> = {
  // 50% of Google AI Studio typical Free tier (~15 RPM / ~250 RPD)
  free: { maxRpm: 7, maxRpd: 125, label: "50% of Free Tier (7/min · 125/day)" },
  // 50% of Google AI Studio typical Paid Tier 1 (~60 RPM / ~2000 RPD)
  tier1: { maxRpm: 30, maxRpd: 1000, label: "50% of Paid Tier 1 (30/min · 1,000/day)" },
};

interface RateBucket {
  minuteTimestamps: number[];
  dayKey: string;
  dayCount: number;
}

const rateBuckets = new Map<string, RateBucket>();

function getUtcDayKey(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(
    d.getUTCDate()
  ).padStart(2, "0")}`;
}

function getClientKey(request: NextRequest): string {
  const fwd = request.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  const realIp = request.headers.get("x-real-ip");
  if (realIp) return realIp.trim();
  return "local-client";
}

function getLimits(tier: RateTier) {
  const base = TIER_LIMITS_50PCT[tier] || TIER_LIMITS_50PCT.free;
  const envRpm = Number(process.env.GEMINI_MAX_RPM || "");
  const envRpd = Number(process.env.GEMINI_MAX_RPD || "");
  return {
    maxRpm: Number.isFinite(envRpm) && envRpm > 0 ? Math.floor(envRpm) : base.maxRpm,
    maxRpd: Number.isFinite(envRpd) && envRpd > 0 ? Math.floor(envRpd) : base.maxRpd,
    label: base.label,
  };
}

function checkAndConsumeRateLimit(clientKey: string, tier: RateTier) {
  const limits = getLimits(tier);
  const now = Date.now();
  const today = getUtcDayKey();

  let bucket = rateBuckets.get(clientKey);
  if (!bucket) {
    bucket = { minuteTimestamps: [], dayKey: today, dayCount: 0 };
    rateBuckets.set(clientKey, bucket);
  }

  if (bucket.dayKey !== today) {
    bucket.dayKey = today;
    bucket.dayCount = 0;
  }

  bucket.minuteTimestamps = bucket.minuteTimestamps.filter((ts) => now - ts < 60_000);

  if (bucket.minuteTimestamps.length >= limits.maxRpm) {
    const oldest = bucket.minuteTimestamps[0];
    const retryAfterSec = Math.max(1, Math.ceil((60_000 - (now - oldest)) / 1000));
    return {
      allowed: false as const,
      retryAfterSec,
      reason: `50% rate-limit guard reached (${limits.maxRpm}/min). Wait ${retryAfterSec}s.`,
      status: {
        remainingMinute: 0,
        limitMinute: limits.maxRpm,
        remainingDay: Math.max(0, limits.maxRpd - bucket.dayCount),
        limitDay: limits.maxRpd,
      },
    };
  }

  if (bucket.dayCount >= limits.maxRpd) {
    return {
      allowed: false as const,
      retryAfterSec: 3600,
      reason: `50% daily API bandwidth cap reached (${limits.maxRpd}/day). Resets at UTC midnight.`,
      status: {
        remainingMinute: Math.max(0, limits.maxRpm - bucket.minuteTimestamps.length),
        limitMinute: limits.maxRpm,
        remainingDay: 0,
        limitDay: limits.maxRpd,
      },
    };
  }

  bucket.minuteTimestamps.push(now);
  bucket.dayCount++;

  return {
    allowed: true as const,
    status: {
      remainingMinute: Math.max(0, limits.maxRpm - bucket.minuteTimestamps.length),
      limitMinute: limits.maxRpm,
      remainingDay: Math.max(0, limits.maxRpd - bucket.dayCount),
      limitDay: limits.maxRpd,
    },
  };
}

export async function GET() {
  const limits = getLimits("free");
  return NextResponse.json({
    serverKeyConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    defaultModel: DEFAULT_MODEL,
    deepModel: DEEP_MODEL,
    rateLimit: {
      maxRpm: limits.maxRpm,
      maxRpd: limits.maxRpd,
      tierLabel: limits.label,
    },
  });
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body.question !== "string" || !body.question.trim()) {
      return NextResponse.json({ error: "A question is required." }, { status: 400 });
    }

    const question = body.question.trim().slice(0, 2000);
    const essence = typeof body.essence === "string" ? body.essence.slice(0, 24000) : "";
    const tier: RateTier = body.rateTier === "tier1" ? "tier1" : "free";
    const requestedModel = typeof body.model === "string" ? body.model : DEFAULT_MODEL;
    const model = ALLOWED_MODELS.has(requestedModel) ? requestedModel : DEFAULT_MODEL;
    const previousInteractionId =
      typeof body.previousInteractionId === "string" && body.previousInteractionId.trim()
        ? body.previousInteractionId.trim()
        : undefined;

    const headerKey = request.headers.get("x-gemini-api-key")?.trim() || "";
    const apiKey = process.env.GEMINI_API_KEY?.trim() || headerKey;

    if (!apiKey) {
      return NextResponse.json(
        {
          error: "No Google Gemini API key configured.",
          needsKey: true,
        },
        { status: 401 }
      );
    }

    const rate = checkAndConsumeRateLimit(getClientKey(request), tier);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: rate.reason, rateLimit: rate.status, retryAfterSec: rate.retryAfterSec },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } }
      );
    }

    const ai = new GoogleGenAI({ apiKey });

    const systemInstruction = [
      "You are Chess Analyzer AI, a calm, sharp, practical chess coach.",
      "You have the user's Consolidated Chess Essence distilled from all their analyzed Chess.com games plus their current board/page context.",
      "Rules:",
      "- Ground EVERY recommendation in the player's actual data (exact opening names, colors, move numbers, -1.5+ eval drops, win rates, game counts, tactical motif counts, behavioral habits). Never give generic boilerplate.",
      "- Prioritize macro insights (recurring opening leaks <= move 10 and tactical motifs) over single isolated games, unless the user explicitly asks about an active game or position.",
      "- If an active board FEN / move mistake is included in context, explain concretely why the played move fails and why the best move works.",
      "- Keep answers concise, calm, and scannable: a direct 2–3 sentence answer followed by up to 4 sharp bullet points and 1 concrete 15-minute practice action.",
    ].join("\n");

    const promptInput = essence
      ? `--- CONSOLIDATED CHESS ESSENCE ---\n${essence}\n--- END ESSENCE ---\n\nUser Question: ${question}`
      : question;

    const interaction = await ai.interactions.create({
      model,
      system_instruction: systemInstruction,
      input: promptInput,
      ...(previousInteractionId ? { previous_interaction_id: previousInteractionId } : {}),
    });

    const text = interaction.output_text || "I couldn't generate a response right now. Please try again.";

    return NextResponse.json({
      text,
      model,
      interactionId: interaction.id,
      rateLimit: rate.status,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Gemini request failed.";
    const status = /api key|unauthorized|401|403/i.test(message)
      ? 401
      : /quota|rate limit|429/i.test(message)
        ? 429
        : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
