"use client";

import React, { createContext, useCallback, useContext, useState } from "react";
import type { AnalyzedPly, StoredGame } from "@/types/chess";
import { runLocalChessAi, type AiActionChip, type ChessAiContextState } from "@/lib/chess/aiAgent";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  bullets?: string[];
  actions?: AiActionChip[];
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
}

const ChessAiContext = createContext<AiContextValue | null>(null);

export function ChessAiProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [contextState, setContextRaw] = useState<ChessAiContextState>({
    pageName: "Dashboard",
    username: "ssaabbbbii",
  });
  const [jumpHandler, setJumpHandler] = useState<((ply: number) => void) | null>(null);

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
        const reply = await runLocalChessAi(clean, contextState);
        const aiMsg: ChatMessage = {
          id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role: "assistant",
          text: reply.text,
          bullets: reply.bullets,
          actions: reply.actions,
        };
        setMessages((prev) => [...prev, aiMsg]);
      } finally {
        setBusy(false);
      }
    },
    [contextState]
  );

  const clearMessages = useCallback(() => setMessages([]), []);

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
