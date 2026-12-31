"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Bot, Send, Sparkles, Trash2, X } from "lucide-react";
import { useChessAi } from "./ChessAiProvider";

export function ChessAiDrawer() {
  const router = useRouter();
  const {
    open,
    setOpen,
    busy,
    messages,
    contextState,
    askAi,
    jumpToPly,
    clearMessages,
  } = useChessAi();
  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, open]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(!open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  const starterChips = useMemo(() => {
    if (contextState.activeGame) {
      return [
        "Why is this move not better?",
        "What was the turning point of this match?",
        "What is the best move here?",
        "In how many games was I +5 and still lost?",
      ];
    }
    if (contextState.pageName === "Opening Lab" || contextState.pageName === "Opening Prep") {
      return [
        "What is my most frequently used opening?",
        "What are my worst opening leaks?",
        "How do I play the Vienna Gambit?",
        "What is my White vs Black score?",
      ];
    }
    if (contextState.pageName === "Mistake Patterns") {
      return [
        "What are my worst opening leaks?",
        "In how many games was I +5 and still lost?",
        "What is my White vs Black score?",
        "What is my most frequently used opening?",
      ];
    }
    if (contextState.pageName === "Practice & Learn") {
      return [
        "Explain Lucena position",
        "Explain opposition in endgames",
        "How do I play the Grand Prix Attack?",
        "What are my worst opening leaks?",
      ];
    }
    return [
      "What are my worst opening leaks?",
      "What is my most frequently used opening?",
      "In how many games was I +5 and still lost?",
      "What is my White vs Black score?",
    ];
  }, [contextState.activeGame, contextState.pageName]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || busy) return;
    const q = draft;
    setDraft("");
    await askAi(q);
  };

  return (
    <>
      {/* Subtle Ask AI Button (mobile only; desktop uses sidebar trigger or Cmd+K) */}
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="lg:hidden fixed bottom-4 right-4 z-40 inline-flex items-center gap-1.5 px-3 py-2 rounded-full text-xs font-medium shadow-lg border cursor-pointer no-print"
          style={{
            backgroundColor: "var(--surface)",
            borderColor: "var(--border)",
            color: "var(--text)",
          }}
          aria-label="Ask Chess AI"
        >
          <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
          <span>Ask AI</span>
        </button>
      )}

      {/* Slide-over Drawer */}
      {open && (
        <aside
          className="fixed bottom-4 right-4 z-50 w-[min(94vw,410px)] h-[min(82dvh,600px)] rounded-2xl border shadow-2xl flex flex-col overflow-hidden no-print"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          aria-label="Chess AI Assistant"
        >
          {/* Header */}
          <div
            className="px-4 py-3 border-b flex items-center justify-between gap-2"
            style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center text-emerald-400 shrink-0">
                <Bot className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-bold leading-none">Chess AI</div>
                <div className="text-[11px] truncate mt-0.5" style={{ color: "var(--muted)" }}>
                  Free &amp; Local · Context: {contextState.pageName}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1">
              {messages.length > 0 && (
                <button
                  type="button"
                  onClick={clearMessages}
                  className="p-1.5 rounded-lg hover:bg-white/10 cursor-pointer"
                  title="Clear chat"
                  aria-label="Clear chat"
                >
                  <Trash2 className="w-3.5 h-3.5 opacity-70" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="p-1.5 rounded-lg hover:bg-white/10 cursor-pointer"
                title="Close Chess AI"
                aria-label="Close Chess AI"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto scroller p-3.5 space-y-3 text-xs">
            {messages.length === 0 ? (
              <div className="space-y-3">
                <div
                  className="rounded-xl border p-3 leading-relaxed"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  Ask anything about your Chess.com games, opening leaks, turning points, or the move on the board — 100% free &amp; private inside your browser.
                </div>
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--muted)" }}>
                    Try asking
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {starterChips.map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        onClick={() => askAi(chip)}
                        className="text-left px-3 py-2 rounded-xl border hover:border-emerald-500/50 hover:bg-emerald-500/10 transition-colors cursor-pointer"
                        style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                      >
                        {chip}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`flex flex-col gap-1.5 ${m.role === "user" ? "items-end" : "items-start"}`}
                >
                  <div
                    className={`max-w-[92%] rounded-xl px-3 py-2.5 leading-relaxed ${
                      m.role === "user"
                        ? "bg-emerald-600 text-white"
                        : "border"
                    }`}
                    style={
                      m.role === "assistant"
                        ? { backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }
                        : undefined
                    }
                  >
                    <p>{m.text}</p>
                    {m.bullets && m.bullets.length > 0 && (
                      <ul className="mt-2 space-y-1 list-disc list-inside opacity-90">
                        {m.bullets.map((b, idx) => (
                          <li key={idx}>{b}</li>
                        ))}
                      </ul>
                    )}
                    {m.actions && m.actions.length > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {m.actions.map((act, idx) => (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => {
                              if (act.jumpToPly != null) {
                                jumpToPly(act.jumpToPly);
                              } else if (act.prompt) {
                                askAi(act.prompt);
                              } else if (act.href) {
                                router.push(act.href);
                              }
                            }}
                            className="px-2.5 py-1 rounded-lg bg-emerald-500/20 text-emerald-300 border border-emerald-500/35 hover:bg-emerald-500/30 font-semibold text-[11px] cursor-pointer"
                          >
                            {act.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
            {busy && (
              <div className="text-[11px] italic" style={{ color: "var(--muted)" }}>
                Analyzing locally...
              </div>
            )}
            <div ref={endRef} />
          </div>

          {/* Input */}
          <form
            onSubmit={handleSubmit}
            className="p-2.5 border-t flex items-center gap-1.5"
            style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
          >
            <input
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Ask about a move, opening, or stat..."
              className="flex-1 rounded-lg border px-3 py-2 text-xs outline-none focus:border-emerald-500"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            />
            <button
              type="submit"
              disabled={busy || !draft.trim()}
              className="p-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-40 cursor-pointer"
              aria-label="Send"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </aside>
      )}
    </>
  );
}
