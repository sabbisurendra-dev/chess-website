"use client";

import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { AnalyzedPly, StoredGame } from "@/types/chess";
import { runLocalChessAi, type AiActionChip, type ChessAiContextState } from "@/lib/chess/aiAgent";
import { buildConsolidatedChessEssence } from "@/lib/chess/essence";

export type GeminiModelId = "gemini-helium" | "gemini-4-neon";
export type RateTierId = "free" | "tier1";

export interface RateLimitStatus {
  remainingMinute: number;
  limitMinute: number;
  remainingDay: number;
  limitDay: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  bullets?: string[];
  actions?: AiActionChip[];
  source?: "gemini" | "local" | "error";
  modelLabel?: string;
}

interface AiContextValue {
  open: boolean;
  setOpen: (v: boolean) => void;
  busy: boolean;
  messages: ChatMessage[];
  contextState: ChessAiContextState;
  setContextState: (patch: Partial<ChessAiContextState>) => void;
  registerJumpHandler: (fn: ((ply: number) => void) | null) => void;
  jumpToPly: (ply: number) => void;
  askAi: (question: string) => Promise<void>;
  clearMessages: () => void;
  // Gemini config & 50% rate-limit guard
  model: GeminiModelId;
  setModel: (m: GeminiModelId) => void;
  rateTier: RateTierId;
  setRateTier: (t: RateTierId) => void;
  userApiKey: string;
  setUserApiKey: (k: string) => void;
  serverKeyConfigured: boolean;
  geminiReady: boolean;
  rateStatus: RateLimitStatus | null;
}

const KEY_STORAGE = "chess-analyzer-gemini-key";
const MODEL_STORAGE = "chess-analyzer-gemini-model";
const TIER_STORAGE = "chess-analyzer-rate-tier";

const ChessAiContext = createContext<AiContextValue | null>(null);

export function ChessAiProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [contextState, setContextRaw] = useState<ChessAiContextState>({
    pageName: "Scouting Report",
    username: "ssaabbbbii",
  });
  const [jumpHandler, setJumpHandler] = useState<((ply: number) => void) | null>(null);

  const [model, setModelState] = useState<GeminiModelId>("gemini-helium");
  const [rateTier, setRateTierState] = useState<RateTierId>("free");
  const [userApiKey, setUserApiKeyState] = useState("");
  const [serverKeyConfigured, setServerKeyConfigured] = useState(false);
  const [rateStatus, setRateStatus] = useState<RateLimitStatus | null>(null);
  const [previousInteractionId, setPreviousInteractionId] = useState<string | null>(null);

  useEffect(() => {
    try {
      const savedKey = localStorage.getItem(KEY_STORAGE) || "";
      const savedModel = localStorage.getItem(MODEL_STORAGE);
      const savedTier = localStorage.getItem(TIER_STORAGE);
      if (savedKey) setUserApiKeyState(savedKey);
      if (savedModel === "gemini-helium" || savedModel === "gemini-4-neon") {
        setModelState(savedModel);
      }
      if (savedTier === "free" || savedTier === "tier1") {
        setRateTierState(savedTier);
      }
    } catch {
      // ignore storage errors
    }

    fetch("/api/ai/chat")
      .then((r) => r.json())
      .then((d) => {
        if (typeof d?.serverKeyConfigured === "boolean") {
          setServerKeyConfigured(d.serverKeyConfigured);
        }
        if (d?.rateLimit) {
          setRateStatus({
            remainingMinute: d.rateLimit.maxRpm,
            limitMinute: d.rateLimit.maxRpm,
            remainingDay: d.rateLimit.maxRpd,
            limitDay: d.rateLimit.maxRpd,
          });
        }
      })
      .catch(() => {});
  }, []);

  const setModel = useCallback((m: GeminiModelId) => {
    setModelState(m);
    setPreviousInteractionId(null);
    try {
      localStorage.setItem(MODEL_STORAGE, m);
    } catch {}
  }, []);

  const setRateTier = useCallback((t: RateTierId) => {
    setRateTierState(t);
    try {
      localStorage.setItem(TIER_STORAGE, t);
    } catch {}
    const maxRpm = t === "tier1" ? 30 : 7;
    const maxRpd = t === "tier1" ? 1000 : 125;
    setRateStatus((prev) => ({
      remainingMinute: Math.min(prev?.remainingMinute ?? maxRpm, maxRpm),
      limitMinute: maxRpm,
      remainingDay: Math.min(prev?.remainingDay ?? maxRpd, maxRpd),
      limitDay: maxRpd,
    }));
  }, []);

  const setUserApiKey = useCallback((k: string) => {
    const clean = k.trim();
    setUserApiKeyState(clean);
    setPreviousInteractionId(null);
    try {
      if (clean) localStorage.setItem(KEY_STORAGE, clean);
      else localStorage.removeItem(KEY_STORAGE);
    } catch {}
  }, []);

  const setContextState = useCallback((patch: Partial<ChessAiContextState>) => {
    setContextRaw((prev) => ({ ...prev, ...patch }));
  }, []);

  const registerJumpHandler = useCallback((fn: ((ply: number) => void) | null) => {
    setJumpHandler(() => fn);
  }, []);

  const jumpToPly = useCallback(
    (ply: number) => {
      jumpHandler?.(ply);
    },
    [jumpHandler]
  );

  const geminiReady = serverKeyConfigured || userApiKey.length > 0;

  const askAi = useCallback(
    async (question: string) => {
      const clean = question.trim();
      if (!clean) return;
      setOpen(true);
      const userMsg: ChatMessage = {
        id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: "user",
        text: clean,
      };
      setMessages((prev) => [...prev, userMsg]);
      setBusy(true);

      try {
        if (serverKeyConfigured || userApiKey) {
          const { text: essenceText } = await buildConsolidatedChessEssence(
            contextState.username,
            contextState
          );
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (userApiKey) headers["x-gemini-api-key"] = userApiKey;

          const res = await fetch("/api/ai/chat", {
            method: "POST",
            headers,
            body: JSON.stringify({
              question: clean,
              essence: essenceText,
              model,
              rateTier,
              previousInteractionId,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (data?.rateLimit) {
            setRateStatus(data.rateLimit);
          }

          if (res.ok && data?.text) {
            if (typeof data.interactionId === "string") {
              setPreviousInteractionId(data.interactionId);
            }
            const aiMsg: ChatMessage = {
              id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              role: "assistant",
              text: data.text,
              source: "gemini",
              modelLabel: model === "gemini-4-neon" ? "Gemini 4 Neon" : "Gemini Helium",
            };
            setMessages((prev) => [...prev, aiMsg]);
            return;
          }

          // If rate-limited (50% cap) or invalid key, surface cleanly without losing context
          if (res.status === 429 || res.status === 401) {
            setMessages((prev) => [
              ...prev,
              {
                id: `e-${Date.now()}`,
                role: "assistant",
                text: data?.error || "Unable to reach Google Gemini right now.",
                source: "error",
              },
            ]);
            return;
          }
        }

        // Clean local fallback when no Gemini key is configured yet
        const reply = await runLocalChessAi(clean, contextState);
        const aiMsg: ChatMessage = {
          id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role: "assistant",
          text: reply.text,
          bullets: reply.bullets,
          actions: reply.actions,
          source: "local",
          modelLabel: "Local Coach",
        };
        setMessages((prev) => [...prev, aiMsg]);
      } finally {
        setBusy(false);
      }
    },
    [contextState, model, rateTier, serverKeyConfigured, userApiKey, previousInteractionId]
  );

  const clearMessages = useCallback(() => {
    setMessages([]);
    setPreviousInteractionId(null);
  }, []);

  return (
    <ChessAiContext.Provider
      value={{
        open,
        setOpen,
        busy,
        messages,
        contextState,
        setContextState,
        registerJumpHandler,
        jumpToPly,
        askAi,
        clearMessages,
        model,
        setModel,
        rateTier,
        setRateTier,
        userApiKey,
        setUserApiKey,
        serverKeyConfigured,
        geminiReady,
        rateStatus,
      }}
    >
      {children}
    </ChessAiContext.Provider>
  );
}

export function useChessAi() {
  const ctx = useContext(ChessAiContext);
  if (!ctx) {
    throw new Error("useChessAi must be used inside ChessAiProvider");
  }
  return ctx;
}

export type { AnalyzedPly, StoredGame };
